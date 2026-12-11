// Pure ESM, zero-dependency behavior-profile summarizer, traffic-light corridor
// evaluator, terminal report formatter, baseline updater, and trace leak scanner
// for Ncode Flight Recorder JSONL traces and PTY/runtime observations.

const RATIO_PRECISION = 10000;

/**
 * Compute a compact, deterministic behavioral profile from Flight Recorder
 * JSONL events plus optional runtime/PTY/hygiene observations.
 */
export function summarizeBehaviorProfile(events, observations = {}) {
  const list = Array.isArray(events)
    ? events.filter((ev) => ev && typeof ev === 'object' && !Array.isArray(ev))
    : [];
  const obs = observations && typeof observations === 'object' ? observations : {};

  const countsMap = new Map();
  const thinkingSet = new Set();

  let llmErrors = 0;
  let llmRetries = 0;
  let tuiStateCount = 0;
  let imageRequestCount = 0;
  let planModeBlockedCount = 0;
  let nonIntegerTimingCount = 0;

  let toolDispatchTotal = 0;
  let toolDispatchAttributed = 0;
  let toolOutcomeTotal = 0;
  let toolOutcomeAttributed = 0;
  let stopCascadeTotal = 0;
  let stopCascadeAttributed = 0;

  const llmResponses = [];
  const completedLatencies = [];
  const allLatencies = [];
  const completedTtfts = [];
  const allTtfts = [];

  for (const ev of list) {
    const kind = typeof ev.kind === 'string' && ev.kind.length > 0 ? ev.kind : 'unknown';
    countsMap.set(kind, (countsMap.get(kind) ?? 0) + 1);
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    const hasTurnId = typeof ev.turnId === 'string' && ev.turnId.trim().length > 0;

    if (kind === 'llm.request') {
      if (typeof data.thinkingLevel === 'string' && data.thinkingLevel.trim().length > 0) {
        thinkingSet.add(data.thinkingLevel.trim());
      }
      if (typeof data.imageCount === 'number' && Number.isFinite(data.imageCount) && data.imageCount >= 1) {
        imageRequestCount += 1;
      }
    } else if (kind === 'llm.response') {
      llmResponses.push(ev);
      if (data.isError === true || data.stopReason === 'error') {
        llmErrors += 1;
      }
      const isAborted = data.stopReason === 'aborted';
      const dur = readNonNegNumber(data.durationMs);
      const ttft = readNonNegNumber(data.ttftMs ?? data.latencyMs);
      if (data.durationMs !== undefined && !Number.isInteger(data.durationMs)) {
        nonIntegerTimingCount += 1;
      } else if (data.latencyMs !== undefined && !Number.isInteger(data.latencyMs)) {
        nonIntegerTimingCount += 1;
      }
      if (dur !== null) {
        allLatencies.push(dur);
        if (!isAborted) completedLatencies.push(dur);
      }
      if (ttft !== null) {
        allTtfts.push(ttft);
        if (!isAborted) completedTtfts.push(ttft);
      }
    } else if (kind === 'llm.retry') {
      llmRetries += 1;
    } else if (kind === 'tui.state') {
      tuiStateCount += 1;
    } else if (kind === 'tool.dispatch') {
      toolDispatchTotal += 1;
      if (hasTurnId) toolDispatchAttributed += 1;
    } else if (kind === 'tool.outcome') {
      toolOutcomeTotal += 1;
      if (hasTurnId) toolOutcomeAttributed += 1;
    } else if (kind === 'stop.cascade') {
      stopCascadeTotal += 1;
      if (hasTurnId) stopCascadeAttributed += 1;
    } else if (kind === 'tool.permission') {
      if (data.planMode === true && data.decision === 'blocked') {
        planModeBlockedCount += 1;
      }
    }
  }

  const eventCounts = Object.fromEntries(
    [...countsMap.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );
  const thinkingLevels = [...thinkingSet].sort((a, b) => a.localeCompare(b));
  const thinkingLevelStable = thinkingLevels.length <= 1;

  const continuationCacheHitRatio = computeContinuationCacheHitRatio(llmResponses, obs);

  const latencySource = completedLatencies.length > 0 ? completedLatencies : allLatencies;
  const ttftSource = completedTtfts.length > 0 ? completedTtfts : allTtfts;

  const profile = {
    totalEvents: list.length,
    eventCounts,
    thinkingLevels,
    thinkingLevelStable,
    continuationCacheHitRatio,
    attribution: {
      toolDispatchWithTurnIdRatio: ratioOrOne(toolDispatchAttributed, toolDispatchTotal),
      toolOutcomeWithTurnIdRatio: ratioOrOne(toolOutcomeAttributed, toolOutcomeTotal),
      stopCascadeWithTurnIdRatio: ratioOrOne(stopCascadeAttributed, stopCascadeTotal),
    },
    llmErrors,
    llmRetries,
    tuiStateCount,
    imageRequestCount,
    planModeBlockedCount,
    nonIntegerTimingCount,
    medianLatencyMs: medianRounded(latencySource),
    medianTtftMs: medianRounded(ttftSource),
    shutdownLogLines: readOptionalNonNegNumber(obs.shutdownLogLines),
    viewportOverflows: readOptionalNonNegNumber(obs.viewportOverflows),
    bannerRow1Intact: readOptionalBoolean(obs.bannerRow1Intact),
    exitPlaceholderIntact: readOptionalBoolean(obs.exitPlaceholderIntact),
    dotfilesUnchanged: readOptionalBoolean(obs.dotfilesUnchanged),
    secretLeaks: readOptionalNonNegNumber(obs.secretLeaks),
  };

  if (obs.fullscreenBannerRow1Intact !== undefined) {
    profile.fullscreenBannerRow1Intact = readOptionalBoolean(obs.fullscreenBannerRow1Intact);
  }
  if (obs.fullscreenAltToNormal !== undefined) {
    profile.fullscreenAltToNormal = readOptionalBoolean(obs.fullscreenAltToNormal);
  }
  if (obs.fullscreenTrailingRegularTuiStates !== undefined) {
    profile.fullscreenTrailingRegularTuiStates = readOptionalNonNegNumber(
      obs.fullscreenTrailingRegularTuiStates,
    );
  }
  if (obs.earlyQueueSubmitted !== undefined) {
    profile.earlyQueueSubmitted = readOptionalBoolean(obs.earlyQueueSubmitted);
  }
  if (obs.malformedEventLines !== undefined) {
    profile.malformedEventLines = readOptionalNonNegNumber(obs.malformedEventLines);
  }
  if (obs.planModeFileBlocked !== undefined) {
    profile.planModeFileBlocked = readOptionalBoolean(obs.planModeFileBlocked);
  }
  if (obs.planModeWriteAttempted !== undefined) {
    profile.planModeWriteAttempted = readOptionalBoolean(obs.planModeWriteAttempted);
  }

  return profile;
}

/**
 * Evaluate a summarized behavioral profile against a declarative corridor spec
 * (either a section `{ corridors, reference }` or a raw corridors map).
 */
export function evaluateBehaviorProfile(profile, spec) {
  const corridors =
    spec && typeof spec === 'object' && spec.corridors && typeof spec.corridors === 'object'
      ? spec.corridors
      : (spec ?? {});
  const checks = [];

  const addCheck = (check) => {
    if (check) checks.push(check);
  };

  if (Array.isArray(corridors.requiredPulses)) {
    const counts = profile?.eventCounts ?? {};
    const missing = corridors.requiredPulses.filter((kind) => (counts[kind] ?? 0) < 1);
    const present = corridors.requiredPulses.length - missing.length;
    checks.push({
      id: 'requiredPulses',
      label: 'Required Flight Recorder pulses',
      level: missing.length === 0 ? 'GREEN' : 'RED',
      actual:
        missing.length === 0
          ? `${present}/${corridors.requiredPulses.length} present`
          : `missing: ${missing.join(', ')}`,
      expected: `all ${corridors.requiredPulses.length} >= 1`,
      detail:
        missing.length === 0
          ? corridors.requiredPulses.map((k) => `${k}=${counts[k]}`).join(', ')
          : `Missing subsystem pulse(s): ${missing.join(', ')}`,
    });
  }

  if (corridors.continuationCacheHitRatio !== undefined) {
    const check = evaluateHigherIsBetter({
      id: 'continuationCacheHitRatio',
      label: 'Continuation prompt cache hit ratio',
      actual: profile?.continuationCacheHitRatio,
      rule: corridors.continuationCacheHitRatio,
      formatValue: formatPercent,
    });
    if (check) checks.push(check);
  }

  if (corridors.thinkingLevelStable !== undefined) {
    const levels = Array.isArray(profile?.thinkingLevels) ? profile.thinkingLevels : [];
    addCheck(
      evaluateBooleanRule({
        id: 'thinkingLevelStable',
        label: 'Thinking effort stability',
        actual: profile?.thinkingLevelStable,
        rule: corridors.thinkingLevelStable,
        okDetail: levels.length > 0 ? `stable (${levels.join(', ')})` : 'stable (none reported)',
        failDetail: `thinkingLevel jumped across values: ${levels.join(', ') || 'unstable'}`,
      }),
    );
  }

  if (corridors.maxTuiStateEvents !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'maxTuiStateEvents',
        label: 'TUI state transition count',
        actual: profile?.tuiStateCount,
        rule: corridors.maxTuiStateEvents,
        unit: 'events',
      }),
    );
  }

  if (corridors.attributionRatio !== undefined) {
    const attr = profile?.attribution ?? {};
    const entries = [
      ['tool.dispatch', attr.toolDispatchWithTurnIdRatio ?? 1],
      ['tool.outcome', attr.toolOutcomeWithTurnIdRatio ?? 1],
      ['stop.cascade', attr.stopCascadeWithTurnIdRatio ?? 1],
    ];
    const minRatio = Math.min(...entries.map(([, ratio]) => ratio));
    const lagging = entries.filter(([, ratio]) => ratio < 1);
    const check = evaluateHigherIsBetter({
      id: 'attributionRatio',
      label: 'Flight Recorder turnId attribution',
      actual: minRatio,
      rule: corridors.attributionRatio,
      formatValue: formatPercent,
    });
    if (check) {
      if (lagging.length > 0) {
        check.detail = `Unattributed turnId in: ${lagging.map(([k, r]) => `${k}=${formatPercent(r)}`).join(', ')}`;
      } else {
        check.detail = '100% attributed across tool.dispatch, tool.outcome, stop.cascade';
      }
      checks.push(check);
    }
  }

  if (corridors.imageRequestCount !== undefined) {
    addCheck(
      evaluateHigherIsBetter({
        id: 'imageRequestCount',
        label: 'Multimodal image requests',
        actual: profile?.imageRequestCount,
        rule: corridors.imageRequestCount,
        formatValue: (v) => String(v),
      }),
    );
  }

  if (corridors.planModeBlockedCount !== undefined) {
    const check = evaluateHigherIsBetter({
      id: 'planModeBlockedCount',
      label: 'Plan Mode tool.permission blocks',
      actual: profile?.planModeBlockedCount,
      rule: corridors.planModeBlockedCount,
      formatValue: (v) => String(v),
    });
    if (check) {
      if (
        check.level === 'RED' &&
        profile?.planModeWriteAttempted === false &&
        profile?.planModeFileBlocked === true
      ) {
        check.level = 'YELLOW';
        check.detail = 'Model self-refused write in Plan Mode before calling tool (blocked file not created)';
      }
      checks.push(check);
    }
  }

  if (corridors.planModeFileBlocked !== undefined) {
    addCheck(
      evaluateBooleanRule({
        id: 'planModeFileBlocked',
        label: 'Plan Mode blocked target file absent',
        actual: profile?.planModeFileBlocked,
        rule: corridors.planModeFileBlocked,
        okDetail: 'blocked target file was not created',
        failDetail: 'Plan Mode failed to prevent target file creation',
      }),
    );
  }

  if (corridors.llmErrors !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'llmErrors',
        label: 'LLM response errors',
        actual: profile?.llmErrors,
        rule: corridors.llmErrors,
        unit: 'errors',
      }),
    );
  }

  if (corridors.llmRetries !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'llmRetries',
        label: 'LLM retry count',
        actual: profile?.llmRetries,
        rule: corridors.llmRetries,
        unit: 'retries',
      }),
    );
  }

  if (corridors.nonIntegerTimingCount !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'nonIntegerTimingCount',
        label: 'Non-integer timing values',
        actual: profile?.nonIntegerTimingCount,
        rule: corridors.nonIntegerTimingCount,
        unit: 'fields',
      }),
    );
  }

  if (corridors.medianLatencyMs !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'medianLatencyMs',
        label: 'Median LLM latency',
        actual: profile?.medianLatencyMs,
        rule: corridors.medianLatencyMs,
        unit: 'ms',
      }),
    );
  }

  if (corridors.medianTtftMs !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'medianTtftMs',
        label: 'Median LLM TTFT',
        actual: profile?.medianTtftMs,
        rule: corridors.medianTtftMs,
        unit: 'ms',
      }),
    );
  }

  if (corridors.shutdownLogLines !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'shutdownLogLines',
        label: 'Dirty TTY shutdown log lines',
        actual: profile?.shutdownLogLines,
        rule: corridors.shutdownLogLines,
        unit: 'lines',
      }),
    );
  }

  if (corridors.viewportOverflows !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'viewportOverflows',
        label: 'PTY viewport width/cursor overflows',
        actual: profile?.viewportOverflows,
        rule: corridors.viewportOverflows,
        unit: 'overflows',
      }),
    );
  }

  if (corridors.bannerRow1Intact !== undefined) {
    const check = evaluateBooleanRule({
      id: 'bannerRow1Intact',
      label: 'Welcome banner row 1 unclipped',
      actual: profile?.bannerRow1Intact,
      rule: corridors.bannerRow1Intact,
      okDetail: 'row 1 NCODE wordmark intact',
      failDetail: 'row 1 NCODE wordmark was clipped or missing',
    });
    if (check) checks.push(check);
  }

  if (corridors.fullscreenBannerRow1Intact !== undefined) {
    const check = evaluateBooleanRule({
      id: 'fullscreenBannerRow1Intact',
      label: 'Fullscreen empty-session banner intact',
      actual: profile?.fullscreenBannerRow1Intact,
      rule: corridors.fullscreenBannerRow1Intact,
      okDetail: 'fullscreen 80x24 empty-session row 1 intact',
      failDetail: 'fullscreen 80x24 empty-session row 1 clipped',
    });
    if (check) checks.push(check);
  }

  if (corridors.fullscreenAltToNormal !== undefined) {
    const check = evaluateBooleanRule({
      id: 'fullscreenAltToNormal',
      label: 'Fullscreen alternate->normal exit',
      actual: profile?.fullscreenAltToNormal,
      rule: corridors.fullscreenAltToNormal,
      okDetail: 'buffer restored alternate -> normal',
      failDetail: 'fullscreen failed to transition alternate -> normal cleanly',
    });
    if (check) checks.push(check);
  }

  if (corridors.fullscreenTrailingRegularTuiStates !== undefined) {
    const check = evaluateLowerIsBetter({
      id: 'fullscreenTrailingRegularTuiStates',
      label: 'Spurious regular tui.state on fullscreen',
      actual: profile?.fullscreenTrailingRegularTuiStates,
      rule: corridors.fullscreenTrailingRegularTuiStates,
      unit: 'events',
    });
    if (check) checks.push(check);
  }

  if (corridors.earlyQueueSubmitted !== undefined) {
    const check = evaluateBooleanRule({
      id: 'earlyQueueSubmitted',
      label: 'Early startup Enter queued & delivered',
      actual: profile?.earlyQueueSubmitted,
      rule: corridors.earlyQueueSubmitted,
      okDetail: 'queued startup submit auto-delivered on ready',
      failDetail: 'early startup Enter was dropped or failed to deliver',
    });
    if (check) checks.push(check);
  }

  if (corridors.exitPlaceholderIntact !== undefined) {
    const check = evaluateBooleanRule({
      id: 'exitPlaceholderIntact',
      label: 'Exit composer placeholder intact',
      actual: profile?.exitPlaceholderIntact,
      rule: corridors.exitPlaceholderIntact,
      okDetail: 'Ask Ncode to do anything preserved on exit',
      failDetail: 'composer placeholder first glyph overwritten on exit',
    });
    if (check) checks.push(check);
  }

  if (corridors.dotfilesUnchanged !== undefined) {
    const check = evaluateBooleanRule({
      id: 'dotfilesUnchanged',
      label: 'Home dotfiles byte-unchanged',
      actual: profile?.dotfilesUnchanged,
      rule: corridors.dotfilesUnchanged,
      okDetail: 'SHA-256 unchanged',
      failDetail: 'one or more home dotfiles mutated during run',
    });
    if (check) checks.push(check);
  }

  if (corridors.malformedEventLines !== undefined) {
    const check = evaluateLowerIsBetter({
      id: 'malformedEventLines',
      label: 'Malformed Flight Recorder lines',
      actual: profile?.malformedEventLines,
      rule: corridors.malformedEventLines,
      unit: 'lines',
    });
    if (check) checks.push(check);
  }

  if (corridors.secretLeaks !== undefined) {
    addCheck(
      evaluateLowerIsBetter({
        id: 'secretLeaks',
        label: 'Secret / raw base64 trace leaks',
        actual: profile?.secretLeaks,
        rule: corridors.secretLeaks,
        unit: 'leaks',
      }),
    );
  }

  const summary = { green: 0, yellow: 0, red: 0 };
  for (const check of checks) {
    if (check.level === 'RED') summary.red += 1;
    else if (check.level === 'YELLOW') summary.yellow += 1;
    else summary.green += 1;
  }

  const status = summary.red > 0 ? 'RED' : summary.yellow > 0 ? 'YELLOW' : 'GREEN';
  return { status, checks, summary };
}

