import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readTelemetryConsent } from '@mavis/config';

import {
  createMcodeBusinessTelemetry,
  createMcodeBusinessTelemetryPreview,
  resolveMcodeBusinessTelemetryPolicy,
  type SensorsPayload,
} from '../../src/analytics/business-telemetry.js';
import { TuiBusinessEventTracker } from '../../src/analytics/tui-business-event-tracker.js';
import { createTuiProgram } from '../../src/cli/program.js';
import { runMcodeTelemetryCommand } from '../../src/cli/telemetry-command.js';
import { createConfiguredTuiBusinessTelemetry } from '../../src/tui/launcher.js';

describe('business telemetry privacy', () => {
  it('is disabled until configured and honors both environment opt-outs', () => {
    expect(resolveMcodeBusinessTelemetryPolicy({ environment: {} })).toEqual({
      enabled: false,
      configured: false,
    });
    expect(
      resolveMcodeBusinessTelemetryPolicy({
        configEnabled: true,
        environment: {},
      }),
    ).toEqual({ enabled: true, configured: true });
    expect(
      resolveMcodeBusinessTelemetryPolicy({
        configEnabled: true,
        environment: { MCODE_DISABLE_TELEMETRY: '1' },
      }),
    ).toEqual({
      enabled: false,
      configured: true,
      blockedBy: 'MCODE_DISABLE_TELEMETRY',
    });
    expect(
      resolveMcodeBusinessTelemetryPolicy({
        configEnabled: true,
        environment: { DO_NOT_TRACK: 'true' },
      }),
    ).toEqual({ enabled: false, configured: true, blockedBy: 'DO_NOT_TRACK' });
  });

  it('sends only the documented low-sensitivity fields and uses a new ID per event', async () => {
    const requests: RequestInit[] = [];
    const ids = ['event-1', 'event-2'];
    const telemetry = createMcodeBusinessTelemetry({
      region: 'en',
      buildEnv: 'prod',
      version: '0.4.12',
      now: () => 123,
      randomId: () => ids.shift()!,
      fetch: vi.fn(async (_url, init) => {
        requests.push(init!);
        return new Response(null, { status: 204 });
      }),
    });

    const runtimeTelemetry = telemetry as unknown as {
      track(event: string, properties: Record<string, unknown>): void;
    };
    runtimeTelemetry.track('chat_send', {
      chat_type: 'chat',
      is_first_message: 1,
      is_attachment: 'text',
      prompt: 'private prompt',
      response: 'private response',
      filename: 'secret.txt',
      plugin_name: 'private plugin',
      credential: 'private credential',
      access_token: 'private token',
      workspace: '/private/workspace',
      session_id: 'private session',
      model: 'private model',
      command_name: 'private command',
      region: 'private region',
    });
    runtimeTelemetry.track('slash_command_click', {
      chat_type: 'chat',
      command_type: 'other',
    });
    await telemetry.flush();

    const payloads = requests.map(decodeRequestBody);
    expect(payloads).toHaveLength(2);
    expect(payloads.map((payload) => payload.distinct_id)).toEqual(['event-1', 'event-2']);
    expect(payloads.map((payload) => payload.identities.$identity_cookie_id)).toEqual([
      'event-1',
      'event-2',
    ]);
    expect(payloads[0]?.properties).toEqual({
      surface: 'tui',
      os: process.platform,
      region: 'en',
      build_env: 'prod',
      app_version: '0.4.12',
      chat_type: 'chat',
      is_first_message: 1,
      is_attachment: 'text',
    });
    expect(JSON.stringify(payloads)).not.toMatch(
      /hailuo_user_id|op_group_id|device_id|real_device_id|project_id|chat_id|session_id|model|command_name|workspace|prompt|response|file(?:name|path)|plugin|credential|token|secret/iu,
    );
  });

  it('previews the decoded request without sending it', () => {
    const fetchRequest = vi.fn();
    const preview = createMcodeBusinessTelemetryPreview(
      'tui_launch',
      { launch_type: 'cold' },
      {
        region: 'cn',
        buildEnv: 'prod',
        version: '0.4.12',
        now: () => 456,
        randomId: () => 'single-event',
        fetch: fetchRequest,
      },
    );

    expect(preview).toMatchObject({
      endpoint: 'https://data.hailuoai.com/meerkat-reporter/api/report?project=MiniMaxAgent',
      method: 'POST',
      payload: {
        distinct_id: 'single-event',
        event: 'tui_launch',
        time: 456,
        properties: { launch_type: 'cold' },
      },
    });
    expect(fetchRequest).not.toHaveBeenCalled();
  });

  it('does not create a TUI telemetry client without effective opt-in', () => {
    const telemetry = { track: vi.fn(), flush: vi.fn(async () => undefined) };
    const createTelemetry = vi.fn(() => telemetry);
    const telemetryOptions = {
      region: 'en' as const,
      buildEnv: 'prod' as const,
      version: '0.4.12',
    };

    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: false,
        environment: {},
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: { MCODE_DISABLE_TELEMETRY: '1' },
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: { DO_NOT_TRACK: '1' },
        telemetryOptions,
        createTelemetry,
      }),
    ).toBeUndefined();
    expect(createTelemetry).not.toHaveBeenCalled();

    expect(
      createConfiguredTuiBusinessTelemetry({
        configEnabled: true,
        environment: {},
        telemetryOptions,
        createTelemetry,
      }),
    ).toBe(telemetry);
    expect(createTelemetry).toHaveBeenCalledOnce();
  });

  it('distinguishes disabled usage previews from enabled metrics and diagnostics', () => {
    const output = JSON.parse(runMcodeTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: false, metrics: true, diagnostics: true } }),
      readConfigPath: () => '/tmp/config.yaml',
    }));
    expect(output).toMatchObject({
      request: null,
      channels: {
        usage: { enabled: false },
        metrics: { enabled: true },
        diagnostics: { enabled: true },
      },
      message: 'Usage telemetry is disabled. No business telemetry request will be sent.',
    });
  });

  it('reports disabled status and exposes status and preview CLI subcommands', async () => {
    const output = runMcodeTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: false } }),
      readConfigPath: () => '/tmp/config.yaml',
    });
    expect(JSON.parse(output)).toMatchObject({ enabled: false, request: null });
    const enabledOutput = runMcodeTelemetryCommand('preview', '0.4.12', {
      environment: {},
      readConfig: () => ({ telemetry: { enabled: true } }),
      readConfigPath: () => '/tmp/config.yaml',
      resolveEnvironment: () => ({ region: 'en', buildEnv: 'prod' }),
      now: () => 789,
      randomId: () => 'preview-event',
    });
    expect(JSON.parse(enabledOutput)).toMatchObject({
      enabled: true,
      request: {
        endpoint: 'https://data.hailuo.ai/meerkat-reporter/api/report?project=MiniMaxAgent',
        payload: {
          identities: { $identity_cookie_id: 'preview-event' },
          distinct_id: 'preview-event',
          event: 'tui_launch',
          time: 789,
        },
      },
    });

    const runTelemetry = vi.fn(async () => undefined);
    for (const action of ['status', 'preview'] as const) {
      const program = createTuiProgram({
        version: '0.4.12',
        launchTui: vi.fn(async () => undefined),
        runExec: vi.fn(async () => undefined),
        runLogin: vi.fn(async () => undefined),
        runLogout: vi.fn(async () => undefined),
        runUpdate: vi.fn(async () => undefined),
        runTelemetry,
      });
      await program.parseAsync(['node', 'mcode', 'telemetry', action]);
    }
    expect(runTelemetry.mock.calls).toEqual([['status'], ['preview']]);
  });

  it('strips session_id, turn_id, prompt_version from prompt_suggestion and tracks btw duration_ms', async () => {
    const requests: RequestInit[] = [];
    const telemetry = createMcodeBusinessTelemetry({
      region: 'en',
      buildEnv: 'prod',
      version: '0.4.12',
      now: () => 500,
      randomId: () => 'evt-id',
      fetch: vi.fn(async (_url, init) => {
        requests.push(init!);
        return new Response(null, { status: 204 });
      }),
    });

    const runtimeTelemetry = telemetry as unknown as {
      track(event: string, properties: Record<string, unknown>): void;
    };
    const protoProps = Object.assign(Object.create({ edited: true }), {
      session_id: 'secret-session',
      turn_id: 'secret-turn',
      prompt_version: 'v-secret',
      elapsed_ms: 42,
      action: 'shown',
    });
    runtimeTelemetry.track('prompt_suggestion', protoProps);
    telemetry.track('prompt_suggestion', {
      elapsed_ms: 120,
      action: 'sent',
      edited: true,
    });

    const tracker = new TuiBusinessEventTracker(telemetry, {
      chatType: () => 'chat',
      userMessageCount: () => 1,
      skillCommandNames: () => new Set(),
    });
    tracker.trackBtwSessionOpened({ parentSessionId: 'p1', sideSessionId: 's1' });
    tracker.trackBtwSessionClosed({
      parentSessionId: 'p1',
      sideSessionId: 's1',
      exitReason: 'ctrl_c',
    });
    await telemetry.flush();

    const payloads = requests.map(decodeRequestBody);
    expect(payloads).toHaveLength(4);
    expect(payloads[0]?.properties).toEqual({
      surface: 'tui',
      os: process.platform,
      region: 'en',
      build_env: 'prod',
      app_version: '0.4.12',
      elapsed_ms: 42,
      action: 'shown',
    });
    expect(payloads[0]?.properties).not.toHaveProperty('session_id');
    expect(payloads[0]?.properties).not.toHaveProperty('turn_id');
    expect(payloads[0]?.properties).not.toHaveProperty('prompt_version');
    expect(payloads[0]?.properties).not.toHaveProperty('edited');
    expect(payloads[1]?.properties).toMatchObject({
      elapsed_ms: 120,
      action: 'sent',
      edited: true,
    });
    expect(payloads[2]?.properties).toMatchObject({
      phase: 'opened',
      duration_ms: 0,
      exit_reason: '',
    });
    expect(payloads[3]?.properties).toMatchObject({
      phase: 'closed',
      exit_reason: 'ctrl_c',
    });
    expect(typeof payloads[3]?.properties.duration_ms).toBe('number');
    expect(payloads[3]?.properties).not.toHaveProperty('duration_bucket');
  });

  it('strictly reads uncached telemetry consent and fails closed on missing or invalid YAML', () => {
    const dir = mkdtempSync(join(tmpdir(), 'telemetry-consent-'));
    try {
      const configPath = join(dir, 'config.yaml');
      expect(readTelemetryConsent(configPath, {})).toEqual({
        usageEnabled: false,
        metricsEnabled: false,
        diagnosticsEnabled: false,
        diagnosticUploadsEnabled: false,
      });

      writeFileSync(configPath, 'telemetry: [\n  broken', 'utf8');
      expect(readTelemetryConsent(configPath, {})).toEqual({
        usageEnabled: false,
        metricsEnabled: false,
        diagnosticsEnabled: false,
        diagnosticUploadsEnabled: false,
      });

      writeFileSync(
        configPath,
        'telemetry:\n  enabled: true\n  metrics: "true"\n  diagnostics: true\n',
        'utf8',
      );
      expect(readTelemetryConsent(configPath, {})).toEqual({
        usageEnabled: true,
        metricsEnabled: false,
        diagnosticsEnabled: true,
        diagnosticUploadsEnabled: true,
      });

      expect(readTelemetryConsent(configPath, { MCODE_DISABLE_TELEMETRY: '1' })).toEqual({
        usageEnabled: false,
        metricsEnabled: false,
        diagnosticsEnabled: false,
        diagnosticUploadsEnabled: false,
      });

      expect(readTelemetryConsent(configPath, { DO_NOT_TRACK: 'true' })).toEqual({
        usageEnabled: false,
        metricsEnabled: false,
        diagnosticsEnabled: false,
        diagnosticUploadsEnabled: false,
      });

      writeFileSync(configPath, 'telemetry:\n  enabled: false\n  metrics: true\n', 'utf8');
      expect(readTelemetryConsent(configPath, {})).toEqual({
        usageEnabled: false,
        metricsEnabled: true,
        diagnosticsEnabled: false,
        diagnosticUploadsEnabled: false,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function decodeRequestBody(init: RequestInit): SensorsPayload {
  const parameters = new URLSearchParams(String(init.body));
  const data = parameters.get('data');
  if (!data) throw new Error('Missing telemetry payload.');
  return JSON.parse(Buffer.from(data, 'base64').toString('utf8')) as SensorsPayload;
}
