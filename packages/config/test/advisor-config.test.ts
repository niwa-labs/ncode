import { describe, expect, it, vi } from 'vitest';

import {
  ADVISOR_CALL_TIMEOUT_MS,
  ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
  ADVISOR_REVIEW_DEFAULT_SCHEDULE,
  parseAdvisorConfigFields,
  parseAdvisorRemotePolicy,
  resolveAdvisorDefaultEnabled,
  resolveAdvisorEnabled,
  resolveAdvisorJoin,
  resolveAdvisorReviewEverySteps,
  resolveAdvisorReviewIntervalMs,
  resolveAdvisorTimeoutMs,
  type AdvisorSwitchConfigView,
} from '../src/advisor-config.js';
import { withEffectiveAdvisor } from '../src/advisor-switch.js';
import { parseDefaultAdvisorConfig } from '../src/advisor-config.js';
import { resolveAdvisorMaxContextWindow } from '../src/advisor-config.js';

const PRESET = 'cn-prod';
const OFFICIAL = {
  options: { authMode: 'managed-login', baseURL: 'https://agent.minimax.cn' },
  models: { 'MiniMax-M3': {}, 'MiniMax-M3.1': {} },
};
const OWN = { options: { baseURL: 'https://provider.example.com/v1' }, models: { critic: {} } };
const BUILT_IN_JOIN = {
  mode: 'tool',
  reviewSchedule: ADVISOR_REVIEW_DEFAULT_SCHEDULE,
  reviewEverySteps: ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
  reviewIntervalMs: ADVISOR_REVIEW_DEFAULT_INTERVAL_MS,
  timeoutMs: ADVISOR_CALL_TIMEOUT_MS,
} as const;

describe('resolveAdvisorDefaultEnabled', () => {
  it.each<[string, AdvisorSwitchConfigView, boolean]>([
    ['only the signed-in official catalog', { provider: { minimax: OFFICIAL } }, false],
    [
      'a MiniMax API key alone',
      {
        provider: { minimax: OFFICIAL },
        minimaxModelSource: 'minimax_api_key',
        minimax_api: { apiKey: 'k' },
      },
      false,
    ],
    [
      'an official model the catalog recommends',
      {
        provider: {
          minimax: { ...OFFICIAL, models: { 'MiniMax-M3': { advisorRecommended: true } } },
        },
      },
      true,
    ],
    [
      'a recommended official model the user disabled',
      {
        provider: {
          minimax: {
            ...OFFICIAL,
            models: { 'MiniMax-M3': { advisorRecommended: true, enabled: false } },
          },
        },
      },
      false,
    ],
    ['a custom provider with an enabled model', { custom_provider: { work: OWN } }, true],
    [
      'a disabled custom provider',
      { custom_provider: { work: { ...OWN, enabled: false } } },
      false,
    ],
    [
      'a custom provider whose models are all off',
      { custom_provider: { work: { models: { critic: { enabled: false } } } } },
      false,
    ],
    [
      'a withdrawn subscription',
      { custom_provider: { codex: { ...OWN, withdrawn: true } } },
      false,
    ],
    [
      'a generated legacy MiniMax alias',
      {
        custom_provider: {
          'minimax-legacy': {
            options: { baseURL: 'https://agent.minimax.cn' },
            models: { 'MiniMax-M3': {} },
          },
        },
      },
      false,
    ],
    ['a hand-configured provider', { provider: { minimax: OFFICIAL, acme: OWN } }, true],
    [
      'a hand-configured MiniMax provider with an API key',
      { provider: { minimax: { ...OFFICIAL, options: { authMode: 'api-key', apiKey: 'k' } } } },
      false,
    ],
  ])('with %s', (_label, config, expected) => {
    expect(resolveAdvisorDefaultEnabled(config, PRESET)).toBe(expected);
  });
});

describe('resolveAdvisorEnabled', () => {
  it('keeps the user choice over the default both ways', () => {
    expect(
      resolveAdvisorEnabled(
        { custom_provider: { work: OWN }, advisor: { enabled: false } },
        PRESET,
      ),
    ).toBe(false);
    expect(
      resolveAdvisorEnabled(
        { provider: { minimax: OFFICIAL }, advisor: { enabled: true } },
        PRESET,
      ),
    ).toBe(true);
    expect(resolveAdvisorEnabled({ provider: { minimax: OFFICIAL }, advisor: {} }, PRESET)).toBe(
      false,
    );
  });
});

