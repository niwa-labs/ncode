import { resolve } from 'node:path';
import { formatComponentVersions } from '../application/build-marker.js';
import { Command, InvalidArgumentError, type Option } from 'commander';
import type { MavisRegion } from '@mavis/config';
import { parsePluginSelector } from '@mavis/shared';
import { TuiContributionRegistry } from '../contributions/index.js';
import type { RawTuiExecOptions } from '../headless/invocation.js';
import type { SessionContextStrategyPayload } from '@mavis/protocol/local';
import {
  applyContextStrategyEnv,
  applyExecCliContract,
  applyExecReviewCliContract,
  applyExtendedContextStrategyCliOptions,
  applyInteractiveCliContract,
  applyProfileCliOption,
  applyPtcCliOptions,
  buildContextStrategyPayloadFromCli,
  CONTEXT_MODE_OPTION_DESCRIPTION,
  hasExtendedContextStrategyFields,
  inheritProfileOption,
  inheritPtcOption,
  parseContextStrategyCliOption,
  parseStagesCliOption,
  rejectUnsupportedProfileOption,
  resolveInteractiveLaunchRequest,
  STAGES_OPTION_DESCRIPTION,
  type ContextStrategyCliValue,
  type RawContextStrategyCliOptions,
  type RawTuiInteractiveOptions,
  type StageTrackingCliValue,
  type TuiInteractiveLaunchRequest,
} from './contract.js';
import type { McodeProviderCliRequest } from './provider-command.js';
import type { McodeMcpCliRequest, McodeMcpPluginSelector } from './mcp-command.js';
import type { McodeProfileCliRequest } from './profile-command.js';
import type { McodeDaemonCliRequest } from './run-daemon-command.js';
import {
  isModelProviderApiFormat,
  MCODE_PROVIDER_API_FORMATS,
  type McodeProviderApiFormat,
} from '../provider/contract.js';
import type { McodePluginCliRequest, McodePluginMarketplace } from '../plugin/contract.js';
import { resolveTuiManagedBackendLane } from './environment.js';
import { setSelectedTuiCliProfile } from '../runtime/data-dir.js';
import {
  applySystemPromptCliOptions,
  inheritSystemPromptOptions,
  rejectUnsupportedSystemPromptOptions,
  resolveSystemPromptOverrides,
  SYSTEM_PROMPT_OPTION_NAMES,
  type RawSystemPromptOptions,
  type SystemPromptOverrides,
} from './system-prompt-options.js';
import type { McodeTelemetryCliAction } from './telemetry-command.js';

export type { TuiInteractiveLaunchRequest } from './contract.js';

export interface TuiCliCommandContribution {
  readonly id: string;
  readonly order?: number;
  readonly name: string;
  readonly register: (program: Command, options: CreateTuiProgramOptions) => void;
}

export interface CreateTuiProgramOptions {
  version: string;
  launchTui: (request: TuiInteractiveLaunchRequest) => Promise<void>;
  runExec: (
    prompt: string | undefined,
    commandOptions: RawTuiExecOptions,
    lane?: string,
  ) => Promise<void>;
  runAcp?: (
    lane?: string,
    systemPromptOverrides?: SystemPromptOverrides,
    ptc?: boolean,
    profile?: string,
    noDaemon?: boolean,
    noBuiltinTools?: boolean,
    sessionMcpOnly?: boolean,
    contextStrategy?: ContextStrategyCliValue,
    stages?: StageTrackingCliValue,
    contextStrategyPayload?: SessionContextStrategyPayload,
  ) => Promise<void>;
  runLogin: (
    region?: MavisRegion,
    openBrowser?: boolean,
    lane?: string,
    profile?: string,
  ) => Promise<void>;
  runLogout: (region?: MavisRegion, profile?: string) => Promise<void>;
  runUpdate: () => Promise<void>;
  runProvider?: (request: McodeProviderCliRequest, lane?: string) => Promise<void>;
  runMcp?: (request: McodeMcpCliRequest, lane?: string) => Promise<void>;
  runProfile?: (request: McodeProfileCliRequest, lane?: string) => Promise<void>;
  runPlugin?: (request: McodePluginCliRequest, lane?: string) => Promise<void>;
  runTelemetry?: (action: McodeTelemetryCliAction) => Promise<void>;
  runDaemon?: (request: McodeDaemonCliRequest) => Promise<void>;
  exposeManagedBackendLane?: boolean;
  /** False in a package without the advisor (`beta.advisor`): `--advisor` is not registered. */
  exposeAdvisor?: boolean;
  exposeBunny?: boolean;
  resolveLane?: typeof resolveTuiManagedBackendLane;
  allowStartupEnvironmentSelection?: boolean;
  commandContributions?: readonly TuiCliCommandContribution[];
}

