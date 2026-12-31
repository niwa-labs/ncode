import { describe, expect, it, vi } from 'vitest';

import type { TuiAdvisor, TuiAdvisorSelection, TuiModel } from '../../../../../src/runtime/port.js';
import {
  createTuiCommandCatalog,
  type TuiCommandContext,
} from '../../../../../src/tui/commands/catalog.js';
import {
  projectAdvisorRoster,
  TuiAdvisorFlow,
} from '../../../../../src/tui/controller/product/advisor-flow.js';
import { TuiToolProjection } from '../../../../../src/tui/controller/projection/turn-tool-projection.js';
import { resolveTuiVisiblePresentation } from '../../../../../src/tui/controller/projection/visible-presentation.js';
import { stripAnsi } from '../../../../../src/tui/rendering/text.js';
import { TuiActivityLine } from '../../../../../src/tui/shell/activity-line.js';
import { TranscriptStore } from '../../../../../src/tui/transcript/store.js';
import { resolveTranscriptToolDefinition } from '../../../../../src/tui/transcript/tool-definitions.js';

const waitFor: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    interval: 5,
    ...(typeof options === 'number' ? { timeout: options } : options),
  });

const UP = '\u001b[A';
const DOWN = '\u001b[B';
const ENTER = '\r';

const critic: TuiModel = {
  providerId: 'custom_provider:acme',
  modelId: 'critic',
  displayName: 'Acme Critic',
  effortOptions: ['low', 'medium', 'high'],
  contextLimit: 200_000,
};
/** The main model: the roster projects the main Session's effort and window onto its row. */
const main: TuiModel = {
  providerId: 'minimax',
  modelId: 'MiniMax-M3',
  displayName: 'MiniMax-M3',
  selected: true,
  variant: 'thinking',
  thinking: { effort: 'max' },
  thinkingConfig: { mode: 'switchable', defaultValue: 'true' },
  effortOptions: ['low', 'high', 'max'],
  contextLimit: 1_000_000,
  contextWindowOptions: [512_000, 1_000_000],
};

interface Picker {
  handleInput(data: string): void;
  render(width: number): string[];
}

function createHarness(
  options: {
    readonly advisor?: TuiAdvisor;
    readonly sessionId?: string | null;
    /** The global switch; Runtime reports every advisor as off while it is off. */
    readonly switchOn?: boolean;
    readonly advisorMode?: 'tool' | 'verify' | 'proactive';
    readonly reviewEverySteps?: number;
  } = {},
) {
  const sessionId = options.sessionId === null ? undefined : (options.sessionId ?? 'session-a');
  const shown: Picker[] = [];
  const append = vi.fn();
  let advisorMode: 'tool' | 'verify' | 'proactive' | undefined = options.advisorMode;
  let reviewEverySteps: number | undefined = options.reviewEverySteps;
  const setAdvisorMode = vi.fn(
    async (
      mode: 'tool' | 'verify' | 'proactive' | string | undefined,
      _sid?: string,
      steps?: number,
    ) => {
      advisorMode = mode === 'verify' ? 'verify' : mode === 'proactive' ? 'proactive' : 'tool';
      reviewEverySteps = steps;
    },
  );
  const view = (selection: TuiAdvisorSelection): TuiAdvisor => ({
    enabled: selection.enabled,
    ...(selection.providerId ? { providerId: selection.providerId } : {}),
    ...(selection.modelId ? { modelId: selection.modelId } : {}),
    ...(selection.thinking?.effort ? { thinking: { effort: selection.thinking.effort } } : {}),
    ...(selection.contextLimit ? { contextLimit: selection.contextLimit } : {}),
  });
  let switchOn = options.switchOn ?? true;
  const runtime = {
    listModels: vi.fn(async () => [critic, main]),
    getAccountStatus: vi.fn(async () => ({
      status: 'ready' as const,
      managedTokenPresent: true,
      warnings: [],
    })),
    // Runtime lists a Session's advisor as off while the switch is off, and the
    // new-conversation default as stored, since new Sessions copy it.
    getAdvisor: vi.fn(async (forSession?: string): Promise<TuiAdvisor> =>
      switchOn || !forSession ? (options.advisor ?? { enabled: false }) : { enabled: false },
    ),
    selectAdvisor: vi.fn(async (selection: TuiAdvisorSelection) => view(selection)),
    selectSessionAdvisor: vi.fn(async (selection: TuiAdvisorSelection) => view(selection)),
    getAdvisorEnabled: vi.fn(async (): Promise<boolean | undefined> => switchOn),
    setAdvisorEnabled: vi.fn(async (enabled: boolean): Promise<boolean | undefined> => {
      switchOn = enabled;
      return enabled;
    }),
  };
  const flow = new TuiAdvisorFlow({
    runtime,
    surface: { show: (panel) => shown.push(panel as unknown as Picker), close: () => true },
    currentSessionId: () => sessionId,
    getAdvisorMode: () => advisorMode,
    getAdvisorReviewEverySteps: () => reviewEverySteps,
    setAdvisorMode,
    append,
    onChanged: vi.fn(),
    isStopped: () => false,
    officialModelLoginHint: 'Sign in with /login to use official MiniMax models.',
  });
  return { append, flow, runtime, shown, setAdvisorMode };
}

