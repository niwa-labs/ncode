import { resolve } from 'node:path';

import { validateThreadOptions } from './args.js';
import { resolveCli, type ResolvedCli } from './cli-resolver.js';
import { NcodeInvocationError } from './errors.js';
import { Thread, type ThreadHost } from './thread.js';
import type { NcodeOptions, ThreadOptions } from './types.js';
import { checkCliVersion } from './version.js';

/** Entry point of the SDK. One instance resolves and version-checks the CLI once. */
export class Ncode {
  private cli: Promise<ResolvedCli> | undefined;
  private readonly host: ThreadHost;

  constructor(private readonly options: NcodeOptions = {}) {
    this.host = {
      ...(options.configPath === undefined ? {} : { configPath: resolve(options.configPath) }),
      childEnv: () => this.childEnv(),
      prepareCli: () => this.prepareCli(),
    };
  }

  /** Starts a new Thread. The Session is created by its first Turn. */
  startThread(options: ThreadOptions = {}): Thread {
    validateThreadOptions(options, false);
    return new Thread(this.host, options, null);
  }

  /** Continues an existing Session, for example one persisted from `thread.id`. */
  resumeThread(id: string, options: ThreadOptions = {}): Thread {
    if (typeof id !== 'string' || !id.trim()) {
      throw new NcodeInvocationError('resumeThread requires a non-empty Session id.');
    }
    validateThreadOptions(options, true);
    return new Thread(this.host, options, id.trim());
  }

  private childEnv(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = { ...(this.options.env ?? process.env) };
    if (this.options.dataDir !== undefined) {
      const resolvedDataDir = resolve(this.options.dataDir);
      env.NCODE_DATA_DIR = resolvedDataDir;
      env.MINIMAX_DATA_DIR = resolvedDataDir;
    }
    return env;
  }

  private prepareCli(): Promise<ResolvedCli> {
    this.cli ??= (async () => {
      const env = this.childEnv();
      const cli = resolveCli({
        ...(this.options.bin === undefined ? {} : { bin: this.options.bin }),
        ...(this.options.resolveFromCwd ? { resolveFromCwd: true } : {}),
        env,
      });
      await checkCliVersion(cli, env);
      return cli;
    })().catch((error: unknown) => {
      // Allow a later run to succeed after the user installs or upgrades the CLI.
      this.cli = undefined;
      throw error;
    });
    return this.cli;
  }
}