export function createTuiProgram(options: CreateTuiProgramOptions): Command {
  let activeLane: string | undefined;
  let activeProfile: string | undefined;
  const withLane = <T extends object>(request: T): T & { lane?: string } => ({
    ...request,
    ...(activeLane ? { lane: activeLane } : {}),
  });
  const runProvider = (request: McodeProviderCliRequest) =>
    activeLane
      ? requireProviderRunner(options)(request, activeLane)
      : requireProviderRunner(options)(request);
  const runMcp = (request: McodeMcpCliRequest) =>
    activeLane
      ? requireMcpRunner(options)(request, activeLane)
      : requireMcpRunner(options)(request);
  const runPlugin = (request: McodePluginCliRequest) =>
    activeLane
      ? requirePluginRunner(options)(request, activeLane)
      : requirePluginRunner(options)(request);
  const runDaemon = (request: McodeDaemonCliRequest) =>
    (options.runDaemon ?? defaultRunDaemon)(request);
  const runProfile = (request: McodeProfileCliRequest) =>
    options.runProfile
      ? activeLane
        ? options.runProfile(request, activeLane)
        : options.runProfile(request)
      : defaultRunProfile(request);
  const program = applyInteractiveCliContract(
    new Command()
      .name('ncode')
      .description('Ncode — terminal coding agent for MiniMax\nAn independent Niwa Labs fork of MiniMax Code (MCode), built with Pi.')
      .version(formatComponentVersions(options.version))
      .enablePositionalOptions(),
    {
      allowStartupEnvironmentSelection: options.allowStartupEnvironmentSelection,
      exposeManagedBackendLane: options.exposeManagedBackendLane,
      exposeAdvisor: options.exposeAdvisor,
      exposeBunny: options.exposeBunny,
    },
  ).action((prompt: string | undefined, commandOptions: RawTuiInteractiveOptions) =>
    options.launchTui(withLane(resolveInteractiveLaunchRequest(prompt, commandOptions))),
  );

  program
    .command('version')
    .description('Show the Ncode, upstream MCode, and Pi versions')
    .action(() => {
      process.stdout.write(`${formatComponentVersions(options.version)}\n`);
    });

  program.hook('preAction', (_program, actionCommand) => {
    if (actionCommand !== program && program.opts<RawTuiInteractiveOptions>().bunny) {
      throw new Error('--bunny is only supported by the interactive TUI, not subcommands.');
    }
    rejectUnsupportedSystemPromptOptions(actionCommand);
    rejectUnsupportedProfileOption(actionCommand);
    activeProfile = inheritProfileOption(actionCommand);
    setSelectedTuiCliProfile(activeProfile);
    const rootOpts = program.opts<{ lane?: string; contextMode?: string; stages?: string }>();
    const actionOpts = actionCommand.opts<{ contextMode?: string; stages?: string }>();
    applyContextStrategyEnv({
      contextMode: actionOpts.contextMode ?? rootOpts.contextMode,
      stages: actionOpts.stages ?? rootOpts.stages,
    });
    activeLane = (options.resolveLane ?? resolveTuiManagedBackendLane)(rootOpts.lane);
  });
  program.hook('postAction', () => {
    setSelectedTuiCliProfile(undefined);
  });

  applyProfileCliOption(
    program
      .command('init')
      .description('Analyze the codebase and generate AGENTS.md with the Runtime init Skill'),
  )
    .argument('[directory]', 'project directory', '.')
    // Session Project resolution only accepts absolute workspace paths, so the
    // default '.' and any relative directory must be resolved at the CLI boundary.
    .action((directory: string) =>
      options.launchTui(
        withLane({
          initialPrompt: '/init',
          workspaceDir: resolve(directory),
          ...(activeProfile !== undefined ? { profile: activeProfile } : {}),
        }),
      ),
    );


  const exec = program.command('exec').description('Run one prompt without starting the TUI');
  applyExecCliContract(exec, { exposeAdvisor: options.exposeAdvisor }).action(
    (prompt: string | undefined, commandOptions: RawTuiExecOptions) => {
      const rootOpts = program.opts<RawContextStrategyCliOptions>();
      const ptc = inheritPtcOption(exec, commandOptions);
      const resolved = inheritSystemPromptOptions(exec, {
        ...commandOptions,
        ...(ptc !== undefined ? { ptc } : {}),
        ...(commandOptions.profile === undefined && activeProfile !== undefined
          ? { profile: activeProfile }
          : {}),
        ...(commandOptions.contextMode === undefined && rootOpts.contextMode !== undefined
          ? { contextMode: rootOpts.contextMode }
          : {}),
        ...(commandOptions.stages === undefined && rootOpts.stages !== undefined
          ? { stages: rootOpts.stages }
          : {}),
        ...(commandOptions.compaction === undefined && rootOpts.compaction !== undefined
          ? { compaction: rootOpts.compaction }
          : {}),
        ...(commandOptions.thinkerCompaction === undefined &&
        rootOpts.thinkerCompaction !== undefined
          ? { thinkerCompaction: rootOpts.thinkerCompaction }
          : {}),
        ...(commandOptions.thinkerModel === undefined && rootOpts.thinkerModel !== undefined
          ? { thinkerModel: rootOpts.thinkerModel }
          : {}),
        ...(commandOptions.thinkerEffort === undefined && rootOpts.thinkerEffort !== undefined
          ? { thinkerEffort: rootOpts.thinkerEffort }
          : {}),
        ...(commandOptions.thinkerAdvisor === undefined && rootOpts.thinkerAdvisor !== undefined
          ? { thinkerAdvisor: rootOpts.thinkerAdvisor }
          : {}),
        ...(commandOptions.thinkerAdvisorEffort === undefined &&
        rootOpts.thinkerAdvisorEffort !== undefined
          ? { thinkerAdvisorEffort: rootOpts.thinkerAdvisorEffort }
          : {}),
        ...(commandOptions.advisor === undefined && rootOpts.advisor !== undefined
          ? { advisor: rootOpts.advisor }
          : {}),
        ...(commandOptions.advisorMode === undefined && rootOpts.advisorMode !== undefined
          ? { advisorMode: rootOpts.advisorMode }
          : {}),
        ...(commandOptions.advisorEffort === undefined && rootOpts.advisorEffort !== undefined
          ? { advisorEffort: rootOpts.advisorEffort }
          : {}),
        ...(commandOptions.advisorSource === undefined && rootOpts.advisorSource !== undefined
          ? { advisorSource: rootOpts.advisorSource }
          : {}),
        ...(commandOptions.advisorEverySteps === undefined &&
        rootOpts.advisorEverySteps !== undefined
          ? { advisorEverySteps: rootOpts.advisorEverySteps }
          : {}),
        ...(commandOptions.advisorCooldownSteps === undefined &&
        rootOpts.advisorCooldownSteps !== undefined
          ? { advisorCooldownSteps: rootOpts.advisorCooldownSteps }
          : {}),
      });
      return activeLane
        ? options.runExec(prompt, resolved, activeLane)
        : options.runExec(prompt, resolved);
    },
  );
  applyExecReviewCliContract(
    exec.command('review').description('Review staged, unstaged, and untracked local changes'),
  ).action((_commandOptions: RawTuiExecOptions, command: Command) => {
    const reviewOptions = inheritSystemPromptOptions(
      command,
      resolveExecReviewOptions(exec, command),
    );
    return activeLane
      ? options.runExec(undefined, reviewOptions, activeLane)
      : options.runExec(undefined, reviewOptions);
  });

  const acp = applyProfileCliOption(
    applyPtcCliOptions(
      applySystemPromptCliOptions(
        applyExtendedContextStrategyCliOptions(
          program
            .command('acp')
            .description('Run NCode as an Agent Client Protocol server over stdio')
            .option(
              '--no-daemon',
              'host the runtime in this process without the daemon (overrides MCODE_SERVER_MODE)',
            )
            .option(
              '--no-builtin-tools',
              'disable every built-in tool; configured MCP servers remain (implies --no-daemon)',
            )
            .option(
              '--session-mcp-only',
              'connect only the MCP servers the client passes to the session (implies --no-daemon)',
            )
            .option(
              '--context-mode <strategy>',
              CONTEXT_MODE_OPTION_DESCRIPTION,
              parseContextStrategyCliOption,
            )
            .option('--stages <mode>', STAGES_OPTION_DESCRIPTION, parseStagesCliOption),
          { includeAdvisor: true },
        ),
      ),
    ),
  )
    .allowExcessArguments(false)
    .action(
      (
        commandOptions: RawSystemPromptOptions &
          RawContextStrategyCliOptions & {
            profile?: string;
            daemon?: boolean;
            builtinTools?: boolean;
            sessionMcpOnly?: boolean;
            ptc?: boolean;
          },
        command: Command,
      ) => {
        const runAcp = requireAcpRunner(options);
        const rootOpts = program.opts<RawContextStrategyCliOptions>();
        const systemPromptOverrides = resolveSystemPromptOverrides(
          inheritSystemPromptOptions(command, commandOptions),
        );
        const ptc = inheritPtcOption(command, commandOptions);
        const profile = activeProfile ?? commandOptions.profile;
        const noDaemon = commandOptions.daemon === false;
        const noBuiltinTools = commandOptions.builtinTools === false;
        const sessionMcpOnly = commandOptions.sessionMcpOnly === true;
        const mergedStrategyOptions: RawContextStrategyCliOptions = {
          contextMode: commandOptions.contextMode ?? rootOpts.contextMode,
          stages: commandOptions.stages ?? rootOpts.stages,
          compaction: commandOptions.compaction ?? rootOpts.compaction,
          thinkerCompaction: commandOptions.thinkerCompaction ?? rootOpts.thinkerCompaction,
          thinkerModel: commandOptions.thinkerModel ?? rootOpts.thinkerModel,
          thinkerEffort: commandOptions.thinkerEffort ?? rootOpts.thinkerEffort,
          thinkerAdvisor: commandOptions.thinkerAdvisor ?? rootOpts.thinkerAdvisor,
          thinkerAdvisorEffort:
            commandOptions.thinkerAdvisorEffort ?? rootOpts.thinkerAdvisorEffort,
          advisor: commandOptions.advisor ?? rootOpts.advisor,
          advisorMode: commandOptions.advisorMode ?? rootOpts.advisorMode,
          advisorEffort: commandOptions.advisorEffort ?? rootOpts.advisorEffort,
          advisorSource: commandOptions.advisorSource ?? rootOpts.advisorSource,
          advisorEverySteps: commandOptions.advisorEverySteps ?? rootOpts.advisorEverySteps,
          advisorCooldownSteps:
            commandOptions.advisorCooldownSteps ?? rootOpts.advisorCooldownSteps,
        };
        const contextStrategy = mergedStrategyOptions.contextMode;
        const stages = mergedStrategyOptions.stages;
        const contextStrategyPayload = buildContextStrategyPayloadFromCli(mergedStrategyOptions);
        if (hasExtendedContextStrategyFields(contextStrategyPayload)) {
          return runAcp(
            activeLane,
            systemPromptOverrides,
            ptc,
            profile,
            noDaemon,
            noBuiltinTools,
            sessionMcpOnly,
            contextStrategy,
            stages,
            contextStrategyPayload,
          );
        }
        if (
          noDaemon ||
          noBuiltinTools ||
          sessionMcpOnly ||
          contextStrategy !== undefined ||
          stages !== undefined
        ) {
          return runAcp(
            activeLane,
            systemPromptOverrides,
            ptc,
            profile,
            noDaemon,
            noBuiltinTools,
            sessionMcpOnly,
            contextStrategy,
            stages,
          );
        }
        if (profile !== undefined) {
          return runAcp(activeLane, systemPromptOverrides, ptc, profile);
        }
        if (ptc !== undefined) return runAcp(activeLane, systemPromptOverrides, ptc);
        if (systemPromptOverrides) return runAcp(activeLane, systemPromptOverrides);
        return activeLane ? runAcp(activeLane) : runAcp();
      },
    );

  applyProfileCliOption(acp.command('login').description('Sign in to use NCode Agent features'))
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .option('--no-browser', 'print the authorization URL without opening a browser')
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion; browser?: boolean; profile?: string }) =>
      activeLane
        ? options.runLogin(
            commandOptions.region,
            commandOptions.browser !== false,
            activeLane,
            activeProfile ?? commandOptions.profile,
          )
        : options.runLogin(
            commandOptions.region,
            commandOptions.browser !== false,
            undefined,
            activeProfile ?? commandOptions.profile,
          ),
    );

  applyProfileCliOption(program.command('login').description('Sign in to use NCode Agent features'))
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .option('--no-browser', 'print the authorization URL without opening a browser')
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion; browser?: boolean; profile?: string }) =>
      activeLane
        ? options.runLogin(
            commandOptions.region,
            commandOptions.browser !== false,
            activeLane,
            activeProfile ?? commandOptions.profile,
          )
        : options.runLogin(
            commandOptions.region,
            commandOptions.browser !== false,
            undefined,
            activeProfile ?? commandOptions.profile,
          ),
    );

  applyProfileCliOption(
    program.command('logout').description('Sign out of the MiniMax account used by this CLI'),
  )
    .option('--region <region>', 'account region: cn or global', parseLoginRegion)
    .allowExcessArguments(false)
    .action((commandOptions: { region?: MavisRegion; profile?: string }) =>
      options.runLogout(commandOptions.region, activeProfile ?? commandOptions.profile),
    );

  program
    .command('update')
    .description('Check for and install an NCode update')
    .allowExcessArguments(false)
    .action(options.runUpdate);

  const telemetry = program
    .command('telemetry')
    .description('Inspect anonymous TUI usage reporting');

  telemetry
    .command('status')
    .description('Show whether usage reporting is enabled and why')
    .allowExcessArguments(false)
    .action(() => requireTelemetryRunner(options)('status'));

  telemetry
    .command('preview')
    .description('Show a representative decoded request without sending it')
    .allowExcessArguments(false)
    .action(() => requireTelemetryRunner(options)('preview'));

  const provider = program
    .command('provider')
    .description('Manage model providers and API keys')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/provider' })));

  provider
    .command('list')
    .description('List configured providers')
    .option('--json', 'print a JSON document')
    .action((commandOptions: { json?: boolean }) =>
      runProvider({ action: 'list', json: commandOptions.json }),
    );

  provider
    .command('add')
    .description('Add a custom provider')
    .requiredOption('--name <name>', 'provider display name')
    .requiredOption('--base-url <url>', 'provider API base URL')
    .option(
      '--api-format <format>',
      MCODE_PROVIDER_API_FORMATS.join(', '),
      parseApiFormat,
      'anthropic-messages',
    )
    .option('--model <id>', 'model ID (repeatable)', collectOptionValue, [])
    .option('--api-key-env <name>', 'environment variable containing the API key')
    .option('--context-limit <tokens>', 'context limit for every listed model', parsePositiveSafeInteger)
    .option('--output-limit <tokens>', 'output limit for every listed model', parsePositiveSafeInteger)
    .option('--support-image', 'declare image input support for every listed model')
    .option('--use', 'test the first model, then save and select it as the default')
    .action(
      (commandOptions: {
        name: string;
        baseUrl: string;
        apiFormat: McodeProviderApiFormat;
        model: string[];
        contextLimit?: number;
        outputLimit?: number;
        supportImage?: boolean;
        apiKeyEnv?: string;
        use?: boolean;
      }) => {
        if (commandOptions.model.length === 0) {
          throw new Error('At least one --model <id> is required.');
        }
        return runProvider({
          action: 'add',
          name: commandOptions.name,
          baseUrl: commandOptions.baseUrl,
          apiFormat: commandOptions.apiFormat,
          models: commandOptions.model,
          contextLimit: commandOptions.contextLimit,
          outputLimit: commandOptions.outputLimit,
          supportImage: commandOptions.supportImage,
          apiKeyEnv: commandOptions.apiKeyEnv,
          saveAndUse: commandOptions.use,
        });
      },
    );

  provider
    .command('remove')
    .description('Remove a custom provider')
    .argument('<provider-id>', 'custom_provider:<id>')
    .option('--yes', 'confirm removal')
    .action((providerId: string, commandOptions: { yes?: boolean }) =>
      runProvider({
        action: 'remove',
        providerId,
        confirmed: Boolean(commandOptions.yes),
      }),
    );

  provider
    .command('test')
    .description('Test a provider or one configured model')
    .argument('<provider-id>', 'provider id')
    .option('--model <id>', 'test one model')
    .option('--json', 'print a JSON document')
    .action((providerId: string, commandOptions: { model?: string; json?: boolean }) =>
      runProvider({
        action: 'test',
        providerId,
        modelId: commandOptions.model,
        json: commandOptions.json,
      }),
    );

  provider
    .command('use')
    .description('Choose the MiniMax credential source')
    .argument('<source>', 'token-plan or api-key', parseProviderSource)
    .action((source: 'token_plan' | 'minimax_api_key') => runProvider({ action: 'use', source }));

  provider
    .command('set-minimax-key')
    .description('Save and use a MiniMax API key')
    .option('--api-key-env <name>', 'environment variable containing the API key')
    .action((commandOptions: { apiKeyEnv?: string }) =>
      runProvider({
        action: 'set-minimax-key',
        apiKeyEnv: commandOptions.apiKeyEnv,
      }),
    );

  const plugin = program
    .command('plugin')
    .description('Manage NCode Plugins')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/plugins' })));

  plugin
    .command('list')
    .description('List installed or available Plugins')
    .option('-m, --marketplace <marketplace>', 'official or local', parsePluginMarketplace)
    .option('--available', 'include uninstalled Plugins')
    .option('--json', 'print a JSON document')
    .action(
      (commandOptions: {
        marketplace?: McodePluginMarketplace;
        available?: boolean;
        json?: boolean;
      }) =>
        runPlugin({
          action: 'list',
          marketplace: commandOptions.marketplace,
          available: commandOptions.available,
          json: commandOptions.json,
        }),
    );

  for (const action of ['add', 'remove', 'enable', 'disable'] as const) {
    plugin
      .command(action)
      .description(`${pluginActionLabel(action)} a Plugin`)
      .argument('<plugin[@marketplace]>', 'Plugin selector')
      .option('-m, --marketplace <marketplace>', 'official or local', parsePluginMarketplace)
      .option('--json', 'print a JSON document')
      .action(
        (
          selector: string,
          commandOptions: { marketplace?: McodePluginMarketplace; json?: boolean },
        ) =>
          runPlugin({
            action,
            selector,
            marketplace: commandOptions.marketplace,
            json: commandOptions.json,
          }),
      );
  }

  const marketplace = plugin
    .command('marketplace')
    .description('List or refresh NCode Plugin sources');

  marketplace
    .command('list')
    .description('List Plugin sources')
    .option('--json', 'print a JSON document')
    .action((commandOptions: { json?: boolean }) =>
      runPlugin({ action: 'marketplace-list', json: commandOptions.json }),
    );

  marketplace
    .command('upgrade')
    .description('Refresh all Plugin source snapshots')
    .option('--json', 'print a JSON document')
    .action((commandOptions: { json?: boolean }) =>
      runPlugin({
        action: 'marketplace-upgrade',
        json: commandOptions.json,
      }),
    );

  const profile = program.command('profile').description('Inspect and remove named auth profiles');

  profile
    .command('list')
    .description('List profiles and their sign-in state')
    .option('--json', 'print a JSON document')
    .allowExcessArguments(false)
    .action((commandOptions: { json?: boolean }) =>
      runProfile({ action: 'list', json: commandOptions.json }),
    );

  profile
    .command('current')
    .description('Show the profile this invocation resolved to')
    .allowExcessArguments(false)
    .action(() => runProfile({ action: 'current' }));

  profile
    .command('remove')
    .description('Delete a profile data directory')
    .argument('<name>', 'profile name')
    .option('--yes', 'confirm removal')
    .allowExcessArguments(false)
    .action((name: string, commandOptions: { yes?: boolean }) =>
      runProfile({ action: 'remove', name, confirmed: Boolean(commandOptions.yes) }),
    );

  const daemon = program
    .command('daemon')
    .description('Run and manage the shared ncoded daemon (MCODE_SERVER_MODE)');

  daemon
    .command('run')
    .description('Run the ncoded daemon in the foreground; refused while MCODE_SERVER_MODE=off')
    .option('--data-dir <dir>', 'serve this data directory instead of the profile default')
    .allowExcessArguments(false)
    .action((commandOptions: { dataDir?: string }, command: Command) =>
      runDaemon({ action: 'run', dataDir: commandOptions.dataDir, profile: profileOf(command) }),
    );

  daemon
    .command('status')
    .description('Show the daemon state for this profile/data directory')
    .option('--json', 'print a JSON document')
    .allowExcessArguments(false)
    .action((commandOptions: { json?: boolean }, command: Command) =>
      runDaemon({ action: 'status', json: commandOptions.json, profile: profileOf(command) }),
    );

  daemon
    .command('stop')
    .description('Gracefully stop the daemon for this profile/data directory')
    .option('--force', 'stop even with active runs (they are killed)')
    .allowExcessArguments(false)
    .action((commandOptions: { force?: boolean }, command: Command) =>
      runDaemon({ action: 'stop', force: commandOptions.force, profile: profileOf(command) }),
    );

  daemon
    .command('restart')
    .description('Restart the daemon for this profile/data directory')
    .option('--force', 'restart even with active runs (they are killed)')
    .allowExcessArguments(false)
    .action((commandOptions: { force?: boolean }, command: Command) =>
      runDaemon({ action: 'restart', force: commandOptions.force, profile: profileOf(command) }),
    );

  daemon
    .command('recover')
    .description(
      'Remove the stale ncoded.lock / socket debris of a crashed daemon (a live holder is never touched)',
    )
    .allowExcessArguments(false)
    .action((_options: unknown, command: Command) =>
      runDaemon({ action: 'recover', profile: profileOf(command) }),
    );

  const mcp = program
    .command('mcp')
    .description('Manage MCP server authorization')
    .allowExcessArguments(false)
    .action(() => options.launchTui(withLane({ initialPrompt: '/mcp' })));

  mcp
    .command('login')
    .description('Authorize a remote MCP server in the browser')
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--plugin <plugin[@marketplace]>',
      'server provided by a local (custom) Plugin; official Plugin servers need no OAuth',
      parseMcpPluginSelector,
    )
    .option('--project [dir]', "server from a project's .mcp.json (default: current directory)")
    .option('--no-browser', 'print the sign-in address and paste the redirect URL')
    .option('--client-secret', 'enter a client secret first; input is hidden (user servers only)')
    .allowExcessArguments(false)
    .action(
      (
        name: string,
        commandOptions: McpTargetOptions & { browser?: boolean; clientSecret?: boolean },
      ) =>
        runMcp({
          action: 'login',
          ...mcpTarget(name, commandOptions),
          openBrowser: commandOptions.browser !== false,
          setClientSecret: Boolean(commandOptions.clientSecret),
        }),
    );

  mcp
    .command('logout')
    .description('Remove the stored authorization for a remote MCP server')
    .argument('<name>', 'MCP server name', requiredText('an MCP server name'))
    .option(
      '--plugin <plugin[@marketplace]>',
      'server provided by a local (custom) Plugin; official Plugin servers need no OAuth',
      parseMcpPluginSelector,
    )
    .option('--project [dir]', "server from a project's .mcp.json (default: current directory)")
    .allowExcessArguments(false)
    .action((name: string, commandOptions: McpTargetOptions) =>
      runMcp({ action: 'logout', ...mcpTarget(name, commandOptions) }),
    );

  const contributionRegistry = new TuiContributionRegistry<TuiCliCommandContribution>();
  contributionRegistry.registerAll(options.commandContributions ?? []);
  for (const contribution of contributionRegistry.freeze()) {
    if (program.commands.some((command) => command.name() === contribution.name)) {
      throw new Error(`Duplicate CLI command name: ${contribution.name}`);
    }
    contribution.register(program, options);
  }

  applyProfileOptionToEveryCommand(program);

  return program;
}

