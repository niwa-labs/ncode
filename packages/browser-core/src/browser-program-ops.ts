import {
  asNumber,
  asString,
  delay,
  evaluate,
  inputCoordinate,
  isRecord,
  resolveBrowserSnapshotElement,
  type BrowserSessionState,
} from './browser-state.js';
import {
  BrowserProgramOpError,
  runProgramEvaluate,
  type PageScriptEffects,
} from './page-script-gate.js';
import { unverifiedWriteRetryError, type WriteLedger } from './write-ledger.js';

export interface BrowserProgramOpReply {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly url?: string;
  readonly durationMs?: number;
  readonly pageScript?: PageScriptEffects & {
    readonly source: string;
    readonly sourceTruncated?: true;
    readonly calls?: number;
  };
  readonly screenshot?: {
    readonly data: string;
    readonly format: 'png' | 'jpeg';
    readonly width?: number;
    readonly height?: number;
  };
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
    readonly recovery?: string;
    readonly details?: Record<string, unknown>;
    readonly writeOutcomeUnknown?: boolean;
  };
}

export interface BrowserProgramSessionBridge {
  readonly state: BrowserSessionState;
  readonly writes: WriteLedger;
  readonly jsDialog: {
    readonly dialogId: string;
    readonly type: string;
    readonly message: string;
    readonly url: string;
    readonly defaultPrompt?: string;
  } | null;
  executeAction(action: string, input: Record<string, unknown>): Promise<unknown>;
  readPageUrl(): Promise<string>;
  readPageTitle(): Promise<string>;
  recordPageScriptWrite(url: string, action?: string): void;
  invalidate(): void;
  invalidateObservation(): void;
}

const DEFAULT_ACTION_WAIT_MS = 5_000;
const DEFAULT_NAV_WAIT_MS = 30_000;
const POLL_INTERVAL_MS = 100;
const MAX_HTML_CHARS = 20_000;
const MAX_READ_ALL_ROWS = 1_000;
const RETRYABLE_CODES: Readonly<Record<string, true>> = {
  LOCATOR_NOT_FOUND: true,
  NOT_ACTIONABLE: true,
  TIMEOUT: true,
  PAGE_LOADING: true,
  STALE_ELEMENT_REF: true,
};

/**
 * Page-side locator evaluator supporting CSS, role, text, label, placeholder,
 * nth, filter (hasText/hasNotText/visible), and `or` chains across shadow DOM
 * and same-origin iframes.
 */