function render(picker: Picker | undefined): string {
  return stripAnsi(picker?.render(100).join('\n') ?? '');
}

describe('TuiAdvisorFlow', () => {
  it('turns the advisor on for the first time only through a model pick', async () => {
    const harness = createHarness();

    await harness.flow.show('');
    const picker = harness.shown[0];
    const rendered = render(picker);
    expect(rendered).toContain('Advisor');
    expect(rendered).toContain('● Off');
    // The advisor only chooses among configured models.
    expect(rendered).not.toContain('Add 3rd-party provider');

    picker?.handleInput(DOWN);
    picker?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith(
        {
          enabled: true,
          providerId: 'custom_provider:acme',
          modelId: 'critic',
          thinking: { effort: 'medium' },
        },
        'session-a',
      ),
    );
    await waitFor(() =>
      expect(harness.append).toHaveBeenCalledWith(
        'Advisor on: custom_provider:acme/critic · Effort medium for this session and saved as the default. The full conversation, including tool results and images, is sent to this model.',
      ),
    );
    expect(harness.flow.selected()).toMatchObject({ enabled: true, modelId: 'critic' });
    // The switch was already on, so the pick leaves it alone.
    expect(harness.runtime.setAdvisorEnabled).not.toHaveBeenCalled();
  });

  it('turns the global switch off and on with `/advisor off` and `/advisor on`', async () => {
    const harness = createHarness({
      advisor: { enabled: true, providerId: 'custom_provider:acme', modelId: 'critic' },
    });

    await harness.flow.show('off');

    expect(harness.runtime.setAdvisorEnabled).toHaveBeenCalledWith(false);
    expect(harness.runtime.selectAdvisor).not.toHaveBeenCalled();
    expect(harness.shown).toHaveLength(0);
    expect(harness.append).toHaveBeenCalledWith(
      'Advisor turned off for all sessions. Their advisor choices are kept for /advisor on.',
    );
    // Runtime reports the advisor off, so the status line drops it.
    expect(harness.flow.selected()).toEqual({ enabled: false });

    await harness.flow.show('on');

    expect(harness.runtime.setAdvisorEnabled).toHaveBeenLastCalledWith(true);
    expect(harness.runtime.selectAdvisor).not.toHaveBeenCalled();
    expect(harness.append).toHaveBeenCalledWith(
      'Advisor turned on for all sessions. This one uses custom_provider:acme/critic.',
    );
    expect(harness.flow.selected()).toMatchObject({ enabled: true, modelId: 'critic' });
  });

  it('opens the picker directly on `/advisor on` when this session has no advisor model', async () => {
    const canceled = createHarness({ switchOn: false });

    await canceled.flow.show('on');

    expect(canceled.runtime.setAdvisorEnabled).toHaveBeenCalledWith(true);
    expect(canceled.shown).toHaveLength(1);
    expect(render(canceled.shown[0])).toContain('Advisor');
    expect(canceled.append).not.toHaveBeenCalled();

    canceled.shown[0]?.handleInput('\u001b');
    expect(canceled.append).toHaveBeenCalledWith(
      'Advisor turned on for all sessions. Run /advisor to choose a model for this one.',
    );

    const pickedFromOff = createHarness({ switchOn: false });
    await pickedFromOff.flow.show('on');
    pickedFromOff.shown[0]?.handleInput(DOWN);
    pickedFromOff.shown[0]?.handleInput(ENTER);

    await waitFor(() =>
      expect(pickedFromOff.runtime.selectAdvisor).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, modelId: 'critic' }),
        'session-a',
      ),
    );
    expect(pickedFromOff.append).toHaveBeenCalledWith('Advisor turned on for all sessions.');
    expect(pickedFromOff.append).toHaveBeenCalledWith(
      'Advisor on: custom_provider:acme/critic · Effort medium for this session and saved as the default. The full conversation, including tool results and images, is sent to this model.',
    );

    const canceledWhenAlreadyOn = createHarness({ switchOn: true });
    await canceledWhenAlreadyOn.flow.show('on');
    canceledWhenAlreadyOn.shown[0]?.handleInput('\u001b');
    expect(canceledWhenAlreadyOn.append).not.toHaveBeenCalled();

    const loadFailedWhenAlreadyOn = createHarness({ switchOn: true });
    loadFailedWhenAlreadyOn.runtime.listModels.mockRejectedValueOnce(new Error('offline'));
    await loadFailedWhenAlreadyOn.flow.show('on');
    expect(loadFailedWhenAlreadyOn.append).not.toHaveBeenCalledWith(
      expect.stringContaining('Advisor turned on for all sessions.'),
    );
    expect(loadFailedWhenAlreadyOn.append).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't load the advisor"),
      'warning',
    );

    const pickedWhenAlreadyOn = createHarness({ switchOn: true });
    await pickedWhenAlreadyOn.flow.show('on');
    pickedWhenAlreadyOn.shown[0]?.handleInput(DOWN);
    pickedWhenAlreadyOn.shown[0]?.handleInput(ENTER);

    await waitFor(() =>
      expect(pickedWhenAlreadyOn.runtime.selectAdvisor).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, modelId: 'critic' }),
        'session-a',
      ),
    );
    expect(pickedWhenAlreadyOn.append).not.toHaveBeenCalledWith(
      'Advisor turned on for all sessions.',
    );
  });

  it('opens the picker on `/advisor model [filter]` and reports usage for unknown arguments', async () => {
    const plainModel = createHarness();
    await plainModel.flow.show('model');
    expect(render(plainModel.shown[0])).toContain('● Off');
    expect(render(plainModel.shown[0])).toContain('Acme Critic');
    expect(render(plainModel.shown[0])).toContain('MiniMax-M3');

    const filtered = createHarness();
    await filtered.flow.show('model critic');
    const rendered = render(filtered.shown[0]);
    expect(rendered).toContain('Search: critic');
    expect(rendered).toContain('Acme Critic');
    expect(rendered).not.toContain('MiniMax-M3');
    expect(filtered.append).not.toHaveBeenCalled();

    for (const invalid of ['of', 'off now']) {
      const unknown = createHarness();
      await unknown.flow.show(invalid);
      expect(unknown.shown).toHaveLength(0);
      expect(unknown.append).toHaveBeenCalledWith(
        'Usage: /advisor [on | off | verify [on|off] | regular [steps] | model [filter]]',
        'warning',
      );
    }
  });

  it('turns the switch on first when a model is picked while it is off', async () => {
    const harness = createHarness({ switchOn: false });

    await harness.flow.show('');
    const picker = harness.shown[0];
    // Runtime reports the advisor off while the switch is off.
    expect(render(picker)).toContain('● Off');
    picker?.handleInput(DOWN);
    picker?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: true, modelId: 'critic' }),
        'session-a',
      ),
    );
    expect(harness.runtime.setAdvisorEnabled).toHaveBeenCalledWith(true);
    expect(harness.runtime.setAdvisorEnabled.mock.invocationCallOrder[0]).toBeLessThan(
      harness.runtime.selectAdvisor.mock.invocationCallOrder[0]!,
    );
    expect(harness.append).toHaveBeenCalledWith('Advisor turned on for all sessions.');
  });

  it('reports a Runtime that cannot write the switch', async () => {
    const harness = createHarness();
    harness.runtime.setAdvisorEnabled.mockResolvedValueOnce(undefined);

    await harness.flow.show('off');

    expect(harness.append).toHaveBeenCalledWith(
      'This Runtime cannot switch the advisor on or off; update Runtime to use /advisor on|off.',
      'warning',
    );
  });

  it('switches only this session and the default off from the Off row', async () => {
    const harness = createHarness({
      advisor: { enabled: true, providerId: 'custom_provider:acme', modelId: 'critic' },
    });

    await harness.flow.show('');
    const picker = harness.shown[0];
    const rendered = render(picker);
    expect(rendered).toContain('● Acme Critic');
    expect(rendered).not.toContain('● Off');
    picker?.handleInput(UP);
    picker?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith({ enabled: false }, 'session-a'),
    );
    await waitFor(() =>
      expect(harness.append).toHaveBeenCalledWith(
        'Advisor off for this session and saved as the default.',
      ),
    );
    expect(harness.runtime.setAdvisorEnabled).not.toHaveBeenCalled();
    expect(harness.flow.selected()).toEqual({ enabled: false });
  });

  it("starts the advisor's row from its own saved effort and window, not the main model's", async () => {
    const harness = createHarness({
      advisor: {
        enabled: true,
        providerId: 'minimax',
        modelId: 'MiniMax-M3',
        thinking: { effort: 'low' },
        contextLimit: 512_000,
      },
    });
    harness.runtime.selectAdvisor.mockImplementationOnce(async (selection) => ({
      ...selection,
      enabled: true,
      thinking: { effort: 'low' },
    }));

    await harness.flow.show('');
    const picker = harness.shown[0];
    // An advisor stores effort and window only, so the main model's Thinking switch is gone.
    expect(render(picker)).not.toContain('Thinking');
    picker?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith(
        {
          enabled: true,
          providerId: 'minimax',
          modelId: 'MiniMax-M3',
          thinking: { effort: 'low' },
        },
        'session-a',
      ),
    );
    await waitFor(() =>
      expect(harness.append).toHaveBeenCalledWith(
        'Advisor on: minimax/MiniMax-M3 · Effort low for this session and saved as the default. The full conversation, including tool results and images, is sent to this model.',
      ),
    );
  });

  it('copies a default that has a model into a new Session and never fails Session creation', async () => {
    const saved = {
      enabled: false,
      providerId: 'custom_provider:acme',
      modelId: 'critic',
      thinking: { effort: 'high' },
      contextLimit: 200_000,
    };
    const { contextLimit: _legacyWindow, ...expectedCopied } = saved;
    const withModel = createHarness({ advisor: saved });
    await withModel.flow.copyDefaultToSession('session-new');
    expect(withModel.runtime.getAdvisor).toHaveBeenCalledWith();
    expect(withModel.runtime.selectSessionAdvisor).toHaveBeenCalledWith(
      expectedCopied,
      'session-new',
    );
    expect(withModel.runtime.selectAdvisor).not.toHaveBeenCalled();

    const noModel = createHarness({ advisor: { enabled: false } });
    await noModel.flow.copyDefaultToSession('session-new');
    expect(noModel.runtime.selectSessionAdvisor).not.toHaveBeenCalled();

    const failing = createHarness({ advisor: { ...saved, enabled: true } });
    await failing.flow.refresh();
    failing.runtime.selectSessionAdvisor.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(failing.flow.copyDefaultToSession('session-new')).resolves.toBeUndefined();
    expect(failing.append).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't apply the default advisor to this session"),
      'warning',
    );
    // The new Session has no advisor, so the welcome value leaves the status line.
    expect(failing.flow.selected()).toBeUndefined();
  });

  it('copies the welcome choice that is still being saved when the first Session is created', async () => {
    const harness = createHarness({ sessionId: null });
    let finishDefaultWrite: (() => void) | undefined;
    harness.runtime.selectAdvisor.mockImplementationOnce(
      (selection) =>
        new Promise((resolve) => {
          finishDefaultWrite = () => resolve({ ...selection, enabled: false });
        }),
    );

    // The welcome screen's Off row: a default write still in flight.
    await harness.flow.show('');
    harness.shown[0]?.handleInput(ENTER);
    const copy = harness.flow.copyDefaultToSession('session-new');
    await Promise.resolve();
    // Only the picker has read the default so far.
    expect(harness.runtime.getAdvisor).toHaveBeenCalledOnce();

    finishDefaultWrite?.();
    await copy;
    expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith({ enabled: false }, undefined);
    expect(harness.runtime.getAdvisor).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(harness.append).toHaveBeenCalledWith('Advisor off as the default.'));
  });

  it("starts the advisor's row from its own saved effort and omits manual context-window selection", async () => {
    const harness = createHarness({
      advisor: {
        enabled: true,
        providerId: 'minimax',
        modelId: 'MiniMax-M3',
        thinking: { effort: 'low' },
        contextLimit: 512_000,
      },
    });
    harness.runtime.selectAdvisor.mockImplementationOnce(async (selection) => ({
      ...selection,
      enabled: true,
      thinking: { effort: 'low' },
    }));

    await harness.flow.show('');
    const picker = harness.shown[0];
    const rendered = render(picker);
    // An advisor stores effort only (max context window is chosen automatically): no Thinking or tab context step.
    expect(rendered).not.toContain('Thinking');
    expect(rendered).not.toContain('tab context');
    picker?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith(
        {
          enabled: true,
          providerId: 'minimax',
          modelId: 'MiniMax-M3',
          thinking: { effort: 'low' },
        },
        'session-a',
      ),
    );
    await waitFor(() =>
      expect(harness.append).toHaveBeenCalledWith(
        'Advisor on: minimax/MiniMax-M3 · Effort low for this session and saved as the default. The full conversation, including tool results and images, is sent to this model.',
      ),
    );
  });

  it('copies a default that has a model into a new Session without contextLimit and never fails Session creation', async () => {
    const saved = {
      enabled: false,
      providerId: 'custom_provider:acme',
      modelId: 'critic',
      thinking: { effort: 'high' },
      contextLimit: 200_000,
    };
    const withModel = createHarness({ advisor: saved });
    await withModel.flow.copyDefaultToSession('session-new');
    expect(withModel.runtime.getAdvisor).toHaveBeenCalledWith();
    expect(withModel.runtime.selectSessionAdvisor).toHaveBeenCalledWith(
      {
        enabled: false,
        providerId: 'custom_provider:acme',
        modelId: 'critic',
        thinking: { effort: 'high' },
      },
      'session-new',
    );
    expect(withModel.runtime.selectAdvisor).not.toHaveBeenCalled();

    const noModel = createHarness({ advisor: { enabled: false } });
    await noModel.flow.copyDefaultToSession('session-new');
    expect(noModel.runtime.selectSessionAdvisor).not.toHaveBeenCalled();

    const failing = createHarness({ advisor: { ...saved, enabled: true } });
    await failing.flow.refresh();
    failing.runtime.selectSessionAdvisor.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(failing.flow.copyDefaultToSession('session-new')).resolves.toBeUndefined();
    expect(failing.append).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't apply the default advisor to this session"),
      'warning',
    );
    // The new Session has no advisor, so the welcome value leaves the status line.
    expect(failing.flow.selected()).toBeUndefined();
  });
});