describe('parseAdvisorConfigFields', () => {
  it('keeps only an explicit boolean switch, so an unset one stays unset', () => {
    expect(parseAdvisorConfigFields({ advisor: { enabled: false } }).advisor).toEqual({
      enabled: false,
    });
    expect(parseAdvisorConfigFields({ advisor: { enabled: 'yes' } }).advisor).toEqual({});
    expect(parseAdvisorConfigFields({}).advisor).toEqual({});
  });

  it('keeps valid review mode, schedule, intervals and timeoutMs, and drops each bad one on its own', () => {
    expect(
      parseAdvisorConfigFields({
        advisor: {
          enabled: true,
          mode: 'proactive',
          reviewSchedule: 'time',
          reviewEverySteps: 5,
          reviewIntervalMs: 180_000,
          timeoutMs: 600_000,
        },
      }).advisor,
    ).toEqual({
      enabled: true,
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 5,
      reviewIntervalMs: 180_000,
      timeoutMs: 600_000,
    });
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, mode: 'guarded' } }).advisor,
    ).toEqual({ enabled: true, mode: 'verify' });
    expect(
      parseAdvisorConfigFields({
        advisor: { enabled: true, mode: 'adaptive', source: 'evidence', cooldownSteps: 5 },
      }).advisor,
    ).toEqual({ enabled: true, mode: 'verify', source: 'auto', cooldownSteps: 5 });
    for (const removed of [
      'thinker_gated',
      'triage',
      'commit_gate',
      'belief_ledger',
      'dual',
    ] as const) {
      expect(
        parseAdvisorConfigFields({
          advisor: { enabled: true, mode: removed, source: 'brief' },
        }).advisor,
      ).toEqual({ enabled: true });
    }
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, cooldownSteps: 0 } }).advisor,
    ).toEqual({ enabled: true, cooldownSteps: 0 });
    expect(
      parseAdvisorConfigFields({
        advisor: {
          enabled: true,
          mode: 'often',
          reviewSchedule: 'hourly',
          reviewEverySteps: 0, cooldownSteps: -1, reviewIntervalMs: 0, timeoutMs: -1, },
      }).advisor,
    ).toEqual({ enabled: true });
    expect(
      parseAdvisorConfigFields({
        advisor: { reviewEverySteps: 2.5, reviewIntervalMs: 1.5, timeoutMs: 2_147_483_648 },
      }).advisor,
    ).toEqual({});
  });

  it('keeps a valid review mode and interval, and drops each bad one on its own', () => {
    expect(
      parseAdvisorConfigFields({
        advisor: { enabled: true, mode: 'proactive', reviewEverySteps: 5 },
      }).advisor,
    ).toEqual({ enabled: true, mode: 'proactive', reviewEverySteps: 5 });
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, mode: 'guarded' } }).advisor,
    ).toEqual({ enabled: true, mode: 'verify' });
    expect(
      parseAdvisorConfigFields({
        advisor: {
          enabled: true,
          mode: 'adaptive',
          source: 'evidence',
          cooldownSteps: 5,
        },
      }).advisor,
    ).toEqual({
      enabled: true,
      mode: 'verify',
      source: 'auto',
      cooldownSteps: 5,
    });
    for (const removed of [
      'thinker_gated',
      'triage',
      'commit_gate',
      'belief_ledger',
      'dual',
    ] as const) {
      expect(
        parseAdvisorConfigFields({
          advisor: { enabled: true, mode: removed, source: 'brief' },
        }).advisor,
      ).toEqual({ enabled: true });
    }
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, cooldownSteps: 0 } }).advisor,
    ).toEqual({ enabled: true, cooldownSteps: 0 });
    expect(
      parseAdvisorConfigFields({
        advisor: {
          enabled: true,
          mode: 'often',
          reviewEverySteps: 0,
          cooldownSteps: -1,
        },
      }).advisor,
    ).toEqual({ enabled: true });
    expect(parseAdvisorConfigFields({ advisor: { reviewEverySteps: 2.5 } }).advisor).toEqual({});
  });
});