export const PROGRAM_LOCATOR_HELPER_JS = `function (req) {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const matchText = (haystack, spec, exact) => {
    const h = norm(haystack);
    if (spec && typeof spec === 'object' && typeof spec.regex === 'string') {
      try { return new RegExp(spec.regex, spec.flags || '').test(h); } catch { return false; }
    }
    const needle = norm(spec);
    if (exact) return h === needle;
    return h.toLowerCase().includes(needle.toLowerCase());
  };
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.hasAttribute('hidden')) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const implicitRole = (el) => {
    const explicit = el.getAttribute && el.getAttribute('role');
    if (explicit) return explicit.trim().toLowerCase();
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'option') return 'option';
    if (tag === 'img') return 'img';
    if (tag === 'table') return 'table';
    if (tag === 'tr') return 'row';
    if (tag === 'td') return 'cell';
    if (tag === 'th') return 'columnheader';
    if (tag === 'ul' || tag === 'ol') return 'list';
    if (tag === 'li') return 'listitem';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (tag === 'dialog') return 'dialog';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }
    return '';
  };
  const accessibleName = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) return norm(ariaLabel);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const doc = el.ownerDocument || document;
      const parts = labelledBy.split(/\\s+/).map((id) => doc.getElementById(id)?.textContent || '').filter(Boolean);
      if (parts.length) return norm(parts.join(' '));
    }
    if (el.id) {
      const doc = el.ownerDocument || document;
      const lbl = doc.querySelector('label[for=' + JSON.stringify(el.id) + ']');
      if (lbl) return norm(lbl.textContent);
    }
    const closestLabel = el.closest && el.closest('label');
    if (closestLabel && closestLabel !== el) return norm(closestLabel.textContent);
    const tag = (el.tagName || '').toLowerCase();
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return norm(el.value || el.getAttribute('value'));
    }
    if (tag === 'img') return norm(el.getAttribute('alt'));
    return norm(el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('placeholder'));
  };
  const walkRoots = (root, out) => {
    out.push(root);
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) walkRoots(el.shadowRoot, out);
      if (el.tagName === 'IFRAME') {
        try { if (el.contentDocument) walkRoots(el.contentDocument, out); } catch {}
      }
    }
  };
  const allElements = (root) => {
    const roots = [];
    walkRoots(root, roots);
    const out = [];
    const seen = new Set();
    for (const r of roots) {
      const nodes = r.querySelectorAll ? r.querySelectorAll('*') : [];
      for (const n of nodes) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
    }
    return out;
  };
  const queryCss = (root, selector) => {
    const roots = [];
    walkRoots(root, roots);
    const out = [];
    const seen = new Set();
    for (const r of roots) {
      try {
        const nodes = r.querySelectorAll ? r.querySelectorAll(selector) : [];
        for (const n of nodes) { if (!seen.has(n)) { seen.add(n); out.push(n); } }
      } catch {}
    }
    return out;
  };
  const evalSteps = (startList, steps) => {
    let list = startList;
    for (const step of steps) {
      if (step.by === 'css') {
        const next = [];
        const seen = new Set();
        for (const r of list) {
          for (const el of queryCss(r, step.selector)) {
            if (!seen.has(el)) { seen.add(el); next.push(el); }
          }
        }
        list = next;
      } else if (step.by === 'role') {
        const wantRole = String(step.role || '').toLowerCase();
        const next = [];
        const seen = new Set();
        for (const r of list) {
          for (const el of allElements(r)) {
            if (seen.has(el)) continue;
            if (implicitRole(el) !== wantRole) continue;
            if (step.name !== undefined && !matchText(accessibleName(el), step.name, step.exact === true)) continue;
            seen.add(el);
            next.push(el);
          }
        }
        list = next;
      } else if (step.by === 'text') {
        const next = [];
        const seen = new Set();
        for (const r of list) {
          for (const el of allElements(r)) {
            if (seen.has(el)) continue;
            const txt = el.innerText !== undefined ? el.innerText : el.textContent;
            if (!matchText(txt, step.value, step.exact === true)) continue;
            const childMatches = Array.from(el.children || []).some((ch) => matchText(ch.innerText !== undefined ? ch.innerText : ch.textContent, step.value, step.exact === true));
            if (childMatches) continue;
            seen.add(el);
            next.push(el);
          }
        }
        list = next;
      } else if (step.by === 'label') {
        const next = [];
        const seen = new Set();
        for (const r of list) {
          for (const el of allElements(r)) {
            if (seen.has(el)) continue;
            const tag = (el.tagName || '').toLowerCase();
            if (tag !== 'input' && tag !== 'textarea' && tag !== 'select' && !el.isContentEditable) continue;
            if (!matchText(accessibleName(el), step.value, step.exact === true)) continue;
            seen.add(el);
            next.push(el);
          }
        }
        list = next;
      } else if (step.by === 'placeholder') {
        const next = [];
        const seen = new Set();
        for (const r of list) {
          for (const el of allElements(r)) {
            if (seen.has(el)) continue;
            const ph = el.getAttribute && el.getAttribute('placeholder');
            if (!ph || !matchText(ph, step.value, step.exact === true)) continue;
            seen.add(el);
            next.push(el);
          }
        }
        list = next;
      } else if (step.by === 'nth') {
        const idx = step.index < 0 ? list.length + step.index : step.index;
        list = idx >= 0 && idx < list.length ? [list[idx]] : [];
      } else if (step.by === 'filter') {
        list = list.filter((el) => {
          if (typeof step.visible === 'boolean' && isVisible(el) !== step.visible) return false;
          const txt = el.innerText !== undefined ? el.innerText : el.textContent;
          if (step.hasText !== undefined && !matchText(txt, step.hasText, false)) return false;
          if (step.hasNotText !== undefined && matchText(txt, step.hasNotText, false)) return false;
          return true;
        });
      } else if (step.by === 'or' && Array.isArray(step.chains)) {
        const seen = new Set();
        const combined = [];
        for (const branch of step.chains) {
          for (const el of evalSteps(list, branch)) {
            if (!seen.has(el)) { seen.add(el); combined.push(el); }
          }
        }
        list = combined;
      }
    }
    return list;
  };
  const root = this && this.querySelectorAll ? this : document;
  const list = evalSteps([root], Array.isArray(req.chain) ? req.chain : []);
  if (req.kind === 'elements') return list;
  if (req.kind === 'count') return list.length;
  if (list.length === 0) return { error: 'not_found' };
  if (list.length > 1) {
    return {
      error: 'ambiguous',
      count: list.length,
      candidates: list.slice(0, 6).map((el) => ({
        tag: (el.tagName || '').toLowerCase(),
        role: implicitRole(el),
        name: accessibleName(el).slice(0, 80),
        text: norm(el.textContent).slice(0, 80),
        visible: isVisible(el),
      })),
    };
  }
  return { element: list[0] };
}`;

function toOpErrorReply(error: unknown): BrowserProgramOpReply {
  if (error instanceof BrowserProgramOpError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        ...(error.recovery ? { recovery: error.recovery } : {}),
        ...(error.details ? { details: error.details } : {}),
      },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const codeFromPrefix = /^([A-Z][A-Z0-9_]+):/u.exec(message)?.[1];
  const codeFromProp =
    isRecord(error) && typeof error.code === 'string' && error.code ? error.code : undefined;
  const code = codeFromPrefix ?? codeFromProp ?? 'BROWSER_OP_FAILED';
  const nextIndex = message.indexOf(' Next: ');
  const cleanMessage = nextIndex >= 0 ? message.slice(0, nextIndex) : message;
  const recovery = nextIndex >= 0 ? message.slice(nextIndex + ' Next: '.length) : undefined;
  return {
    ok: false,
    error: {
      code,
      message: cleanMessage,
      retryable: RETRYABLE_CODES[code] === true,
      ...(recovery ? { recovery } : {}),
    },
  };
}

function getTargetChain(op: Record<string, unknown>): readonly Record<string, unknown>[] {
  const target = isRecord(op.target) ? op.target : undefined;
  const chain = Array.isArray(target?.chain)
    ? target.chain.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];
  return chain;
}

