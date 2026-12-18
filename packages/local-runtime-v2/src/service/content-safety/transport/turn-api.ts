import { SAFETY_CHECK_V2_SCENE, SafetyCheckV2Error } from '@mavis/shared/safety-check-v2';
import { callSafetyApi, SAFETY_SCENE, type SafetyCheckResult } from './api.js';
import { callLocalSafetyCheckV2, type LocalSafetyCheckV2Result } from './api-v2.js';

/** V2 reviews input and every output stream; config retains its V1 contract. */
export async function callTurnSafetyApi(
  input: Parameters<typeof callSafetyApi>[0],
): Promise<SafetyCheckResult> {
  if (
    input.scene === SAFETY_SCENE.UserInput ||
    input.scene === SAFETY_SCENE.MessageOutput ||
    input.scene === SAFETY_SCENE.ThinkingContent ||
    input.scene === SAFETY_SCENE.StreamChunk
  ) {
    return reviewV2(input);
  }
  return callSafetyApi(input);
}

async function reviewV2(input: Parameters<typeof callSafetyApi>[0]): Promise<SafetyCheckResult> {
  if (!input.content.trim()) return { pass: true };
  try {
    const result = await callLocalSafetyCheckV2({
      ...input,
      request: {
        content_text: input.content,
        scene: v2Scene(input.scene),
      },
    });
    return mapV2Result(result, input.scene);
  } catch (error) {
    // No V2 verdict is fail-closed, including gateway 5xx; never retry through V1.
    const authError = error instanceof SafetyCheckV2Error && error.kind === 'auth';
    return {
      pass: false,
      reason: 'Service unavailable',
      retryWithV2: true,
      errorKind: authError ? 'auth_error' : 'local_error',
      // Transport retries and permanent failures are final; only an
      // application-level upstream error may still be retried by outer policy.
      ...(error instanceof SafetyCheckV2Error && error.kind === 'upstream'
        ? {}
        : { retryable: false }),
    };
  }
}

function v2Scene(scene: Parameters<typeof callSafetyApi>[0]['scene']) {
  if (scene === SAFETY_SCENE.UserInput) return SAFETY_CHECK_V2_SCENE.DesktopUserQuery;
  if (scene === SAFETY_SCENE.ThinkingContent) return SAFETY_CHECK_V2_SCENE.DesktopAssistantThinking;
  return SAFETY_CHECK_V2_SCENE.DesktopAssistantReply;
}

function mapV2Result(
  result: LocalSafetyCheckV2Result,
  scene: Parameters<typeof callSafetyApi>[0]['scene'],
): SafetyCheckResult {
  // An input guide without text is a pass; only output review uses SR fallback.
  if (
    scene === SAFETY_SCENE.UserInput &&
    result.action === 'guide' &&
    !result.guidePrompt?.trim()
  ) {
    return { pass: true, action: 'allow' };
  }
  return {
    pass: result.action === 'allow',
    action: result.action,
    ...(result.action !== 'allow' ? { errorKind: 'rejected' as const } : {}),
    ...(result.action === 'replace' ? { suggestion: result.replacementText } : {}),
    ...('guidePrompt' in result && result.guidePrompt ? { guide_prompt: result.guidePrompt } : {}),
  };
}
