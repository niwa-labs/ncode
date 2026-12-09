import { withNcodeUserAgent } from '@mavis/shared/product-build-identity';
import type {
  LocalWebFetchAdapter,
  LocalWebFetchRetrievalOutcome,
  LocalWebFetchToolInput,
} from '@mavis/agent-tools/desktop';
import {
  WebFetchNetworkGuard,
  isPrivateClassification,
  type WebFetchNetworkClassification,
} from './network-guard.js';

const WEB_FETCH_USER_AGENT = withNcodeUserAgent('MiniMaxAgent');
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const GUARD_LOOKUP_TIMEOUT_MS = 2_000;
const TEXT_CONTENT_TYPE_PATTERNS = [
  /^text\//iu,
  /^application\/(?:json|xml|javascript|x-javascript|x-www-form-urlencoded)\b/iu,
  /\+json\b/iu,
  /\+xml\b/iu,
];

export class WebFetchRedirectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebFetchRedirectError';
  }
}

export interface LocalWebFetchClientOptions {
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  guard?: WebFetchNetworkGuard;
  isLearnedIntranetHost?: (hostname: string) => boolean;
}

export class LocalWebFetchClient implements LocalWebFetchAdapter {
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly guard: WebFetchNetworkGuard;

  constructor(options: LocalWebFetchClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.guard =
      options.guard ??
      new WebFetchNetworkGuard({
        lookupTimeoutMs: GUARD_LOOKUP_TIMEOUT_MS,
        dnsCacheTtlMs: 0,
        isLearnedIntranetHost: options.isLearnedIntranetHost,
      });
  }

  async fetch(
    ctxOrInput: import('@mavis/agent-tools/desktop').LocalWebFetchCallContext | LocalWebFetchToolInput,
    inputOrSignal?: LocalWebFetchToolInput | AbortSignal,
    maybeSignal?: AbortSignal,
  ): Promise<{
    content?: string;
    status?: number;
    statusText?: string;
    finalUrl?: string;
    contentType?: string;
    retryAfter?: string;
    bytes?: number;
    truncated?: boolean;
    retrievalOutcome?: LocalWebFetchRetrievalOutcome;
    base_resp?: { status_code?: number; status_msg?: string };
  }> {
    const input = (ctxOrInput && typeof ctxOrInput === 'object' && 'url' in ctxOrInput
      ? ctxOrInput
      : inputOrSignal) as LocalWebFetchToolInput;
    const signal = (ctxOrInput && typeof ctxOrInput === 'object' && 'url' in ctxOrInput
      ? inputOrSignal
      : maybeSignal) as AbortSignal | undefined;
    const url = normalizeHttpUrl(input.url);
    if (!url) {
      return failure(
        `web_fetch only supports absolute http:// or https:// URLs.`,
        undefined,
        undefined,
        'invalid_request',
      );
    }
    const method = input.method ?? 'GET';
    const scoped = createScopedAbortSignal(signal, this.timeoutMs);
    try {
      const { response: res, url: finalUrl, method: finalMethod } = await this.followRedirects(
        url,
        method,
        scoped.signal,
      );
      const contentType = res.headers.get('content-type') ?? undefined;
      const retryAfter = res.headers.get('retry-after') ?? undefined;
      const effectiveMethod: 'GET' | 'HEAD' = finalMethod === 'HEAD' ? 'HEAD' : 'GET';
      if (effectiveMethod === 'HEAD') {
        const outcome = classifyRetrievalOutcome(res.status, contentType, '', 'HEAD');
        return {
          content: `HTTP ${res.status} ${res.statusText}`,
          status: res.status,
          statusText: res.statusText,
          finalUrl: res.url || finalUrl.href,
          ...(contentType ? { contentType } : {}),
          ...(retryAfter ? { retryAfter } : {}),
          bytes: 0,
          truncated: false,
          retrievalOutcome: outcome,
          base_resp: { status_code: 0 },
        };
      }
      if (!isTextLikeContentType(contentType)) {
        return failure(
          `web_fetch received non-text content${contentType ? ` (${contentType})` : ''}.`,
          res,
          contentType,
          'non_text',
          retryAfter,
          finalUrl.href,
        );
      }
      const body = await readLimitedResponseText(res, this.maxBytes);
      const outcome = classifyRetrievalOutcome(res.status, contentType, body.text, 'GET');
      if (!res.ok) {
        return {
          content: body.text,
          status: res.status,
          statusText: res.statusText,
          finalUrl: res.url || finalUrl.href,
          ...(contentType ? { contentType } : {}),
          ...(retryAfter ? { retryAfter } : {}),
          bytes: body.bytes,
          truncated: body.truncated,
          retrievalOutcome: outcome,
          base_resp: { status_code: 0 },
        };
      }
      return {
        content: body.text,
        status: res.status,
        statusText: res.statusText,
        finalUrl: res.url || finalUrl.href,
        ...(contentType ? { contentType } : {}),
        ...(retryAfter ? { retryAfter } : {}),
        bytes: body.bytes,
        truncated: body.truncated,
        retrievalOutcome: outcome,
        base_resp: { status_code: 0 },
      };
    } catch (error) {
      if (error instanceof WebFetchRedirectError) {
        return failure(error.message, undefined, undefined, 'invalid_request');
      }
      if (signal?.aborted) throw error;
      const timedOut = scoped.signal.aborted;
      return failure(
        timedOut ? 'web_fetch request timed out.' : 'web_fetch network request failed.',
        undefined,
        undefined,
        'network_error',
      );
    } finally {
      scoped.dispose();
    }
  }