describe('resolveAdvisorReviewEverySteps, resolveAdvisorReviewIntervalMs and resolveAdvisorTimeoutMs', () => {
  it('has no interval in tool or verify mode, the default one without a valid interval, else the chosen one', () => {
    expect(resolveAdvisorReviewEverySteps({})).toBeUndefined();
    expect(resolveAdvisorReviewIntervalMs({})).toBeUndefined();
    expect(resolveAdvisorTimeoutMs({})).toBe(ADVISOR_CALL_TIMEOUT_MS);

    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'tool', reviewEverySteps: 3 } }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'verify', reviewEverySteps: 3 } }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'guarded', reviewEverySteps: 3 } }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'adaptive', reviewEverySteps: 3 } }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'tool', reviewSchedule: 'time', reviewIntervalMs: 60_000 },
      }),
    ).toBeUndefined();
    expect(resolveAdvisorTimeoutMs({ advisor: { mode: 'tool', timeoutMs: 90_000 } })).toBe(90_000);

    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive' } })).toBe(
      ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    );
    expect(resolveAdvisorReviewIntervalMs({ advisor: { mode: 'proactive' } })).toBeUndefined();

    expect(
      resolveAdvisorReviewEverySteps({
        advisor: { mode: 'proactive', reviewSchedule: 'time', reviewEverySteps: 3 },
      }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'proactive', reviewSchedule: 'time' },
      }),
    ).toBe(ADVISOR_REVIEW_DEFAULT_INTERVAL_MS);
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'proactive', reviewSchedule: 'time', reviewIntervalMs: 120_000 },
      }),
    ).toBe(120_000);
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: -1 } }),
    ).toBe(ADVISOR_REVIEW_DEFAULT_EVERY_STEPS);
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: 3 } }),
    ).toBe(3);
  });

  it('resolves step vs time proactive schedules exclusively and keeps timeoutMs in all modes', () => {
    expect(resolveAdvisorReviewEverySteps({})).toBeUndefined();
    expect(resolveAdvisorReviewIntervalMs({})).toBeUndefined();
    expect(resolveAdvisorTimeoutMs({})).toBe(ADVISOR_CALL_TIMEOUT_MS);

    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'tool', reviewEverySteps: 3 } }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'tool', reviewSchedule: 'time', reviewIntervalMs: 60_000 },
      }),
    ).toBeUndefined();
    expect(resolveAdvisorTimeoutMs({ advisor: { mode: 'tool', timeoutMs: 90_000 } })).toBe(90_000);

    expect(resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive' } })).toBe(
      ADVISOR_REVIEW_DEFAULT_EVERY_STEPS,
    );
    expect(resolveAdvisorReviewIntervalMs({ advisor: { mode: 'proactive' } })).toBeUndefined();

    expect(
      resolveAdvisorReviewEverySteps({
        advisor: { mode: 'proactive', reviewSchedule: 'time', reviewEverySteps: 3 },
      }),
    ).toBeUndefined();
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'proactive', reviewSchedule: 'time' },
      }),
    ).toBe(ADVISOR_REVIEW_DEFAULT_INTERVAL_MS);
    expect(
      resolveAdvisorReviewIntervalMs({
        advisor: { mode: 'proactive', reviewSchedule: 'time', reviewIntervalMs: 120_000 },
      }),
    ).toBe(120_000);
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: -1 } }),
    ).toBe(ADVISOR_REVIEW_DEFAULT_EVERY_STEPS);
    expect(
      resolveAdvisorReviewEverySteps({ advisor: { mode: 'proactive', reviewEverySteps: 3 } }),
    ).toBe(3);
  });
});