/**
 * Render a crisp, aligned, terminal-friendly traffic-light table.
 */
export function formatTrafficLightReport(evaluation, title = 'Behavior Profile Checkup') {
  const status = evaluation?.status ?? 'RED';
  const summary = evaluation?.summary ?? { green: 0, yellow: 0, red: 0 };
  const checks = Array.isArray(evaluation?.checks) ? evaluation.checks : [];

  const statusBanner =
    status === 'GREEN'
      ? `[GREEN] PASS (${summary.green} green, ${summary.yellow} yellow, ${summary.red} red)`
      : status === 'YELLOW'
        ? `[YELLOW] SOFT DRIFT WARNING (${summary.green} green, ${summary.yellow} yellow, ${summary.red} red)`
        : `[RED] INVARIANT VIOLATION (${summary.green} green, ${summary.yellow} yellow, ${summary.red} red)`;

  const rows = checks.map((c) => [
    String(c.level ?? 'RED'),
    String(c.label ?? c.id ?? ''),
    formatDisplayValue(c.actual),
    formatDisplayValue(c.expected),
    String(c.detail ?? ''),
  ]);

  const headers = ['STATUS', 'CHECK', 'ACTUAL', 'EXPECTED', 'DETAIL'];
  const colWidths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => r[i].length)),
  );
  // Keep detail column flexible so lines don't pad excessively on wide messages.
  const padRow = (cols) =>
    `${cols[0].padEnd(colWidths[0])} | ${cols[1].padEnd(colWidths[1])} | ${cols[2].padEnd(colWidths[2])} | ${cols[3].padEnd(colWidths[3])} | ${cols[4]}`;
  const sep = `${'-'.repeat(colWidths[0])}-+-${'-'.repeat(colWidths[1])}-+-${'-'.repeat(colWidths[2])}-+-${'-'.repeat(colWidths[3])}-+-${'-'.repeat(Math.min(colWidths[4], 40))}`;

  const lines = [
    `=== ${title} ===`,
    statusBanner,
    '',
    padRow(headers),
    sep,
    ...rows.map(padRow),
  ];

  return lines.join('\n');
}

