import {
  createProductionRunawayGuardToolPolicies as createSharedRunawayGuardToolPolicies,
  type RunawayGuardToolPolicy,
} from '@mavis/agent-extension';

/**
 * Shared production policies from `@mavis/agent-extension` (including `run_code`
 * child-step and `task_output` polling tracking) overlaid with Ncode's
 * digit-collapsing shell action key so number-varied polling loops are caught.
 */
export function createProductionRunawayGuardToolPolicies(options?: {
  readonly pollingRestartCountAfter?: number;
}): Readonly<Record<string, RunawayGuardToolPolicy>> {
  const base = createSharedRunawayGuardToolPolicies(options);
  const withShellActionKey = (name: 'bash' | 'sh' | 'shell' | 'zsh'): RunawayGuardToolPolicy => ({
    ...base[name],
    kind: 'detect',
    projectActionKey: projectShellActionKey,
  });
  return {
    ...base,
    bash: withShellActionKey('bash'),
    sh: withShellActionKey('sh'),
    shell: withShellActionKey('shell'),
    zsh: withShellActionKey('zsh'),
  };
}

/**
 * Detection skeleton of a shell invocation: the command text with every run
 * of 2+ digits collapsed to `#` (single digits stay — loop counters and
 * one-off flags differ meaningfully). Non-command arguments pass through
 * unchanged; a missing command falls back to the raw arguments.
 */
function projectShellActionKey(argumentsValue: unknown): unknown {
  if (!isRecord(argumentsValue)) return argumentsValue;
  for (const key of ['command', 'cmd', 'script', 'input', '_raw'] as const) {
    const command = nonEmptyString(argumentsValue[key]);
    if (command) {
      return { ...argumentsValue, [key]: command.replace(/\d{2,}/gu, '#') };
    }
  }
  return argumentsValue;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
