import { describe, expect, it, vi } from 'vitest';
import {
  formatProgramResume,
  formatProgramResumeClear,
  takeProgramResumeToken,
} from '../../src/tui/engine/program-resume.js';
import { StdinBuffer } from '../../src/tui/engine/stdin-buffer.js';
import {
  allocateImageId,
  detectCapabilities,
  hyperlink,
} from '../../src/tui/engine/terminal-image.js';
import { normalizeNativeShiftEnterInput, ProcessTerminal } from '../../src/tui/engine/terminal.js';

// W4 suite: upstream cases added between 48c8f322 and 5262a58d for the four
// terminal-layer modules (terminal, terminal-image, stdin-buffer,
// program-resume), plus the fork's L028/L036/L052/L054 guards that share
// these code paths.

const syncWrites = vi.hoisted(() => [] as Array<{ fd: number; data: string }>);

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeSync: (fd: number, data: string | Uint8Array) => {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf8');
      syncWrites.push({ fd, data: text });
      return Buffer.byteLength(text, 'utf8');
    },
  };
});

describe('terminal normalizeNativeShiftEnterInput', () => {
  it('rewrites CR to CSI-u Shift+Enter when Shift is pressed', () => {
    expect(normalizeNativeShiftEnterInput('\r', true, true)).toBe('\x1b[13;2u');
    expect(normalizeNativeShiftEnterInput('\r', true, false)).toBe('\r');
    expect(normalizeNativeShiftEnterInput('\r', false, true)).toBe('\r');
  });

  // #11559: some Apple Terminal setups send ESC+CR (Alt+Enter) for Shift+Enter.
  it('rewrites ESC+CR to CSI-u Shift+Enter when Shift is pressed', () => {
    expect(normalizeNativeShiftEnterInput('\x1b\r', true, true)).toBe('\x1b[13;2u');
    expect(normalizeNativeShiftEnterInput('\x1b\r', true, false)).toBe('\x1b\r');
    expect(normalizeNativeShiftEnterInput('\x1b\r', false, true)).toBe('\x1b\r');
  });

  it('leaves Return unchanged when native Shift detection is disabled', () => {
    expect(normalizeNativeShiftEnterInput('\r', false, true)).toBe('\r');
  });
});

describe('ProcessTerminal title', () => {
  it('replaces control characters so the title cannot end the OSC sequence', () => {
    const terminal = new ProcessTerminal();
    const writes: string[] = [];
    const previousWrite = process.stdout.write;

    process.stdout.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      terminal.setTitle('pi - work\x07\x1b]52;c;Zm9v\x07\u009b2J - repo');
      expect(writes).toEqual(['\x1b]0;pi - work ]52;c;Zm9v 2J - repo\x07']);
    } finally {
      process.stdout.write = previousWrite;
    }
  });
});

describe('ProcessTerminal restoreOnExit', () => {
  it('writes the mode resets synchronously around the caller sequences', () => {
    const terminal = new ProcessTerminal();
    syncWrites.length = 0;

    terminal.restoreOnExit('\x1b[?2031l\x1b[?25h', '\x1b[?1049l\x1b[?25h');

    expect(syncWrites).toHaveLength(1);
    // L028 focus reporting and the pin's bracketed paste reset, then the caller's suffix.
    expect(syncWrites[0]?.data).toBe(
      '\x1b[?2031l\x1b[?25h\x1b[?1004l\x1b[?2004l\x1b[?1049l\x1b[?25h',
    );
  });
});

const ENV_KEYS = [
  'TERM',
  'TERM_PROGRAM',
  'ORCA_IMAGE_PROTOCOL',
  'TERMINAL_EMULATOR',
  'COLORTERM',
  'TMUX',
  'KITTY_WINDOW_ID',
  'GHOSTTY_RESOURCES_DIR',
  'WEZTERM_PANE',
  'ITERM_SESSION_ID',
  'WT_SESSION',
  'ALACRITTY_WINDOW_ID',
  'CMUX_WORKSPACE_ID',
  'WARP_SESSION_ID',
  'WARP_TERMINAL_SESSION_UUID',
  'PI_HYPERLINKS',
  'PI_IMAGE_PROTOCOL',
  'PI_TRUE_COLOR',
];

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

