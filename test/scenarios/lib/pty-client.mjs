// Reusable POSIX PTY harness backed by Python 3 stdlib + @xterm/headless
// (zero new npm dependencies). Runs `node <world.cliPath> ...` inside a real
// controlling pseudo-terminal on macOS and Linux with real TIOCSWINSZ + SIGWINCH
// resize, full VT100/xterm-256color/alt-screen 2D emulation, SGR 1006 mouse
// injection, and orphan-free teardown.
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { StringDecoder } from 'node:string_decoder';
import { mergeEnv } from './world.mjs';

function loadXtermTerminal() {
  const candidates = [
    new URL('../../../third_party/pi-mono/packages/tui/package.json', import.meta.url),
    import.meta.url,
  ];
  let lastError;
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      const mod = req('@xterm/headless');
      const TerminalCtor = mod?.Terminal ?? mod?.default?.Terminal;
      if (typeof TerminalCtor === 'function') return TerminalCtor;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(
    `Unable to resolve @xterm/headless from third_party/pi-mono/packages/tui or local node_modules: ${lastError?.message ?? 'unknown error'}`,
  );
}

const XtermTerminal = loadXtermTerminal();

const KEY_SEQUENCES = Object.freeze({
  enter: '\r',
  tab: '\t',
  esc: '\x1b',
  escape: '\x1b',
  'ctrl-c': '\x03',
  'ctrl-o': '\x0f',
  'ctrl-d': '\x04',
  up: '\x1b[A',
  down: '\x1b[B',
  backspace: '\x7f',
});

const PYTHON_PTY_DRIVER = String.raw`
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

child_pid = -1

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()

def set_winsize(fd, rows, cols):
    winsize = struct.pack("HHHH", max(1, int(rows)), max(1, int(cols)), 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)

def signal_child(pid, sig):
    if pid <= 0:
        return
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            pass

def on_helper_term(signum, frame):
    signal_child(child_pid, signal.SIGKILL)
    os._exit(128 + signum)

signal.signal(signal.SIGTERM, on_helper_term)
signal.signal(signal.SIGINT, on_helper_term)

def reap_nonblocking(pid):
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            return status
    except ChildProcessError:
        return 0
    return None

def decode_wait_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status), None
    if os.WIFSIGNALED(status):
        sig_num = os.WTERMSIG(status)
        try:
            sig_name = signal.Signals(sig_num).name
        except Exception:
            sig_name = f"SIG{sig_num}"
        return None, sig_name
    return None, None

def drain_master(master_fd):
    while True:
        try:
            chunk = os.read(master_fd, 65536)
        except BlockingIOError:
            return True
        except OSError as err:
            if err.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                return True
            return False
        if not chunk:
            return False
        emit({"event": "data", "b64": base64.b64encode(chunk).decode("ascii")})

def main():
    global child_pid
    cfg = json.loads(sys.argv[1])
    cmd = cfg["cmd"]
    cwd = cfg["cwd"]
    cols = int(cfg["cols"])
    rows = int(cfg["rows"])

    master_fd, slave_fd = pty.openpty()
    set_winsize(slave_fd, rows, cols)

    pid = os.fork()
    if pid == 0:
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            set_winsize(slave_fd, rows, cols)
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            os.chdir(cwd)
            os.execvp(cmd[0], cmd)
        except BaseException as exc:
            try:
                os.write(2, f"pty exec failed: {exc}\n".encode("utf-8", "replace"))
            except OSError:
                pass
            os._exit(127)

    child_pid = pid
    os.close(slave_fd)
    os.set_blocking(master_fd, False)
    stdin_fd = sys.stdin.fileno()
    os.set_blocking(stdin_fd, False)

    emit({"event": "ready", "pid": pid})

    stdin_buf = b""
    write_queue = bytearray()
    master_open = True
    stdin_open = True
    exit_status = None
    closing = False
    close_deadline = None

    while master_open or exit_status is None:
        rlist = []
        wlist = []
        if master_open:
            rlist.append(master_fd)
            if write_queue:
                wlist.append(master_fd)
        if stdin_open:
            rlist.append(stdin_fd)

        if rlist or wlist:
            try:
                readable, writable, _ = select.select(rlist, wlist, [], 0.05)
            except InterruptedError:
                continue
        else:
            readable, writable = [], []
            time.sleep(0.01)

        if master_open and master_fd in writable and write_queue:
            try:
                written = os.write(master_fd, write_queue)
                if written > 0:
                    del write_queue[:written]
            except BlockingIOError:
                pass
            except OSError:
                write_queue.clear()
                master_open = False

        if master_open and master_fd in readable:
            if not drain_master(master_fd):
                master_open = False

        if stdin_open and stdin_fd in readable:
            while True:
                try:
                    data = os.read(stdin_fd, 65536)
                except BlockingIOError:
                    break
                except OSError:
                    data = b""
                if not data:
                    stdin_open = False
                    if not closing and exit_status is None:
                        closing = True
                        signal_child(pid, signal.SIGTERM)
                        close_deadline = time.monotonic() + 1.0
                    break
                stdin_buf += data

            while b"\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line.decode("utf-8"))
                except Exception:
                    continue
                op = msg.get("op")
                if op == "write" and master_open:
                    write_queue.extend(base64.b64decode(msg["b64"]))
                elif op == "resize" and master_open:
                    try:
                        set_winsize(master_fd, msg["rows"], msg["cols"])
                        signal_child(pid, signal.SIGWINCH)
                    except OSError:
                        pass
                elif op == "signal":
                    sig = getattr(signal, str(msg.get("sig", "")), None)
                    if sig is not None:
                        signal_child(pid, sig)
                elif op == "close":
                    if not closing and exit_status is None:
                        closing = True
                        signal_child(pid, signal.SIGTERM)
                        close_deadline = time.monotonic() + float(msg.get("graceSec", 1.5))

        if exit_status is None:
            st = reap_nonblocking(pid)
            if st is not None:
                exit_status = st

        if closing and exit_status is None and close_deadline is not None:
            if time.monotonic() >= close_deadline:
                signal_child(pid, signal.SIGKILL)
                close_deadline = time.monotonic() + 1.0

        if exit_status is not None and master_open:
            drain_master(master_fd)
            master_open = False

    try:
        os.close(master_fd)
    except OSError:
        pass

    if exit_status is None:
        try:
            _, exit_status = os.waitpid(pid, 0)
        except ChildProcessError:
            exit_status = 0

    code, sig_name = decode_wait_status(exit_status)
    emit({"event": "exit", "code": code, "signal": sig_name})

if __name__ == "__main__":
    main()
`;

