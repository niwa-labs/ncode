// Stateful HTTP wire-level KV-cache oracle for FakeWorldServer.
// Supports both OpenAI Chat Completions (`/chat/completions`) and Anthropic
// Messages (`/messages`) payloads, tracking per-routing-bucket prefix reuse,
// structured miss reasons, and realistic cached-token usage reporting.
import assert from 'node:assert/strict';

const SESSION_HEADER_NAMES = [
  'x-mavis-session-id',
  'x-session-id',
  'x-session-affinity',
  'session-id',
  'session_id',
];

/**
 * Strip `cache_control` keys recursively so content equality checks compare
 * actual prompt bytes independently of breakpoint placement.
 */
export function stripCacheControl(value) {
  if (Array.isArray(value)) return value.map(stripCacheControl);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value)) {
    if (key === 'cache_control') continue;
    out[key] = stripCacheControl(value[key]);
  }
  return out;
}

/** Deterministic canonical JSON string (sorted object keys) for byte-identical comparisons. */
export function canonicalJson(value) {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** Deterministic token estimate matching rough LLM byte/char ratios (~4 chars/token). */
export function estimateTokens(value) {
  const serialized = typeof value === 'string' ? value : canonicalJson(value);
  if (!serialized || serialized === 'undefined') return 0;
  return Math.max(1, Math.ceil(serialized.length / 4));
}

function collectCacheControlMeta(value, ttls) {
  let count = 0;
  function walk(node) {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (node.cache_control && typeof node.cache_control === 'object') {
      count += 1;
      if (typeof node.cache_control.ttl === 'string' && node.cache_control.ttl.length > 0) {
        ttls.add(node.cache_control.ttl);
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'cache_control') continue;
      walk(node[key]);
    }
  }
  walk(value);
  return count;
}

function hasCacheControl(value) {
  if (Array.isArray(value)) return value.some(hasCacheControl);
  if (!value || typeof value !== 'object') return false;
  if (value.cache_control && typeof value.cache_control === 'object') return true;
  return Object.keys(value).some((k) => k !== 'cache_control' && hasCacheControl(value[k]));
}

function detectApiFormat(pathname) {
  if (typeof pathname === 'string' && pathname.endsWith('/messages')) {
    return 'anthropic-messages';
  }
  return 'openai-completions';
}

function normalizeSystemPrompt(apiFormat, body, messages) {
  if (apiFormat === 'anthropic-messages') {
    const raw = body.system ?? null;
    return {
      raw,
      normalized: stripCacheControl(raw),
      hasCacheControl: hasCacheControl(raw),
    };
  }
  const sysMessages = messages.filter((m) => m?.role === 'system' || m?.role === 'developer');
  if (sysMessages.length === 0) {
    return { raw: null, normalized: null, hasCacheControl: false };
  }
  return {
    raw: sysMessages,
    normalized: stripCacheControl(sysMessages),
    hasCacheControl: hasCacheControl(sysMessages),
  };
}

function normalizeThinkingConfig(body) {
  const out = {};
  for (const field of ['thinking', 'reasoning', 'reasoning_effort', 'output_config', 'enable_thinking']) {
    if (body[field] !== undefined) out[field] = body[field];
  }
  return out;
}

function normalizeTools(body) {
  const raw = Array.isArray(body.tools) ? body.tools : null;
  if (!raw || raw.length === 0) {
    return { raw: raw ?? [], normalized: [], hasCacheControl: false };
  }
  return {
    raw,
    normalized: stripCacheControl(raw),
    hasCacheControl: hasCacheControl(raw),
  };
}

function messageContentBlocks(message) {
  if (!message || typeof message !== 'object') return [];
  const content = message.content;
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return [];
}

/**
 * Extract the normalized wire KV-cache envelope from a recorded HTTP LLM request.
 */
export function extractCacheEnvelope(recorded) {
  const body = recorded?.body && typeof recorded.body === 'object' ? recorded.body : {};
  const headers = recorded?.headers ?? {};
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    lowerHeaders[k.toLowerCase()] = typeof v === 'string' ? v : Array.isArray(v) ? v.join(',') : String(v);
  }

  const apiFormat = detectApiFormat(recorded?.pathname ?? recorded?.url ?? '');
  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const model = typeof body.model === 'string' ? body.model : null;

  const sessionHeaders = {};
  for (const name of SESSION_HEADER_NAMES) {
    if (typeof lowerHeaders[name] === 'string' && lowerHeaders[name].trim().length > 0) {
      sessionHeaders[name] = lowerHeaders[name].trim();
    }
  }
  const sessionHeader =
    sessionHeaders['x-mavis-session-id'] ??
    sessionHeaders['x-session-id'] ??
    sessionHeaders['x-session-affinity'] ??
    sessionHeaders['session-id'] ??
    sessionHeaders['session_id'] ??
    null;

  const promptCacheKey =
    typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim().length > 0
      ? body.prompt_cache_key.trim()
      : null;

  const systemInfo = normalizeSystemPrompt(apiFormat, body, rawMessages);
  const toolsInfo = normalizeTools(body);
  const thinkingConfig = normalizeThinkingConfig(body);

  const ttls = new Set();
  const systemBreakpoints = collectCacheControlMeta(systemInfo.raw, ttls);
  const toolBreakpoints = collectCacheControlMeta(toolsInfo.raw, ttls);
  const messageBreakpoints = collectCacheControlMeta(rawMessages, ttls);
  const totalBreakpoints = systemBreakpoints + toolBreakpoints + messageBreakpoints;

  const lastMessage = rawMessages.length > 0 ? rawMessages[rawMessages.length - 1] : null;
  const prefixEndMessage = rawMessages.length > 1 ? rawMessages[rawMessages.length - 2] : null;
  const lastBlocks = messageContentBlocks(lastMessage);
  const lastBlock = lastBlocks.length > 0 ? lastBlocks[lastBlocks.length - 1] : null;
  const prevBlock = lastBlocks.length > 1 ? lastBlocks[lastBlocks.length - 2] : null;

  const cacheControl = {
    systemHasCacheControl: systemInfo.hasCacheControl,
    toolsHasCacheControl: toolsInfo.hasCacheControl,
    lastMessageHasCacheControl: lastMessage ? hasCacheControl(lastMessage) : false,
    prefixEndMessageHasCacheControl: prefixEndMessage ? hasCacheControl(prefixEndMessage) : null,
    lastMessageLastBlockHasCacheControl: lastBlock ? hasCacheControl(lastBlock) : false,
    lastMessagePrevBlockHasCacheControl: prevBlock ? hasCacheControl(prevBlock) : null,
    totalBreakpoints,
    ttls: [...ttls].sort(),
  };

  const explicitPromptCacheRetention =
    typeof body.prompt_cache_retention === 'string' ? body.prompt_cache_retention : null;

  let cacheRetention = explicitPromptCacheRetention;
  if (!cacheRetention) {
    if (totalBreakpoints > 0) {
      cacheRetention = cacheControl.ttls.some((t) => t.startsWith('1h') || t === '24h') ? 'long' : 'short';
    } else if (apiFormat === 'openai-completions' && (promptCacheKey || sessionHeader)) {
      cacheRetention = 'implicit';
    } else {
      cacheRetention = 'none';
    }
  }

  const cacheRoutingKey = promptCacheKey ?? sessionHeader ?? null;
  const hasActiveCaching =
    cacheRetention !== 'none' &&
    Boolean(cacheRoutingKey || totalBreakpoints > 0) &&
    (apiFormat === 'anthropic-messages'
      ? totalBreakpoints > 0
      : Boolean(cacheRoutingKey || totalBreakpoints > 0));

  const bucketKey = hasActiveCaching && model && cacheRoutingKey
    ? `${model}::${cacheRoutingKey}`
    : null;

  return {
    requestIndex: recorded?.index ?? 0,
    url: recorded?.url ?? '',
    pathname: recorded?.pathname ?? '',
    apiFormat,
    model,
    sessionHeader,
    sessionHeaders,
    promptCacheKey,
    cacheRoutingKey,
    bucketKey,
    cacheRetention,
    explicitPromptCacheRetention,
    hasActiveCaching,
    cacheControl,
    systemPrompt: systemInfo.normalized,
    rawSystemPrompt: systemInfo.raw,
    tools: toolsInfo.normalized,
    rawTools: toolsInfo.raw,
    thinkingConfig,
    messages: rawMessages,
    normalizedMessages: stripCacheControl(rawMessages),
    maxTokens: body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? null,
    temperature: body.temperature ?? null,
  };
}