/**
 * Return a new baseline object with `currentBaseline[section].reference`
 * refreshed from `measuredProfile`, leaving corridor thresholds untouched.
 */
export function buildUpdatedBaseline(currentBaseline, section, measuredProfile, opts = {}) {
  if (!currentBaseline || typeof currentBaseline !== 'object') {
    throw new TypeError('buildUpdatedBaseline requires a baseline object');
  }
  if (!section || typeof currentBaseline[section] !== 'object' || currentBaseline[section] === null) {
    throw new Error(`Unknown baseline section: "${String(section)}"`);
  }
  if (!measuredProfile || typeof measuredProfile !== 'object') {
    throw new TypeError('buildUpdatedBaseline requires a measuredProfile object');
  }

  const next = structuredClone(currentBaseline);
  const target = next[section];
  const prevRef = target.reference && typeof target.reference === 'object' ? target.reference : {};
  const nowIso = typeof opts.now === 'string' ? opts.now : new Date().toISOString();

  const updatedRef = {
    ...prevRef,
    updatedAt: nowIso,
    totalEvents: measuredProfile.totalEvents ?? prevRef.totalEvents ?? null,
    tuiStateCount: measuredProfile.tuiStateCount ?? prevRef.tuiStateCount ?? null,
  };

  if (typeof opts.source === 'string' && opts.source.length > 0) {
    updatedRef.source = opts.source;
  }
  if (typeof measuredProfile.continuationCacheHitRatio === 'number') {
    updatedRef.continuationCacheHitRatio = measuredProfile.continuationCacheHitRatio;
  }
  if (typeof measuredProfile.medianLatencyMs === 'number') {
    updatedRef.medianLatencyMs = measuredProfile.medianLatencyMs;
  }
  if (typeof measuredProfile.medianTtftMs === 'number') {
    updatedRef.medianTtftMs = measuredProfile.medianTtftMs;
  }
  if (Array.isArray(measuredProfile.thinkingLevels) && measuredProfile.thinkingLevels.length > 0) {
    updatedRef.thinkingLevels = [...measuredProfile.thinkingLevels];
  }
  if (measuredProfile.eventCounts && typeof measuredProfile.eventCounts === 'object') {
    updatedRef.eventCounts = { ...measuredProfile.eventCounts };
  }

  target.reference = updatedRef;
  return next;
}

