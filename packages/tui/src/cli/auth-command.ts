import {
  formatAccountHoldNotice,
  type TuiAccountHoldStatus,
} from '../account/matrix-account-client.js';
import type { McodeAuthApplication } from '../auth/application.js';
import { markTuiAuthorizationUrl } from '../auth/authorization-url.js';
import { createDefaultMcodeAuthApplication } from '../auth/factory.js';
import {
  createTuiExternalTargetOpener,
  type TuiExternalTargetOpener,
} from '../host/open-external.js';
import { resolveMcodeAuthEnvironment } from '../auth/environment.js';
import { hasLiveMismatchedDaemonManifest, prepareTuiDataDir } from '../runtime/data-dir.js';
import type { MavisRegion } from '@mavis/config';

interface TuiAuthCommandApplication {
  login: McodeAuthApplication['login'];
  logout: McodeAuthApplication['logout'];
}

export interface RunTuiAuthCommandOptions {
  readonly region?: MavisRegion;
  readonly lane?: string;
  /** Explicit `--profile` selector; beats the MINIMAX_PROFILE environment. */
  readonly profile?: string;
  readonly createApplication?: (region?: MavisRegion) => TuiAuthCommandApplication;
  readonly writeError?: (value: string) => void;
  readonly prepareDataDir?: typeof prepareTuiDataDir;
  readonly openBrowser?: boolean;
  readonly openExternalTarget?: TuiExternalTargetOpener;
  /** Fetch implementation for the post-login identity projection; test seam. */
  readonly fetchImpl?: typeof fetch;
  /** Optional post-login managed account-hold check override; test seam. */
  readonly checkAccountHold?: (region?: MavisRegion) => Promise<TuiAccountHoldStatus | undefined>;
  /** Optional hook to stop an idle daemon running on a different region after login. */
  readonly stopMismatchedDaemon?: (options: {
    readonly targetRegion: MavisRegion;
    readonly profile?: string;
    readonly dataDir?: string;
  }) => Promise<unknown>;
}

export async function runTuiLogin(options: RunTuiAuthCommandOptions = {}): Promise<string> {
  let resolvedDataDir: string | undefined;
  const application = options.createApplication
    ? options.createApplication(options.region)
    : await createAuthApplication(
        options.region,
        async (prepareOptions) => {
          const dir = await (options.prepareDataDir ?? prepareTuiDataDir)(prepareOptions);
          resolvedDataDir = dir;
          return dir;
        },
        options.profile,
        options.fetchImpl,
      );
  const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
  const result = await application.login((progress) => {
    const authorizationUrl = markTuiAuthorizationUrl(
      progress.verificationUriComplete ?? progress.verificationUri,
    );
    writeError(
      `Open: ${authorizationUrl}\nCode: ${progress.userCode}\nWaiting for authorization…\n`,
    );
    if (options.openBrowser === false) return;
    const openExternalTarget =
      options.openExternalTarget ?? createTuiExternalTargetOpener(process.cwd());
    void openExternalTarget(authorizationUrl).catch(() => {
      writeError("Couldn't open the default browser. Open the authorization URL above manually.\n");
    });
  });
  const effectiveRegion = options.region ?? resolveMcodeAuthEnvironment().region;
  const stopOptions = {
    targetRegion: effectiveRegion,
    ...(options.profile ? { profile: options.profile } : {}),
    ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
  };
  if (
    options.stopMismatchedDaemon ||
    (!options.createApplication && hasLiveMismatchedDaemonManifest(stopOptions))
  ) {
    const stopMismatchedDaemon =
      options.stopMismatchedDaemon ??
      (async (opts) => {
        const { stopIdleDaemonIfRegionMismatched } = await import('./run-daemon-command.js');
        return stopIdleDaemonIfRegionMismatched(opts);
      });
    try {
      await stopMismatchedDaemon(stopOptions);
    } catch {
      // Login already succeeded; ignore daemon cleanup failures here.
    }
  }
  const accountHold = result.accountHold?.onHold
    ? result.accountHold
    : options.checkAccountHold
      ? await options.checkAccountHold(options.region).catch(() => undefined)
      : undefined;
  if (accountHold?.onHold) {
    writeError(`${formatAccountHoldNotice(accountHold)}\n`);
  }
  return result.message;
}

export async function runTuiLogout(options: RunTuiAuthCommandOptions = {}): Promise<string> {
  const application = options.createApplication
    ? options.createApplication(options.region)
    : await createAuthApplication(
        options.region,
        options.prepareDataDir,
        options.profile,
        options.fetchImpl,
      );
  const result = await application.logout();
  if (result.logoutUrl) {
    const writeError = options.writeError ?? ((value: string) => process.stderr.write(value));
    writeError(`Finish signing out in your browser:\n${result.logoutUrl}\n`);
    if (options.openBrowser !== false) {
      const reportOpenFailure = () =>
        writeError("Couldn't open the default browser. Open the sign-out URL above manually.\n");
      try {
        const openExternalTarget =
          options.openExternalTarget ?? createTuiExternalTargetOpener(process.cwd());
        void openExternalTarget(result.logoutUrl).catch(reportOpenFailure);
      } catch {
        reportOpenFailure();
      }
    }
  }
  return result.message;
}

async function createAuthApplication(
  region?: MavisRegion,
  prepareDataDirFn: typeof prepareTuiDataDir = prepareTuiDataDir,
  profile?: string,
  fetchImpl?: typeof fetch,
): Promise<McodeAuthApplication> {
  return createDefaultMcodeAuthApplication({
    dataDir: await prepareDataDirFn({ profile }),
    ...(region ? { region } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}