function estimateEnvelopeInputTokens(env) {
  let total = 0;
  if (env.systemPrompt !== null && env.apiFormat === 'anthropic-messages') {
    total += estimateTokens(env.systemPrompt);
  }
  if (env.tools.length > 0) {
    total += estimateTokens(env.tools);
  }
  for (const msg of env.normalizedMessages) {
    total += estimateTokens(msg);
  }
  return Math.max(1, total);
}

/**
 * Find the exact count of byte-identical leading messages `[0..k-1]`.
 * On Anthropic Messages with system already extracted, messages are compared
 * directly; on OpenAI Completions, leading system messages are included in
 * `normalizedMessages`.
 */
function countMatchedPrefixMessages(refMessages, candMessages) {
  const limit = Math.min(refMessages.length, candMessages.length);
  let matched = 0;
  for (let i = 0; i < limit; i += 1) {
    if (canonicalJson(refMessages[i]) === canonicalJson(candMessages[i])) {
      matched += 1;
    } else {
      break;
    }
  }
  return matched;
}

/**
 * For single-message or boundary-message content arrays (e.g., Advisor
 * transcripts serialized into one `user` message of text/image blocks), count
 * how many leading content blocks match byte-for-byte.
 */
function countMatchedPrefixBlocks(refMsg, candMsg) {
  if (!refMsg || !candMsg || refMsg.role !== candMsg.role) return { matched: 0, refTotal: 0 };
  const refBlocks = messageContentBlocks(refMsg).map(stripCacheControl);
  const candBlocks = messageContentBlocks(candMsg).map(stripCacheControl);
  const limit = Math.min(refBlocks.length, candBlocks.length);
  let matched = 0;
  for (let i = 0; i < limit; i += 1) {
    if (canonicalJson(refBlocks[i]) === canonicalJson(candBlocks[i])) {
      matched += 1;
    } else {
      break;
    }
  }
  return { matched, refTotal: refBlocks.length, candTotal: candBlocks.length };
}