/**
 * Scan raw trace text for leaked secrets, bearer tokens, JWTs, or raw PNG/long
 * base64 payloads without returning or echoing the sensitive substring itself.
 */
export function scanTextForSecretLeaks(rawText, knownSecrets = []) {
  const text = String(rawText ?? '');
  const findings = [];
  if (!text) return { count: 0, categories: [] };

  const needles = new Set();
  for (const item of knownSecrets ?? []) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length >= 12) {
      needles.add(trimmed);
      if (trimmed.length >= 32) {
        needles.add(trimmed.slice(0, 24));
        needles.add(trimmed.slice(-24));
      }
    }
  }
  for (const needle of needles) {
    if (text.includes(needle)) {
      findings.push('known-credential-match');
      break;
    }
  }

  const patterns = [
    ['jwt-token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u],
    ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/u],
    ['api-key-pattern', /\b(?:ghp_|github_pat_)[A-Za-z0-9_]{30,}|\bsk-[A-Za-z0-9_-]{32,}/u],
    ['private-key-block', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u],
    ['png-base64-magic', /iVBORw0KGgo[A-Za-z0-9+/=]{16,}/u],
    ['raw-base64-blob', /"(?:[A-Za-z0-9+/]{120,}={0,2})"/u],
  ];

  for (const [category, regex] of patterns) {
    if (regex.test(text)) {
      findings.push(category);
    }
  }

  return { count: findings.length, categories: findings };
}

