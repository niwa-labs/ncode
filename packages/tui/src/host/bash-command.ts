import { stripRuntimeBoundaryKeysFrom } from '@mavis/shared/runtime-boundary-env';

export interface TuiBashResult {
  readonly exitCode: number | undefined;
  readonly cancelled: boolean;
}

export type ExecuteTuiBash = (input: {
  readonly command: string;
  readonly dataDir?: string;
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly onOutput: (text: string) => void;
}) => Promise<TuiBashResult>;

export const executeTuiBash: ExecuteTuiBash = async (input) => {
  // Port-mode (W01): the `parentDeathGuard` option came from our vendored 0.79
  // patch (ledger §5.1 family `parent-death-guard`); upstream pi-coding-agent
  // 1.x does not accept it yet, so host bash runs unguarded until restored.
  const { createLocalBashOperations, createShellOutputDecoder } =
    await import('@earendil-works/pi-coding-agent/tools');
  const operations = createLocalBashOperations();
  const env = { ...process.env };
  stripRuntimeBoundaryKeysFrom(env, 'agent-runtime');
  const decoders = {
    stdout: createShellOutputDecoder(),
    stderr: createShellOutputDecoder(),
    combined: createShellOutputDecoder(),
  };
  try {
    const result = await operations.exec(input.command, input.cwd, {
      signal: input.signal,
      env,
      onData: (data, stream) => input.onOutput(decoders[stream ?? 'combined'].write(data)),
    });
    return { exitCode: result.exitCode ?? undefined, cancelled: input.signal.aborted };
  } catch (error) {
    if (input.signal.aborted) return { exitCode: undefined, cancelled: true };
    throw error;
  } finally {
    for (const decoder of Object.values(decoders)) input.onOutput(decoder.end());
  }
};