function extractRefOrSelector(
  chain: readonly Record<string, unknown>[],
): { readonly ref?: string; readonly selector?: string } | undefined {
  if (chain.length === 1) {
    const first = chain[0]!;
    if (first.by === 'ref' && typeof first.ref === 'string') return { ref: first.ref };
    if (first.by === 'css' && typeof first.selector === 'string') return { selector: first.selector };
  }
  return undefined;
}

async function resolveUniqueElementViaLocator(
  state: BrowserSessionState,
  chain: readonly Record<string, unknown>[],
  timeoutMs: number,
  action: string,
): Promise<{
  readonly objectId: string;
  readonly sessionId?: string;
  readonly rect: { x: number; y: number; width: number; height: number };
  readonly tag: string;
  readonly visible: boolean;
  readonly disabled: boolean;
}> {
  const deadline = Date.now() + timeoutMs;
  const first = chain[0];
  if (first?.by === 'ref' && typeof first.ref === 'string' && chain.length === 1) {
    const resolved = resolveBrowserSnapshotElement(state, first.ref);
    if (!resolved) {
      throw new BrowserProgramOpError(
        'STALE_ELEMENT_REF',
        `Ref ${first.ref} is no longer valid.`,
        {
          retryable: true,
          recovery: 'Call page.observe() to refresh refs, or use a role/text/CSS locator.',
        },
      );
    }
    const node = (await state.transport.send(
      'DOM.resolveNode',
      { backendNodeId: resolved.element.backendNodeId },
      resolved.element.commandSessionId,
      { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
    )) as { object?: { objectId?: string } };
    if (!node.object?.objectId) {
      throw new BrowserProgramOpError('STALE_ELEMENT_REF', 'The element of this ref was removed.', {
        retryable: true,
        recovery: 'Call page.observe() again and use the new ref.',
      });
    }
    const meta = (await state.transport.send(
      'Runtime.callFunctionOn',
      {
        objectId: node.object.objectId,
        functionDeclaration: `function () {
          this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          const r = this.getBoundingClientRect();
          const st = getComputedStyle(this);
          return {
            rect: { x: r.x, y: r.y, width: r.width, height: r.height },
            tag: (this.tagName || '').toLowerCase(),
            visible: !this.hasAttribute('hidden') && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0,
            disabled: Boolean(this.disabled) || this.getAttribute('aria-disabled') === 'true',
          };
        }`,
        returnByValue: true,
      },
      resolved.element.commandSessionId,
      { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
    )) as { result?: { value?: Record<string, unknown> } };
    const value = isRecord(meta.result?.value) ? meta.result.value : {};
    const rect = isRecord(value.rect)
      ? {
          x: asNumber(value.rect.x),
          y: asNumber(value.rect.y),
          width: asNumber(value.rect.width),
          height: asNumber(value.rect.height),
        }
      : resolved.element.rect;
    return {
      objectId: node.object.objectId,
      ...(resolved.element.commandSessionId ? { sessionId: resolved.element.commandSessionId } : {}),
      rect,
      tag: asString(value.tag, resolved.element.tag),
      visible: value.visible !== false,
      disabled: value.disabled === true,
    };
  }

  for (;;) {
    const evalResult = (await state.transport.send(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const helper = ${PROGRAM_LOCATOR_HELPER_JS};
          const picked = helper.call(document, { kind: 'pick', chain: ${JSON.stringify(chain)} });
          if (!picked.element) return picked;
          const el = picked.element;
          if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          globalThis.__mcodeProgramTarget = el;
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return {
            found: true,
            rect: { x: r.x, y: r.y, width: r.width, height: r.height },
            tag: (el.tagName || '').toLowerCase(),
            visible: !el.hasAttribute('hidden') && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0,
            disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
          };
        })()`,
        returnByValue: true,
      },
      undefined,
      { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
    )) as { result?: { value?: Record<string, unknown> } };

    const value = isRecord(evalResult.result?.value) ? evalResult.result.value : {};
    if (value.error === 'ambiguous') {
      const count = asNumber(value.count, 2);
      throw new BrowserProgramOpError(
        'LOCATOR_AMBIGUOUS',
        `Locator for ${action} matched ${count} elements; an action needs exactly one.`,
        {
          retryable: false,
          recovery: 'Narrow the locator with .first(), .last(), .nth(i), or .filter({ hasText }).',
          details: {
            count,
            candidates: Array.isArray(value.candidates) ? value.candidates : [],
          },
        },
      );
    }
    if (value.found === true) {
      const handleRes = (await state.transport.send(
        'Runtime.evaluate',
        {
          expression: '(() => { const el = globalThis.__mcodeProgramTarget; delete globalThis.__mcodeProgramTarget; return el; })()',
          returnByValue: false,
        },
        undefined,
        { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
      )) as { result?: { objectId?: string } };
      if (!handleRes.result?.objectId) {
        throw new BrowserProgramOpError('LOCATOR_NOT_FOUND', `Locator for ${action} matched no element.`, {
          retryable: true,
        });
      }
      const rect = isRecord(value.rect)
        ? {
            x: asNumber(value.rect.x),
            y: asNumber(value.rect.y),
            width: asNumber(value.rect.width),
            height: asNumber(value.rect.height),
          }
        : { x: 0, y: 0, width: 0, height: 0 };
      return {
        objectId: handleRes.result.objectId,
        rect,
        tag: asString(value.tag),
        visible: value.visible !== false,
        disabled: value.disabled === true,
      };
    }
    if (Date.now() >= deadline) {
      throw new BrowserProgramOpError(
        'LOCATOR_NOT_FOUND',
        `Locator for ${action} did not match any element within ${timeoutMs} ms.`,
        {
          retryable: true,
          recovery: 'Call page.observe() to inspect the current page or wait longer with { timeout }.',
        },
      );
    }
    await delay(POLL_INTERVAL_MS, state.commandSignal);
  }
}

async function releaseObject(
  state: BrowserSessionState,
  objectId: string,
  sessionId?: string,
): Promise<void> {
  await state.transport
    .send('Runtime.releaseObject', { objectId }, sessionId, { timeoutMs: 2_000 })
    .catch(() => undefined);
}

async function callOnResolvedElement<T>(
  state: BrowserSessionState,
  target: { readonly objectId: string; readonly sessionId?: string },
  functionDeclaration: string,
  args: readonly unknown[] = [],
): Promise<T> {
  const res = (await state.transport.send(
    'Runtime.callFunctionOn',
    {
      objectId: target.objectId,
      functionDeclaration,
      arguments: args.map((value) => ({ value })),
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    },
    target.sessionId,
    { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
  )) as { result?: { value?: T }; exceptionDetails?: unknown };
  if (res.exceptionDetails) {
    throw new BrowserProgramOpError('BROWSER_OP_FAILED', 'Element operation failed.');
  }
  return res.result?.value as T;
}

const PROGRAM_WRITE_ACTION_MAP: Readonly<Record<string, string>> = {
  click: 'click',
  dblclick: 'double_click',
  hover: 'hover',
  check: 'check',
  uncheck: 'uncheck',
  fill: 'fill',
  type: 'type',
  press: 'press_key',
  selectOption: 'select_option',
  mouseClick: 'click',
};

/**
 * Execute one Browser Program op (`goto`, `click`, `fill`, `read`, `readAll`,
 * `rows`, `waitFor`, `waitForResponse`, `observe`, `screenshot`, `evaluate`,
 * `handleDialog`, `mouse*`, `networkCheckpoint`) against a `BrowserCoreSession`.
 */
export async function executeProgramOpOnSession(
  bridge: BrowserProgramSessionBridge,
  op: Record<string, unknown>,
): Promise<BrowserProgramOpReply> {
  const startedAt = Date.now();
  const kind = asString(op.op);
  const { state, writes } = bridge;

  const checkJsDialog = (): void => {
    const dialog = bridge.jsDialog;
    if (!dialog) return;
    if (kind === 'observe' || kind === 'handleDialog' || kind === 'url' || kind === 'title') return;
    throw new BrowserProgramOpError(
      'BROWSER_JS_DIALOG_ACTIVE',
      `A JavaScript ${dialog.type} dialog is open and blocks ${kind}.`,
      {
        retryable: true,
        recovery: 'Call page.observe() to read the dialog, then page.handleDialog({ dialogId, action }).',
        details: {
          dialog: {
            dialogId: dialog.dialogId,
            type: dialog.type,
          },
        },
      },
    );
  };

  try {
    checkJsDialog();

    const mappedWriteAction = PROGRAM_WRITE_ACTION_MAP[kind];
    if (mappedWriteAction) {
      const chain = getTargetChain(op);
      const targetHint = extractRefOrSelector(chain) ?? {};
      const repeated = writes.repeatedBy(mappedWriteAction, {
        ...targetHint,
        ...(kind === 'press' ? { key: op.key } : {}),
      });
      if (repeated) {
        throw new BrowserProgramOpError(
          'UNVERIFIED_WRITE_RETRY',
          unverifiedWriteRetryError(mappedWriteAction, repeated).message.replace(
            /^UNVERIFIED_WRITE_RETRY: /u,
            '',
          ),
          {
            retryable: false,
            recovery:
              'Read the target with a locator (textContent(), inputValue(), isChecked()) or page.observe() and check whether the earlier write took effect; the next write on it runs after that read.',
          },
        );
      }
    }

    switch (kind) {
      case 'url': {
        writes.pageRead();
        const url = await bridge.readPageUrl();
        return { ok: true, value: url, url, durationMs: Date.now() - startedAt };
      }
      case 'title': {
        writes.pageRead();
        const title = await bridge.readPageTitle();
        return { ok: true, value: title, durationMs: Date.now() - startedAt };
      }
      case 'networkCheckpoint': {
        await state.cdpHelper.ensureNetworkDiagnosticsReady(state.commandSignal).catch(() => false);
        const seq = state.cdpHelper.getNetworkDiagnostics({ limit: 1 }).lastSequence;
        return { ok: true, value: seq, durationMs: Date.now() - startedAt };
      }
      case 'goto': {
        const url = asString(op.url);
        if (!/^https?:\/\//iu.test(url)) {
          throw new BrowserProgramOpError('INVALID_OP', 'page.goto() requires an http(s) URL.');
        }
        writes.navigationStarted();
        const res = await bridge.executeAction('navigate', {
          url,
          replaceCurrentTab: true,
          ...(op.timeoutMs !== undefined ? { timeout: op.timeoutMs } : {}),
        });
        const rec = isRecord(res) ? res : {};
        return {
          ok: true,
          value: { url: asString(rec.url, url), title: asString(rec.title) },
          url: asString(rec.url, url),
          durationMs: Date.now() - startedAt,
        };
      }
      case 'back': {
        writes.navigationStarted();
        const res = await bridge.executeAction('back', {});
        return { ok: true, value: res, durationMs: Date.now() - startedAt };
      }
      case 'reload': {
        writes.navigationStarted();
        const res = await bridge.executeAction('reload', {});
        return { ok: true, value: res, durationMs: Date.now() - startedAt };
      }
      case 'observe': {
        writes.pageRead();
        const dialog = bridge.jsDialog;
        if (dialog) {
          return {
            ok: true,
            value: {
              url: dialog.url,
              dialog: {
                dialogId: dialog.dialogId,
                type: dialog.type,
                message: dialog.message,
                ...(dialog.defaultPrompt !== undefined ? { defaultPrompt: dialog.defaultPrompt } : {}),
              },
            },
            url: dialog.url,
            durationMs: Date.now() - startedAt,
          };
        }
        const inspected = await bridge.executeAction('inspect', {});
        const rec = isRecord(inspected) ? inspected : {};
        const rawElements = Array.isArray(rec.elements) ? rec.elements : [];
        const elements = rawElements.filter(isRecord).map((el) => ({
          ref: asString(el.ref),
          role: asString(el.role) || asString(el.tag),
          ...(asString(el.text) ? { name: asString(el.text) } : {}),
          ...(typeof el.value === 'string' ? { value: el.value } : {}),
        }));
        return {
          ok: true,
          value: {
            url: asString(rec.url),
            title: asString(rec.title),
            elements,
          },
          url: asString(rec.url),
          durationMs: Date.now() - startedAt,
        };
      }
      case 'screenshot': {
        writes.pageRead();
        const shot = await bridge.executeAction('screenshot', {
          scope: op.fullPage === true ? 'fullPage' : 'viewport',
        });
        const rec = isRecord(shot) ? shot : {};
        const data = asString(rec.data);
        return {
          ok: true,
          value: { attached: Boolean(data) },
          ...(data
            ? {
                screenshot: {
                  data,
                  format: rec.format === 'jpeg' || rec.format === 'jpg' ? 'jpeg' : 'png',
                  ...(typeof rec.width === 'number' ? { width: rec.width } : {}),
                  ...(typeof rec.height === 'number' ? { height: rec.height } : {}),
                },
              }
            : {}),
          durationMs: Date.now() - startedAt,
        };
      }
      case 'handleDialog': {
        const res = await bridge.executeAction('handle_js_dialog', {
          dialogId: op.dialogId,
          action: op.action,
          ...(typeof op.promptText === 'string' ? { promptText: op.promptText } : {}),
        });
        const rec = isRecord(res) ? res : {};
        if (rec.success === false) {
          throw new BrowserProgramOpError(
            asString(rec.code, 'NO_JS_DIALOG'),
            asString(rec.error, 'Dialog could not be handled.'),
          );
        }
        return {
          ok: true,
          value: { handled: true, action: asString(rec.action, asString(op.action)) },
          durationMs: Date.now() - startedAt,
        };
      }
      case 'evaluate': {
        const source = asString(op.source);
        const chain = getTargetChain(op);
        const result = await runProgramEvaluate(
          {
            state,
            readPageUrl: () => bridge.readPageUrl(),
            recordPageScriptWrite: (url) => bridge.recordPageScriptWrite(url, 'page.evaluate'),
            invalidate: () => bridge.invalidate(),
            invalidateObservation: () => bridge.invalidateObservation(),
          },
          {
            source,
            ...(op.arg !== undefined ? { arg: op.arg } : {}),
            ...(chain.length > 0 ? { target: { chain } } : {}),
            ...(op.all === true ? { all: true } : {}),
            ...(op.poll === true ? { poll: true } : {}),
            ...(typeof op.timeoutMs === 'number' ? { timeoutMs: op.timeoutMs } : {}),
            locatorHelperJs: PROGRAM_LOCATOR_HELPER_JS,
          },
        );
        return {
          ok: true,
          value: result.value,
          url: result.url,
          pageScript: result.pageScript,
          durationMs: Date.now() - startedAt,
        };
      }
      case 'read': {
        writes.pageRead();
        const chain = getTargetChain(op);
        const what = op.what;
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
        const instant = what === 'count' || what === 'visible' || what === 'enabled' || what === 'checked';
        if (what === 'count') {
          const count = await evaluate<number>(
            state,
            `(${PROGRAM_LOCATOR_HELPER_JS}).call(document, { kind: 'count', chain: ${JSON.stringify(chain)} })`,
          );
          return { ok: true, value: typeof count === 'number' ? count : 0, durationMs: Date.now() - startedAt };
        }
        let target: Awaited<ReturnType<typeof resolveUniqueElementViaLocator>>;
        try {
          target = await resolveUniqueElementViaLocator(state, chain, instant ? 0 : timeoutMs, 'read');
        } catch (error) {
          if (instant && error instanceof BrowserProgramOpError && error.code === 'LOCATOR_NOT_FOUND') {
            return { ok: true, value: false, durationMs: Date.now() - startedAt };
          }
          throw error;
        }
        try {
          const val = await callOnResolvedElement(
            state,
            target,
            `function (what, maxHtml) {
              const sanitizeHtml = (html) => String(html || '')
                .replace(/<(script|style|noscript)\\b[^>]*>[\\s\\S]*?<\\/\\1>/gi, '')
                .replace(/<!--([\\s\\S]*?)-->/g, '')
                .slice(0, maxHtml);
              if (what && typeof what === 'object' && typeof what.attr === 'string') {
                return this.getAttribute(what.attr);
              }
              switch (what) {
                case 'text': return this.textContent ?? '';
                case 'innerText': return this.innerText ?? this.textContent ?? '';
                case 'value': return typeof this.value === 'string' ? this.value : (this.isContentEditable ? (this.innerText ?? '') : '');
                case 'visible': {
                  if (this.hasAttribute('hidden')) return false;
                  const st = getComputedStyle(this);
                  const r = this.getBoundingClientRect();
                  return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && r.width > 0 && r.height > 0;
                }
                case 'enabled': return !this.disabled && this.getAttribute('aria-disabled') !== 'true';
                case 'checked': return Boolean(this.checked) || this.getAttribute('aria-checked') === 'true';
                case 'innerHTML': return sanitizeHtml(this.innerHTML);
                case 'outerHTML': return sanitizeHtml(this.outerHTML);
                default: return this.textContent ?? '';
              }
            }`,
            [what, MAX_HTML_CHARS],
          );
          return { ok: true, value: val, durationMs: Date.now() - startedAt };
        } finally {
          await releaseObject(state, target.objectId, target.sessionId);
        }
      }
      case 'readAll': {
        writes.pageRead();
        const chain = getTargetChain(op);
        const fields = isRecord(op.fields) ? op.fields : {};
        const limit = Math.max(1, Math.min(MAX_READ_ALL_ROWS, Math.floor(asNumber(op.limit, MAX_READ_ALL_ROWS))));
        const result = await evaluate<{ rows: unknown[]; total: number; truncated: boolean }>(
          state,
          `(() => {
            const helper = ${PROGRAM_LOCATOR_HELPER_JS};
            const list = helper.call(document, { kind: 'elements', chain: ${JSON.stringify(chain)} });
            const fields = ${JSON.stringify(fields)};
            const limit = ${limit};
            const maxHtml = ${MAX_HTML_CHARS};
            const readField = (el, spec) => {
              const target = spec.sel ? el.querySelector(spec.sel) : el;
              if (!target) return null;
              const what = spec.what;
              if (what && typeof what === 'object' && what.element) {
                const max = Number(what.element.maxChars) || 2000;
                const cut = [];
                const clip = (k, s) => {
                  const v = String(s ?? '');
                  if (v.length > max) { cut.push(k); return v.slice(0, max); }
                  return v;
                };
                const attrs = {};
                for (const a of Array.from(target.attributes || [])) {
                  attrs[a.name] = clip('@' + a.name, a.value);
                }
                const st = getComputedStyle(target);
                const r = target.getBoundingClientRect();
                return {
                  text: clip('text', target.textContent),
                  innerText: clip('innerText', target.innerText ?? target.textContent),
                  value: clip('value', typeof target.value === 'string' ? target.value : ''),
                  visible: !target.hasAttribute('hidden') && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0,
                  enabled: !target.disabled && target.getAttribute('aria-disabled') !== 'true',
                  checked: Boolean(target.checked) || target.getAttribute('aria-checked') === 'true',
                  attrs,
                  cut,
                };
              }
              if (what && typeof what === 'object' && typeof what.attr === 'string') {
                return target.getAttribute(what.attr);
              }
              if (what === 'innerText') return target.innerText ?? target.textContent ?? '';
              if (what === 'value') return typeof target.value === 'string' ? target.value : '';
              if (what === 'html') return String(target.innerHTML || '').slice(0, maxHtml);
              return target.textContent ?? '';
            };
            const slice = list.slice(0, limit);
            const rows = slice.map((el) => {
              const row = {};
              for (const [k, spec] of Object.entries(fields)) row[k] = readField(el, spec);
              return row;
            });
            return { rows, total: list.length, truncated: list.length > limit };
          })()`,
        );
        return { ok: true, value: result, durationMs: Date.now() - startedAt };
      }
      case 'rows': {
        writes.pageRead();
        const chain = getTargetChain(op);
        const offset = Math.max(0, Math.floor(asNumber(op.offset, 0)));
        const limit = Math.max(1, Math.min(200, Math.floor(asNumber(op.limit, 200))));
        const maxChars = Math.max(100, Math.min(20_000, Math.floor(asNumber(op.maxChars, 2_000))));
        const result = await evaluate<{ rows: unknown[]; nextOffset?: number }>(
          state,
          `(() => {
            const helper = ${PROGRAM_LOCATOR_HELPER_JS};
            const list = helper.call(document, { kind: 'elements', chain: ${JSON.stringify(chain)} });
            const slice = list.slice(${offset}, ${offset + limit});
            const rows = slice.map((tr) => {
              const cells = tr.querySelectorAll ? Array.from(tr.querySelectorAll('th, td')) : [];
              if (cells.length > 0) return cells.map((c) => String(c.innerText ?? c.textContent ?? '').trim().slice(0, ${maxChars}));
              return String(tr.innerText ?? tr.textContent ?? '').trim().slice(0, ${maxChars});
            });
            const nextOffset = ${offset} + slice.length < list.length ? ${offset} + slice.length : undefined;
            return nextOffset !== undefined ? { rows, nextOffset } : { rows };
          })()`,
        );
        return { ok: true, value: result, durationMs: Date.now() - startedAt };
      }
      case 'waitFor': {
        writes.pageRead();
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_NAV_WAIT_MS);
        const deadline = Date.now() + timeoutMs;
        const chain = getTargetChain(op);
        const wantState = asString(op.state, chain.length > 0 ? 'visible' : '');
        const matchSpec = (expr: string, spec: unknown): string => {
          if (isRecord(spec) && typeof spec.regex === 'string') {
            return `new RegExp(${JSON.stringify(spec.regex)}, ${JSON.stringify(asString(spec.flags))}).test(${expr})`;
          }
          return `${expr}.toLowerCase().includes(${JSON.stringify(asString(spec).toLowerCase())})`;
        };
        for (;;) {
          const satisfied = await evaluate<boolean>(
            state,
            `(() => {
              ${
                op.load === 'domcontentloaded'
                  ? "if (document.readyState === 'loading') return false;"
                  : op.load === 'load'
                    ? "if (document.readyState !== 'complete') return false;"
                    : ''
              }
              ${op.url !== undefined ? `if (!(${matchSpec('location.href', op.url)})) return false;` : ''}
              ${op.text !== undefined ? `if (!(${matchSpec("String(document.body?.innerText || '')", op.text)})) return false;` : ''}
              ${
                chain.length > 0
                  ? `
                const helper = ${PROGRAM_LOCATOR_HELPER_JS};
                const els = helper.call(document, { kind: 'elements', chain: ${JSON.stringify(chain)} });
                const st = ${JSON.stringify(wantState)};
                const vis = (el) => {
                  if (!el || el.hasAttribute('hidden')) return false;
                  const cs = getComputedStyle(el);
                  const r = el.getBoundingClientRect();
                  return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0' && r.width > 0 && r.height > 0;
                };
                if (st === 'detached') { if (els.length > 0) return false; }
                else if (st === 'attached') { if (els.length === 0) return false; }
                else if (st === 'hidden') { if (els.some(vis)) return false; }
                else { if (!els.some(vis)) return false; }
              `
                  : ''
              }
              return true;
            })()`,
          );
          if (satisfied) return { ok: true, value: undefined, durationMs: Date.now() - startedAt };
          if (Date.now() >= deadline) {
            throw new BrowserProgramOpError(
              'TIMEOUT',
              `Waiting for condition timed out after ${timeoutMs} ms.`,
              {
                retryable: true,
                recovery: 'Read the page to see what it shows now, or wait longer with { timeout }.',
              },
            );
          }
          await delay(POLL_INTERVAL_MS, state.commandSignal);
        }
      }
      case 'waitForResponse': {
        writes.pageRead();
        const urlIncludes = asString(op.urlIncludes);
        const afterSequence = asNumber(op.afterSequence, 0);
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_NAV_WAIT_MS);
        const res = await bridge.executeAction('wait', {
          kind: 'network',
          filter: urlIncludes,
          afterSequence,
          timeout: timeoutMs,
        });
        const rec = isRecord(res) ? res : {};
        const match = isRecord(rec.match) ? rec.match : {};
        return {
          ok: true,
          value: {
            url: asString(match.url),
            ...(typeof match.status === 'number' ? { status: match.status } : {}),
          },
          durationMs: Date.now() - startedAt,
        };
      }
      case 'click':
      case 'dblclick':
      case 'hover': {
        const chain = getTargetChain(op);
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
        const target = await resolveUniqueElementViaLocator(state, chain, timeoutMs, kind);
        try {
          if (!target.visible) {
            throw new BrowserProgramOpError('NOT_ACTIONABLE', `${kind} target is not visible.`, {
              retryable: true,
              details: { reason: 'hidden' },
            });
          }
          if (target.disabled && kind !== 'hover') {
            throw new BrowserProgramOpError('NOT_ACTIONABLE', `${kind} target is disabled.`, {
              retryable: true,
              details: { reason: 'disabled' },
            });
          }
          const point = {
            x: target.rect.x + target.rect.width / 2,
            y: target.rect.y + target.rect.height / 2,
          };
          const coreAction = kind === 'dblclick' ? 'double_click' : kind;
          const res = await bridge.executeAction(coreAction, { position: point });
          return { ok: true, value: res, durationMs: Date.now() - startedAt };
        } finally {
          await releaseObject(state, target.objectId, target.sessionId);
        }
      }
      case 'fill':
      case 'type': {
        const chain = getTargetChain(op);
        const text = asString(op.value);
        if (chain.length === 0) {
          const res = await bridge.executeAction('type', { text });
          return { ok: true, value: res, durationMs: Date.now() - startedAt };
        }
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
        const target = await resolveUniqueElementViaLocator(state, chain, timeoutMs, kind);
        try {
          if (!target.visible) {
            throw new BrowserProgramOpError('NOT_ACTIONABLE', `${kind} target is not visible.`, {
              retryable: true,
              details: { reason: 'hidden' },
            });
          }
          if (target.disabled) {
            throw new BrowserProgramOpError('NOT_ACTIONABLE', `${kind} target is disabled.`, {
              retryable: true,
              details: { reason: 'disabled' },
            });
          }
          await callOnResolvedElement(
            state,
            target,
            `function (value, clear) {
              this.focus();
              if (clear) {
                if ('value' in this && typeof this.value === 'string') {
                  const proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
                  if (setter) setter.call(this, value);
                  else this.value = value;
                } else if (this.isContentEditable) {
                  this.textContent = value;
                }
                this.dispatchEvent(new Event('input', { bubbles: true }));
                this.dispatchEvent(new Event('change', { bubbles: true }));
              }
            }`,
            [text, kind === 'fill'],
          );
          if (kind === 'type') {
            await state.transport.send('Input.insertText', { text }, undefined, {
              signal: state.commandSignal,
              timeoutMs: state.commandTimeoutMs,
            });
          }
          bridge.invalidateObservation();
          const currentValue = await callOnResolvedElement<string>(
            state,
            target,
            `function () { return typeof this.value === 'string' ? this.value : (this.innerText ?? this.textContent ?? ''); }`,
          );
          return {
            ok: true,
            value: { value: currentValue },
            durationMs: Date.now() - startedAt,
          };
        } finally {
          await releaseObject(state, target.objectId, target.sessionId);
        }
      }
      case 'press': {
        const key = asString(op.key);
        const chain = getTargetChain(op);
        if (chain.length > 0) {
          const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
          const target = await resolveUniqueElementViaLocator(state, chain, timeoutMs, 'press');
          try {
            await callOnResolvedElement(state, target, 'function () { this.focus(); }');
          } finally {
            await releaseObject(state, target.objectId, target.sessionId);
          }
        }
        const parts = key.split('+');
        const mainKey = parts.pop() ?? key;
        const modifiers = parts.filter(Boolean);
        const res = await bridge.executeAction('press_key', {
          key: mainKey,
          ...(modifiers.length > 0 ? { modifiers } : {}),
        });
        return { ok: true, value: res, durationMs: Date.now() - startedAt };
      }
      case 'check':
      case 'uncheck': {
        const chain = getTargetChain(op);
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
        const target = await resolveUniqueElementViaLocator(state, chain, timeoutMs, kind);
        try {
          const checked = await callOnResolvedElement<boolean>(
            state,
            target,
            `function (want) {
              const isChecked = Boolean(this.checked) || this.getAttribute('aria-checked') === 'true';
              if (isChecked !== want) {
                this.click();
              }
              return Boolean(this.checked) || this.getAttribute('aria-checked') === 'true';
            }`,
            [kind === 'check'],
          );
          bridge.invalidateObservation();
          return { ok: true, value: { checked }, durationMs: Date.now() - startedAt };
        } finally {
          await releaseObject(state, target.objectId, target.sessionId);
        }
      }
      case 'selectOption': {
        const chain = getTargetChain(op);
        const values = Array.isArray(op.values) ? op.values.map((v) => String(v)) : [];
        const timeoutMs = asNumber(op.timeoutMs, DEFAULT_ACTION_WAIT_MS);
        const target = await resolveUniqueElementViaLocator(state, chain, timeoutMs, 'selectOption');
        try {
          const selected = await callOnResolvedElement<string[]>(
            state,
            target,
            `function (wanted) {
              if (!this.options) return [];
              const wantSet = new Set(wanted);
              const picked = [];
              for (const opt of Array.from(this.options)) {
                const match = wantSet.has(opt.value) || wantSet.has(opt.textContent?.trim() || '');
                opt.selected = match;
                if (match) picked.push(opt.value);
              }
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return picked;
            }`,
            [values],
          );
          bridge.invalidateObservation();
          return { ok: true, value: { selected }, durationMs: Date.now() - startedAt };
        } finally {
          await releaseObject(state, target.objectId, target.sessionId);
        }
      }
      case 'mouseClick': {
        const x = asNumber(op.x);
        const y = asNumber(op.y);
        const clickCount = Math.max(1, Math.min(3, Math.floor(asNumber(op.clickCount, 1))));
        const coreAction = clickCount === 2 ? 'double_click' : clickCount === 3 ? 'triple_click' : 'click';
        const res = await bridge.executeAction(coreAction, {
          position: { x, y },
          ...(typeof op.button === 'string' ? { button: op.button } : {}),
        });
        return { ok: true, value: res, durationMs: Date.now() - startedAt };
      }
      case 'mouseMove': {
        const point = inputCoordinate(state, { x: asNumber(op.x), y: asNumber(op.y) });
        await state.transport.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point }, undefined, {
          signal: state.commandSignal,
          timeoutMs: state.commandTimeoutMs,
        });
        return { ok: true, value: undefined, durationMs: Date.now() - startedAt };
      }
      case 'mouseWheel': {
        const point = inputCoordinate(state, { x: asNumber(op.x, 1), y: asNumber(op.y, 1) });
        await state.transport.send(
          'Input.dispatchMouseEvent',
          {
            type: 'mouseWheel',
            ...point,
            deltaX: asNumber(op.deltaX),
            deltaY: asNumber(op.deltaY),
          },
          undefined,
          { signal: state.commandSignal, timeoutMs: state.commandTimeoutMs },
        );
        return { ok: true, value: undefined, durationMs: Date.now() - startedAt };
      }
      default:
        throw new BrowserProgramOpError('UNSUPPORTED_OPERATION', `Unknown Browser program op: ${kind}`);
    }
  } catch (error) {
    return toOpErrorReply(error);
  }
}