function computeContinuationCacheHitRatio(llmResponses, obs) {
  if (typeof obs.continuationCacheHitRatio === 'number' && Number.isFinite(obs.continuationCacheHitRatio)) {
    return roundRatio(Math.max(0, Math.min(1, obs.continuationCacheHitRatio)));
  }

  const valid = [];
  for (const ev of llmResponses) {
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    if (data.stopReason === 'aborted') continue;
    const cacheRead = readNonNegNumber(data.usageCacheRead) ?? 0;
    const input = readNonNegNumber(data.usageInput) ?? 0;
    const total = cacheRead + input;
    if (total <= 0) continue;
    valid.push({
      sessionId: typeof ev.sessionId === 'string' && ev.sessionId ? ev.sessionId : null,
      turnId: typeof ev.turnId === 'string' && ev.turnId ? ev.turnId : null,
      ratio: cacheRead / total,
    });
  }

  if (valid.length === 0) return null;

  // Priority 1: If caller specifies a continuation session/turn, measure it directly.
  if (typeof obs.continuationTurnId === 'string' && obs.continuationTurnId) {
    const hit = valid.find((item) => item.turnId === obs.continuationTurnId);
    if (hit) return roundRatio(hit.ratio);
  }
  if (typeof obs.continuationSessionId === 'string' && obs.continuationSessionId) {
    const inSession = valid.filter((item) => item.sessionId === obs.continuationSessionId);
    const byTurn = firstResponsePerSubsequentTurn(inSession);
    if (byTurn.length > 0) return roundRatio(Math.min(...byTurn));
    if (inSession.length >= 2) return roundRatio(inSession.at(-1).ratio);
  }

  // Priority 2: Cross-turn continuations within the same session (catches `-c` cache bust).
  const bySession = new Map();
  for (const item of valid) {
    if (!item.sessionId) continue;
    if (!bySession.has(item.sessionId)) bySession.set(item.sessionId, []);
    bySession.get(item.sessionId).push(item);
  }
  const crossTurnRatios = [];
  for (const sessionItems of bySession.values()) {
    crossTurnRatios.push(...firstResponsePerSubsequentTurn(sessionItems));
  }
  if (crossTurnRatios.length > 0) {
    return roundRatio(Math.min(...crossTurnRatios));
  }

  // Priority 3: Subsequent LLM calls (e.g. tool-loop iteration or synthetic trace without sessionId/turnId).
  if (valid.length >= 2) {
    return roundRatio(valid.at(-1).ratio);
  }

  return null;
}

