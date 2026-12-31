/**
 * Dedicated Worker thread running Browser Programs inside a QuickJS-WASI VM.
 *
 * Uses `quickjs-wasi` (reusing the repository's `dist/quickjs.wasm` artifact)
 * and erasable TypeScript syntax so it runs directly from source in Node 22 /
 * Vitest AND bundles cleanly as `dist/browser-program-worker.js`.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script as VmScript } from 'node:vm';
import { parentPort } from 'node:worker_threads';

import {
  JSException,
  MAX_STACK_SIZE,
  QuickJS,
  type Deferred,
  type JSValueHandle,
} from 'quickjs-wasi';

const PROGRAM_FILENAME = 'program.js';
const RUNTIME_FILENAME = 'browser_program_runtime.js';
const SYNTAX_LINE_PATTERN = /^[^\n]*:(\d+)\n[^\n]*\n(?:([ \t]*)(\^+))?/u;
const SNIPPET_MAX_CHARS = 200;
const SNIPPET_LEAD_CHARS = 80;
/** Longest single setTimeout/sleep, matching the default program timeout. */
const MAX_TIMER_MS = 120_000;
const DISPOSE_ERROR_MAX_CHARS = 200;
const JOBS_PER_POLL = 50;

const GUEST_PROGRAM_HELPERS = String.raw`
const __programParse = JSON.parse;
const __programStringify = JSON.stringify;
globalThis.__programDecode = (json) => __programParse(json);
const __programSettle = async (value, depth = 0) => {
  const item = await value;
  if (depth >= 4 || item === null || typeof item !== 'object' || typeof item.toJSON === 'function') return item;
  if (Array.isArray(item)) return Promise.all(item.map((entry) => __programSettle(entry, depth + 1)));
  if (Object.getPrototypeOf(item) !== Object.prototype) return item;
  const out = {};
  for (const name of Object.keys(item)) out[name] = await __programSettle(item[name], depth + 1);
  return out;
};
const __programEncode = (value, label) => {
  if (value === undefined) return undefined;
  const seen = new Set();
  const visit = (key, input, path) => {
    let item = input;
    if (item !== null && typeof item === 'object' && typeof item.toJSON === 'function') item = item.toJSON(key);
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (item === undefined || typeof item === 'function' || typeof item === 'symbol') return undefined;
    if (typeof item === 'bigint') throw new TypeError(label + ' is not JSON at ' + path + ': BigInt; convert it with String() or Number().');
    if (item instanceof Map) throw new TypeError(label + ' is not JSON at ' + path + ': a Map; convert it with Object.fromEntries(map).');
    if (item instanceof Set) throw new TypeError(label + ' is not JSON at ' + path + ': a Set; convert it with Array.from(set).');
    if (item instanceof Promise) throw new TypeError(label + ' is not JSON at ' + path + ': a Promise; await it first.');
    if (seen.has(item)) throw new TypeError(label + ' is not JSON at ' + path + ': a circular reference.');
    seen.add(item);
    let out;
    if (Array.isArray(item)) {
      out = item.map((entry, index) => { const next = visit(String(index), entry, path + '[' + index + ']'); return next === undefined ? null : next; });
    } else {
      out = {};
      for (const name of Object.keys(item)) {
        const next = visit(name, item[name], path + '.' + name);
        if (next !== undefined) out[name] = next;
      }
    }
    seen.delete(item);
    return out;
  };
  const plain = visit('', value, '$');
  return plain === undefined ? undefined : __programStringify(plain);
};
const __programDescribe = (error) => {
  if (error && typeof error === 'object') {
    const read = (key) => { try { const v = error[key]; return typeof v === 'string' ? v : undefined; } catch { return undefined; } };
    return { name: read('name') || 'Error', message: read('message') || String(error), code: read('code'), recovery: read('recovery'), stack: read('stack') };
  }
  return { name: 'Error', message: String(error) };
};
globalThis.__programEncodeState = () => __programEncode(globalThis.state === undefined ? {} : globalThis.state, 'state');
`;

const GUEST_TIMERS_SETUP = `
const __programSleepHost = globalThis.__programSleep;
delete globalThis.__programSleep;
const __programClearedTimers = new Set();
let __programTimerSeq = 0;
const __programDelay = (name, ms) => {
  const delay = ms === undefined ? 0 : Number(ms);
  if (!Number.isFinite(delay) || delay < 0) throw new RangeError(name + " needs a delay of 0 to 30000 ms.");
  if (delay > 30000) throw new RangeError(name + " waits at most 30000 ms in a Browser program; nothing waited. Wait for what you expect instead: locator.waitFor(), page.waitFor({ text }) or page.waitForURL().");
  return delay;
};
globalThis.setTimeout = function (callback, ms, ...args) {
  if (typeof callback !== "function") throw new TypeError("setTimeout in a Browser program needs a function callback.");
  const delay = __programDelay("setTimeout", ms);
  const id = ++__programTimerSeq;
  __programSleepHost(delay).then(() => {
    if (__programClearedTimers.delete(id)) return;
    try {
      callback(...args);
    } catch (error) {
      console.error("Uncaught error in setTimeout callback: " + String(error));
    }
  });
  return id;
};
globalThis.clearTimeout = (id) => { if (typeof id === "number" && id > 0 && id <= __programTimerSeq) __programClearedTimers.add(id); };
globalThis.sleep = (ms) => __programSleepHost(__programDelay("sleep", ms));
`;

