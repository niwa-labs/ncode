import type { PiBeforeLlmCallHook } from '@mavis/agent-core/pi-turn-runner';
import {
  assertNoSymlinkBelow,
  readPtcScriptCatalog,
  renderPtcScriptCatalog,
  resolvePtcScriptRoots,
  type PtcScriptDirectoryInput,
} from '@mavis/agent-tools/desktop';

import type { ContextUsageAnchorState } from '../../compaction/execution/usage-anchor.js';
import { fitsReminderInFinalRequest } from './reminder-admission.js';

export const PTC_SCRIPT_CATALOG_CUSTOM_TYPE = 'ptc_script_catalog';

export interface PtcScriptCatalogReminderOptions {
  readonly isEnabled: (sessionId: string) => boolean | Promise<boolean>;
  readonly resolveRootsInput: (
    sessionId: string,
  ) => PtcScriptDirectoryInput | undefined | Promise<PtcScriptDirectoryInput | undefined>;
  readonly usageAnchor?: ContextUsageAnchorState;
}

function lastCatalogContentInCurrentWindow(messages: readonly unknown[]): string | undefined {
  let startIndex = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message && typeof message === 'object' && Reflect.get(message, 'role') === 'compactionSummary') {
      startIndex = i + 1;
      break;
    }
  }
  for (let i = messages.length - 1; i >= startIndex; i -= 1) {
    const message = messages[i];
    if (!message || typeof message !== 'object') continue;
    if (
      Reflect.get(message, 'role') === 'custom' &&
      Reflect.get(message, 'customType') === PTC_SCRIPT_CATALOG_CUSTOM_TYPE
    ) {
      const content = Reflect.get(message, 'content');
      if (typeof content === 'string') return content;
    }
  }
  return undefined;
}

/**
 * Injects `<run-code-scripts>` before the current user message when
 * `beta.ptcScripts` is active and saved scripts exist. Refreshes automatically
 * after compaction or when the listed script catalog changes.
 */
export function createPtcScriptCatalogReminderHook(
  options: PtcScriptCatalogReminderOptions,
): PiBeforeLlmCallHook {
  return async (input) => {
    if (!input.sessionId) return undefined;
    if (input.phase !== 'initial') {
      // Only re-inject mid-turn if compaction just cleared prior window markers.
      const hasCurrentWindowMarker =
        lastCatalogContentInCurrentWindow(input.canonicalMessages) !== undefined;
      if (hasCurrentWindowMarker) return undefined;
      const hasCompaction = input.canonicalMessages.some(
        (msg) => msg && typeof msg === 'object' && Reflect.get(msg, 'role') === 'compactionSummary',
      );
      if (!hasCompaction) return undefined;
    }
    if (!(await options.isEnabled(input.sessionId))) return undefined;
    const rootsInput = await options.resolveRootsInput(input.sessionId);
    if (!rootsInput) return undefined;
    const rawRoots = resolvePtcScriptRoots(rootsInput);
    const roots = (() => {
      if (!rawRoots.project) return rawRoots;
      try {
        assertNoSymlinkBelow(rawRoots.workspaceDir, rawRoots.project);
        return rawRoots;
      } catch {
        return {
          user: rawRoots.user,
          skills: rawRoots.skills,
          homeDir: rawRoots.homeDir,
          workspaceDir: rawRoots.workspaceDir,
        };
      }
    })();
    const listed = readPtcScriptCatalog(roots);
    const content = renderPtcScriptCatalog(listed);
    if (!content) return undefined;

    const existing = lastCatalogContentInCurrentWindow(input.canonicalMessages);
    if (existing === content) return undefined;

    const marker = {
      role: 'custom' as const,
      customType: PTC_SCRIPT_CATALOG_CUSTOM_TYPE,
      content,
      display: false as const,
      timestamp: Date.now(),
    };
    if (options.usageAnchor && !fitsReminderInFinalRequest(input, marker, options.usageAnchor)) {
      return undefined;
    }
    return {
      type: 'appendMessage',
      reason: PTC_SCRIPT_CATALOG_CUSTOM_TYPE,
      message: marker,
      ...(input.phase === 'initial' ? { placement: 'before-current-user' as const } : {}),
    };
  };
}