/**
 * Give every command its own `--profile` option.
 *
 * Commander does not inherit parent options, and the root program runs with
 * `enablePositionalOptions()`, so `mcode exec --profile work` fails with an
 * unknown-option error unless `exec` declares the flag itself. Walking the
 * finished tree keeps that from being a per-command chore and covers contributed
 * commands too. The root already carries the option from
 * `applyInteractiveCliContract`, hence the guard.
 */
/**
 * The nearest `--profile` on the command chain: the subcommand's own flag,
 * then its groups', then the root's. `--profile` is declared on every command,
 * so `mcode --profile default daemon status` and `mcode daemon status
 * --profile default` land on different commands; reading only the group lost
 * both, and `MINIMAX_PROFILE` won over an explicit flag.
 */
function profileOf(command: Command): string | undefined {
  for (let current: Command | null = command; current; current = current.parent) {
    const profile = current.opts<{ profile?: string }>().profile;
    if (profile !== undefined) return profile;
  }
  return undefined;
}

function applyProfileOptionToEveryCommand(command: Command): void {
  const declared = command.options.some((option) => option.attributeName() === 'profile');
  if (!declared) applyProfileCliOption(command);
  for (const child of command.commands) {
    applyProfileOptionToEveryCommand(child);
  }
}

function resolveExecReviewOptions(exec: Command, review: Command): RawTuiExecOptions {
  const options: RawTuiExecOptions = { ...review.opts<RawTuiExecOptions>(), review: true };
  const supportedOptions = new Set(review.options.map((option) => option.attributeName()));
  for (const option of exec.options) {
    const name = option.attributeName();
    if (exec.getOptionValueSource(name) !== 'cli') continue;
    if (!supportedOptions.has(name)) {
      review.error(
        `error: option '${passedFlag(exec, option)}' is not supported by 'exec review'`,
        { code: 'commander.unknownOption' },
      );
    }
    // Prompt flags are resolved per slot by inheritSystemPromptOptions.
    if (SYSTEM_PROMPT_OPTION_NAMES.has(name)) continue;
    // Child defaults must not mask explicit parent options, especially permissions.
    if (review.getOptionValueSource(name) !== 'cli') {
      Object.assign(options, { [name]: exec.getOptionValue(name) });
    }
  }
  return options;
}

function collectOptionValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseLoginRegion(value: string): MavisRegion {
  if (value === 'cn') return 'cn';
  if (value === 'global') return 'en';
  throw new InvalidArgumentError('expected "cn" or "global"');
}

function parseApiFormat(value: string): McodeProviderApiFormat {
  if (isModelProviderApiFormat(value)) return value;
  throw new InvalidArgumentError(`expected one of: ${MCODE_PROVIDER_API_FORMATS.join(', ')}`);
}

function parseProviderSource(value: string): 'token_plan' | 'minimax_api_key' {
  if (value === 'token-plan') return 'token_plan';
  if (value === 'api-key') return 'minimax_api_key';
  throw new InvalidArgumentError('expected "token-plan" or "api-key"');
}

function parsePluginMarketplace(value: string): McodePluginMarketplace {
  const normalized = value.trim().toLocaleLowerCase();
  if (normalized === 'official' || normalized === 'local') return normalized;
  throw new InvalidArgumentError('expected "official" or "local"');
}

interface McpTargetOptions {
  readonly plugin?: McodeMcpPluginSelector;
  readonly project?: string | true;
}

function mcpTarget(
  serverName: string,
  commandOptions: McpTargetOptions,
): { serverName: string; plugin?: McodeMcpPluginSelector; projectDir?: string } {
  if (commandOptions.plugin && commandOptions.project !== undefined) {
    throw new Error('Use either --plugin or --project, not both.');
  }
  return {
    serverName,
    ...(commandOptions.plugin ? { plugin: commandOptions.plugin } : {}),
    ...(commandOptions.project !== undefined
      ? { projectDir: resolve(commandOptions.project === true ? '.' : commandOptions.project) }
      : {}),
  };
}