/**
 * Compare a candidate wire request envelope against a reference warm request
 * envelope and return a structured KV-cache hit/miss verdict.
 */
export function compareCacheEnvelopes(reference, candidate, opts = {}) {
  const totalInputTokens = estimateEnvelopeInputTokens(candidate);
  const missReasons = [];

  if (!candidate.hasActiveCaching || candidate.cacheRetention === 'none') {
    missReasons.push('cache_retention_disabled');
  }
  if (!reference) {
    missReasons.push('no_prior_warm_request');
    return {
      cacheHit: false,
      matchedPrefixMessages: 0,
      matchedPrefixBlocks: 0,
      cacheReadTokens: 0,
      totalInputTokens,
      cacheHitRatio: 0,
      missReasons,
    };
  }

  if (reference.model !== candidate.model) {
    missReasons.push('model_mismatch');
  }
  if (reference.sessionHeader !== candidate.sessionHeader) {
    missReasons.push('session_header_mismatch');
  }
  if (reference.promptCacheKey !== candidate.promptCacheKey) {
    missReasons.push('prompt_cache_key_mismatch');
  }
  if (reference.apiFormat !== candidate.apiFormat) {
    missReasons.push('api_format_mismatch');
  }
  if (canonicalJson(reference.systemPrompt) !== canonicalJson(candidate.systemPrompt)) {
    missReasons.push('system_prompt_changed');
  }
  if (canonicalJson(reference.tools) !== canonicalJson(candidate.tools)) {
    missReasons.push('tools_changed');
  }
  if (canonicalJson(reference.thinkingConfig) !== canonicalJson(candidate.thinkingConfig)) {
    missReasons.push('thinking_config_changed');
  }

  const refMsgs = reference.normalizedMessages;
  const candMsgs = candidate.normalizedMessages;
  const matchedPrefixMessages = countMatchedPrefixMessages(refMsgs, candMsgs);

  // Determine the shared prefix boundary we expect to match.
  // - If `opts.expectedPrefixMessages` is explicitly provided, require that many.
  // - Otherwise, for append-only conversations (`candMsgs.length > refMsgs.length`),
  //   we expect either all `refMsgs` (compaction fork) or at least `refMsgs.length - 1`
  //   (advisor single-user-message transcript extending before the trailer block).
  let matchedPrefixBlocks = 0;
  let blockLevelHit = false;
  let cacheReadTokens = 0;

  if (missReasons.length === 0) {
    // Shared immutable header prefix (system + tools).
    let matchedTokens = 0;
    if (candidate.apiFormat === 'anthropic-messages' && candidate.systemPrompt !== null) {
      matchedTokens += estimateTokens(candidate.systemPrompt);
    }
    if (candidate.tools.length > 0) {
      matchedTokens += estimateTokens(candidate.tools);
    }
    for (let i = 0; i < matchedPrefixMessages; i += 1) {
      matchedTokens += estimateTokens(candMsgs[i]);
    }

    // Check if the first diverging message is a block-extended user message
    // (the Advisor transcript pattern: same blocks [0..k-1] plus new blocks & trailer).
    const boundaryIdx = matchedPrefixMessages;
    const isExtendedBoundaryMessage =
      boundaryIdx < refMsgs.length &&
      boundaryIdx < candMsgs.length &&
      boundaryIdx === refMsgs.length - 1 &&
      refMsgs[boundaryIdx]?.role === 'user' &&
      candMsgs[boundaryIdx]?.role === 'user';

    if (isExtendedBoundaryMessage) {
      const refBlocks = messageContentBlocks(refMsgs[boundaryIdx]).map(stripCacheControl);
      const candBlocks = messageContentBlocks(candMsgs[boundaryIdx]).map(stripCacheControl);
      const blockCmp = countMatchedPrefixBlocks(refMsgs[boundaryIdx], candMsgs[boundaryIdx]);
      matchedPrefixBlocks = blockCmp.matched;
      const expectedRefBlocks = Math.max(0, refBlocks.length - 1);
      if (refBlocks.length > 1 && matchedPrefixBlocks >= expectedRefBlocks) {
        blockLevelHit = true;
        for (let b = 0; b < matchedPrefixBlocks; b += 1) {
          matchedTokens += estimateTokens(candBlocks[b]);
        }
      } else if (refBlocks.length > 1 && matchedPrefixBlocks === 0) {
        missReasons.push(`prefix_message_diverged_at_index_${boundaryIdx}`);
      } else if (refBlocks.length > 1 && matchedPrefixBlocks < expectedRefBlocks) {
        missReasons.push(`prefix_message_diverged_at_index_${boundaryIdx}`);
      } else if (candBlocks.length < refBlocks.length) {
        missReasons.push(`prefix_message_diverged_at_index_${boundaryIdx}`);
      } else {
        // Single-block message that didn't match at all.
        missReasons.push(`prefix_message_diverged_at_index_${boundaryIdx}`);
      }
    } else if (opts.expectedPrefixMessages !== undefined) {
      if (matchedPrefixMessages < opts.expectedPrefixMessages) {
        missReasons.push(`prefix_message_diverged_at_index_${matchedPrefixMessages}`);
      }
    } else if (matchedPrefixMessages < refMsgs.length) {
      // Standard multi-message prefix divergence (e.g., message 0 changed or truncated).
      // Allow trailing assistant reply / tool tail difference only when explicitly checking
      // block extension above; here a mismatch inside the prior prefix is a real divergence.
      if (matchedPrefixMessages < Math.max(0, refMsgs.length - 1) || matchedPrefixMessages === 0) {
        missReasons.push(`prefix_message_diverged_at_index_${matchedPrefixMessages}`);
      }
    }

    // If reference was Anthropic and had cache_control on system/tools/prefix, verify
    // the candidate did NOT lose all breakpoints.
    if (candidate.apiFormat === 'anthropic-messages' && candidate.cacheControl.totalBreakpoints === 0) {
      missReasons.push('missing_cache_control_breakpoint');
    }

    if (missReasons.length === 0) {
      cacheReadTokens = Math.min(totalInputTokens, matchedTokens);
    }
  }

  // On hard cache-envelope breaks (model/header/key/system/tools/thinking/retention),
  // a real prefix cache returns 0 cached tokens.
  const cacheHit = missReasons.length === 0 && cacheReadTokens > 0;
  const cacheHitRatio =
    cacheHit && totalInputTokens > 0
      ? Number((cacheReadTokens / totalInputTokens).toFixed(4))
      : 0;

  return {
    cacheHit,
    matchedPrefixMessages,
    matchedPrefixBlocks,
    blockLevelHit,
    cacheReadTokens: cacheHit ? cacheReadTokens : 0,
    totalInputTokens,
    cacheHitRatio,
    missReasons,
  };
}