/**
 * Strip ANSI / OSC / CSI / DCS / APC escape sequences from raw terminal stream
 * output while preserving UTF-8 text (including ZWJ emoji and Unicode).
 */
export function stripAnsi(raw) {
  let text = String(raw ?? '');
  // OSC: ESC ] ... (BEL or ST)
  text = text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/gu, '');
  // DCS / SOS / PM / APC: ESC [PX^_] ... (ST or BEL)
  text = text.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)/gu, '');
  // Cursor positioning / movement: keep visual separation between cells and rows.
  text = text.replace(/\x1b\[\d*;\d*[Hf]/gu, '\n');
  text = text.replace(/\x1b\[\d*[ABEF]/gu, '\n');
  text = text.replace(/\x1b\[(\d*)C/gu, (_m, n) => ' '.repeat(Math.min(Number(n || 1), 16)));
  text = text.replace(/\x1b\[\d*G/gu, ' ');
  // Remaining CSI sequences.
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/gu, '');
  // Character set selection & two-byte ESC sequences.
  text = text.replace(/\x1b[()][A-Z0-9]/gu, '');
  text = text.replace(/\x1b[@-Z\\-_]/gu, '');
  // Normalize carriage returns.
  text = text.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n');
  // Strip remaining ASCII C0 controls except \n and \t.
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '');
  return text;
}

/**
 * Map a UTF-16 string offset in `line.translateToString(true)` to a 1-based
 * terminal column coordinate in `@xterm/headless` (wide-glyph & ZWJ aware).
 */
function stringOffsetToColumn(line, targetOffset) {
  if (!line) return targetOffset + 1;
  let offset = 0;
  for (let x = 0; x < line.length; x += 1) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars();
    const cellLen = chars.length > 0 ? chars.length : 1;
    if (targetOffset < offset + cellLen) {
      return x + 1;
    }
    offset += cellLen;
  }
  return Math.max(1, targetOffset + 1);
}

