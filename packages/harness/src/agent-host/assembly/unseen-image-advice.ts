import { LocalImagesUnderstandToolDef } from '@mavis/agent-tools/desktop';
import type { RuntimeTool } from '@mavis/agent-core/tools';

import { readPtcChildTools } from '../execution/ptc/catalog.js';

/** How the model reaches images_understand in this Turn; `undefined` when it is not there. */
export type ImagesUnderstandCall = 'direct' | 'run_code';

export function includesImagesUnderstand(tools: readonly RuntimeTool[] | undefined): boolean {
  return tools?.some((tool) => tool.def.name === LocalImagesUnderstandToolDef.name) === true;
}

/** Reads the final catalog of the Turn, so the advice never names a tool that is not offered. */
export function imagesUnderstandCall(
  visibleTools: readonly RuntimeTool[],
): ImagesUnderstandCall | undefined {
  if (includesImagesUnderstand(visibleTools)) return 'direct';
  return includesImagesUnderstand(readPtcChildTools(visibleTools)) ? 'run_code' : undefined;
}

/** What a model that cannot see an image should do about it. */
export function unseenImageAdvice(call: ImagesUnderstandCall | undefined): string {
  switch (call) {
    case 'direct':
      return 'If its contents matter, call images_understand with the exact image path and ask for what you need.';
    case 'run_code':
      return 'If its contents matter, call await tools.images_understand({ image_info: [{ file_path, prompt }] }) inside run_code with the exact image path and ask for what you need.';
    case undefined:
      return 'No tool in this turn can look at it either. Do not write your own OCR or image analysis: tell the user about the limitation, and ask them to switch to a multimodal model or provide a text description.';
  }
}