const GUEST_BROWSER_RUNTIME = String.raw`
(() => {
  const opHost = globalThis.__programOp;
  const logHost = globalThis.__programConsole;
  delete globalThis.__programOp;
  delete globalThis.__programConsole;
  const stringify = JSON.stringify;

  const format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.name + ': ' + value.message;
    try {
      const json = stringify(value);
      if (json !== undefined) return json;
    } catch {}
    try { return String(value); } catch { return '[unprintable]'; }
  };
  const log = (...args) => { logHost(args.map(format).join(' ')); };
  globalThis.console = Object.freeze({ log, info: log, warn: log, error: log, debug: log });

  const noInterval = (name) => function () {
    throw new ReferenceError(name + ' is not available in a Browser program. Loop with await sleep(ms), or better wait for what you expect with locator.waitFor() or page.waitFor().');
  };
  globalThis.setInterval = noInterval('setInterval');
  globalThis.clearInterval = noInterval('clearInterval');
  delete globalThis.process;
  delete globalThis.require;
  delete globalThis.fetch;
  Object.defineProperty(globalThis, 'tools', {
    configurable: false,
    get() {
      throw new ReferenceError('tools is not available inside a Browser program: a program cannot call other tools. Return the data the next step needs from the program, then call the tool from run_code.');
    },
  });

  const describeCandidates = (label, list) => Array.isArray(list) && list.length > 0
    ? ' ' + label + ': ' + list.map((c, i) => '[' + i + '] ' + (c.role || c.tag) + ' ' + stringify(c.name || c.text) + (c.selector ? ' selector ' + stringify(c.selector) : '') + (c.frame ? ' inside iframe ' + stringify(c.frame) : '') + (c.context ? ' in ' + stringify(c.context) : '') + (c.visible ? '' : ' (hidden)')).join('; ') + '.'
    : '';
  class BrowserError extends Error {
    constructor(failure) {
      const details = failure.details || {};
      const listed = describeCandidates(failure.code === 'LOCATOR_NOT_FOUND' ? 'Similar elements on the page' : 'Candidates', details.candidates);
      super(failure.message + listed + (failure.recovery ? ' Next: ' + failure.recovery : ''));
      this.name = 'BrowserError';
      this.code = failure.code;
      this.retryable = failure.retryable === true;
      if (failure.recovery) this.recovery = failure.recovery;
      if (failure.details) {
        for (const key of Object.keys(failure.details)) {
          if (key !== 'name' && key !== 'message' && key !== 'code') this[key] = failure.details[key];
        }
      }
    }
  }
  const subclass = (name) => {
    const Sub = class extends BrowserError {
      constructor(failure) { super(failure); this.name = name; }
    };
    Object.defineProperty(Sub, 'name', { value: name });
    return Sub;
  };
  const errors = {
    BrowserError,
    LocatorNotFound: subclass('LocatorNotFound'),
    LocatorAmbiguous: subclass('LocatorAmbiguous'),
    NotActionable: subclass('NotActionable'),
    TimeoutError: subclass('TimeoutError'),
    WriteOutcomeUnknown: subclass('WriteOutcomeUnknown'),
    UnverifiedWriteRetry: subclass('UnverifiedWriteRetry'),
    PageLoading: subclass('PageLoading'),
    JsDialogActive: subclass('JsDialogActive'),
  };
  const ERROR_BY_CODE = {
    LOCATOR_NOT_FOUND: errors.LocatorNotFound,
    LOCATOR_AMBIGUOUS: errors.LocatorAmbiguous,
    NOT_ACTIONABLE: errors.NotActionable,
    TIMEOUT: errors.TimeoutError,
    UNVERIFIED_WRITE_RETRY: errors.UnverifiedWriteRetry,
    PAGE_LOADING: errors.PageLoading,
    BROWSER_JS_DIALOG_ACTIVE: errors.JsDialogActive,
  };
  const toError = (failure) => {
    if (failure.writeOutcomeUnknown === true) return new errors.WriteOutcomeUnknown(failure);
    const Known = ERROR_BY_CODE[failure.code];
    return Known ? new Known(failure) : new BrowserError(failure);
  };

  const READ_ONLY_OPS = { read: 1, readAll: 1, rows: 1, url: 1, title: 1, tabs: 1, observe: 1, consoleMessages: 1, networkRequests: 1, screenshot: 1, networkCheckpoint: 1, keep: 1, show: 1 };
  let pageEpoch = 0;
  let tail = Promise.resolve();
  const send = async (op) => {
    const reply = await opHost(stringify(op));
    if (reply && reply.ok === true) return reply;
    throw toError(reply && reply.error ? reply.error : { code: 'BROWSER_OP_FAILED', message: 'BROWSER_OP_FAILED: no result.' });
  };
  const runReply = (op) => {
    if (READ_ONLY_OPS[op.op] !== 1) pageEpoch += 1;
    const run = tail.then(() => send(op));
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  const runValue = (op) => runReply(op).then((reply) => reply.value);
  const runWrite = (op) => runReply(op).then((reply) => {
    const value = reply.value && typeof reply.value === 'object' ? { ...reply.value } : {};
    const popup = reply.openedInNewTab === true && typeof reply.tabId === 'number';
    return { ...value, ...(popup ? { popup: new Page(reply.tabId) } : {}) };
  });
  const timerSleep = globalThis.sleep;
  const timerSetTimeout = globalThis.setTimeout;
  globalThis.sleep = (ms) => {
    pageEpoch += 1;
    return timerSleep(ms).then(() => { pageEpoch += 1; });
  };
  globalThis.setTimeout = function (callback, ms, ...args) {
    if (typeof callback !== 'function') return timerSetTimeout(callback, ms, ...args);
    pageEpoch += 1;
    return timerSetTimeout((...given) => { pageEpoch += 1; return callback(...given); }, ms, ...args);
  };
  const opsIdle = async () => {
    let seen;
    do { seen = tail; await seen; } while (seen !== tail);
  };

  const runPageScript = async (op, fn, arg) => {
    if (typeof fn !== 'function' && typeof fn !== 'string') throw new TypeError('Pass a function (or an expression string), for example page.evaluate(() => document.title).');
    const reply = await runReply({ ...op, op: 'evaluate', source: String(fn), ...(arg === undefined ? {} : { arg }) });
    const result = reply.value || {};
    const effects = result.effects;
    if (effects && (effects.writeLike || effects.blockedRequests > 0)) {
      const sent = effects.nonGetRequests > 0 ? effects.nonGetRequests + ' non-GET request(s)' : '';
      const notes = [sent, effects.submits > 0 ? 'a form submit' : '', effects.navigation ? 'a navigation' : '', effects.blockedRequests > 0 ? effects.blockedRequests + ' request(s) to another site blocked' : ''].filter(Boolean).join(', ');
      console.warn('page script: ' + notes + (effects.writeLike ? '. The next write waits until you read the page.' : '.'));
    }
    return result.undefined === true ? undefined : result.value;
  };

  const timeoutOf = (options) => {
    if (options === undefined || options === null || options.timeout === undefined) return {};
    const timeoutMs = Number(options.timeout);
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('timeout must be a number of milliseconds.');
    return { timeoutMs };
  };
  const textSpec = (value) => {
    if (value instanceof RegExp) return { regex: value.source, flags: value.flags };
    if (typeof value === 'string') return value;
    if (value === undefined || value === null) throw new TypeError('A text to match is required.');
    return String(value);
  };
  const PSEUDO = /^:(visible|text-is|text|has-text)(?![\w-])/;
  const escapeRegex = (text) => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
  // A URL with a scheme; anything else is resolved against the page (the guest has no URL class).
  const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;
  const resolveUrl = (href, base) => {
    const page = /^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?/i.exec(base);
    if (!page) return href;
    const [, scheme, host, path, query] = page;
    const origin = scheme + '//' + host;
    if (href.indexOf('//') === 0) return scheme + href;
    if (href === '' || href.charAt(0) === '#') return origin + path + (query || '') + href;
    if (href.charAt(0) === '?') return origin + path + href;
    const tail = href.search(/[?#]/);
    const relative = tail < 0 ? href : href.slice(0, tail);
    const joined = relative.charAt(0) === '/' ? relative : path.slice(0, path.lastIndexOf('/') + 1) + relative;
    const segments = [];
    const parts = joined.split('/');
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index];
      if (part === '..') { if (segments.length > 1) segments.pop(); } else if (part !== '.') segments.push(part);
    }
    const last = parts[parts.length - 1];
    if (last === '.' || last === '..') segments.push('');
    return origin + (segments[0] === '' ? '' : '/') + segments.join('/') + (tail < 0 ? '' : href.slice(tail));
  };
  const pseudoFilter = (name, arg, alone) => {
    if (name === 'visible') return { by: 'filter', visible: true };
    if (name === 'text-is') return alone ? { by: 'text', value: arg, exact: true } : { by: 'filter', hasText: { regex: '^\\s*' + escapeRegex(arg.replace(/\s+/g, ' ').trim()) + '\\s*$', flags: '' } };
    return alone && name === 'text' ? { by: 'text', value: arg } : { by: 'filter', hasText: arg };
  };
  const selectorPartSteps = (selector) => {
    const steps = [];
    let css = '';
    let compound = '';
    let filters = [];
    let combinator = '';
    let quote = '';
    let depth = 0;
    const flush = (final) => {
      if (filters.length === 0) {
        css += combinator + compound;
      } else {
        if (combinator.trim() === '+' || combinator.trim() === '~') throw new TypeError('locator(): a sibling combinator (+ or ~) cannot follow :visible, :text() or :has-text(); put the pseudo-class on the last element of the selector.');
        const base = compound.trim();
        const alone = base === '' && css === '' && steps.length === 0 && filters.length === 1;
        const filterSteps = filters.map((f) => pseudoFilter(f.name, f.arg, alone));
        if (alone && filterSteps[0].by === 'text') {
          steps.push(filterSteps[0]);
        } else {
          const prefix = steps.length > 0 && css === '' && combinator.trim() === '>' ? ':scope > ' : css + combinator;
          steps.push({ by: 'css', selector: (prefix + (base || '*')).trim() }, ...filterSteps);
        }
        css = '';
      }
      if (final && css.trim()) steps.push({ by: 'css', selector: steps.length > 0 && css.trim().indexOf('>') === 0 ? ':scope ' + css.trim() : css.trim() });
      compound = '';
      filters = [];
      combinator = '';
    };
    for (let at = 0; at < selector.length; at += 1) {
      const char = selector[at];
      if (quote) { compound += char; if (char === quote && selector[at - 1] !== '\\') quote = ''; continue; }
      if (char === '"' || char === "'") { quote = char; compound += char; continue; }
      if (char === '(' || char === '[') depth += 1;
      if (char === ')' || char === ']') depth -= 1;
      if (depth === 0 && char === ':') {
        const pseudo = PSEUDO.exec(selector.slice(at));
        if (pseudo) {
          let arg = '';
          at += pseudo[0].length;
          if (pseudo[1] !== 'visible') {
            const open = /^\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*\)/s.exec(selector.slice(at));
            if (!open) throw new TypeError('locator(): :' + pseudo[1] + '() needs a text, for example :' + pseudo[1] + '("Save").');
            arg = open[1] !== undefined ? open[1] : open[2] !== undefined ? open[2] : open[3];
            at += open[0].length;
          }
          at -= 1;
          filters.push({ name: pseudo[1], arg });
          continue;
        }
      }
      if (depth === 0 && /[\s>+~]/.test(char) && compound.trim() !== '') {
        let next = at;
        while (next < selector.length && /[\s>+~]/.test(selector[next])) next += 1;
        const joined = selector.slice(at, next);
        if (filters.length > 0) {
          flush(false);
        } else {
          css += combinator + compound;
          compound = '';
        }
        combinator = /[>+~]/.test(joined) ? ' ' + joined.trim() + ' ' : ' ';
        at = next - 1;
        continue;
      }
      compound += char;
    }
    if (steps.length === 0 && filters.length === 0) return [{ by: 'css', selector }];
    flush(true);
    return steps;
  };
  const selectorListParts = (selector) => {
    const parts = [];
    let start = 0;
    let quote = '';
    let depth = 0;
    for (let at = 0; at < selector.length; at += 1) {
      const char = selector[at];
      if (char === '\\') { at += 1; continue; }
      if (quote) { if (char === quote) quote = ''; continue; }
      if (char === '"' || char === "'") quote = char;
      else if (char === '(' || char === '[') depth += 1;
      else if (char === ')' || char === ']') depth -= 1;
      else if (char === ',' && depth === 0) { parts.push(selector.slice(start, at).trim()); start = at + 1; }
    }
    parts.push(selector.slice(start).trim());
    return parts;
  };
  const selectorSteps = (selector) => {
    if (typeof selector !== 'string' || selector === '') throw new TypeError('locator() needs a CSS selector string.');
    if (selector.indexOf('text=') === 0) {
      const raw = selector.slice(5);
      const quoted = /^"(.*)"$/s.exec(raw);
      return quoted ? [{ by: 'text', value: quoted[1], exact: true }] : [{ by: 'text', value: raw }];
    }
    const parts = selectorListParts(selector);
    if (parts.length === 1) return selectorPartSteps(selector);
    const chains = parts.map(selectorPartSteps);
    if (chains.every((chain) => chain.length === 1 && chain[0].by === 'css')) return [{ by: 'css', selector }];
    return [{ by: 'or', chains }];
  };
  // locator(selector, { hasText, hasNotText }) is locator(selector).filter({ ... }); an option
  // this library cannot apply fails instead of being ignored.
  const locatorSteps = (selector, options) => {
    const steps = selectorSteps(selector);
    if (options === undefined || options === null) return steps;
    if (typeof options !== 'object') throw new TypeError('locator(selector, options): options must be an object, for example { hasText: "Save" }.');
    for (const key of Object.keys(options)) {
      if (key === 'hasText' || key === 'hasNotText') continue;
      if (key === 'has' || key === 'hasNot') {
        throw new TypeError('locator(): the ' + key + ' option is not supported. Use a CSS :has() selector, for example locator("tr:has(a.edit)"), or .filter({ hasText }).');
      }
      throw new TypeError('locator(): unknown option ' + stringify(key) + '. It takes hasText and hasNotText.');
    }
    const step = { by: 'filter' };
    if (options.hasText !== undefined) step.hasText = textSpec(options.hasText);
    if (options.hasNotText !== undefined) step.hasNotText = textSpec(options.hasNotText);
    return step.hasText === undefined && step.hasNotText === undefined ? steps : [...steps, step];
  };
  const byRole = (role, options) => ({
    by: 'role',
    role: String(role),
    ...(options && options.name !== undefined ? { name: textSpec(options.name) } : {}),
    ...(options && options.exact === true ? { exact: true } : {}),
  });
  const byText = (by, value, options) => ({
    by,
    value: textSpec(value),
    ...(options && options.exact === true ? { exact: true } : {}),
  });
  const optionValues = (value) => {
    const list = Array.isArray(value) ? value : [value];
    return list.map((entry) => {
      if (entry && typeof entry === 'object') {
        if (entry.value !== undefined) return String(entry.value);
        if (entry.label !== undefined) return String(entry.label);
        throw new TypeError('selectOption takes a value or label, for example { label: "Red" }.');
      }
      return String(entry);
    });
  };
  const notAvailable = (name, instead) => {
    const stub = function () {
      throw new TypeError(name + ' is not available in a Browser program. ' + instead);
    };
    stub.unavailable = true;
    return stub;
  };
  const methodsOf = (holder) => Object.getOwnPropertyNames(holder).filter((name) => {
    if (name === 'constructor' || name === 'toJSON' || name.charAt(0) === '_') return false;
    const own = Object.getOwnPropertyDescriptor(holder, name);
    return own.get !== undefined || (typeof own.value === 'function' && own.value.unavailable !== true);
  }).join(', ');
  const withMissingHint = (kind, object, holder) => new Proxy(object, {
    get(target, key, receiver) {
      if (typeof key !== 'string' || key in target || key === 'then' || !/^[a-z$]/.test(key)) return Reflect.get(target, key, receiver);
      return notAvailable(kind + '.' + key + '()', 'A ' + kind + ' has: ' + methodsOf(holder) + '.');
    },
  });
  const NO_HANDLES = 'Handles do not exist here: page.evaluate and locator.evaluate return JSON values.';
  const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
  const LIST_COPY_LIMIT = 1000;
  const LIST_COPY_CHARS = 2000;
  const CACHED_READS = { text: 'text', textContent: 'textContent', innerText: 'innerText', value: 'value', visible: 'visible', enabled: 'enabled', checked: 'checked' };
  const MISS = {};
  const fromCopy = (copy, what) => {
    const cut = copy.cut || [];
    if (what && typeof what === 'object') {
      if (typeof what.attr !== 'string') return MISS;
      const key = hasOwn(copy.attrs, what.attr) ? what.attr : what.attr.toLowerCase();
      if (cut.includes('@' + key)) return MISS;
      return hasOwn(copy.attrs, key) ? copy.attrs[key] : null;
    }
    const field = CACHED_READS[what];
    return field === undefined || cut.includes(field) ? MISS : copy[field];
  };
  const listCopies = new Map();
  const nthReadSeen = new Map();
  const copyList = async (tabId, chain) => {
    const read = await runValue({ op: 'readAll', target: { tabId, chain }, tabId, fields: { copy: { what: { element: { maxChars: LIST_COPY_CHARS } } } }, limit: LIST_COPY_LIMIT });
    for (const [key, entry] of listCopies) if (entry.epoch !== pageEpoch) listCopies.delete(key);
    const entry = { epoch: pageEpoch, copies: read.rows.map((row) => row.copy), total: read.total };
    listCopies.set(stringify([tabId, chain]), entry);
    return entry;
  };
  const listCopyRead = (tabId, chain, what) => {
    const last = chain[chain.length - 1];
    if (chain.length < 2 || last.by !== 'nth' || last.index < 0) return MISS;
    if (!(what && typeof what === 'object' && typeof what.attr === 'string') && CACHED_READS[what] === undefined) return MISS;
    const list = chain.slice(0, -1);
    const key = stringify([tabId, list]);
    const answer = (entry) => {
      const copy = entry.copies[last.index];
      const value = copy && entry.epoch === pageEpoch ? fromCopy(copy, what) : MISS;
      return value === MISS ? MISS : { value };
    };
    const entry = listCopies.get(key);
    if (entry && entry.epoch === pageEpoch) return answer(entry);
    if (nthReadSeen.get(key) !== pageEpoch) {
      nthReadSeen.set(key, pageEpoch);
      return MISS;
    }
    return copyList(tabId, list).then(answer);
  };
  const fieldSpec = (spec) => {
    if (spec && typeof spec === 'object') return spec;
    const text = String(spec);
    if (text === 'text') return { what: 'text' };
    if (text === 'value') return { what: 'value' };
    if (text === 'checked') return { what: 'checked' };
    const at = /^([\s\S]*?)\s*@([A-Za-z_][\w.:-]*)$/.exec(text);
    if (at && !at[1].endsWith('\\')) {
      const prop = at[2].toLowerCase();
      const what = prop === 'html' ? 'html' : prop === 'value' ? 'value' : prop === 'checked' ? 'checked' : { attr: at[2] };
      return { what, ...(at[1] ? { sel: at[1] } : {}) };
    }
    return { what: 'text', sel: text };
  };
  const warnTruncated = (read) => {
    if (read.truncated === true) console.warn('Only the first ' + read.rows.length + ' of ' + read.total + ' matches were read; narrow the locator or pass a limit.');
  };

  class Locator {
    constructor(tabId, chain) {
      this.tabId = tabId;
      this.chain = chain;
      return withMissingHint('locator', this, Locator.prototype);
    }
    toJSON() { return { __browserLocator: true, tabId: this.tabId, chain: this.chain }; }
    _with(...steps) { return new Locator(this.tabId, [...this.chain, ...steps]); }
    _op(op, options) { return { ...op, target: { tabId: this.tabId, chain: this.chain }, tabId: this.tabId, ...timeoutOf(options) }; }
    _write(op, options) { return runWrite(this._op(op, options)); }
    _read(what, options) {
      const read = () => runValue(this._op({ op: 'read', what }, options));
      const copied = listCopyRead(this.tabId, this.chain, what);
      if (copied === MISS) return read();
      if (copied instanceof Promise) return copied.then((late) => (late === MISS ? read() : late.value));
      return Promise.resolve(copied.value);
    }

    locator(selector, options) { return this._with(...locatorSteps(selector, options)); }
    getByRole(role, options) { return this._with(byRole(role, options)); }
    getByText(value, options) { return this._with(byText('text', value, options)); }
    getByLabel(value, options) { return this._with(byText('label', value, options)); }
    getByPlaceholder(value, options) { return this._with(byText('placeholder', value, options)); }
    getByTestId(id) { return this.locator('[data-testid=' + stringify(String(id)) + ']'); }
    nth(index) {
      if (!Number.isInteger(index)) throw new TypeError('nth() needs an integer.');
      return this._with({ by: 'nth', index });
    }
    first() { return this._with({ by: 'nth', index: 0 }); }
    last() { return this._with({ by: 'nth', index: -1 }); }
    filter(options) {
      const step = { by: 'filter' };
      if (options && options.hasText !== undefined) step.hasText = textSpec(options.hasText);
      if (options && options.hasNotText !== undefined) step.hasNotText = textSpec(options.hasNotText);
      if (options && typeof options.visible === 'boolean') step.visible = options.visible;
      return this._with(step);
    }
    // Elements either locator matches, in document order (Playwright's locator.or).
    or(other) {
      if (!(other instanceof Locator)) throw new TypeError('or() takes another locator, for example page.getByRole("button", { name: "Save" }).or(page.getByText("Save")).');
      if (other.tabId !== this.tabId) throw new TypeError('or() takes a locator of the same page.');
      const branches = (chain) => chain.length === 1 && chain[0].by === 'or' ? chain[0].chains : [chain];
      const chains = [...branches(this.chain), ...branches(other.chain)];
      if (chains.some((chain) => chain.some((step) => step.by === 'or'))) {
        throw new TypeError('or(): a locator built with or() can only be combined as a whole; write page.locator("a, b") for a selector list.');
      }
      return new Locator(this.tabId, [{ by: 'or', chains }], this.browser);
    }

    click(options) { return this._write({ op: options && options.clickCount === 2 ? 'dblclick' : 'click' }, options); }
    tap(options) { return this.click(options); }
    dblclick(options) { return this._write({ op: 'dblclick' }, options); }
    hover(options) { return this._write({ op: 'hover' }, options); }
    async scrollIntoViewIfNeeded(options) { await runValue(this._op({ op: 'scrollIntoView' }, options)); }
    check(options) { return this._write({ op: 'check' }, options); }
    uncheck(options) { return this._write({ op: 'uncheck' }, options); }
    setChecked(checked, options) { return this._write({ op: checked ? 'check' : 'uncheck' }, options); }
    fill(value, options) { return this._write({ op: 'fill', value: String(value) }, options); }
    clear(options) { return this._write({ op: 'fill', value: '' }, options); }
    type(value, options) { return this._write({ op: 'type', value: String(value) }, options); }
    pressSequentially(value, options) { return this.type(value, options); }
    press(key, options) { return this._write({ op: 'press', key: String(key) }, options); }
    selectOption(value, options) { return this._write({ op: 'selectOption', values: optionValues(value) }, options); }

    textContent(options) { return this._read('textContent', options); }
    innerText(options) { return this._read('innerText', options); }
    inputValue(options) { return this._read('value', options); }
    getAttribute(name, options) { return this._read({ attr: String(name) }, options); }
    count() { return this._read('count'); }
    isVisible() { return this._read('visible'); }
    isHidden() { return this._read('visible').then((visible) => !visible); }
    isEnabled() { return this._read('enabled'); }
    isDisabled() { return this._read('enabled').then((enabled) => !enabled); }
    isChecked() { return this._read('checked'); }
    innerHTML(options) { return this._read('innerHTML', options); }
    outerHTML(options) { return this._read('outerHTML', options); }
    evaluate(fn, arg) { return runPageScript({ target: { tabId: this.tabId, chain: this.chain }, tabId: this.tabId }, fn, arg); }
    evaluateAll(fn, arg) { return runPageScript({ target: { tabId: this.tabId, chain: this.chain }, tabId: this.tabId, all: true }, fn, arg); }

    async all() {
      const { total } = await copyList(this.tabId, this.chain);
      const out = [];
      for (let index = 0; index < total; index += 1) out.push(this.nth(index));
      return out;
    }
    async readAll(fields, options) {
      if (!fields || typeof fields !== 'object') throw new TypeError('readAll() needs { name: "css" | "css@attr" | "@attr" | "text" | "value" }.');
      const specs = {};
      for (const name of Object.keys(fields)) specs[name] = fieldSpec(fields[name]);
      const read = await runValue(this._op({ op: 'readAll', fields: specs, ...(options && options.limit !== undefined ? { limit: options.limit } : {}) }, options));
      warnTruncated(read);
      return read.rows;
    }
    async allTextContents() { return (await this.readAll({ text: { what: 'textContent' } })).map((row) => row.text); }
    async allInnerTexts() { return (await this.readAll({ text: { what: 'innerText' } })).map((row) => row.text); }
    async rows(options) {
      const limit = options && options.limit !== undefined ? Number(options.limit) : 5000;
      const out = [];
      let offset = 0;
      for (;;) {
        const page = await runValue(this._op({
          op: 'rows',
          offset,
          limit: Math.min(200, limit - out.length),
          ...(options && options.fields ? { fields: options.fields } : {}),
          ...(options && options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        }, options));
        out.push(...page.rows);
        if (page.nextOffset === undefined || out.length >= limit) return out;
        offset = page.nextOffset;
      }
    }
    async waitFor(options) {
      await runValue(this._op({ op: 'waitFor', state: (options && options.state) || 'visible' }, options));
    }
  }
  for (const [name, instead] of Object.entries({
    evaluateHandle: NO_HANDLES,
    elementHandle: 'Locators are found again on each use; keep the locator.',
    elementHandles: 'Use all() for one locator per match, or readAll() to read them in one operation.',
    text: 'Use textContent() or innerText().',
    value: 'Use inputValue().',
    boundingBox: 'Layout is not read; check isVisible().',
    focus: 'Use click(), or fill()/press(), which focus the element themselves.',
    blur: 'Use press("Tab") or click another element.',
    dispatchEvent: 'Use the action itself: click(), fill(), check(), selectOption() or press().',
    dragTo: 'Use the single-step drag action outside the program.',
    setInputFiles: 'Use the single-step upload_files action outside the program.',
    selectText: 'Use fill() to replace the content.',
    screenshot: 'Use page.screenshot().',
  })) {
    Locator.prototype[name] = notAvailable('locator.' + name + '()', instead);
  }

  const WAIT_KEYS = { selector: 1, state: 1, url: 1, text: 1, load: 1, waitUntil: 1, timeout: 1 };
  const LOAD_STATES = { load: 'load', domcontentloaded: 'domcontentloaded', networkidle: 'load', commit: 'domcontentloaded' };
  const WAIT_FORMS = 'Wait for something: page.waitFor({ selector: "css", state: "visible" }), page.waitFor({ text: "Saved" }), page.waitFor({ url: /\\/done/ }) or page.waitFor({ load: "load" }); pause with page.waitForTimeout(ms).';
  const waitCondition = (condition) => {
    if (typeof condition === 'number') return { pause: condition };
    if (typeof condition === 'string') return { selector: condition };
    if (typeof condition === 'function') throw new TypeError('page.waitFor(fn) is not available: use page.waitForFunction(fn). ' + WAIT_FORMS);
    if (!condition || typeof condition !== 'object') throw new TypeError('page.waitFor() needs a condition. ' + WAIT_FORMS);
    const unknown = Object.keys(condition).filter((key) => WAIT_KEYS[key] !== 1);
    if (unknown.length > 0) throw new TypeError('page.waitFor() does not take ' + unknown.join(', ') + '. ' + WAIT_FORMS);
    const spec = { ...condition };
    const load = spec.load !== undefined ? spec.load : spec.waitUntil;
    delete spec.waitUntil;
    if (load !== undefined) spec.load = load === true ? 'load' : LOAD_STATES[load];
    if (load !== undefined && spec.load === undefined) throw new TypeError('page.waitFor() load must be "load" or "domcontentloaded". ' + WAIT_FORMS);
    if (spec.selector === undefined && typeof spec.state === 'string' && LOAD_STATES[spec.state] !== undefined) {
      spec.load = spec.load || LOAD_STATES[spec.state];
      delete spec.state;
    }
    if (spec.selector === undefined && spec.state !== undefined) throw new TypeError('page.waitFor() state "' + spec.state + '" needs a selector. ' + WAIT_FORMS);
    if (spec.selector === undefined && spec.url === undefined && spec.text === undefined && spec.load === undefined) {
      if (spec.timeout === undefined) throw new TypeError('page.waitFor() needs a condition. ' + WAIT_FORMS);
      return { pause: spec.timeout };
    }
    return spec;
  };

  const pendingCalls = new WeakMap();
  class PendingText extends Promise {
    static get [Symbol.species]() { return Promise; }
  }
  const notAwaited = (promise, use) => new TypeError(pendingCalls.get(promise) + ' returns a Promise in a Browser program, not a string: write (await ' + pendingCalls.get(promise) + ')' + use);
  for (const name of Object.getOwnPropertyNames(String.prototype)) {
    if (name === 'constructor') continue;
    const use = name === 'length' ? '.length' : '.' + name + '(…)';
    Object.defineProperty(PendingText.prototype, name, { get() { throw notAwaited(this, use); } });
  }
  Object.defineProperty(PendingText.prototype, Symbol.toPrimitive, { value() { throw notAwaited(this, ' to get the string'); } });
  const pendingText = (call, promise) => {
    const pending = new PendingText((resolve, reject) => { promise.then(resolve, reject); });
    pendingCalls.set(pending, call);
    return pending;
  };

  class Page {
    constructor(tabId) {
      this.tabId = tabId;
      this.info = null;
      return withMissingHint('page', this, Page.prototype);
    }
    toJSON() { return { __browserPage: true, tabId: this.tabId }; }
    get keyboard() {
      const tabId = this.tabId;
      return Object.freeze({
        press(key, options) { return runValue({ op: 'press', key: String(key), tabId, ...timeoutOf(options) }); },
        type(value, options) { return runValue({ op: 'type', value: String(value), tabId, ...timeoutOf(options) }); },
        insertText(value) { return runValue({ op: 'type', value: String(value), tabId }); },
        // Held until keyboard.up(key), or until the program ends (the host lifts it then).
        down(key) { return runValue({ op: 'keyDown', key: String(key), tabId }); },
        up(key) { return runValue({ op: 'keyUp', key: String(key), tabId }); },
      });
    }
    get mouse() {
      const tabId = this.tabId;
      const point = (x, y) => {
        if (typeof x !== 'number' || typeof y !== 'number') throw new TypeError('page.mouse takes viewport coordinates x and y in CSS pixels.');
        return { x, y };
      };
      const buttonOf = (options) => ({
        ...(options && options.button ? { button: options.button } : {}),
        ...(options && options.clickCount ? { clickCount: options.clickCount } : {}),
      });
      return Object.freeze({
        click(x, y, options) {
          return runWrite({ op: 'mouseClick', tabId, ...point(x, y), ...(options && options.button ? { button: options.button } : {}), ...(options && options.clickCount ? { clickCount: options.clickCount } : {}) });
        },
        dblclick(x, y, options) {
          return runWrite({ op: 'mouseClick', tabId, ...point(x, y), clickCount: 2, ...(options && options.button ? { button: options.button } : {}) });
        },
        move(x, y) { return runValue({ op: 'mouseMove', tabId, ...point(x, y) }); },
        wheel(deltaX, deltaY, options) {
          const at = options && typeof options.x === 'number' && typeof options.y === 'number' ? point(options.x, options.y) : { x: 1, y: 1 };
          return runValue({ op: 'mouseWheel', tabId, ...at, deltaX: Number(deltaX) || 0, deltaY: Number(deltaY) || 0 });
        },
        // At the pointer position the last move, click or locator action set.
        down(options) { return runValue({ op: 'mouseDown', tabId, ...buttonOf(options) }); },
        up(options) { return runValue({ op: 'mouseUp', tabId, ...buttonOf(options) }); },
      });
    }
    _load(op, options) {
      const wait = options && options.waitUntil === 'domcontentloaded' ? { wait: 'domcontentloaded' } : {};
      return runValue({ ...op, tabId: this.tabId, ...wait, ...timeoutOf(options) });
    }
    // A link's href attribute is often relative ("/f/books/1", "?p=2"): it is
    // resolved against this page, as following the link would.
    async goto(url, options) {
      const href = String(url).trim();
      const absolute = ABSOLUTE_URL.test(href) ? href : resolveUrl(href, await this.url());
      return this._load({ op: 'goto', url: absolute }, options);
    }
    goBack(options) { return this._load({ op: 'back' }, options); }
    back(options) { return this.goBack(options); }
    reload(options) { return this._load({ op: 'reload' }, options); }
    url() { return pendingText('page.url()', runValue({ op: 'url', tabId: this.tabId })); }
    title() { return pendingText('page.title()', runValue({ op: 'title', tabId: this.tabId })); }
    content() { return this.locator('html').first().outerHTML(); }
    async close() { await runValue({ op: 'closeTab', tabId: this.tabId }); }
    async bringToFront() { await runValue({ op: 'selectTab', tabId: this.tabId }); }
    keep(options) {
      return runValue({ op: 'keep', tabId: this.tabId, ...(options && options.deliverable === true ? { deliverable: true } : {}) });
    }
    async show() {
      const shown = await runValue({ op: 'show', tabId: this.tabId });
      return {
        shown: shown.shown === true,
        ...(shown.pending === true ? { pending: true } : {}),
        panelVisible: shown.panelVisible === true,
        ...(typeof shown.notice === 'string' ? { notice: shown.notice } : {}),
      };
    }

    _locator(steps) { return new Locator(this.tabId, steps); }
    locator(selector, options) { return this._locator(locatorSteps(selector, options)); }
    getByRole(role, options) { return this._locator([byRole(role, options)]); }
    getByText(value, options) { return this._locator([byText('text', value, options)]); }
    getByLabel(value, options) { return this._locator([byText('label', value, options)]); }
    getByPlaceholder(value, options) { return this._locator([byText('placeholder', value, options)]); }
    getByTestId(id) { return this.locator('[data-testid=' + stringify(String(id)) + ']'); }
    ref(ref) { return this._locator([{ by: 'ref', ref: String(ref) }]); }

    click(selector, options) { return this.locator(selector).click(options); }
    tap(selector, options) { return this.locator(selector).tap(options); }
    dblclick(selector, options) { return this.locator(selector).dblclick(options); }
    hover(selector, options) { return this.locator(selector).hover(options); }
    fill(selector, value, options) { return this.locator(selector).fill(value, options); }
    type(selector, value, options) { return this.locator(selector).type(value, options); }
    press(selector, key, options) { return this.locator(selector).press(key, options); }
    check(selector, options) { return this.locator(selector).check(options); }
    uncheck(selector, options) { return this.locator(selector).uncheck(options); }
    selectOption(selector, value, options) { return this.locator(selector).selectOption(value, options); }
    textContent(selector, options) { return this.locator(selector).textContent(options); }
    innerText(selector, options) { return this.locator(selector).innerText(options); }
    inputValue(selector, options) { return this.locator(selector).inputValue(options); }
    getAttribute(selector, name, options) { return this.locator(selector).getAttribute(name, options); }
    innerHTML(selector, options) { return this.locator(selector).innerHTML(options); }
    isVisible(selector) { return this.locator(selector).isVisible(); }
    isEnabled(selector) { return this.locator(selector).isEnabled(); }
    isChecked(selector) { return this.locator(selector).isChecked(); }
    $(selector) { return Promise.resolve(this.locator(selector).first()); }
    $$(selector) { return this.locator(selector).all(); }

    async waitFor(condition) {
      const spec = waitCondition(condition);
      if (spec.pause !== undefined) {
        await globalThis.sleep(spec.pause);
        return;
      }
      const steps = spec.selector !== undefined ? selectorSteps(spec.selector) : undefined;
      await runValue({
        op: 'waitFor',
        tabId: this.tabId,
        ...(steps ? { target: { tabId: this.tabId, chain: steps } } : {}),
        ...(spec.state ? { state: spec.state } : {}),
        ...(spec.url !== undefined ? { url: textSpec(spec.url) } : {}),
        ...(spec.text !== undefined ? { text: textSpec(spec.text) } : {}),
        ...(spec.load ? { load: spec.load } : {}),
        ...timeoutOf(spec),
      });
    }
    waitForLoadState(state, options) {
      return this.waitFor({ load: state === 'domcontentloaded' ? 'domcontentloaded' : 'load', ...(options && options.timeout !== undefined ? { timeout: options.timeout } : {}) });
    }
    waitForURL(url, options) { return this.waitFor({ url, ...(options && options.timeout !== undefined ? { timeout: options.timeout } : {}) }); }
    waitForTimeout(ms) { return globalThis.sleep(ms); }
    async waitForSelector(selector, options) {
      const locator = this.locator(selector);
      await locator.waitFor(options);
      return locator;
    }
    async waitForNavigation(options) {
      await opsIdle();
      await this.waitForLoadState('load', options);
    }
    async waitForResponse(urlIncludes, options) {
      if (typeof urlIncludes !== 'string') throw new TypeError('waitForResponse() takes part of the URL as a string.');
      const afterSequence = await runValue({ op: 'networkCheckpoint', tabId: this.tabId });
      await opsIdle();
      return runValue({ op: 'waitForResponse', urlIncludes, afterSequence, tabId: this.tabId, ...timeoutOf(options) });
    }
    observe(options) { return runValue({ op: 'observe', tabId: this.tabId, ...(options && options.mode ? { mode: options.mode } : {}) }); }
    consoleMessages(options) {
      const o = options && typeof options === 'object' ? options : {};
      return runValue({
        op: 'consoleMessages',
        tabId: this.tabId,
        ...(Array.isArray(o.levels) ? { levels: o.levels.map(String) } : {}),
        ...(typeof o.filter === 'string' ? { filter: o.filter } : {}),
        ...(o.limit !== undefined ? { limit: Number(o.limit) } : {}),
      });
    }
    networkRequests(options) {
      const o = options && typeof options === 'object' ? options : {};
      return runValue({
        op: 'networkRequests',
        tabId: this.tabId,
        ...(Array.isArray(o.status) ? { status: o.status.map(String) } : {}),
        ...(Array.isArray(o.resourceTypes) ? { resourceTypes: o.resourceTypes.map(String) } : {}),
        ...(typeof o.filter === 'string' ? { filter: o.filter } : {}),
        ...(o.afterSequence !== undefined ? { afterSequence: Number(o.afterSequence) } : {}),
        ...(o.limit !== undefined ? { limit: Number(o.limit) } : {}),
      });
    }
    evaluate(fn, arg) { return runPageScript({ tabId: this.tabId }, fn, arg); }
    $eval(selector, fn, arg) { return this.locator(selector).first().evaluate(fn, arg); }
    $$eval(selector, fn, arg) { return this.locator(selector).evaluateAll(fn, arg); }
    waitForFunction(fn, arg, options) { return runPageScript({ tabId: this.tabId, poll: true, ...timeoutOf(options) }, fn, arg); }
    async screenshot(options) {
      await runValue({ op: 'screenshot', tabId: this.tabId, ...(options && options.fullPage === true ? { fullPage: true } : {}) });
      return { attached: true };
    }
    handleDialog(options) {
      if (!options || typeof options.dialogId !== 'string' || (options.action !== 'accept' && options.action !== 'dismiss')) {
        throw new TypeError("handleDialog() needs { dialogId, action: 'accept' | 'dismiss', promptText? }.");
      }
      return runValue({ op: 'handleDialog', dialogId: options.dialogId, action: options.action, tabId: this.tabId, ...(typeof options.promptText === 'string' ? { promptText: options.promptText } : {}) });
    }
  }
  for (const [name, instead] of Object.entries({
    evaluateHandle: NO_HANDLES,
    addScriptTag: 'Run the code with page.evaluate(() => ...) instead.',
    addInitScript: 'Run the code with page.evaluate(() => ...) after the page loads.',
    exposeFunction: 'A page script cannot call back into the program: pass what it needs as arg and use what it returns.',
    context: 'A program has no browser context: use browser.tabs() and browser.newPage(url).',
    frames: 'Locators already reach into iframes: use page.locator(css) directly.',
    mainFrame: 'Locators already reach into iframes: use page.locator(css) directly.',
    frame: 'Locators already reach into iframes: use page.locator(css) directly.',
    frameLocator: 'Locators already reach into iframes: use page.locator(css) directly.',
    setViewportSize: 'The viewport is fixed.',
    pdf: 'Use page.screenshot().',
    on: 'A JavaScript dialog throws JsDialogActive (with .dialog.dialogId) from the call it interrupted; read it with page.observe(), then page.handleDialog({ dialogId, action }).',
    once: 'A JavaScript dialog throws JsDialogActive (with .dialog.dialogId) from the call it interrupted; read it with page.observe(), then page.handleDialog({ dialogId, action }).',
    waitForEvent: 'A click that opens a tab returns it as { popup }.',
    route: 'Requests cannot be intercepted.',
    setContent: 'Use page.goto(url).',
  })) {
    Page.prototype[name] = notAvailable('page.' + name + '()', instead);
  }

  const tabInfo = (entry) => Object.freeze({
    url: typeof entry.url === 'string' ? entry.url : '',
    title: typeof entry.title === 'string' ? entry.title : '',
    kind: entry.surfaceKind === 'miniapp' ? 'miniapp' : 'web',
    ...(entry.owner === 'agent' || entry.owner === 'user' ? { owner: entry.owner } : {}),
    ...(typeof entry.retention === 'string' ? { retention: entry.retention } : {}),
    current: entry.current === true,
    visible: entry.visible === true,
    asleep: entry.asleep === true,
    takenOverLastTurn: entry.takenOverLastTurn === true,
  });

  const browserApi = Object.freeze({
    errors: Object.freeze(errors),
    async page() {
      const list = await runValue({ op: 'tabs' });
      if (typeof list.currentTabId !== 'number') {
        throw new BrowserError({
          code: 'TAB_NOT_CONTROLLED',
          message: 'TAB_NOT_CONTROLLED: browser.page() found no page to work on.',
          recovery: 'Pick a page from browser.tabs() and call page.bringToFront() on it, or open one with browser.newPage(url).',
        });
      }
      return new Page(list.currentTabId);
    },
    async tabs() {
      const list = await runValue({ op: 'tabs' });
      return (list.tabs || []).map((entry) => {
        const page = new Page(entry.tabId);
        if (typeof entry.url === 'string') page.lastUrl = entry.url;
        if (typeof entry.title === 'string') page.lastTitle = entry.title;
        page.current = entry.current === true;
        page.info = tabInfo(entry);
        return page;
      });
    },
    async panel() {
      const list = await runValue({ op: 'tabs', current: false });
      return Object.freeze({
        visible: list.panelVisible === true,
        visibleTabId: typeof list.visibleTabId === 'number' ? list.visibleTabId : null,
      });
    },
    async newPage(url, options) {
      if (typeof url !== 'string') throw new TypeError('browser.newPage() needs an http(s) URL.');
      const opened = await runValue({ op: 'newPage', url });
      const page = new Page(opened.tabId);
      if (options && options.show === true) await page.show();
      return page;
    },
  });
  globalThis.browser = withMissingHint('browser', browserApi, browserApi);
  Object.assign(globalThis, errors);

  const revive = (value) => {
    if (Array.isArray(value)) return value.map(revive);
    if (!value || typeof value !== 'object') return value;
    if (value.__browserPage === true) return new Page(value.tabId);
    if (value.__browserLocator === true) return new Locator(value.tabId, value.chain);
    const out = {};
    for (const key of Object.keys(value)) out[key] = revive(value[key]);
    return out;
  };
  const rawArg = globalThis.__programArg;
  delete globalThis.__programArg;
  globalThis.arg = typeof rawArg === 'string' ? JSON.parse(rawArg) : undefined;
  const initial = globalThis.__programInitialState;
  delete globalThis.__programInitialState;
  globalThis.state = typeof initial === 'string' ? revive(JSON.parse(initial)) : {};
})();
`;