function parseMcpPluginSelector(value: string): McodeMcpPluginSelector {
  const parsed = parsePluginSelector(value);
  if (!parsed.name) throw new InvalidArgumentError('expected <plugin> or <plugin>@<marketplace>');
  if (parsed.marketplace === undefined) return { name: parsed.name };
  return { name: parsed.name, marketplace: parsePluginMarketplace(parsed.marketplace) };
}

function requiredText(label: string): (value: string) => string {
  return (value) => {
    const trimmed = value.trim();
    if (!trimmed) throw new InvalidArgumentError(`expected ${label}`);
    return trimmed;
  };
}

function pluginActionLabel(action: 'add' | 'remove' | 'enable' | 'disable'): string {
  if (action === 'add') return 'Install';
  if (action === 'remove') return 'Uninstall';
  return action === 'enable' ? 'Enable' : 'Disable';
}

function requireProviderRunner(options: CreateTuiProgramOptions) {
  if (!options.runProvider) throw new Error('Provider management is unavailable.');
  return options.runProvider;
}

function requirePluginRunner(options: CreateTuiProgramOptions) {
  if (!options.runPlugin) throw new Error('Plugin management is unavailable.');
  return options.runPlugin;
}

function requireMcpRunner(options: CreateTuiProgramOptions) {
  if (!options.runMcp) throw new Error('MCP management is unavailable.');
  return options.runMcp;
}

