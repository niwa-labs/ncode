import type { PiAfterLlmCallHook } from '@mavis/agent-core/pi-turn-runner';
import type { AgentExtension } from '@mavis/agent-runtime';
import type { BrowserUseTurnToolSafetyGuard } from './contracts.js';

const ASK_USER_TOOL_NAME = 'ask_user';
const SKILL_TOOL_NAME = 'skill';

const CONTINUABLE_FAILED_READ_ACTIONS: Readonly<Record<string, true>> = {
  inspect: true,
  query: true,
  wait: true,
  screenshot: true,
  list_tabs: true,
};

export function isBrowserUseToolingAvailable(
  filePanelBrowserEnabled: boolean | undefined,
  browserUseToolingEnabled: boolean | undefined,
  provider?: string,
): boolean {
  if (browserUseToolingEnabled !== true) return false;
  const normalizedProvider = provider?.trim();
  return normalizedProvider && normalizedProvider !== 'electron-file-panel'
    ? true
    : filePanelBrowserEnabled === true;
}

function createBrowserSkillExclusiveStepHook(options: {
  readonly requiredSkillName: (sessionId: string, turnId: string) => string | undefined;
}): PiAfterLlmCallHook {
  return async (input) => {
    const requiredSkillName = options.requiredSkillName(input.sessionId, input.turnId);
    if (!requiredSkillName) return undefined;
    const toolCalls = input.message.content.filter((block) => block.type === 'toolCall');
    if (toolCalls.length < 2) return undefined;

    const loadsBrowserSkill = toolCalls.some(
      (toolCall) =>
        toolCall.name === SKILL_TOOL_NAME &&
        readSkillName(toolCall.arguments) === requiredSkillName,
    );
    if (!loadsBrowserSkill) return undefined;

    return {
      type: 'retry',
      reason: 'browser_skill_must_be_loaded_alone',
      prompt:
        `Load ${requiredSkillName} in an assistant step containing only the ` +
        '`skill` tool call. Do not call Browser, shell, file, or any other tool in the same ' +
        'assistant response. After the Skill result returns, decide the next Browser action in ' +
        'a new assistant response.',
    };
  };
}

export function createBrowserUseExtension(options: {
  readonly requiredSkillName: (sessionId: string, turnId: string) => string | undefined;
  readonly clearTurn: (sessionId: string, turnId: string) => void;
  readonly notifyLifecycle?: (
    type: 'turn_end',
    sessionId: string,
    turnId: string | undefined,
  ) => void;
}): AgentExtension {
  const exclusiveSkillStep = createBrowserSkillExclusiveStepHook(options);
  const safeNotify = (
    type: 'turn_end',
    sessionId: string,
    turnId: string | undefined,
  ): void => {
    try {
      options.notifyLifecycle?.(type, sessionId, turnId);
    } catch {
      // Provider lifecycle cleanup must not fail turn teardown.
    }
  };
  return {
    id: 'browser-use-policy',
    description: 'Enforces Browser Skill ordering before Browser tool execution.',
    init(api): void {
      api.on('after_llm_call', (input) => exclusiveSkillStep(input));
      api.on('turn_end', (event) => {
        options.clearTurn(event.sessionId, event.turnId);
        safeNotify('turn_end', event.sessionId, event.turnId);
      });
    },
  };
}

export function createBrowserUseTurnToolSafetyGuard(options: {
  readonly rejectLegacyFeatureEnable: boolean;
}): BrowserUseTurnToolSafetyGuard {
  let requiredTool: typeof ASK_USER_TOOL_NAME | undefined;
  const stoppedPrograms = new Set<string>();
  return {
    beforeToolCall(input) {
      if (options.rejectLegacyFeatureEnable && isLegacyBrowserFeatureEnable(input)) {
        return {
          block: true,
          reason:
            'BROWSER_PLUGIN_MANAGED: Desktop Browser control is managed by the Browser Use Plugin; the legacy request_feature_enable card is not accepted.',
        };
      }
      const parentToolCallId = readParentToolCallId(input);
      if (
        parentToolCallId &&
        stoppedPrograms.has(parentToolCallId) &&
        isBrowserToolName(input.toolCall.name)
      ) {
        return {
          block: true,
          reason:
            'BROWSER_PTC_STOPPED: an earlier Browser call in this run_code program failed, so later Browser calls of the program do not run. Return, read the failure, and decide the next step.',
        };
      }
      if (!requiredTool || input.toolCall.name === requiredTool) return undefined;
      return {
        block: true,
        reason:
          `REQUIRED_NEXT_TOOL: Browser requires an actual ${requiredTool} tool call before ` +
          `any other tool; blocked ${input.toolCall.name}.`,
      };
    },
    afterToolCall(input) {
      // A trusted Browser result can be marked as an error after compact
      // result bounding while still carrying a binding takeover marker.
      if (!isTrustedBrowserToolCall(input.toolCall)) return;
      if (readRequiredNextTool(input.result?.details) === ASK_USER_TOOL_NAME) {
        requiredTool = ASK_USER_TOOL_NAME;
      }
      const parentToolCallId = readParentToolCallId(input);
      if (
        parentToolCallId &&
        input.isError === true &&
        !isFailedReadThatMayContinue(input.toolCall.name, input.args, input.result)
      ) {
        stoppedPrograms.add(parentToolCallId);
      }
    },
  };
}

export function isFailedReadThatMayContinue(
  toolName: string,
  args: unknown,
  result: unknown,
): boolean {
  const details =
    isRecord(result) && isRecord(result.details) ? result.details : undefined;
  const action = [
    details?.action,
    isRecord(args) ? args.action : undefined,
    toolName.replace(/^browser_/u, ''),
  ].find((candidate): candidate is string => typeof candidate === 'string');
  if (!action || CONTINUABLE_FAILED_READ_ACTIONS[action] !== true) return false;
  const nestedResult = isRecord(details?.result) ? details.result : undefined;
  return (
    details?.code !== 'BROWSER_OPERATION_TIMEOUT' &&
    nestedResult?.code !== 'BROWSER_OPERATION_TIMEOUT'
  );
}

function readParentToolCallId(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  const id = input.parentToolCallId;
  return typeof id === 'string' && id.trim() ? id : undefined;
}

function isBrowserToolName(name: string): boolean {
  return name === 'browser' || name.startsWith('browser_');
}

function isLegacyBrowserFeatureEnable(
  input: Parameters<BrowserUseTurnToolSafetyGuard['beforeToolCall']>[0],
): boolean {
  if (input.toolCall.name !== 'request_feature_enable') return false;
  const source = (input.toolCall as { readonly source?: unknown }).source;
  if (source !== undefined && source !== 'builtin') return false;
  return isRecord(input.args) && input.args.featureKey === 'browser-use';
}

function isTrustedBrowserToolCall(toolCall: { readonly name: string }): boolean {
  if (!isBrowserToolName(toolCall.name)) return false;

  // Runtime-native tools historically had no source marker. When a marker is
  // present, reject configured/MCP tools that merely imitate a Browser name.
  const source = (toolCall as { readonly source?: unknown }).source;
  return source === undefined || source === 'builtin';
}

function readRequiredNextTool(details: unknown): string | undefined {
  if (!isRecord(details)) return undefined;
  const result = details.result;
  if (!isRecord(result)) return undefined;
  const safety = result.safety;
  if (!isRecord(safety)) return undefined;
  return typeof safety.requiredNextTool === 'string' ? safety.requiredNextTool : undefined;
}

function readSkillName(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const name = Reflect.get(value, 'name');
  return typeof name === 'string' ? name : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