/**
 * Spawn `node <world.cliPath> ...args` inside a real POSIX pseudo-terminal
 * driven by a small Python 3 stdlib helper and emulated by `@xterm/headless`.
 */
export async function spawnTuiPty(world, args = [], opts = {}) {
  if (process.platform === 'win32') {
    throw new Error('spawnTuiPty requires a POSIX platform (darwin or linux)');
  }

  const initialCols = Number.isInteger(opts.cols) && opts.cols > 0 ? opts.cols : 80;
  const initialRows = Number.isInteger(opts.rows) && opts.rows > 0 ? opts.rows : 24;
  const scrollback = Number.isInteger(opts.scrollback) && opts.scrollback >= 0 ? opts.scrollback : 2000;
  const cwd = opts.cwd ?? world.workspace;
  const pythonBin = opts.python ?? process.env.PYTHON3 ?? 'python3';
  const env = mergeEnv(world.env, {
    TERM: world.env?.TERM || 'xterm-256color',
    COLORTERM: world.env?.COLORTERM || 'truecolor',
    COLUMNS: String(initialCols),
    LINES: String(initialRows),
    ...(opts.env ?? {}),
  });

  const term = new XtermTerminal({
    cols: initialCols,
    rows: initialRows,
    scrollback,
    allowProposedApi: true,
  });

  const configPayload = JSON.stringify({
    cmd: [process.execPath, world.cliPath, ...args],
    cwd,
    cols: initialCols,
    rows: initialRows,
  });

  const helper = spawn(pythonBin, ['-u', '-c', PYTHON_PTY_DRIVER, configPayload], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const unregisterChild = world._registerChild?.(helper);

  const decoder = new StringDecoder('utf8');
  let currentCols = initialCols;
  let currentRows = initialRows;
  let rawOutput = '';
  let cleanCache = null;
  let helperStdoutBuf = '';
  let helperStderr = '';
  let childPid = null;
  let exited = false;
  let exitInfo = null;
  let closed = false;
  let termDisposed = false;
  let pendingTermWrites = 0;
  let disposedSnapshot = null;

  const waiters = new Set();
  const screenWaiters = new Set();
  let flushWaiters = [];

  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  function getOutput() {
    return rawOutput;
  }

  function getCleanOutput() {
    if (cleanCache === null) cleanCache = stripAnsi(rawOutput);
    return cleanCache;
  }

  function readViewportLines() {
    if (termDisposed) return disposedSnapshot ? [...disposedSnapshot.viewport] : [];
    const buf = term.buffer.active;
    const baseY = buf.baseY;
    const lines = [];
    for (let i = 0; i < term.rows; i += 1) {
      const line = buf.getLine(baseY + i);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines;
  }

  function readViewportWidths() {
    if (termDisposed) return disposedSnapshot ? [...disposedSnapshot.viewportWidths] : [];
    const buf = term.buffer.active;
    const baseY = buf.baseY;
    const widths = [];
    for (let i = 0; i < term.rows; i += 1) {
      const line = buf.getLine(baseY + i);
      if (!line) {
        widths.push(0);
        continue;
      }
      let usedCols = 0;
      for (let x = line.length - 1; x >= 0; x -= 1) {
        const cell = line.getCell(x);
        if (!cell) continue;
        const w = cell.getWidth();
        if (w === 0) continue;
        const ch = cell.getChars();
        if (ch !== '' && ch !== ' ') {
          usedCols = x + w;
          break;
        }
      }
      widths.push(usedCols);
    }
    return widths;
  }

  function readScrollbackLines() {
    if (termDisposed) return disposedSnapshot ? [...disposedSnapshot.scrollback] : [];
    const buf = term.buffer.active;
    const total = Math.min(buf.length, buf.baseY + term.rows);
    const lines = [];
    for (let y = 0; y < total; y += 1) {
      const line = buf.getLine(y);
      lines.push(line ? line.translateToString(true) : '');
    }
    return lines;
  }

  function getScreen() {
    return readViewportLines().join('\n');
  }

  function getBufferType() {
    if (termDisposed) return disposedSnapshot?.bufferType ?? 'normal';
    return term.buffer.active.type === 'alternate' ? 'alternate' : 'normal';
  }

  function getCursor() {
    if (termDisposed) return disposedSnapshot ? { ...disposedSnapshot.cursor } : { x: 0, y: 0 };
    const buf = term.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY };
  }

  function renderScreenshot() {
    const lines = readViewportLines();
    const cur = getCursor();
    const bufType = getBufferType();
    const header = ` PTY ${currentCols}x${currentRows} | buffer=${bufType} | cursor=(${cur.x},${cur.y}) `;
    const innerWidth = Math.max(currentCols, header.length + 2);
    const topBorder = `┌─${header}${'─'.repeat(Math.max(0, innerWidth - header.length - 1))}┐`;
    const bottomBorder = `└${'─'.repeat(innerWidth)}┘`;
    const rowNumWidth = String(lines.length).length;
    const body = lines.map((rowText, idx) => {
      const num = String(idx + 1).padStart(rowNumWidth, '0');
      return `│ ${num} │ ${rowText}`;
    });
    return [topBorder, ...body, bottomBorder].join('\n');
  }

  function flushScreen() {
    if (termDisposed || pendingTermWrites === 0) return Promise.resolve();
    return new Promise((resolve) => {
      flushWaiters.push(resolve);
    });
  }

  function notifyFlushWaiters() {
    if (pendingTermWrites === 0 && flushWaiters.length > 0) {
      const list = flushWaiters;
      flushWaiters = [];
      for (const resolve of list) resolve();
    }
  }

  function enqueueTermWrite(text) {
    if (termDisposed || !text) return;
    pendingTermWrites += 1;
    term.write(text, () => {
      pendingTermWrites = Math.max(0, pendingTermWrites - 1);
      checkScreenWaiters();
      notifyFlushWaiters();
    });
  }

  function checkWaiters() {
    if (waiters.size === 0) return;
    for (const waiter of [...waiters]) {
      const haystack = waiter.raw ? getOutput() : getCleanOutput();
      const slice = waiter.since > 0 ? haystack.slice(waiter.since) : haystack;
      let matched = false;
      try {
        matched = waiter.predicate(slice, haystack);
      } catch (error) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(error);
        continue;
      }
      if (matched) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(slice);
      }
    }
  }

  function checkScreenWaiters() {
    if (screenWaiters.size === 0) return;
    const lines = readViewportLines();
    const screenText = lines.join('\n');
    for (const waiter of [...screenWaiters]) {
      let matched = false;
      try {
        matched = waiter.predicate(screenText, lines);
      } catch (error) {
        screenWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(error);
        continue;
      }
      if (matched) {
        screenWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(screenText);
      }
    }
  }

  function rejectPendingWaitersOnExit(info) {
    checkWaiters();
    for (const waiter of [...waiters]) {
      waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(
          `PTY child exited (code=${info.code}, signal=${info.signal}) before matching ${waiter.label}\n` +
            `cleanOutput (tail): ${getCleanOutput().slice(-2000)}\n` +
            (helperStderr ? `helper stderr: ${helperStderr.slice(-1000)}\n` : ''),
        ),
      );
    }

    const settleScreenWaiters = () => {
      checkScreenWaiters();
      for (const waiter of [...screenWaiters]) {
        screenWaiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(
            `PTY child exited (code=${info.code}, signal=${info.signal}) before screen matched ${waiter.label}\n` +
              `${renderScreenshot()}\n` +
              (helperStderr ? `helper stderr: ${helperStderr.slice(-1000)}\n` : ''),
          ),
        );
      }
    };
    if (pendingTermWrites > 0 && !termDisposed) {
      void flushScreen().then(settleScreenWaiters);
    } else {
      settleScreenWaiters();
    }
  }

  function finishExit(info) {
    if (exited) return;
    const remainder = decoder.end();
    if (remainder) {
      rawOutput += remainder;
      cleanCache = null;
      enqueueTermWrite(remainder);
    }
    exited = true;
    exitInfo = info;
    rejectPendingWaitersOnExit(info);
    resolveExit(info);
  }

  function sendOp(payload) {
    if (exited || helper.stdin.destroyed || !helper.stdin.writable) return false;
    try {
      helper.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  helper.stdin.on('error', () => {});
  helper.stderr.setEncoding('utf8');
  helper.stderr.on('data', (chunk) => {
    helperStderr += chunk;
  });

  helper.stdout.setEncoding('utf8');
  helper.stdout.on('data', (chunk) => {
    helperStdoutBuf += chunk;
    while (helperStdoutBuf.includes('\n')) {
      const nl = helperStdoutBuf.indexOf('\n');
      const line = helperStdoutBuf.slice(0, nl);
      helperStdoutBuf = helperStdoutBuf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event === 'ready') {
        childPid = msg.pid;
        resolveReady(childPid);
      } else if (msg.event === 'data') {
        const bytes = Buffer.from(msg.b64, 'base64');
        const decoded = decoder.write(bytes);
        if (decoded) {
          rawOutput += decoded;
          cleanCache = null;
          enqueueTermWrite(decoded);
          checkWaiters();
        }
      } else if (msg.event === 'exit') {
        finishExit({ code: msg.code ?? null, signal: msg.signal ?? null });
      }
    }
  });

  helper.once('error', (error) => {
    rejectReady(error);
    unregisterChild?.();
    finishExit({ code: null, signal: null });
  });

  helper.once('close', (code, signal) => {
    unregisterChild?.();
    if (childPid === null) {
      rejectReady(
        new Error(
          `PTY helper exited before ready (code=${code}, signal=${signal}): ${helperStderr.slice(-2000)}`,
        ),
      );
    }
    finishExit(exitInfo ?? { code: code ?? null, signal: signal ?? null });
  });

  function write(data) {
    if (exited) {
      throw new Error(
        `Cannot write to exited PTY (code=${exitInfo?.code}, signal=${exitInfo?.signal})`,
      );
    }
    const buf =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.isBuffer(data)
          ? data
          : Buffer.from(data);
    sendOp({ op: 'write', b64: buf.toString('base64') });
  }

  function sendKey(name) {
    const normalized = String(name ?? '').trim().toLowerCase();
    const seq = KEY_SEQUENCES[normalized];
    if (seq === undefined) {
      throw new Error(
        `Unknown PTY key "${name}". Supported keys: ${Object.keys(KEY_SEQUENCES).join(', ')}`,
      );
    }
    write(seq);
  }

  function resize(nextCols, nextRows) {
    const c = Math.max(1, Math.floor(Number(nextCols)));
    const r = Math.max(1, Math.floor(Number(nextRows)));
    if (!Number.isFinite(c) || !Number.isFinite(r)) {
      throw new TypeError(`Invalid PTY dimensions: cols=${nextCols}, rows=${nextRows}`);
    }
    currentCols = c;
    currentRows = r;
    if (!termDisposed) {
      term.resize(c, r);
    }
    sendOp({ op: 'resize', cols: c, rows: r });
    checkScreenWaiters();
  }

  function findText(matcher) {
    if (typeof matcher !== 'string' && !(matcher instanceof RegExp)) {
      throw new TypeError('findText matcher must be a string or RegExp');
    }
    if (termDisposed) {
      const lines = readViewportLines();
      for (let i = 0; i < lines.length; i += 1) {
        const idx = matchIndexInLine(lines[i], matcher);
        if (idx >= 0) return { row: i + 1, col: idx + 1 };
      }
      return null;
    }
    const buf = term.buffer.active;
    const baseY = buf.baseY;
    for (let i = 0; i < term.rows; i += 1) {
      const line = buf.getLine(baseY + i);
      if (!line) continue;
      const text = line.translateToString(true);
      const idx = matchIndexInLine(text, matcher);
      if (idx >= 0) {
        return { row: i + 1, col: stringOffsetToColumn(line, idx) };
      }
    }
    return null;
  }

  function click(col, row, button = 0) {
    const c = Math.max(1, Math.floor(Number(col)));
    const r = Math.max(1, Math.floor(Number(row)));
    const b = Math.max(0, Math.floor(Number(button)));
    if (!Number.isFinite(c) || !Number.isFinite(r) || !Number.isFinite(b)) {
      throw new TypeError(`Invalid SGR mouse click arguments: col=${col}, row=${row}, button=${button}`);
    }
    write(`\x1b[<${b};${c};${r}M\x1b[<${b};${c};${r}m`);
  }

  function clickText(matcher, button = 0) {
    const pos = findText(matcher);
    if (!pos) {
      const label = typeof matcher === 'string' ? JSON.stringify(matcher) : String(matcher);
      throw new Error(`clickText could not find ${label} in viewport\n${renderScreenshot()}`);
    }
    click(pos.col, pos.row, button);
    return pos;
  }

  function scroll(direction, col, row) {
    const dir = String(direction ?? '').trim().toLowerCase();
    if (dir !== 'up' && dir !== 'down') {
      throw new TypeError(`Invalid scroll direction "${direction}". Expected "up" or "down".`);
    }
    const code = dir === 'up' ? 64 : 65;
    const c = Math.max(
      1,
      Math.floor(col !== undefined ? Number(col) : Math.max(1, Math.floor(currentCols / 2))),
    );
    const r = Math.max(
      1,
      Math.floor(row !== undefined ? Number(row) : Math.max(1, Math.floor(currentRows / 2))),
    );
    write(`\x1b[<${code};${c};${r}M`);
  }

  function waitFor(matcher, timeoutMsOrOpts = 15000, maybeOpts) {
    const opts =
      typeof timeoutMsOrOpts === 'number'
        ? { timeoutMs: timeoutMsOrOpts, ...(maybeOpts ?? {}) }
        : { ...(timeoutMsOrOpts ?? {}) };
    const timeoutMs = opts.timeoutMs ?? 15000;
    const raw = Boolean(opts.raw);
    const since = Number.isInteger(opts.since) && opts.since > 0 ? opts.since : 0;

    const { predicate, label } = normalizeTextMatcher(matcher, 'waitFor');

    const currentFull = raw ? getOutput() : getCleanOutput();
    const currentSlice = since > 0 ? currentFull.slice(since) : currentFull;
    if (predicate(currentSlice, currentFull)) {
      return Promise.resolve(currentSlice);
    }
    if (exited) {
      return Promise.reject(
        new Error(
          `PTY child already exited (code=${exitInfo?.code}, signal=${exitInfo?.signal}) without matching ${label}\n` +
            `cleanOutput (tail): ${getCleanOutput().slice(-2000)}`,
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const waiter = { predicate, label, raw, since, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        const tail = (raw ? getOutput() : getCleanOutput()).slice(-2500);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for PTY output matching ${label}\n` +
              `output (tail, ${raw ? 'raw' : 'clean'}):\n${tail}\n` +
              (helperStderr ? `helper stderr: ${helperStderr.slice(-1000)}` : ''),
          ),
        );
      }, timeoutMs);
      waiter.timer.unref?.();
      waiters.add(waiter);
    });
  }

  async function waitForScreen(matcher, timeoutMsOrOpts = 15000) {
    const opts =
      typeof timeoutMsOrOpts === 'number'
        ? { timeoutMs: timeoutMsOrOpts }
        : { ...(timeoutMsOrOpts ?? {}) };
    const timeoutMs = opts.timeoutMs ?? 15000;
    const { predicate, label } = normalizeTextMatcher(matcher, 'waitForScreen');

    await flushScreen();

    const initialLines = readViewportLines();
    const initialScreen = initialLines.join('\n');
    if (predicate(initialScreen, initialLines)) {
      return initialScreen;
    }
    if (exited) {
      throw new Error(
        `PTY child already exited (code=${exitInfo?.code}, signal=${exitInfo?.signal}) without screen matching ${label}\n` +
          `${renderScreenshot()}`,
      );
    }

    return await new Promise((resolve, reject) => {
      const waiter = { predicate, label, resolve, reject, timer: undefined };
      waiter.timer = setTimeout(() => {
        screenWaiters.delete(waiter);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for PTY screen matching ${label}\n` +
              `${renderScreenshot()}\n` +
              (helperStderr ? `helper stderr: ${helperStderr.slice(-1000)}` : ''),
          ),
        );
      }, timeoutMs);
      waiter.timer.unref?.();
      screenWaiters.add(waiter);
    });
  }

  async function waitForExit(timeoutMs = 10000) {
    if (exited) return exitInfo;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for PTY exit (pid=${childPid})\n` +
              `${renderScreenshot()}\n` +
              `cleanOutput (tail):\n${getCleanOutput().slice(-2000)}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      exitPromise.then((info) => {
        clearTimeout(timer);
        resolve(info);
      });
    });
  }

  async function close(timeoutMs = 5000) {
    if (closed) return exitInfo ?? { code: null, signal: null };
    closed = true;
    unregisterCloser?.();

    if (!exited) {
      const graceSec = Math.max(0.2, Math.min(2.0, timeoutMs / 1000 / 2));
      sendOp({ op: 'close', graceSec });
      try {
        helper.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      const settled = await raceTimeout(exitPromise, timeoutMs);
      if (!settled && !exited) {
        try {
          helper.kill('SIGTERM');
        } catch {
          // Ignore.
        }
        const termed = await raceTimeout(exitPromise, 1500);
        if (!termed && !exited) {
          try {
            helper.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          await raceTimeout(exitPromise, 1000);
        }
      }
    } else {
      try {
        helper.stdin.end();
      } catch {
        // Ignore.
      }
    }

    if (helper.exitCode === null && helper.signalCode === null) {
      await raceTimeout(
        new Promise((resolve) => helper.once('close', resolve)),
        1500,
      );
      if (helper.exitCode === null && helper.signalCode === null) {
        try {
          helper.kill('SIGKILL');
        } catch {
          // Ignore.
        }
      }
    }
    helper.stdout?.destroy();
    helper.stderr?.destroy();

    if (!termDisposed) {
      await raceTimeout(flushScreen(), 500);
      disposedSnapshot = {
        viewport: readViewportLines(),
        viewportWidths: readViewportWidths(),
        scrollback: readScrollbackLines(),
        bufferType: getBufferType(),
        cursor: getCursor(),
      };
      termDisposed = true;
      pendingTermWrites = 0;
      notifyFlushWaiters();
      try {
        term.dispose();
      } catch {
        // Best-effort headless terminal disposal.
      }
    }

    return exitInfo ?? { code: null, signal: null };
  }

  const handle = {
    get pid() {
      return childPid;
    },
    get cols() {
      return currentCols;
    },
    get rows() {
      return currentRows;
    },
    get exited() {
      return exited;
    },
    get exitInfo() {
      return exitInfo;
    },
    get helperStderr() {
      return helperStderr;
    },
    write,
    sendKey,
    resize,
    output: getOutput,
    cleanOutput: getCleanOutput,
    flushScreen,
    viewportLines: readViewportLines,
    viewportWidths: readViewportWidths,
    scrollbackLines: readScrollbackLines,
    screen: getScreen,
    bufferType: getBufferType,
    cursor: getCursor,
    findText,
    click,
    clickText,
    scroll,
    screenshot: renderScreenshot,
    waitFor,
    waitForScreen,
    waitForExit,
    close,
  };

  const unregisterCloser = world._registerCloser?.(() => handle.close(3000));

  const readyTimeoutMs = opts.readyTimeoutMs ?? 10000;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out after ${readyTimeoutMs}ms waiting for PTY helper to spawn child\n` +
              `helper stderr: ${helperStderr.slice(-2000)}`,
          ),
        );
      }, readyTimeoutMs);
      timer.unref?.();
      readyPromise.then(
        (pid) => {
          clearTimeout(timer);
          resolve(pid);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  } catch (error) {
    await handle.close(1000);
    throw error;
  }

  return handle;
}

function normalizeTextMatcher(matcher, fnName) {
  if (typeof matcher === 'string') {
    return {
      predicate: (text) => text.includes(matcher),
      label: JSON.stringify(matcher),
    };
  }
  if (matcher instanceof RegExp) {
    return {
      predicate: (text) => matcher.test(text),
      label: String(matcher),
    };
  }
  if (typeof matcher === 'function') {
    return {
      predicate: matcher,
      label: matcher.name || 'predicate',
    };
  }
  throw new TypeError(`${fnName} matcher must be a string, RegExp, or function`);
}

function matchIndexInLine(lineText, matcher) {
  if (typeof matcher === 'string') {
    return lineText.indexOf(matcher);
  }
  const re = matcher.flags.includes('g')
    ? new RegExp(matcher.source, matcher.flags.replace(/g/gu, ''))
    : matcher;
  const match = re.exec(lineText);
  return match ? match.index : -1;
}

function raceTimeout(promise, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}
