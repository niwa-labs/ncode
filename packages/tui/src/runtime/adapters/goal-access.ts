import type { GlobalThreadGoal } from '@mavis/shared/global-events';
import type { TuiAttachment } from '../../types/invocation.js';
import type { TuiRuntimeAccessContext } from './access-context.js';
import type { TuiGoalResume } from '../port.js';

export class TuiGoalAccess {
  constructor(private readonly context: TuiRuntimeAccessContext) {}

  isEnabled(): boolean {
    return this.context.service('goal.enabled').isGoalEnabled();
  }

  get(sessionId: string): Promise<GlobalThreadGoal | undefined> {
    return this.context.service('goal.read').getGoal(sessionId);
  }

  create(input: {
    readonly sessionId: string;
    readonly objective: string;
    readonly tokenBudget?: number | null;
    readonly turnBudget?: number | null;
    readonly timeBudgetSeconds?: number | null;
    readonly verifyCommand?: string | null;
    readonly verifyTimeoutSeconds?: number | null;
    readonly verificationMode?: GlobalThreadGoal['verificationMode'];
    readonly deferKickoff?: boolean;
    readonly attachments?: readonly TuiAttachment[];
  }): Promise<GlobalThreadGoal> {
    return this.context.service('goal.create').createGoal({
      sessionId: input.sessionId,
      objective: input.objective,
      ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
      ...(input.turnBudget !== undefined ? { turnBudget: input.turnBudget } : {}),
      ...(input.timeBudgetSeconds !== undefined
        ? { timeBudgetSeconds: input.timeBudgetSeconds }
        : {}),
      ...(input.verifyCommand !== undefined ? { verifyCommand: input.verifyCommand } : {}),
      ...(input.verifyTimeoutSeconds !== undefined
        ? { verifyTimeoutSeconds: input.verifyTimeoutSeconds }
        : {}),
      ...(input.verificationMode !== undefined ? { verificationMode: input.verificationMode } : {}),
      ...(input.deferKickoff !== undefined ? { deferKickoff: input.deferKickoff } : {}),
      ...(input.attachments?.length
        ? {
            kickoffAttachments: input.attachments.map((attachment) => ({
              type: attachment.type,
              filePath: attachment.filePath,
              fileName: attachment.fileName,
              mimeType: attachment.mimeType,
            })),
          }
        : {}),
    });
  }

  patch(
    sessionId: string,
    patch: {
      readonly status?: GlobalThreadGoal['status'];
      readonly objective?: string;
      readonly tokenBudget?: number | null;
      readonly turnBudget?: number | null;
      readonly timeBudgetSeconds?: number | null;
      readonly verifyCommand?: string | null;
      readonly verifyTimeoutSeconds?: number | null;
      readonly verificationMode?: GlobalThreadGoal['verificationMode'];
    },
  ): Promise<GlobalThreadGoal> {
    return this.context.service('goal.patch').patchGoal(sessionId, patch);
  }

  resume(sessionId: string): Promise<TuiGoalResume> {
    return this.context.service('goal.resume').resumeGoal(sessionId);
  }

  clear(sessionId: string): Promise<boolean> {
    return this.context.service('goal.clear').clearGoal(sessionId);
  }

  runningTurnId(sessionId: string): Promise<string | undefined> | string | undefined {
    return this.context.service('goal.running-turn').getRunningGoalTurnId(sessionId);
  }

  async recoverOnSessionAttach(sessionId: string): Promise<GlobalThreadGoal | undefined> {
    const service = this.context.service('goal.recover');
    if (typeof service.recoverGoalOnSessionAttach !== 'function') {
      return undefined;
    }
    try {
      return await service.recoverGoalOnSessionAttach(sessionId);
    } catch (error) {
      if (isMethodNotAllowedError(error)) return undefined;
      throw error;
    }
  }
}

function isMethodNotAllowedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === 'METHOD_NOT_ALLOWED') return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && message.includes('METHOD_NOT_ALLOWED');
}