describe('parseAdvisorRemotePolicy', () => {
  it('reads the Apollo snake_case fields and their camelCase spelling', () => {
    expect(
      parseAdvisorRemotePolicy({
        default_mode: 'proactive',
        default_review_schedule: 'time',
        default_review_every_steps: 4,
        default_review_interval_ms: 180_000,
        default_timeout_ms: 420_000,
      }),
    ).toEqual({
      defaultMode: 'proactive',
      defaultReviewSchedule: 'time',
      defaultReviewEverySteps: 4,
      defaultReviewIntervalMs: 180_000,
      defaultTimeoutMs: 420_000,
    });
    expect(parseAdvisorRemotePolicy({ defaultMode: 'guarded' })).toEqual({
      defaultMode: 'verify',
    });
    expect(parseAdvisorRemotePolicy({ defaultMode: 'adaptive' })).toEqual({
      defaultMode: 'verify',
    });
    expect(
      parseAdvisorRemotePolicy({
        defaultMode: 'tool',
        defaultReviewSchedule: 'steps',
        defaultReviewEverySteps: 20,
        defaultReviewIntervalMs: 300_000,
        defaultTimeoutMs: 120_000,
      }),
    ).toEqual({
      defaultMode: 'tool',
      defaultReviewSchedule: 'steps',
      defaultReviewEverySteps: 20,
      defaultReviewIntervalMs: 300_000,
      defaultTimeoutMs: 120_000,
    });
  });

  it('drops each invalid field on its own and never throws on a malformed value', () => {
    expect(
      parseAdvisorRemotePolicy({
        default_mode: 'often',
        default_review_schedule: 'weekly',
        default_review_every_steps: 6,
        default_review_interval_ms: 0,
        default_timeout_ms: '300000',
      }),
    ).toEqual({
      defaultReviewEverySteps: 6,
    });
    expect(
      parseAdvisorRemotePolicy({ default_mode: 'proactive', default_review_every_steps: 0 }),
    ).toEqual({
      defaultMode: 'proactive',
    });
    expect(parseAdvisorRemotePolicy({ default_review_every_steps: 1001 })).toEqual({});
    expect(parseAdvisorRemotePolicy({ default_review_every_steps: '10' })).toEqual({});
    for (const raw of [undefined, null, 'proactive', 3, [], ['proactive']]) {
      expect(parseAdvisorRemotePolicy(raw)).toEqual({});
    }
  });

  it('reports each dropped value, so a misconfigured key is not mistaken for an absent one', () => {
    const warn = vi.fn();
    parseAdvisorRemotePolicy(
      {
        default_mode: 'Proactive',
        default_review_schedule: 'minutes',
        default_review_every_steps: '5',
        default_review_interval_ms: 0,
        default_timeout_ms: -10,
      },
      warn,
    );
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'default_mode "Proactive" is not "tool", "verify", or "proactive"; ignoring it',
      'default_review_schedule "minutes" is not "steps" or "time"; ignoring it',
      'default_review_every_steps "5" is not an integer from 1 to 1000; ignoring it',
      'default_review_interval_ms 0 is not an integer from 1 to 86400000; ignoring it',
      'default_timeout_ms -10 is not an integer from 1 to 86400000; ignoring it',
    ]);
    warn.mockClear();
    parseAdvisorRemotePolicy('proactive', warn);
    expect(warn).toHaveBeenCalledWith('agent_config.advisor is not an object; ignoring it');
    warn.mockClear();
    parseAdvisorRemotePolicy(undefined, warn);
    parseAdvisorRemotePolicy({ default_mode: 'tool' }, warn);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('resolveAdvisorJoin', () => {
  const remote = {
    defaultMode: 'proactive',
    defaultReviewSchedule: 'time',
    defaultReviewEverySteps: 4,
    defaultReviewIntervalMs: 180_000,
    defaultTimeoutMs: 480_000,
  } as const;

  it('uses the built-in tool mode, schedules and timeout with no choice and no policy', () => {
    expect(resolveAdvisorJoin(undefined, undefined)).toEqual(BUILT_IN_JOIN);
  });

  it('fills each field the user never chose from the policy', () => {
    expect(resolveAdvisorJoin({}, remote)).toEqual({
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 4,
      reviewIntervalMs: 180_000,
      timeoutMs: 480_000,
    });
    // Choosing only one field keeps the policy for the rest.
    expect(resolveAdvisorJoin({ mode: 'proactive' }, { defaultReviewEverySteps: 7 })).toEqual({
      ...BUILT_IN_JOIN,
      mode: 'proactive',
      reviewEverySteps: 7,
    });
    expect(resolveAdvisorJoin({ reviewEverySteps: 3, timeoutMs: 90_000 }, remote)).toEqual({
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 3,
      reviewIntervalMs: 180_000,
      timeoutMs: 90_000,
    });
  });

  it('keeps the explicit choice over the policy, field by field', () => {
    expect(
      resolveAdvisorJoin(
        {
          mode: 'tool',
          reviewSchedule: 'steps',
          reviewEverySteps: 12,
          reviewIntervalMs: 150_000,
          timeoutMs: 60_000,
        },
        remote,
      ),
    ).toEqual({
      mode: 'tool',
      reviewSchedule: 'steps',
      reviewEverySteps: 12,
      reviewIntervalMs: 150_000,
      timeoutMs: 60_000,
    });
    expect(resolveAdvisorJoin({ mode: 'guarded' }, remote)).toEqual({
      mode: 'verify',
      reviewSchedule: 'time',
      reviewEverySteps: 4,
      reviewIntervalMs: 180_000,
      timeoutMs: 480_000,
    });
  });

  it('does not read an explicit advisor.enabled as a choice of mode', () => {
    expect(resolveAdvisorJoin({ enabled: true } as { mode?: unknown }, remote)).toEqual({
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 4,
      reviewIntervalMs: 180_000,
      timeoutMs: 480_000,
    });
  });

  it('treats an invalid explicit field as unset and an invalid policy as absent', () => {
    expect(
      resolveAdvisorJoin(
        {
          mode: 'often',
          reviewSchedule: 'daily',
          reviewEverySteps: 0,
          reviewIntervalMs: 0,
          timeoutMs: 0,
        },
        remote,
      ),
    ).toEqual({
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 4,
      reviewIntervalMs: 180_000,
      timeoutMs: 480_000,
    });
    const invalid = {
      defaultMode: 'often',
      defaultReviewSchedule: 'daily',
      defaultReviewEverySteps: -1,
      defaultReviewIntervalMs: -1,
      defaultTimeoutMs: -1,
    } as never;
    expect(resolveAdvisorJoin({}, invalid)).toEqual(BUILT_IN_JOIN);
  });
});

describe('withEffectiveAdvisor', () => {
  // `beta.advisor: false` pins the switch, so these cases read only the join fields.
  const base = { beta: { advisor: false } };

  it('fills the effective mode, schedule, intervals and timeout next to the switch from the remote default', () => {
    expect(
      withEffectiveAdvisor(
        { ...base, advisor: { enabled: true } },
        {
          defaultMode: 'proactive',
          defaultReviewSchedule: 'time',
          defaultReviewEverySteps: 5,
          defaultReviewIntervalMs: 180_000,
          defaultTimeoutMs: 600_000,
        },
      ).advisor,
    ).toEqual({
      enabled: false,
      mode: 'proactive',
      reviewSchedule: 'time',
      reviewEverySteps: 5,
      reviewIntervalMs: 180_000,
      timeoutMs: 600_000,
    });
  });

  it('keeps the built-in default without a policy and the explicit choice over one', () => {
    expect(withEffectiveAdvisor(base).advisor).toEqual({
      enabled: false,
      ...BUILT_IN_JOIN,
    });
    expect(
      withEffectiveAdvisor({ ...base, advisor: { mode: 'tool' } }, { defaultMode: 'proactive' })
        .advisor,
    ).toEqual({
      enabled: false,
      ...BUILT_IN_JOIN,
      mode: 'tool',
    });
  });

  it('gives the same answer when an effective snapshot is filled again', () => {
    const once = withEffectiveAdvisor(base, {
      defaultMode: 'proactive',
      defaultReviewEverySteps: 5,
    });
    expect(withEffectiveAdvisor(once).advisor).toEqual(once.advisor);
    expect(resolveAdvisorReviewEverySteps(once)).toBe(5);
  });
});

describe('advisor automatic max context window', () => {
  it('strips persisted contextWindow when parsing defaultAdvisor', () => {
    expect(
      parseDefaultAdvisorConfig({
        enabled: true,
        model: 'minimax/MiniMax-M3',
        thinking: { effort: 'high' },
        contextWindow: 512_000,
      }),
    ).toEqual({
      enabled: true,
      model: 'minimax/MiniMax-M3',
      thinking: { effort: 'high' },
    });
  });

  it('picks Math.max(...contextWindowOptions) and falls back to fixed limit.context', () => {
    expect(
      resolveAdvisorMaxContextWindow({
        contextWindowOptions: [200_000, 1_000_000, 512_000],
        limit: { context: 200_000 },
      }),
    ).toBe(1_000_000);
    expect(
      resolveAdvisorMaxContextWindow({
        contextWindowOptions: [],
        limit: { context: 256_000 },
      }),
    ).toBe(256_000);
    expect(
      resolveAdvisorMaxContextWindow({
        contextLimit: 128_000,
      }),
    ).toBe(128_000);
    expect(resolveAdvisorMaxContextWindow({})).toBeUndefined();
  });

  it('parses valid advisor.source values (auto, worker), coerces legacy thinker_raw/evidence to auto, and drops invalid values', () => {
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, source: 'thinker_raw' } }).advisor,
    ).toEqual({
      enabled: true,
      source: 'auto',
    });
    expect(parseAdvisorConfigFields({ advisor: { source: 'worker' } }).advisor).toEqual({
      source: 'worker',
    });
    expect(parseAdvisorConfigFields({ advisor: { source: 'evidence' } }).advisor).toEqual({
      source: 'auto',
    });
    expect(parseAdvisorConfigFields({ advisor: { source: 'auto' } }).advisor).toEqual({
      source: 'auto',
    });
    expect(
      parseAdvisorConfigFields({ advisor: { enabled: true, source: 'bogus' } }).advisor,
    ).toEqual({
      enabled: true,
    });
  });
});
