/**
 * W4 (§4.6): the honest daemon-connection line on the TUI status line —
 * plain text in a non-`ready` daemon state, nothing on the default
 * in-process path, and it renders even over a deliberately blanked
 * status line (an exception state is not a configurable item).
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest';

import { TuiStatusLine } from '../../src/tui/shell/chrome.js';
import type { TuiShellState } from '../../src/tui/shell/contracts.js';

function state(daemonConnection?: TuiShellState['daemonConnection']): TuiShellState {
  return {
    version: '0.0.0-test',
    workspace: '/repo',
    runtimeStatus: 'ready',
    statusLineItems: ['current-dir'],
    ...(daemonConnection !== undefined ? { daemonConnection } : {}),
  };
}

const render = (daemonConnection?: TuiShellState['daemonConnection']): string[] =>
  new TuiStatusLine(state(daemonConnection)).render(120).map((line) => strip(line));

function strip(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\u001B\[[0-9;]*m/g, '');
}

describe('daemon connection status line (W4 §4.6)', () => {
  it('the default in-process path renders no daemon line', () => {
    const lines = render(undefined);
    expect(lines.join('\n')).not.toContain('daemon');
  });

  it('a ready daemon renders no daemon line (no news is no line)', () => {
    expect(render('ready').join('\n')).not.toContain('daemon');
  });

  it('reconnecting is an honest text line, never a spinner', () => {
    const lines = render('reconnecting');
    expect(lines.join('\n')).toContain('daemon: reconnecting…');
  });

  it('connecting, offline and closed states render their labels', () => {
    expect(render('connecting').join('\n')).toContain('daemon: connecting…');
    expect(render('disconnected').join('\n')).toContain('daemon offline');
    expect(render('closed').join('\n')).toContain('daemon disconnected');
  });

  it('the daemon line renders even over a deliberately blanked status line', () => {
    const blank = { ...state('reconnecting'), statusLineItems: [] };
    const lines = new TuiStatusLine(blank).render(120).map((line) => strip(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('daemon: reconnecting…');
  });
});

describe('non-master window status bar indicator', () => {
  const renderWith = (
    overrides: Partial<TuiShellState>,
    width = 120,
  ): string[] =>
    new TuiStatusLine({
      version: '0.0.0-test',
      workspace: '/repo',
      runtimeStatus: 'ready',
      statusLineItems: ['current-dir', 'approval-mode'],
      permissionMode: 'default',
      ...overrides,
    })
      .render(width)
      .map((line) => strip(line));

  const withLocale = <T>(locale: string, fn: () => T): T => {
    const spy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ locale } as Intl.ResolvedDateTimeFormatOptions);
    try {
      return fn();
    } finally {
      spy.mockRestore();
    }
  };

  it('renders nothing extra when isMaster is true or sessionOwnership is undefined', () => {
    const baseline = renderWith({});
    const master = renderWith({
      sessionOwnership: {
        sessionId: 'sess-1',
        isMaster: true,
        otherWindows: 1,
        pendingDecision: 'questionnaire',
      },
    });
    expect(master).toEqual(baseline);
    expect(baseline.join('\n')).not.toContain('Not master');
    expect(baseline.join('\n')).not.toContain('Standby');
  });

  it('prepends the default non-master indicator in EN and ZH', () => {
    const ownership = {
      sessionId: 'sess-1',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: null,
    } as const;

    const en = withLocale('en-US', () => renderWith({ sessionOwnership: ownership }));
    expect(en.join('\n')).toContain('Not master · other window owns turns');
    expect(en.at(-1)?.startsWith('Not master · other window owns turns')).toBe(true);

    const zh = withLocale('zh-CN', () => renderWith({ sessionOwnership: ownership }));
    expect(zh.join('\n')).toContain('非主窗口 · 其他窗口持有会话');
  });

  it('shows specific questionnaire and permission non-master indicators in EN and ZH', () => {
    const questionnaire = {
      sessionId: 'sess-1',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: 'questionnaire' as const,
    };
    const permission = {
      sessionId: 'sess-1',
      isMaster: false,
      otherWindows: 1,
      pendingDecision: 'permission' as const,
    };

    expect(
      withLocale('en-US', () => renderWith({ sessionOwnership: questionnaire })).join('\n'),
    ).toContain('Not master · question in other window');
    expect(
      withLocale('zh-CN', () => renderWith({ sessionOwnership: questionnaire })).join('\n'),
    ).toContain('非主窗口 · 其他窗口有待回答问题');

    expect(
      withLocale('en-US', () => renderWith({ sessionOwnership: permission })).join('\n'),
    ).toContain('Not master · approval in other window');
    expect(
      withLocale('zh-CN', () => renderWith({ sessionOwnership: permission })).join('\n'),
    ).toContain('非主窗口 · 其他窗口有待确认权限');
  });

  it('preserves the non-master indicator on narrow terminals instead of dropping it', () => {
    const defaultNarrow = withLocale('en-US', () =>
      renderWith(
        {
          sessionOwnership: {
            sessionId: 'sess-1',
            isMaster: false,
            otherWindows: 1,
          },
        },
        14,
      ),
    );
    expect(defaultNarrow.join('\n')).toContain('Standby');

    const questionNarrow = withLocale('en-US', () =>
      renderWith(
        {
          sessionOwnership: {
            sessionId: 'sess-1',
            isMaster: false,
            otherWindows: 1,
            pendingDecision: 'questionnaire',
          },
        },
        16,
      ),
    );
    expect(questionNarrow.join('\n')).toContain('Other window');

    const zhNarrow = withLocale('zh-CN', () =>
      renderWith(
        {
          sessionOwnership: {
            sessionId: 'sess-1',
            isMaster: false,
            otherWindows: 1,
            pendingDecision: 'permission',
          },
        },
        12,
      ),
    );
    expect(zhNarrow.join('\n')).toContain('他窗待定');
  });

  it('still renders a compact non-master line when tui.statusLine is deliberately blanked', () => {
    const alone = withLocale('en-US', () =>
      renderWith({
        statusLineItems: [],
        sessionOwnership: {
          sessionId: 'sess-1',
          isMaster: false,
          otherWindows: 1,
          pendingDecision: 'questionnaire',
        },
      }),
    );
    expect(alone).toHaveLength(1);
    expect(alone[0]).toContain('Not master · question in other window');

    const withDaemon = withLocale('en-US', () =>
      renderWith({
        statusLineItems: [],
        daemonConnection: 'reconnecting',
        sessionOwnership: {
          sessionId: 'sess-1',
          isMaster: false,
          otherWindows: 1,
        },
      }),
    );
    expect(withDaemon).toHaveLength(2);
    expect(withDaemon[0]).toContain('daemon: reconnecting…');
    expect(withDaemon[1]).toContain('Not master · other window owns turns');
  });

  it('never interferes with the build-mode machine-readable status line', () => {
    const raw = withLocale('en-US', () =>
      new TuiStatusLine({
        version: '0.0.0-test',
        workspace: '/repo',
        runtimeStatus: 'ready',
        statusLineItems: ['build-mode'],
        agentSeq: '1',
        agentStatus: 'ready',
        sessionOwnership: {
          sessionId: 'sess-1',
          isMaster: false,
          otherWindows: 2,
          pendingDecision: 'permission',
        },
      }).render(180),
    );
    const joined = raw.join('\n');
    expect(joined).not.toContain('\u001B[');
    expect(joined.trim()).toMatch(/^\[V\] seq=1 state=ready/u);
    expect(joined).not.toContain('Not master');
    expect(joined).not.toContain('Other window');
  });
});