/**
 * Create a stateful per-bucket KV-cache oracle instance attached to FakeWorldServer.
 */
export function createKvCacheOracle(opts = {}) {
  let enabled = Boolean(opts.enabled);
  const buckets = new Map(); // bucketKey -> array of recorded envelopes
  const records = []; // chronological array of { envelope, result }
  const byRequestIndex = new Map();

  function enable(next = true) {
    enabled = Boolean(next);
  }

  function isEnabled() {
    return enabled;
  }

  function record(httpReq) {
    const envelope = extractCacheEnvelope(httpReq);
    const priorEntries = envelope.bucketKey ? (buckets.get(envelope.bucketKey) ?? []) : [];
    const reference = priorEntries.length > 0 ? priorEntries[priorEntries.length - 1] : null;
    const result = compareCacheEnvelopes(reference, envelope);

    const entry = { envelope, result, referenceRequestIndex: reference?.requestIndex ?? null };
    records.push(entry);
    byRequestIndex.set(envelope.requestIndex, entry);

    if (envelope.bucketKey && envelope.hasActiveCaching) {
      priorEntries.push(envelope);
      buckets.set(envelope.bucketKey, priorEntries);
    }
    return entry;
  }

  function getEntry(reqOrIndex) {
    const idx = typeof reqOrIndex === 'number' ? reqOrIndex : reqOrIndex?.index;
    return byRequestIndex.get(idx);
  }

  function getEnvelope(reqOrIndex) {
    return getEntry(reqOrIndex)?.envelope;
  }

  function compare(referenceReqOrEnv, candidateReqOrEnv, compareOpts) {
    const refEnv = normalizeToEnvelope(referenceReqOrEnv, byRequestIndex);
    const candEnv = normalizeToEnvelope(candidateReqOrEnv, byRequestIndex);
    return compareCacheEnvelopes(refEnv, candEnv, compareOpts);
  }

  function buildUsage(entry, respTokens = 5) {
    const promptTokens = entry.result.totalInputTokens;
    const cachedTokens = entry.result.cacheReadTokens;
    if (entry.envelope.apiFormat === 'anthropic-messages') {
      const uncached = Math.max(0, promptTokens - cachedTokens);
      return {
        input_tokens: uncached,
        output_tokens: respTokens,
        cache_read_input_tokens: cachedTokens,
        cache_creation_input_tokens: entry.envelope.hasActiveCaching ? uncached : 0,
      };
    }
    return {
      prompt_tokens: promptTokens,
      completion_tokens: respTokens,
      total_tokens: promptTokens + respTokens,
      prompt_tokens_details: {
        cached_tokens: cachedTokens,
      },
      prompt_cache_hit_tokens: cachedTokens,
    };
  }

  function reset() {
    buckets.clear();
    records.length = 0;
    byRequestIndex.clear();
  }

  return {
    enable,
    isEnabled,
    record,
    getEntry,
    getEnvelope,
    compare,
    buildUsage,
    reset,
    records,
    buckets,
  };
}