describe('advisor defaults and one-step enable', () => {
  it('shows a stored default off on the welcome screen while the switch is off', async () => {
    const harness = createHarness({
      sessionId: null,
      switchOn: false,
      advisor: { enabled: true, providerId: critic.providerId, modelId: critic.modelId },
    });

    await harness.flow.refresh();
    expect(harness.flow.selected()?.enabled).toBe(false);

    await harness.flow.show('');
    expect(render(harness.shown[0])).toContain('● Off');
    expect(harness.flow.selected()?.enabled).toBe(false);
  });

  it('reports a shown default it could not read while creating a Session', async () => {
    const harness = createHarness({
      advisor: { enabled: true, providerId: 'custom_provider:acme', modelId: 'critic' },
    });
    await harness.flow.refresh();
    expect(harness.flow.selected()).toMatchObject({ enabled: true });
    harness.runtime.getAdvisor.mockRejectedValueOnce(new Error('runtime offline'));

    await harness.flow.copyDefaultToSession('session-new');

    // The welcome screen showed the advisor on; the new Session runs without it.
    expect(harness.append).toHaveBeenCalledWith(
      expect.stringContaining("Couldn't apply the default advisor to this session"),
      'warning',
    );
    expect(harness.flow.selected()).toBeUndefined();
  });
});