  private async followRedirects(
    initialUrl: URL,
    initialMethod: string,
    signal: AbortSignal,
  ): Promise<{ response: Response; url: URL; method: string }> {
    let currentUrl = initialUrl;
    let currentMethod = initialMethod;
    let initialIsPrivate: boolean | undefined;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await this.fetchImpl(currentUrl.href, {
        method: currentMethod,
        headers: { 'User-Agent': WEB_FETCH_USER_AGENT },
        redirect: 'manual',
        signal,
      });

      const location = REDIRECT_STATUSES.has(res.status)
        ? res.headers.get('location')?.trim()
        : undefined;
      if (!location) {
        return { response: res, url: currentUrl, method: currentMethod };
      }

      try {
        await res.body?.cancel();
      } catch {
        // Ignore body cancellation errors on redirect responses.
      }

      if (hop >= MAX_REDIRECTS) {
        throw new WebFetchRedirectError(`web_fetch stopped after ${MAX_REDIRECTS} redirects.`);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new WebFetchRedirectError(
          'web_fetch received a redirect to an unparseable location.',
        );
      }

      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new WebFetchRedirectError(
          `web_fetch blocked a redirect to a non-HTTP location (${nextUrl.protocol}).`,
        );
      }

      if (initialIsPrivate === undefined) {
        initialIsPrivate = isPrivateClassification(
          await classifyWithoutCredentials(this.guard, initialUrl),
        );
      }

      if (!initialIsPrivate && isPrivateClassification(await this.guard.classify(nextUrl.href))) {
        throw new WebFetchRedirectError(
          `web_fetch blocked a redirect from a public URL to an address on this device or its private network (${nextUrl.host}).`,
        );
      }

      currentUrl = nextUrl;
      if (res.status === 303 && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
      }
    }

    throw new WebFetchRedirectError(`web_fetch stopped after ${MAX_REDIRECTS} redirects.`);
  }
}

async function classifyWithoutCredentials(
  guard: WebFetchNetworkGuard,
  url: URL,
): Promise<WebFetchNetworkClassification> {
  if (!url.username && !url.password) {
    return guard.classify(url.href);
  }
  const stripped = new URL(url.href);
  stripped.username = '';
  stripped.password = '';
  return guard.classify(stripped.href);
}