interface ProgramErrorInfo {
  readonly kind: 'timeout' | 'memory' | 'browser' | 'guest';
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly recovery?: string;
  readonly line?: number;
  readonly column?: number;
  readonly snippet?: string;
}

interface StateCapture {
  readonly json?: string;
  readonly error?: string;
}

interface WorkerStartMessage {
  readonly type: 'start';
  readonly code: string;
  readonly argJson?: string;
  readonly initialStateJson?: string;
  readonly maxHeapBytes: number;
  readonly deadlineAt: number;
}

interface WorkerOpResultMessage {
  readonly type: 'op_result';
  readonly id: number;
  readonly resultJson: string;
}

type HostMessage = WorkerStartMessage | WorkerOpResultMessage;

type WorkerMessage =
  | { readonly type: 'console'; readonly line: string }
  | { readonly type: 'op'; readonly id: number; readonly opJson: string }
  | {
      readonly type: 'done';
      readonly ok: boolean;
      readonly valueJson?: string;
      readonly error?: ProgramErrorInfo;
      readonly state?: StateCapture;
      readonly opRoundTripMs: number;
      readonly disposeFailure?: string;
    };

const TIMEOUT_ERROR: ProgramErrorInfo = {
  kind: 'timeout',
  name: 'TimeoutError',
  message: 'The program ran past its time limit.',
};