describe('advisor pick without effort', () => {
  it('clears a stored effort when the picked model runs without thinking', async () => {
    const lite: TuiModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-Lite',
      displayName: 'MiniMax-Lite',
      thinkingConfig: { mode: 'switchable', defaultValue: 'false' },
      effortOptions: ['low', 'high'],
    };
    // Stored by an earlier client that still offered an effort for this model.
    const harness = createHarness({
      advisor: {
        enabled: true,
        providerId: 'minimax',
        modelId: 'MiniMax-Lite',
        thinking: { effort: 'high' },
      },
    });
    harness.runtime.listModels.mockResolvedValue([critic, main, lite]);

    await harness.flow.show('');
    harness.shown[0]?.handleInput(ENTER);

    await waitFor(() =>
      expect(harness.runtime.selectAdvisor).toHaveBeenCalledWith(
        { enabled: true, providerId: 'minimax', modelId: 'MiniMax-Lite', thinking: {} },
        'session-a',
      ),
    );
    await waitFor(() =>
      expect(harness.append).toHaveBeenCalledWith(
        'Advisor on: minimax/MiniMax-Lite for this session and saved as the default. The full conversation, including tool results and images, is sent to this model.',
      ),
    );
  });
});

describe('projectAdvisorRoster', () => {
  it('shows a switchable model at the default the runtime runs, with effort only where it thinks', () => {
    const lite: TuiModel = {
      providerId: 'minimax',
      modelId: 'MiniMax-Lite',
      displayName: 'MiniMax-Lite',
      thinkingConfig: { mode: 'switchable', defaultValue: 'false' },
      effortOptions: ['low', 'high'],
      defaultEffort: 'high',
    };
    const [on, off] = projectAdvisorRoster([main, lite], {
      enabled: true,
      providerId: 'minimax',
      modelId: 'MiniMax-Lite',
      thinking: { effort: 'high' },
    });

    expect(on).toMatchObject({
      thinkingConfig: { mode: 'forced_on' },
      effortOptions: ['low', 'high', 'max'],
    });
    // The advisor request carries no variant, so the runtime runs this model without thinking and
    // drops any effort: the row offers none, even though one is stored.
    expect(off?.thinkingConfig?.mode).toBe('forced_off');
    expect(off).not.toHaveProperty('effortOptions');
    expect(off).not.toHaveProperty('defaultEffort');
  });
});