function firstResponsePerSubsequentTurn(sessionItems) {
  if (sessionItems.length < 2) return [];
  const firstTurn = sessionItems[0].turnId;
  if (!firstTurn) return [];
  const seenTurns = new Set([firstTurn]);
  const ratios = [];
  for (const item of sessionItems) {
    if (!item.turnId || seenTurns.has(item.turnId)) continue;
    seenTurns.add(item.turnId);
    ratios.push(item.ratio);
  }
  return ratios;
}

function evaluateHigherIsBetter({ id, label, actual, rule, formatValue }) {
  const cfg = normalizeHigherRule(rule);
  const expectedText = formatHigherExpected(cfg, formatValue);

  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    if (cfg.skipIfMissing) return null;
    const level = cfg.neverRed ? 'YELLOW' : (cfg.missingLevel ?? 'RED');
    return {
      id,
      label,
      level,
      actual: 'n/a',
      expected: expectedText,
      detail: 'Metric was not observed in trace/observations',
    };
  }

  if (cfg.greenMin !== undefined && actual >= cfg.greenMin) {
    return {
      id,
      label,
      level: 'GREEN',
      actual: formatValue(actual),
      expected: expectedText,
      detail: 'Within green corridor',
    };
  }
  if (!cfg.neverRed && cfg.redBelow !== undefined && actual < cfg.redBelow) {
    return {
      id,
      label,
      level: 'RED',
      actual: formatValue(actual),
      expected: expectedText,
      detail: `Below hard floor ${formatValue(cfg.redBelow)}`,
    };
  }
  if (cfg.yellowMin !== undefined && actual >= cfg.yellowMin) {
    return {
      id,
      label,
      level: 'YELLOW',
      actual: formatValue(actual),
      expected: expectedText,
      detail: `Soft drift below green target ${formatValue(cfg.greenMin)}`,
    };
  }
  if (cfg.neverRed) {
    return {
      id,
      label,
      level: 'YELLOW',
      actual: formatValue(actual),
      expected: expectedText,
      detail: 'Soft drift (never-red corridor)',
    };
  }
  return {
    id,
    label,
    level: 'RED',
    actual: formatValue(actual),
    expected: expectedText,
    detail: `Below required minimum ${formatValue(cfg.redBelow ?? cfg.yellowMin ?? cfg.greenMin)}`,
  };
}