function normalizeToEnvelope(input, byRequestIndex) {
  if (!input) return null;
  if (typeof input === 'object' && 'apiFormat' in input && 'normalizedMessages' in input) {
    return input;
  }
  const existing = byRequestIndex.get(input?.index);
  if (existing) return existing.envelope;
  return extractCacheEnvelope(input);
}

/** Assert that two wire requests share a real KV-cache hit with zero miss reasons. */
export function assertCacheHit(oracle, reference, candidate, opts = {}) {
  const result = oracle.compare(reference, candidate, opts);
  const label = opts.label ? `${opts.label}: ` : '';
  assert.deepEqual(
    result.missReasons,
    [],
    `${label}expected KV-cache hit with no missReasons, got ${JSON.stringify(result)}`,
  );
  assert.equal(
    result.cacheHit,
    true,
    `${label}expected cacheHit=true, got ${JSON.stringify(result)}`,
  );
  if (opts.minHitRatio !== undefined) {
    assert.ok(
      result.cacheHitRatio >= opts.minHitRatio,
      `${label}expected cacheHitRatio >= ${opts.minHitRatio}, got ${result.cacheHitRatio} (${JSON.stringify(result)})`,
    );
  }
  if (opts.minMatchedPrefixMessages !== undefined) {
    assert.ok(
      result.matchedPrefixMessages >= opts.minMatchedPrefixMessages,
      `${label}expected matchedPrefixMessages >= ${opts.minMatchedPrefixMessages}, got ${result.matchedPrefixMessages} (${JSON.stringify(result)})`,
    );
  }
  return result;
}

/** Assert that a request has zero cache leakage against another bucket/request. */
export function assertCacheIsolated(oracle, mainRef, isolatedReq, opts = {}) {
  const mainEnv = oracle.getEnvelope(mainRef) ?? extractCacheEnvelope(mainRef);
  const isoEnv = oracle.getEnvelope(isolatedReq) ?? extractCacheEnvelope(isolatedReq);
  const label = opts.label ? `${opts.label}: ` : '';
  if (mainEnv.sessionHeader) {
    assert.notEqual(
      isoEnv.sessionHeader,
      mainEnv.sessionHeader,
      `${label}isolated request leaked bare main session header "${mainEnv.sessionHeader}"`,
    );
  }
  if (mainEnv.promptCacheKey) {
    assert.notEqual(
      isoEnv.promptCacheKey,
      mainEnv.promptCacheKey,
      `${label}isolated request leaked main prompt_cache_key "${mainEnv.promptCacheKey}"`,
    );
  }
  if (opts.forbidTools) {
    assert.equal(
      isoEnv.tools.length,
      0,
      `${label}isolated request leaked main tools (${isoEnv.tools.length})`,
    );
  }
  return { mainEnv, isoEnv };
}