function requireAcpRunner(options: CreateTuiProgramOptions) {
  if (!options.runAcp) throw new Error('ACP server is unavailable.');
  return options.runAcp;
}

function requireTelemetryRunner(options: CreateTuiProgramOptions) {
  if (!options.runTelemetry) throw new Error('Telemetry inspection is unavailable.');
  return options.runTelemetry;
}

/**
 * Used until the composition root in `main.ts` injects `runProfile`, which also
 * routes the output through its own process stream.
 */
async function defaultRunProfile(request: McodeProfileCliRequest): Promise<void> {
  const { runMcodeProfileCommand } = await import('./profile-command.js');
  process.stdout.write(`${await runMcodeProfileCommand({ request })}\n`);
}

/** Lazy on purpose: `run-daemon-command.ts` pulls in the runtime host stack. */
async function defaultRunDaemon(request: McodeDaemonCliRequest): Promise<void> {
  const { runMcodeDaemonCommand } = await import('./run-daemon-command.js');
  process.stdout.write(`${await runMcodeDaemonCommand({ request })}\n`);
}

function parsePositiveSafeInteger(value: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new InvalidArgumentError('expected a positive safe integer');
  }
  return number;
}

function passedFlag(command: Command, option: Option): string | undefined {
  const value = command.getOptionValue(option.attributeName());
  const passed = command.options.find(
    (candidate) =>
      candidate.attributeName() === option.attributeName() &&
      candidate.negate === (value === false),
  );
  return (passed ?? option).long;
}