function discardOutput(memory: { readonly buffer: ArrayBufferLike }) {
  return {
    fd_write(_fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      const view = new DataView(memory.buffer);
      let written = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        written += view.getUint32(iovsPtr + i * 8 + 4, true);
      }
      view.setUint32(nwrittenPtr, written, true);
      return 0;
    },
  };
}

type QuickJsWasmModule = NonNullable<NonNullable<Parameters<typeof QuickJS.create>[0]>['wasm']>;

const wasmRuntime = (
  globalThis as unknown as {
    readonly WebAssembly: {
      compile(bytes: Uint8Array): Promise<QuickJsWasmModule>;
    };
  }
).WebAssembly;

let cachedWasmModule: Promise<QuickJsWasmModule> | undefined;

async function loadQuickJsWasmModule(): Promise<QuickJsWasmModule> {
  if (!cachedWasmModule) {
    cachedWasmModule = (async () => {
      const workerDir = path.dirname(fileURLToPath(import.meta.url));
      const candidates: string[] = [path.join(workerDir, 'quickjs.wasm')];
      try {
        const req = createRequire(import.meta.url);
        candidates.push(req.resolve('quickjs-wasi/quickjs.wasm'));
      } catch {
        // Bundled standalone environments may only ship the adjacent quickjs.wasm.
      }
      let lastError: unknown;
      for (const candidate of candidates) {
        try {
          const bytes = await readFile(candidate);
          return await wasmRuntime.compile(bytes);
        } catch (error) {
          lastError = error;
        }
      }
      throw new Error(
        `Failed to load quickjs.wasm for Browser program worker: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      );
    })().catch((error) => {
      cachedWasmModule = undefined;
      throw error;
    });
  }
  return cachedWasmModule;
}

function inspectSyntaxWithV8(code: string):
  | {
      readonly message: string;
      readonly line: number;
      readonly column?: number;
      readonly width?: number;
    }
  | undefined {
  try {
    new VmScript(`(async () => {\n${code}\n})`, { filename: 'guest.js', lineOffset: -1 });
    return undefined;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== 'SyntaxError') return undefined;
    const match = SYNTAX_LINE_PATTERN.exec(error.stack ?? '');
    if (!match) return undefined;
    return {
      message: error.message,
      line: Number(match[1]),
      ...(match[3]
        ? {
            column: (match[2] ?? '').length + 1,
            width: match[3].length,
          }
        : {}),
    };
  }
}

function formatSnippet(lineText: string, line: number, column?: number, width = 1): string {
  const num = String(line);
  const pad = ' '.repeat(num.length);
  const offset =
    column !== undefined && column - 1 > SNIPPET_LEAD_CHARS ? column - 1 - SNIPPET_LEAD_CHARS : 0;
  const slice = lineText.slice(offset, offset + SNIPPET_MAX_CHARS);
  const lead = offset > 0 ? '\u2026' : '';
  const tail = offset + SNIPPET_MAX_CHARS < lineText.length ? '\u2026' : '';
  const rendered = `  ${num} | ${lead}${slice}${tail}`;
  if (column === undefined) return rendered;
  const caretOffset = column - 1 - offset;
  const caretWidth = Math.max(1, Math.min(width, slice.length - caretOffset));
  return `${rendered}\n  ${pad} | ${' '.repeat(lead.length + Math.max(0, caretOffset))}${'^'.repeat(caretWidth)}`;
}

function lastNonBlankLine(lines: readonly string[]): number {
  let end = lines.length;
  while (end > 1 && (lines[end - 1] ?? '').trim() === '') end -= 1;
  return end;
}

function enrichSyntaxError(error: ProgramErrorInfo, code: string): ProgramErrorInfo {
  if (error.name !== 'SyntaxError') return error;
  const lines = code.split('\n');
  const v8 = inspectSyntaxWithV8(code);
  const rawLine = v8?.line ?? error.line ?? lines.length;
  const maxLine = lastNonBlankLine(lines);
  const pastEnd = rawLine > maxLine;
  const line = pastEnd ? maxLine : Math.max(1, rawLine);
  const column = pastEnd ? undefined : v8?.column;
  return {
    ...error,
    message: v8?.message ?? error.message,
    line,
    ...(column === undefined ? {} : { column }),
    snippet: formatSnippet(lines[line - 1] ?? '', line, column, v8?.width),
  };
}

function extractProgramLine(stack: string | undefined): number | undefined {
  if (!stack) return undefined;
  const match = new RegExp(`${PROGRAM_FILENAME.replace('.', '\\.')}:(\\d+)`, 'u').exec(stack);
  const line = match ? Number(match[1]) - 1 : undefined;
  return line !== undefined && line >= 1 ? line : undefined;
}

function readNonEmptyString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = obj[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function classifyErrorKind(
  message: string,
  name: string,
  code: string | undefined,
): ProgramErrorInfo['kind'] {
  if (/out of memory/iu.test(message) || (name === 'InternalError' && /memory/iu.test(message))) {
    return 'memory';
  }
  return code ? 'browser' : 'guest';
}

function describeProgramError(raw: unknown, interrupted: boolean): ProgramErrorInfo {
  if (interrupted) return TIMEOUT_ERROR;
  if (raw instanceof JSException) {
    const message = raw.message || String(raw);
    const name = raw.name || 'Error';
    const line = extractProgramLine(raw.stack);
    return {
      kind: classifyErrorKind(message, name, undefined),
      name,
      message,
      ...(line !== undefined ? { line } : {}),
    };
  }
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const message = readNonEmptyString(record, 'message') ?? String(raw);
  const name = readNonEmptyString(record, 'name') ?? 'Error';
  const code = readNonEmptyString(record, 'code');
  const recovery = readNonEmptyString(record, 'recovery');
  const line = extractProgramLine(readNonEmptyString(record, 'stack'));
  return {
    kind: classifyErrorKind(message, name, code),
    name,
    message,
    ...(code ? { code } : {}),
    ...(recovery ? { recovery } : {}),
    ...(line !== undefined ? { line } : {}),
  };
}

function wrapProgramCode(code: string): string {
  return `(async () => {\n${code}\n})().then(__programSettle).then((value) => ({ ok: true, json: __programEncode(value, "The return value") }), (error) => ({ ok: false, error: __programDescribe(error) })).catch((error) => ({ ok: false, error: __programDescribe(error) }))`;
}

interface ProgramExecutionInput {
  readonly code: string;
  readonly argJson?: string;
  readonly initialStateJson?: string;
  readonly maxHeapBytes: number;
  readonly deadlineAt: number;
  readonly onConsole: (line: string) => void;
  readonly onDisposeFailed?: (message: string) => void;
  readonly callOp: (opJson: string) => Promise<string>;
}

interface ProgramExecutionResult {
  readonly ok: boolean;
  readonly valueJson?: string;
  readonly error?: ProgramErrorInfo;
  readonly state?: StateCapture;
}

class QuickJsWasiProgramSession {
  private readonly vm: QuickJS;
  private readonly input: ProgramExecutionInput;
  private readonly ownedHandles = new Set<JSValueHandle>();
  private readonly sleeps = new Map<ReturnType<typeof setTimeout>, Deferred>();
  private decoder: JSValueHandle | undefined;
  private encodeState: JSValueHandle | undefined;
  private root: JSValueHandle | undefined;
  private ended = false;
  private interrupted = false;
  private notifyInterrupted: (() => void) | undefined;
  private readonly interruption: Promise<void>;

  constructor(vm: QuickJS, input: ProgramExecutionInput) {
    this.vm = vm;
    this.input = input;
    this.interruption = new Promise<void>((resolve) => {
      this.notifyInterrupted = resolve;
    });
  }

  get stopped(): boolean {
    return this.ended || this.interrupted;
  }

  shouldInterrupt(): boolean {
    if (!this.interrupted && Date.now() > this.input.deadlineAt) {
      this.interrupted = true;
      this.notifyInterrupted?.();
    }
    return this.interrupted;
  }

  private pump(): void {
    if (this.stopped) return;
    const exports = this.vm._getExports();
    let jobs = 0;
    while (!this.stopped && exports.qjs_is_job_pending()) {
      if (exports.qjs_execute_pending_job() < 0) {
        if (!this.interrupted && Date.now() > this.input.deadlineAt) {
          this.interrupted = true;
          this.notifyInterrupted?.();
        }
        break;
      }
      if (++jobs % JOBS_PER_POLL === 0 && this.shouldInterrupt()) break;
    }
  }

  private settleDeferred(deferred: Deferred, fn: () => void): void {
    queueMicrotask(() => {
      if (this.stopped) return;
      try {
        fn();
        this.pump();
      } catch {
        // VM may have been interrupted or disposed.
      }
    });
  }

  private async answerOp(deferred: Deferred, opJson: string): Promise<void> {
    let resultJson: string;
    try {
      resultJson = await this.input.callOp(opJson);
    } catch (error) {
      this.settleDeferred(deferred, () => {
        const errHandle = this.vm.newError(error instanceof Error ? error.message : String(error));
        try {
          deferred.reject(errHandle);
        } finally {
          errHandle.dispose();
        }
      });
      return;
    }
    this.settleDeferred(deferred, () => {
      if (!this.decoder) return;
      const strHandle = this.vm.newString(resultJson);
      try {
        const parsed = this.vm.callFunction(this.decoder, this.vm.undefined, strHandle);
        try {
          deferred.resolve(parsed);
        } finally {
          parsed.dispose();
        }
      } catch (error) {
        const errHandle = this.vm.newError(error instanceof Error ? error.message : String(error));
        try {
          deferred.reject(errHandle);
        } finally {
          errHandle.dispose();
        }
      } finally {
        strHandle.dispose();
      }
    });
  }

  installHost(): void {
    const opFn = this.vm.newFunction('__programOp', (arg) => {
      const deferred = this.vm.newPromise();
      this.ownedHandles.add(deferred.handle);
      const opJson = arg ? arg.toString() : '{}';
      void this.answerOp(deferred, opJson);
      return deferred.handle;
    });
    this.vm.setProp(this.vm.global, '__programOp', opFn);
    opFn.dispose();

    const sleepFn = this.vm.newFunction('__programSleep', (arg) => {
      const deferred = this.vm.newPromise();
      this.ownedHandles.add(deferred.handle);
      const rawMs = arg ? arg.toNumber() : 0;
      const clampedMs = Number.isFinite(rawMs) ? Math.min(Math.max(rawMs, 0), MAX_TIMER_MS) : 0;
      const timer = setTimeout(() => {
        this.sleeps.delete(timer);
        if (this.stopped) return;
        try {
          deferred.resolve(this.vm.undefined);
          this.pump();
        } catch {
          // Ignore timer firing during teardown.
        }
      }, clampedMs);
      this.sleeps.set(timer, deferred);
      return deferred.handle;
    });
    this.vm.setProp(this.vm.global, '__programSleep', sleepFn);
    sleepFn.dispose();

    const consoleFn = this.vm.newFunction('__programConsole', (arg) => {
      if (!this.ended && arg && arg.isString) {
        this.input.onConsole(arg.toString());
      }
      return this.vm.undefined;
    });
    this.vm.setProp(this.vm.global, '__programConsole', consoleFn);
    consoleFn.dispose();

    if (this.input.argJson !== undefined) {
      const argHandle = this.vm.newString(this.input.argJson);
      this.vm.setProp(this.vm.global, '__programArg', argHandle);
      argHandle.dispose();
    }
    if (this.input.initialStateJson !== undefined) {
      const stateHandle = this.vm.newString(this.input.initialStateJson);
      this.vm.setProp(this.vm.global, '__programInitialState', stateHandle);
      stateHandle.dispose();
    }
  }

  setup(): void {
    const setupHandle = this.vm.evalCode(
      `${GUEST_PROGRAM_HELPERS}\n${GUEST_TIMERS_SETUP}\n${GUEST_BROWSER_RUNTIME}`,
      RUNTIME_FILENAME,
    );
    setupHandle.dispose();
    this.decoder = this.vm.global.getProp('__programDecode');
    this.encodeState = this.vm.global.getProp('__programEncodeState');
    this.vm
      .evalCode(
        'delete globalThis.__programDecode; delete globalThis.__programEncodeState;',
        RUNTIME_FILENAME,
      )
      .dispose();
  }

  async run(code: string): Promise<ProgramExecutionResult> {
    try {
      this.root = this.vm.evalCode(wrapProgramCode(code), PROGRAM_FILENAME);
    } catch (error) {
      return {
        ok: false,
        error: enrichSyntaxError(describeProgramError(error, this.interrupted), code),
      };
    }

    const settledPromise = this.vm.resolvePromise(this.root);
    this.pump();
    // The interrupt handler only runs while guest code executes; an idle sleep or op wait wakes here.
    const deadlineTimer = setTimeout(
      () => {
        if (this.stopped) return;
        this.interrupted = true;
        this.notifyInterrupted?.();
      },
      Math.max(0, this.input.deadlineAt - Date.now()),
    );
    deadlineTimer.unref?.();
    let settled: Awaited<typeof settledPromise> | undefined;
    try {
      settled = await Promise.race([settledPromise, this.interruption.then(() => undefined)]);
    } finally {
      clearTimeout(deadlineTimer);
    }
    if (!settled || this.interrupted) {
      return { ok: false, error: TIMEOUT_ERROR };
    }
    if ('error' in settled) {
      const dumped = this.vm.dump(settled.error);
      settled.error.dispose();
      return { ok: false, error: describeProgramError(dumped, this.interrupted) };
    }
    const envelope = this.vm.dump(settled.value) as Record<string, unknown> | undefined;
    settled.value.dispose();
    const state = this.captureState();
    if (!envelope || envelope.ok !== true) {
      return {
        ok: false,
        error: describeProgramError(envelope?.error, false),
        state,
      };
    }
    return {
      ok: true,
      ...(typeof envelope.json === 'string' ? { valueJson: envelope.json } : {}),
      state,
    };
  }

  private captureState(): StateCapture {
    if (!this.encodeState || this.interrupted) {
      return { error: 'the program was stopped' };
    }
    try {
      const resultHandle = this.vm.callFunction(this.encodeState, this.vm.undefined);
      try {
        if (!resultHandle.isString) return { error: 'state is not JSON data' };
        return { json: resultHandle.toString() };
      } finally {
        resultHandle.dispose();
      }
    } catch (error) {
      return {
        error: error instanceof Error && error.message ? error.message : 'state is not JSON data',
      };
    }
  }

  dispose(): void {
    this.ended = true;
    let firstError: unknown;
    for (const timer of this.sleeps.keys()) clearTimeout(timer);
    this.sleeps.clear();
    for (const handle of this.ownedHandles) {
      try {
        handle.dispose();
      } catch (error) {
        firstError ??= error;
      }
    }
    this.ownedHandles.clear();
    for (const handle of [this.root, this.decoder, this.encodeState]) {
      if (!handle) continue;
      try {
        handle.dispose();
      } catch (error) {
        firstError ??= error;
      }
    }
    try {
      this.vm.dispose();
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) {
      const message = firstError instanceof Error ? firstError.message : String(firstError);
      this.input.onDisposeFailed?.(message.slice(0, DISPOSE_ERROR_MAX_CHARS));
    }
  }
}

async function executeProgramInQuickJsWasi(
  input: ProgramExecutionInput,
): Promise<ProgramExecutionResult> {
  const wasm = await loadQuickJsWasmModule();
  let session: QuickJsWasiProgramSession | undefined;
  const vm = await QuickJS.create({
    wasm,
    memoryLimit: input.maxHeapBytes,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: () => session?.shouldInterrupt() ?? Date.now() > input.deadlineAt,
    wasi: discardOutput,
  });
  session = new QuickJsWasiProgramSession(vm, input);
  try {
    session.installHost();
    session.setup();
    return await session.run(input.code);
  } catch (error) {
    return {
      ok: false,
      error: describeProgramError(error, session.stopped),
    };
  } finally {
    session.dispose();
  }
}

if (!parentPort) {
  throw new Error('Browser program Worker requires a parent MessagePort.');
}

const port = parentPort;
const pendingOps = new Map<number, (resultJson: string) => void>();
let nextOpId = 0;
let started = false;
let opRoundTripMs = 0;

function post(message: WorkerMessage): void {
  port.postMessage(message);
}

async function handleStart(message: WorkerStartMessage): Promise<void> {
  let disposeFailure: string | undefined;
  const result = await executeProgramInQuickJsWasi({
    code: message.code,
    ...(message.argJson === undefined ? {} : { argJson: message.argJson }),
    ...(message.initialStateJson === undefined
      ? {}
      : { initialStateJson: message.initialStateJson }),
    maxHeapBytes: message.maxHeapBytes,
    deadlineAt: message.deadlineAt,
    onConsole: (line) => post({ type: 'console', line }),
    onDisposeFailed: (err) => {
      disposeFailure = err;
    },
    callOp: (opJson) =>
      new Promise<string>((resolve) => {
        nextOpId += 1;
        const id = nextOpId;
        const sentAt = performance.now();
        pendingOps.set(id, (resultJson) => {
          opRoundTripMs += performance.now() - sentAt;
          resolve(resultJson);
        });
        post({ type: 'op', id, opJson });
      }),
  });
  const extra = disposeFailure === undefined ? {} : { disposeFailure };
  if (result.ok) {
    post({
      type: 'done',
      ok: true,
      ...(result.valueJson === undefined ? {} : { valueJson: result.valueJson }),
      ...(result.state ? { state: result.state } : {}),
      opRoundTripMs,
      ...extra,
    });
    return;
  }
  post({
    type: 'done',
    ok: false,
    ...(result.error ? { error: result.error } : {}),
    ...(result.state ? { state: result.state } : {}),
    opRoundTripMs,
    ...extra,
  });
}

port.on('message', (raw: HostMessage) => {
  if (raw.type === 'start') {
    if (started) return;
    started = true;
    void handleStart(raw).catch((error) => {
      post({
        type: 'done',
        ok: false,
        error: {
          kind: 'guest',
          name: 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
        opRoundTripMs,
      });
    });
    return;
  }
  const resolver = pendingOps.get(raw.id);
  if (resolver) {
    pendingOps.delete(raw.id);
    resolver(raw.resultJson);
  }
});