const BASE_COMMAND_CONTEXT: TuiCommandContext = {
  hasSession: true,
  hasParentSession: false,
  managedTokenPresent: false,
  queueEnabled: true,
  hasLiveRun: false,
  queuedCount: 0,
  canRetry: false,
  advisorAvailable: true,
};

describe('TUI /advisor catalog gating, invalid usage, transcript labels & activity line', () => {
  it('registers /advisor in catalog so one Enter opens the picker while its arguments still complete', () => {
    const catalog = createTuiCommandCatalog();
    const cmd = catalog.commands.find((item) => item.name === 'advisor');
    expect(cmd).toBeDefined();
    expect(cmd?.category).toBe('Runtime');
    expect(cmd?.argumentHint).toBe('[model | on | off | verify | regular]');
    expect(cmd?.submitOnEnter).toBe(true);
    expect(cmd?.getArgumentCompletions).toBeTypeOf('function');
    expect(cmd?.visibleWhen?.({ ...BASE_COMMAND_CONTEXT, advisorAvailable: true })).toBe(true);
    expect(cmd?.visibleWhen?.({ ...BASE_COMMAND_CONTEXT, advisorAvailable: false })).toBe(false);
    expect(cmd?.unavailableReason).toBe(
      'The advisor is turned off (beta.advisor: false in config.yaml).',
    );
  });

  it('offers When model asks (+ Pre-finish verify checkbox) and Regular reviews (+ step interval) with higher-usage warnings', async () => {
    const harness = createHarness({
      advisor: {
        enabled: true,
        providerId: critic.providerId,
        modelId: critic.modelId,
        thinking: { effort: 'high' },
      },
      advisorMode: 'tool',
    });

    await harness.flow.show('');
    const picker = harness.shown[0]!;
    expect(render(picker)).toContain('Advisor joins');
    expect(render(picker)).toContain('[ When model asks ]');
    expect(render(picker)).toContain('[ ] Pre-finish verify');
    expect(render(picker)).not.toContain('Higher usage');

    // Space toggles the Pre-finish verify checkbox under When model asks and shows the Higher usage warning
    picker.handleInput(' ');
    const verifyView = render(picker);
    expect(verifyView).toContain('[ When model asks ]');
    expect(verifyView).toContain('[x] Pre-finish verify');
    expect(verifyView).toContain('Higher usage');

    // Tab switches to Regular reviews with Review interval and Higher usage warning, then adjust interval with ]
    picker.handleInput('\t');
    const regularView = render(picker);
    expect(regularView).toContain('[ Regular reviews ]');
    expect(regularView).toContain('‹ 10 steps ›');
    expect(regularView).toContain('Higher usage');

    // Shift+Tab cycles step presets (10 -> 15) and Shift+Left / [ fine-tunes cleanly on any keyboard layout.
    picker.handleInput('\x1b[Z');
    expect(render(picker)).toContain('‹ 15 steps ›');
    picker.handleInput('[');
    picker.handleInput('[');
    picker.handleInput('[');
    expect(render(picker)).toContain('‹ 12 steps ›');

    // Switching back with Tab preserves the checked Pre-finish verify state
    picker.handleInput('\t');
    expect(render(picker)).toContain('[x] Pre-finish verify');
    // Switch back to Regular reviews and apply
    picker.handleInput('\t');
    picker.handleInput('\r');
    await vi.waitFor(() =>
      expect(harness.setAdvisorMode).toHaveBeenCalledWith('proactive', 'session-a', 12),
    );

    // Direct `/advisor verify on` and `/advisor regular 6` also work.
    await harness.flow.show('verify on');
    expect(harness.setAdvisorMode).toHaveBeenCalledWith('verify', 'session-a');
    await harness.flow.show('regular 6');
    expect(harness.setAdvisorMode).toHaveBeenCalledWith('proactive', 'session-a', 6);
  });

  it('warns on invalid /advisor usage arguments', async () => {
    const harness = createHarness();

    await harness.flow.show('bogus');

    expect(harness.append).toHaveBeenCalledWith(
      'Usage: /advisor [on | off | verify [on|off] | regular [steps] | model [filter]]',
      'warning',
    );
  });

  it('renders advisor transcript labels and activity line with 35s max 5min note', () => {
    const def = resolveTranscriptToolDefinition('advisor');
    expect(def).toMatchObject({
      runningAction: 'Consulting advisor',
      completedAction: 'Consulted advisor',
      failedAction: 'Advisor failed',
    });

    const store = new TranscriptStore();
    store.upsert({
      id: 'tool-adv-1',
      kind: 'tool',
      status: 'running',
      turnId: 'turn-1',
      title: 'advisor',
      content: '',
      createdAtMs: 10_000,
    });

    const presentation = resolveTuiVisiblePresentation({
      snapshot: {
        session: {
          sessionId: 's-1',
          agentName: 'mavis',
          workspaceDir: '/tmp/ws',
          status: 'running',
        },
        sessions: [],
        activeTurnId: 'turn-1',
        status: 'running',
      } as never,
      connection: { phase: 'connected', generation: 1 },
      surface: 'conversation',
      currentLiveRunId: 'turn-1',
      transcript: store,
      runtimeQueuedCount: 0,
      queueEnabled: true,
      activePermission: false,
      activeQuestionnaire: false,
      compacting: false,
      attachmentCount: 0,
      version: '0.1.4',
      workspace: '/tmp/ws',
      selectedAdvisor: { enabled: true, providerId: 'openai', modelId: 'gpt-5' },
    });

    expect(presentation.activity.label).toBe('Consulting advisor · gpt-5');
    expect(presentation.activity.note).toEqual({
      text: 'max 5min · steering interrupts it',
      afterMs: 35_000,
    });

    // Before 35s: no max 5min note.
    let now = 20_000;
    const line = new TuiActivityLine(presentation.activity, {
      animate: false,
      now: () => now,
    });
    const before = line.render(120).join('');
    expect(before).toContain('Consulting advisor · gpt-5');
    expect(before).not.toContain('max 5min');

    // After 35s: max 5min note appears.
    now = 46_000;
    const after = line.render(120).join('');
    expect(after).toContain('Consulting advisor · gpt-5');
    expect(after).toContain('max 5min · steering interrupts it');
  });

  it('projects live advisor model/size/steps before settlement and real tokens/cache/KB after settlement', () => {
    const store = new TranscriptStore();
    store.upsert({
      id: 'user-1',
      kind: 'user',
      status: 'succeeded',
      turnId: 'turn-1',
      content: 'Fix the parser',
      createdAtMs: 1_000,
    });
    store.upsert({
      id: 'tool-read-1',
      kind: 'tool',
      status: 'succeeded',
      turnId: 'turn-1',
      title: 'read',
      content: '{"path":"src/parser.ts"}',
      createdAtMs: 2_000,
    });
    const projection = new TuiToolProjection(store, () => ({
      modelId: 'MiniMax-M4',
      usedTokens: 23_800,
    }));

    // 1. Immediately when advisor starts (before runtime sends prepared receipt):
    projection.applyLive(
      'turn-1',
      [{ id: 'call-adv', name: 'advisor', status: 'running', input: {} }],
      3_000,
      () => undefined,
    );
    const initialCell = store.get('tool:turn-1:call-adv');
    expect(initialCell?.toolSummary).toBe('MiniMax-M4 · ~23.8k tok · 2 steps');
    expect(initialCell?.detail).toBe('');

    // 2. Runtime streams exact prepared payload metrics before the advisor HTTP call responds:
    projection.applyLive(
      'turn-1',
      [
        {
          id: 'call-adv',
          name: 'advisor',
          status: 'running',
          output: {
            content: [],
            details: {
              status: 'started',
              providerId: 'minimax',
              modelId: 'MiniMax-M4',
              payloadBytes: 114_688,
              estimatedInputTokens: 28_400,
              messageCount: 14,
            },
          },
          advisor: {
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            payloadBytes: 114_688,
            estimatedInputTokens: 28_400,
            messageCount: 14,
          },
        },
      ],
      3_100,
      () => undefined,
    );
    const preparedCell = store.get('tool:turn-1:call-adv');
    expect(preparedCell?.toolSummary).toBe('MiniMax-M4 · ~28.4k tok · 112 KB · 14 msgs');
    expect(preparedCell?.detail).toBe('');

    // Activity line mirrors the exact live summary while waiting for the advisor.
    const presentation = resolveTuiVisiblePresentation({
      snapshot: {
        session: {
          sessionId: 's-1',
          agentName: 'mavis',
          workspaceDir: '/tmp/ws',
          status: 'running',
        },
        sessions: [],
        activeTurnId: 'turn-1',
        status: 'running',
      } as never,
      connection: { phase: 'connected', generation: 1 },
      surface: 'conversation',
      currentLiveRunId: 'turn-1',
      transcript: store,
      runtimeQueuedCount: 0,
      queueEnabled: true,
      activePermission: false,
      activeQuestionnaire: false,
      compacting: false,
      attachmentCount: 0,
      version: '0.5.9',
      workspace: '/tmp/ws',
      selectedAdvisor: { enabled: true, providerId: 'minimax', modelId: 'MiniMax-M4' },
    });
    expect(presentation.activity.label).toBe(
      'Consulting advisor · MiniMax-M4 · ~28.4k tok · 112 KB · 14 msgs',
    );

    // 3. Settled response updates the row with real input tokens, cache %, output tokens, and KB:
    projection.applyLive(
      'turn-1',
      [
        {
          id: 'call-adv',
          name: 'advisor',
          status: 'completed',
          output: 'Check the empty-input branch in parseToken().',
          advisor: {
            outcome: 'advice',
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            inputTokens: 28_400,
            cacheReadTokens: 22_152,
            outputTokens: 615,
            payloadBytes: 114_688,
            estimatedInputTokens: 28_400,
            messageCount: 14,
          },
        },
      ],
      6_000,
      () => undefined,
    );
    const settledCell = store.get('tool:turn-1:call-adv');
    expect(settledCell?.toolSummary).toBe('MiniMax-M4 · 28.4k in (78% cache) · 615 out · 112 KB');
    expect(settledCell?.detail).toBe('Check the empty-input branch in parseToken().');

    // 4. Overflow / provider error with 0 input tokens still shows estimated tokens + KB size:
    projection.applyLive(
      'turn-1',
      [
        {
          id: 'call-adv-fail',
          name: 'advisor',
          status: 'failed',
          error: 'Context overflow',
          advisor: {
            outcome: 'context_overflow',
            providerId: 'minimax',
            modelId: 'MiniMax-M4',
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            payloadBytes: 860_160,
            estimatedInputTokens: 215_000,
          },
        },
      ],
      7_000,
      () => undefined,
    );
    expect(store.get('tool:turn-1:call-adv-fail')?.toolSummary).toBe(
      'MiniMax-M4 · ~215k tok · 840 KB',
    );
  });
});