describe('terminal-image detectCapabilities', () => {
  it("forces hyperlinks: false when TERM starts with 'screen'", () => {
    withEnv({ TERM: 'screen-256color' }, () => {
      const caps = detectCapabilities();
      expect(caps.hyperlinks).toBe(false);
      expect(caps.images).toBeNull();
    });
  });

  // #10618
  it('ignores an inherited COLORTERM under screen', () => {
    withEnv({ TERM: 'screen.xterm-256color', COLORTERM: 'truecolor' }, () => {
      expect(detectCapabilities().trueColor).toBe(false);
    });
    // A direct-color terminfo entry is set inside screen, so it still counts.
    withEnv({ TERM: 'screen-direct' }, () => {
      expect(detectCapabilities().trueColor).toBe(true);
    });
  });

  it('enables hyperlinks and Kitty images for Rex', () => {
    withEnv({ TERM_PROGRAM: 'rex', TERM: 'xterm-256color', KITTY_WINDOW_ID: '1' }, () => {
      const caps = detectCapabilities();
      expect(caps.hyperlinks).toBe(true);
      expect(caps.images).toBe('kitty');
      expect(caps.trueColor).toBe(true);
    });
    withEnv({ TERM_PROGRAM: 'rex', PI_HYPERLINKS: '0' }, () => {
      expect(detectCapabilities().hyperlinks).toBe(false);
    });
  });

  // #9329
  it('keeps images disabled for Orca without an image capability signal', () => {
    withEnv({ TERM_PROGRAM: 'Orca' }, () => {
      expect(detectCapabilities().images).toBeNull();
    });
  });

  it('enables images and hyperlinks for Orca advertising Kitty support', () => {
    withEnv({ TERM_PROGRAM: 'Orca', ORCA_IMAGE_PROTOCOL: 'kitty' }, () => {
      const caps = detectCapabilities();
      expect(caps.images).toBe('kitty');
      expect(caps.trueColor).toBe(true);
      expect(caps.hyperlinks).toBe(true);
    });
  });

  // #11777
  it('enables hyperlinks for Alacritty without TERM_PROGRAM', () => {
    withEnv({ TERM: 'alacritty', COLORTERM: 'truecolor' }, () => {
      expect(detectCapabilities()).toEqual({ images: null, trueColor: true, hyperlinks: true });
    });
    withEnv({ TERM: 'xterm-256color', COLORTERM: 'truecolor', ALACRITTY_WINDOW_ID: '1' }, () => {
      expect(detectCapabilities()).toEqual({ images: null, trueColor: true, hyperlinks: true });
    });
  });
});

describe('terminal-image Kitty image IDs', () => {
  // #12548: Konsole parses keys as signed 32-bit integers and reads larger IDs as 0.
  it('allocates IDs that fit a signed 32-bit integer', () => {
    const random = vi.spyOn(Math, 'random');
    try {
      random.mockReturnValue(0.999999999999);
      expect(allocateImageId()).toBe(0x7fffffff);
      random.mockReturnValue(0);
      expect(allocateImageId()).toBe(1);
    } finally {
      random.mockRestore();
    }
  });
});

describe('terminal-image hyperlink', () => {
  // #12475: wrapping re-opens a link on every line with the full URL.
  it('does not emit an OSC 8 sequence for URLs over 8192 characters', () => {
    const url = `https://example.com/path,data:${'x'.repeat(20_000)}`;
    expect(hyperlink(url, url)).toBe(url);
    expect(hyperlink('short', 'https://example.com/short')).toBe(
      '\x1b]8;;https://example.com/short\x1b\\short\x1b]8;;\x1b\\',
    );
  });
});

describe('stdin-buffer bracketed paste', () => {
  it('finds an end marker split across chunks at any position', () => {
    const input = '\x1b[200~ab\x1b[201~c';
    for (let chunkSize = 1; chunkSize <= input.length; chunkSize++) {
      const buffer = new StdinBuffer({ timeout: 10 });
      const pastes: string[] = [];
      const sequences: string[] = [];
      buffer.on('paste', (data) => pastes.push(data));
      buffer.on('data', (sequence) => sequences.push(sequence));
      for (let i = 0; i < input.length; i += chunkSize) {
        buffer.process(input.slice(i, i + chunkSize));
      }
      expect(pastes, `chunk size ${chunkSize}`).toEqual(['ab']);
      expect(sequences, `chunk size ${chunkSize}`).toEqual(['c']);
      buffer.destroy();
    }
  });

  it('keeps a large paste delivered in many chunks intact', () => {
    const buffer = new StdinBuffer({ timeout: 10 });
    const pastes: string[] = [];
    buffer.on('paste', (data) => pastes.push(data));
    const payload = 'x'.repeat(200_000);
    buffer.process('\x1b[200~');
    for (let i = 0; i < payload.length; i += 1000) {
      buffer.process(payload.slice(i, i + 1000));
    }
    buffer.process('\x1b[201~');
    expect(pastes).toEqual([payload]);
    buffer.destroy();
  });

  // L036: an unframed multiline text chunk is one paste, not CR-separated keys.
  it('emits an unframed multiline chunk as one paste (L036)', () => {
    const buffer = new StdinBuffer({ timeout: 10 });
    const pastes: string[] = [];
    const keys: string[] = [];
    buffer.on('paste', (data) => pastes.push(data));
    buffer.on('data', (sequence) => keys.push(sequence));
    buffer.process('line one\nline two\rend');
    expect(pastes).toEqual(['line one\nline two\rend']);
    expect(keys).toEqual([]);
    buffer.destroy();
  });

  it('keeps a standalone Enter as a key (L036 boundary)', () => {
    const buffer = new StdinBuffer({ timeout: 10 });
    const pastes: string[] = [];
    const keys: string[] = [];
    buffer.on('paste', (data) => pastes.push(data));
    buffer.on('data', (sequence) => keys.push(sequence));
    buffer.process('\r');
    expect(pastes).toEqual([]);
    expect(keys).toEqual(['\r']);
    buffer.destroy();
  });
});

