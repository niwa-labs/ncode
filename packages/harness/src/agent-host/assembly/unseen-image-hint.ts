import { LocalImagesUnderstandToolDef } from '@mavis/agent-tools/desktop';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import { readPtcChildTools } from '../execution/ptc/catalog.js';

const DIRECT_HINT = ' images_understand can read it from its exact path.';
const RUN_CODE_HINT =
  ' Inside run_code, await tools.images_understand({ image_info: [{ file_path, prompt }] }) can read it from its exact path.';

function includesImagesUnderstand(tools: readonly RuntimeTool[] | undefined): boolean {
  return tools?.some((tool) => tool.def.name === LocalImagesUnderstandToolDef.name) === true;
}

/**
 * Follows the fact that the model cannot see an image. It is read from the final
 * catalog of the Turn and stays empty when that catalog has no images_understand.
 */
export function unseenImageHint(visibleTools: readonly RuntimeTool[]): string {
  return includesImagesUnderstand(visibleTools)
    ? DIRECT_HINT
    : unseenImageHintInRunCode(readPtcChildTools(visibleTools));
}

export function unseenImageHintInRunCode(
  childTools: readonly RuntimeTool[] | undefined,
): string {
  return includesImagesUnderstand(childTools) ? RUN_CODE_HINT : '';
}