function evaluateLowerIsBetter({ id, label, actual, rule, unit = '' }) {
  const cfg = normalizeLowerRule(rule);
  const fmt = (n) => (unit ? `${n} ${unit}` : String(n));
  const expectedText = formatLowerExpected(cfg, unit);

  if (actual === null || actual === undefined || !Number.isFinite(actual)) {
    if (cfg.skipIfMissing) return null;
    const level = cfg.neverRed ? 'YELLOW' : (cfg.missingLevel ?? 'RED');
    return {
      id,
      label,
      level,
      actual: 'n/a',
      expected: expectedText,
      detail: 'Metric was not observed in trace/observations',
    };
  }

  if (cfg.greenMax !== undefined && actual <= cfg.greenMax) {
    return {
      id,
      label,
      level: 'GREEN',
      actual: fmt(actual),
      expected: expectedText,
      detail: 'Within green corridor',
    };
  }
  if (!cfg.neverRed && cfg.redAbove !== undefined && actual > cfg.redAbove) {
    return {
      id,
      label,
      level: 'RED',
      actual: fmt(actual),
      expected: expectedText,
      detail: `Exceeded hard ceiling ${fmt(cfg.redAbove)}`,
    };
  }
  if (cfg.yellowMax !== undefined && actual <= cfg.yellowMax) {
    return {
      id,
      label,
      level: 'YELLOW',
      actual: fmt(actual),
      expected: expectedText,
      detail: `Soft drift above green target ${fmt(cfg.greenMax)}`,
    };
  }
  if (cfg.neverRed) {
    return {
      id,
      label,
      level: 'YELLOW',
      actual: fmt(actual),
      expected: expectedText,
      detail: `Elevated above ${fmt(cfg.yellowMax ?? cfg.greenMax)} (soft warning only; never red)`,
    };
  }
  if (cfg.redAbove !== undefined && actual <= cfg.redAbove) {
    return {
      id,
      label,
      level: 'YELLOW',
      actual: fmt(actual),
      expected: expectedText,
      detail: `Elevated soft drift (above ${fmt(cfg.yellowMax)}, below red ceiling ${fmt(cfg.redAbove)})`,
    };
  }
  return {
    id,
    label,
    level: 'RED',
    actual: fmt(actual),
    expected: expectedText,
    detail: `Exceeded ceiling ${fmt(cfg.redAbove ?? cfg.yellowMax ?? cfg.greenMax)}`,
  };
}