function classifyRetrievalOutcome(
  status: number,
  contentType: string | undefined,
  content: string,
  method: 'GET' | 'HEAD',
): LocalWebFetchRetrievalOutcome {
  if (status === 404 || status === 410) return 'not_found';
  if (method !== 'GET' || status === 429) {
    return status >= 200 && status < 300 ? 'usable_content' : 'http_error';
  }

  const isHtml = isHtmlContentType(contentType);
  if (isHtml && looksLikeAccessChallenge(status, content)) return 'access_challenge';
  if (isHtml && looksLikeLoginPage(status, content)) return 'auth_required';
  if (status < 200 || status >= 300) return 'http_error';
  if (isHtml && looksLikeDynamicHtmlShell(content)) {
    return 'dynamic_page';
  }
  return 'usable_content';
}

function isHtmlContentType(contentType: string | undefined): boolean {
  return /^(?:text\/html|application\/xhtml\+xml)\b/iu.test(contentType ?? '');
}

function looksLikeLoginPage(status: number, content: string): boolean {
  const forms = content.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/giu);
  for (const formMatch of forms) {
    const attributes = formMatch[1] ?? '';
    const body = formMatch[2] ?? '';
    const form = `${attributes} ${body}`;
    const hasPasswordInput =
      /<input\b[^>]*(?:\btype\s*=\s*["']?password\b|\bautocomplete\s*=\s*["']?current-password\b)/iu.test(
        body,
      );

    const hasIdentityInput =
      /<input\b[^>]*(?:\btype\s*=\s*["']?email\b|\bautocomplete\s*=\s*["']?(?:email|username)\b|\bname\s*=\s*["']?(?:email|username|user_name|login)\b)/iu.test(
        body,
      );
    const hasLoginPurpose =
      /(?:\baction|\bid|\bclass|\bname)\s*=\s*["'][^"']*(?:log[ -]?in|sign[ -]?in|auth|oauth|session)[^"']*["']/iu.test(
        attributes,
      ) || /\b(?:log[ -]?in|sign[ -]?in|continue with)\b/iu.test(visibleText(form));
    const isLoginForm =
      (hasPasswordInput && (hasLoginPurpose || status === 401)) ||
      (hasIdentityInput && hasLoginPurpose);
    if (isLoginForm && !hasSubstantiveContentOutsideBarrier(content, formMatch[0] ?? '')) {
      return true;
    }
  }

  if (status !== 401) return false;
  const text = visibleText(content);
  return (
    /\b(?:authentication|sign[ -]?in|log[ -]?in)\s+(?:is\s+)?required\b|\bplease\s+(?:sign|log)\s+in\s+to\s+continue\b|(?:请|需要|必须)登录|登录后(?:查看|继续)/iu.test(
      text,
    ) && !hasSubstantiveReadableContent(content)
  );
}

function looksLikeAccessChallenge(status: number, content: string): boolean {
  const hasProviderChallengeMarker =
    /(?:\bcf-(?:challenge|chl|turnstile)|\/cdn-cgi\/challenge-platform\/|\bg-recaptcha\b|\bh-captcha\b|\bpx-captcha\b|\barkose(?:labs)?\b|\bdatadome\b|\bperimeterx\b|_Incapsula_Resource)/iu.test(
      content,
    );
  const challengeForm =
    /<form\b[^>]*(?:\baction|\bid|\bclass)\s*=\s*["'][^"']*(?:captcha|challenge|verify)[^"']*["'][^>]*>[\s\S]*?<\/form>/iu.exec(
      content,
    );
  const hasChallengeLanguage =
    /\b(?:verify(?:ing)? you are human|checking your browser|security check|complete the challenge|enable javascript and cookies to continue)\b/iu.test(
      visibleText(content),
    );

  const isChallengeCandidate =
    (hasProviderChallengeMarker && (status === 403 || hasChallengeLanguage)) ||
    (challengeForm !== null && hasChallengeLanguage);
  return (
    isChallengeCandidate && !hasSubstantiveContentOutsideBarrier(content, challengeForm?.[0] ?? '')
  );
}

function hasSubstantiveContentOutsideBarrier(content: string, barrier: string): boolean {
  const outside = barrier ? content.replace(barrier, ' ') : content;
  return hasSubstantiveReadableContent(outside);
}

