import {
  bindTool,
  type ToolDefinition,
  type ToolImpl,
  type ToolResult,
} from '@mavis/agent-core/tools';

import {
  MatrixImagesUnderstandTool,
  MatrixImagesUnderstandToolDef,
  type MatrixImagesUnderstandInput,
} from '../cloud/matrix-tools/index.js';
import type { DesktopMatrixClient } from './matrix-client.js';
import { DesktopMatrixMediaClient } from './matrix-media-client.js';
import { withDesktopCompletenessReport } from './ptc-result-projection.js';
import type { LocalRuntimeToolContext } from './types.js';

/**
 * The Matrix tool under its own name, described for the only models that get it
 * here: those that cannot take images (`getSuppressedToolNamesForModelCapabilities`
 * hides it from the others).
 */
export const LocalImagesUnderstandToolDef = {
  ...MatrixImagesUnderstandToolDef,
  description:
    'Look at local image files through a separate vision model and get text answers about them. ' +
    'You cannot see images yourself, so use this whenever the contents of an image matter: ' +
    'a file in the workspace, or an attachment of the user by its exact path. ' +
    'Ask in `prompt` for exactly what you need, including any text to transcribe. ' +
    'Batch up to 10 images in one call.',
} as const satisfies ToolDefinition;

export interface LocalImagesUnderstandDeps {
  /** Runs the tool and its uploads, so both carry the same live sign-in. */
  readonly client: DesktopMatrixClient;
  /** Readable roots besides the workspace, such as the attachment store. */
  readonly extraInputRoots?: readonly string[];
}

@bindTool(LocalImagesUnderstandToolDef)
export class LocalImagesUnderstandTool implements ToolImpl<
  typeof LocalImagesUnderstandToolDef.schema,
  LocalRuntimeToolContext
> {
  private readonly tool: MatrixImagesUnderstandTool;

  constructor(workspaceRoot: string, deps: LocalImagesUnderstandDeps) {
    this.tool = new MatrixImagesUnderstandTool(
      deps.client,
      new DesktopMatrixMediaClient(deps.client),
      { workspaceRoot, extraInputRoots: deps.extraInputRoots ?? [] },
    );
  }

  async execute(
    ctx: LocalRuntimeToolContext,
    input: MatrixImagesUnderstandInput,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const result = await this.tool.execute(ctx, input, signal);
    if (isFailure(result)) {
      const { programmatic: _programmatic, ...failure } = result;
      return { ...failure, isError: true };
    }
    return withDesktopCompletenessReport(LocalImagesUnderstandToolDef.name, result);
  }
}

/** The service also reports a failure as HTTP 200 with a non-zero `code` in the payload. */
function isFailure(result: ToolResult): boolean {
  const payload = result.programmatic?.data as { readonly code?: unknown } | undefined;
  return (
    result.isError === true ||
    result.details?.ok === false ||
    (typeof payload?.code === 'number' && payload.code !== 0)
  );
}