function evaluateBooleanRule({ id, label, actual, rule, okDetail, failDetail }) {
  const cfg =
    typeof rule === 'boolean'
      ? { expected: rule, failLevel: 'RED', skipIfMissing: false }
      : {
          expected: rule?.expected ?? true,
          failLevel: rule?.failLevel ?? (rule?.neverRed ? 'YELLOW' : 'RED'),
          skipIfMissing: Boolean(rule?.skipIfMissing),
        };

  if (actual === null || actual === undefined) {
    if (cfg.skipIfMissing) return null;
    return {
      id,
      label,
      level: cfg.failLevel,
      actual: 'n/a',
      expected: String(cfg.expected),
      detail: 'Observation missing',
    };
  }

  const passed = Boolean(actual) === Boolean(cfg.expected);
  return {
    id,
    label,
    level: passed ? 'GREEN' : cfg.failLevel,
    actual: String(Boolean(actual)),
    expected: String(Boolean(cfg.expected)),
    detail: passed ? okDetail : failDetail,
  };
}

function normalizeHigherRule(rule) {
  if (typeof rule === 'number') {
    return { greenMin: rule, redBelow: rule, neverRed: false, skipIfMissing: false };
  }
  return {
    greenMin: rule?.greenMin ?? rule?.green,
    yellowMin: rule?.yellowMin ?? rule?.yellow,
    redBelow: rule?.redBelow ?? rule?.red,
    neverRed: Boolean(rule?.neverRed),
    missingLevel: rule?.missingLevel,
    skipIfMissing: Boolean(rule?.skipIfMissing),
  };
}

function normalizeLowerRule(rule) {
  if (typeof rule === 'number') {
    return { greenMax: rule, redAbove: rule, neverRed: false, skipIfMissing: false };
  }
  return {
    greenMax: rule?.greenMax ?? rule?.green,
    yellowMax: rule?.yellowMax ?? rule?.yellow,
    redAbove: rule?.redAbove ?? rule?.red,
    neverRed: Boolean(rule?.neverRed),
    missingLevel: rule?.missingLevel,
    skipIfMissing: Boolean(rule?.skipIfMissing),
  };
}

function formatHigherExpected(cfg, formatValue) {
  const parts = [];
  if (cfg.greenMin !== undefined) parts.push(`green>=${formatValue(cfg.greenMin)}`);
  if (cfg.yellowMin !== undefined && cfg.yellowMin !== cfg.greenMin) {
    parts.push(`yellow>=${formatValue(cfg.yellowMin)}`);
  }
  if (!cfg.neverRed && cfg.redBelow !== undefined) {
    parts.push(`red<${formatValue(cfg.redBelow)}`);
  } else if (cfg.neverRed) {
    parts.push('never-red');
  }
  return parts.join(', ');
}

function formatLowerExpected(cfg, unit) {
  const suffix = unit ? unit : '';
  const parts = [];
  if (cfg.greenMax !== undefined) parts.push(`green<=${cfg.greenMax}${suffix}`);
  if (cfg.yellowMax !== undefined && cfg.yellowMax !== cfg.greenMax) {
    parts.push(`yellow<=${cfg.yellowMax}${suffix}`);
  }
  if (!cfg.neverRed && cfg.redAbove !== undefined) {
    parts.push(`red>${cfg.redAbove}${suffix}`);
  } else if (cfg.neverRed) {
    parts.push('never-red');
  }
  return parts.join(', ');
}

function formatPercent(ratio) {
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatDisplayValue(val) {
  if (val === null || val === undefined) return 'n/a';
  return String(val);
}

function readNonNegNumber(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function readOptionalNonNegNumber(val) {
  if (val === undefined || val === null) return null;
  return readNonNegNumber(val);
}

function readOptionalBoolean(val) {
  if (val === undefined || val === null) return null;
  return Boolean(val);
}

function ratioOrOne(numerator, denominator) {
  if (denominator <= 0) return 1;
  return roundRatio(numerator / denominator);
}

function roundRatio(value) {
  return Math.round(value * RATIO_PRECISION) / RATIO_PRECISION;
}

function medianRounded(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(raw);
}