function hasSubstantiveReadableContent(content: string): boolean {
  const semanticRegions = content.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/giu);
  for (const region of semanticRegions) {
    if (visibleText(region[2] ?? '').length >= 40) return true;
  }
  return visibleText(content).length >= 80;
}

function looksLikeDynamicHtmlShell(content: string): boolean {
  if (!hasExecutableApplicationScript(content)) return false;

  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/iu.exec(content)?.[1] ?? content;
  const bodyText = visibleText(body);
  const hasOnlyShellText =
    bodyText.length === 0 ||
    /^(?:loading(?:\.{0,3})?|please wait(?:\.{0,3})?|加载中(?:\.{0,3}|…)?|请稍候(?:\.{0,3}|…)?)$/iu.test(
      bodyText,
    );
  if (!hasOnlyShellText) return false;

  const applicationRoots = content.matchAll(
    /<(div|main)\b([^>]*\bid\s*=\s*["'](?:root|app|app-root|__next|__nuxt)["'][^>]*)>([\s\S]*?)<\/\1>/giu,
  );
  for (const rootMatch of applicationRoots) {
    if (isEffectivelyEmptyHtml(rootMatch[3] ?? '')) return true;
  }

  return isEffectivelyEmptyHtml(stripHtmlTagBlocks(body, ['script', 'style', 'noscript'], ''));
}

function hasExecutableApplicationScript(content: string): boolean {
  for (const { attributes, body } of scanHtmlTagBlocks(content, 'script')) {
    const type = /\btype\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1]?.toLowerCase();
    if (type && !['text/javascript', 'application/javascript', 'module'].includes(type)) {
      continue;
    }

    const src = /\bsrc\s*=\s*["']([^"']+)["']/iu.exec(attributes)?.[1];
    if (src) {
      if (
        !/(?:analytics|google-analytics|googletagmanager|gtag|segment|plausible|matomo|hotjar|clarity|mixpanel|amplitude|newrelic|sentry|pixel)/iu.test(
          src,
        )
      ) {
        return true;
      }
      continue;
    }

    if (
      /(?:\bcreateRoot\s*\(|\bhydrateRoot\s*\(|ReactDOM\.render\s*\(|\bcreateApp\s*\(|\bnew\s+Vue\s*\(|document\.(?:getElementById|querySelector)\s*\()/u.test(
        body,
      )
    ) {
      return true;
    }
  }
  return false;
}

function isHtmlTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch <= ' ';
}

function findHtmlCloseTag(
  lower: string,
  tagName: string,
  fromIndex: number,
): { start: number; end: number } | undefined {
  const needle = `</${tagName}`;
  let searchFrom = fromIndex;
  while (searchFrom < lower.length) {
    const idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) return undefined;
    const afterName = idx + needle.length;
    const boundary = lower[afterName];
    if (boundary === '>' || (boundary !== undefined && boundary <= ' ')) {
      const closeGt = boundary === '>' ? afterName : lower.indexOf('>', afterName);
      if (closeGt === -1) return { start: idx, end: lower.length };
      return { start: idx, end: closeGt + 1 };
    }
    searchFrom = afterName;
  }
  return undefined;
}

function scanHtmlTagBlocks(
  content: string,
  tagName: string,
): Array<{ attributes: string; body: string }> {
  const lower = content.toLowerCase();
  const openNeedle = `<${tagName}`;
  const blocks: Array<{ attributes: string; body: string }> = [];
  let pos = 0;
  while (pos < lower.length) {
    const openIdx = lower.indexOf(openNeedle, pos);
    if (openIdx === -1) break;
    const attrStart = openIdx + openNeedle.length;
    if (!isHtmlTagBoundary(lower[attrStart])) {
      pos = attrStart;
      continue;
    }
    const openGt = lower.indexOf('>', attrStart);
    if (openGt === -1) break;
    const close = findHtmlCloseTag(lower, tagName, openGt + 1);
    if (!close) break;
    blocks.push({
      attributes: content.slice(attrStart, openGt),
      body: content.slice(openGt + 1, close.start),
    });
    pos = close.end;
  }
  return blocks;
}

function stripSingleHtmlTagBlock(content: string, tagName: string, replacement: string): string {
  const lower = content.toLowerCase();
  const openNeedle = `<${tagName}`;
  let out = '';
  let pos = 0;
  while (pos < lower.length) {
    const openIdx = lower.indexOf(openNeedle, pos);
    if (openIdx === -1) break;
    const attrStart = openIdx + openNeedle.length;
    if (!isHtmlTagBoundary(lower[attrStart])) {
      out += content.slice(pos, attrStart);
      pos = attrStart;
      continue;
    }
    const openGt = lower.indexOf('>', attrStart);
    if (openGt === -1) break;
    const close = findHtmlCloseTag(lower, tagName, openGt + 1);
    if (!close) break;
    out += content.slice(pos, openIdx) + replacement;
    pos = close.end;
  }
  return pos === 0 ? content : out + content.slice(pos);
}

function stripHtmlTagBlocks(
  content: string,
  tagNames: readonly string[],
  replacement: string,
): string {
  let result = content;
  for (const tagName of tagNames) {
    result = stripSingleHtmlTagBlock(result, tagName, replacement);
  }
  return result;
}

function stripHtmlCommentsAndMarkup(content: string, replacement: string): string {
  let out = '';
  let pos = 0;
  while (pos < content.length) {
    const lt = content.indexOf('<', pos);
    if (lt === -1) {
      out += content.slice(pos);
      break;
    }
    out += content.slice(pos, lt);
    if (content.startsWith('<!--', lt)) {
      const endComment = content.indexOf('-->', lt + 4);
      if (endComment !== -1) {
        out += replacement;
        pos = endComment + 3;
        continue;
      }
    }
    const gt = content.indexOf('>', lt + 1);
    if (gt > lt + 1) {
      out += replacement;
      pos = gt + 1;
      continue;
    }
    out += '<';
    pos = lt + 1;
  }
  return out;
}

function isEffectivelyEmptyHtml(content: string): boolean {
  return (
    stripHtmlCommentsAndMarkup(content, '')
      .replace(/&nbsp;|&#160;|&#x0*a0;/giu, '')
      .replace(/\s+/gu, '') === ''
  );
}

function visibleText(content: string): string {
  const withoutBlocks = stripHtmlTagBlocks(content, ['script', 'style', 'noscript'], ' ');
  return stripHtmlCommentsAndMarkup(withoutBlocks, ' ').replace(/\s+/gu, ' ').trim();
}

function createScopedAbortSignal(
  upstream: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (upstream?.aborted) abort();
  upstream?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      upstream?.removeEventListener('abort', abort);
    },
  };
}

function normalizeHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function isTextLikeContentType(contentType: string | undefined): boolean {
  if (!contentType) return true;
  return TEXT_CONTENT_TYPE_PATTERNS.some((pattern) => pattern.test(contentType));
}

async function readLimitedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!res.body) return { text: '', bytes: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      const next = value.byteLength > remaining ? value.slice(0, remaining) : value;
      chunks.push(next);
      bytes += next.byteLength;
      if (value.byteLength > remaining) {
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder().decode(concatChunks(chunks, bytes));
  return { text, bytes, truncated };
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function failure(
  message: string,
  res?: Response,
  contentType?: string,
  retrievalOutcome: LocalWebFetchRetrievalOutcome = 'network_error',
  retryAfter?: string,
  fallbackFinalUrl?: string,
): {
  content?: string;
  status?: number;
  statusText?: string;
  finalUrl?: string;
  contentType?: string;
  retryAfter?: string;
  retrievalOutcome: LocalWebFetchRetrievalOutcome;
  base_resp: { status_code: number; status_msg: string };
} {
  return {
    content: message,
    ...(res
      ? {
          status: res.status,
          statusText: res.statusText,
          finalUrl: res.url || fallbackFinalUrl,
        }
      : {}),
    ...(contentType ? { contentType } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    retrievalOutcome,
    base_resp: { status_code: res?.status || 1, status_msg: message },
  };
}