describe('stdin-buffer sequence timeout', () => {
  // L054: the last millisecond of the timeout runs in a later event-loop turn.
  it('flushes a partial sequence after the configured timeout', async () => {
    const buffer = new StdinBuffer({ timeout: 20, escapeTimeout: 10 });
    const keys: string[] = [];
    buffer.on('data', (sequence) => keys.push(sequence));
    buffer.process('\x1b[');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(keys).toEqual(['\x1b[']);
    buffer.destroy();
  });
});

// Ported from the pinned upstream `program-resume.test.ts` (Pi cf419553da, OSC 7577).
// Token, pid and time of the examples in the spec, whose mac values are the real hashes.
const sender = { token: 'dummy-token-replace-me', pid: 74877, time: 1795543200 };

describe('program-resume formatProgramResume', () => {
  it("matches the spec's Neovim example", () => {
    expect(
      formatProgramResume(
        { argv: ['nvim', '-S', '/home/user/.local/state/nvim/sessions/8f2c1d.vim'] },
        sender,
      ),
    ).toBe(
      '\x1b]7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b\x1b\\',
    );
  });

  it("matches the spec's lazygit example with a cwd", () => {
    expect(formatProgramResume({ argv: ['lazygit'], cwd: '/home/user/src/project' }, sender)).toBe(
      '\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\',
    );
  });

  it("matches the spec's wrapper example", () => {
    expect(
      formatProgramResume({ argv: ['resume-wrap', 'ssh', 'devbox'] }, { ...sender, pid: 90412 }),
    ).toBe(
      '\x1b]7577;pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65\x1b\\',
    );
  });

  it('keeps empty arguments after the program', () => {
    expect(formatProgramResume({ argv: ['pi', ''] }, sender) ?? '').toMatch(/:argv=cGk=,:mac=/);
  });

  it('returns undefined for commands the protocol cannot carry', () => {
    const unreportable = [
      { argv: [] },
      { argv: [''] },
      { argv: ['./run.sh'] },
      { argv: ['bin/pi'] },
      { argv: ['-pi'] },
      { argv: ['pi', 'line\nbreak'] },
      { argv: ['pi', 'c1\u009bcontrol'] },
      { argv: ['pi', 'lone \ud800 surrogate'] },
      { argv: ['pi'], cwd: 'project' },
      { argv: ['pi'], cwd: '/tmp/\x1b' },
      { argv: ['pi', ...Array.from({ length: 64 }, () => 'x')] },
      { argv: ['pi', 'x'.repeat(2048)] },
    ];
    for (const command of unreportable) {
      expect(formatProgramResume(command, sender), JSON.stringify(command)).toBeUndefined();
    }
    expect(
      formatProgramResume({ argv: ['/usr/local/bin/pi'], cwd: '/' }, sender),
    ).not.toBeUndefined();
  });
});

describe('program-resume formatProgramResumeClear', () => {
  it("matches the spec's Neovim clear example", () => {
    expect(formatProgramResumeClear(sender)).toBe(
      '\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\',
    );
  });
});

describe('program-resume takeProgramResumeToken', () => {
  it('returns the token and removes it from the environment', () => {
    const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: 'abc', PATH: '/bin' };
    expect(takeProgramResumeToken(env)).toBe('abc');
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('treats a missing or empty token as no support', () => {
    const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: '' };
    expect(takeProgramResumeToken(env)).toBeUndefined();
    expect(env).toEqual({});
    expect(takeProgramResumeToken({})).toBeUndefined();
  });
});
