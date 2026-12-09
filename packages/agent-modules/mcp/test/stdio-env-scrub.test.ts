import { describe, expect, it } from 'vitest';

import { buildProcessEnv, createStdioTransport } from '../src/runtime/transport/stdio.js';

describe('stdio MCP env secret scrubbing', () => {
  it('strips runtime boundary keys, denylist secrets, INPUT_* aliases, and sensitive patterns from inherited env', () => {
    const inherited: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/Users/tester',
      USER: 'tester',
      SHELL: '/bin/zsh',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      HTTP_PROXY: 'http://proxy.example.invalid:8080',
      NODE_ENV: 'production',
      GH_TOKEN: 'synthetic-gh-token',
      GITHUB_TOKEN: 'synthetic-github-token',
      NPM_TOKEN: 'synthetic-npm-token',
      CUSTOM_FLAG: 'enabled',
      // Runtime boundary keys
      MAVIS_ACCESS_TOKEN: 'synthetic-mavis-token',
      __MAVIS_PARENT_ACCESS_TOKEN: 'synthetic-parent-token',
      ELECTRON_RUN_AS_NODE: '1',
      MINIMAX_DATA_DIR: '/tmp/minimax-data',
      ASR_PROXY_TOKEN: 'synthetic-asr-token',
      // Denylist + INPUT_* keys
      MCODE_PROVIDER_API_KEY: 'synthetic-provider-key',
      OPENAI_API_KEY: 'synthetic-openai-key',
      INPUT_OPENAI_API_KEY: 'synthetic-input-openai-key',
      ANTHROPIC_BEDROCK_API_KEY: 'synthetic-bedrock-key',
      AWS_SECRET_ACCESS_KEY: 'synthetic-aws-secret',
      AWS_SESSION_TOKEN: 'synthetic-aws-session',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/creds.json',
      AZURE_CLIENT_SECRET: 'synthetic-azure-secret',
      ACTIONS_RUNTIME_TOKEN: 'synthetic-gha-token',
      FIGMA_API_TOKEN: 'synthetic-figma-token',
      // Pattern-matched inherited secrets
      FOO_ACCESS_TOKEN: 'synthetic-foo-access',
      MY_CLIENT_SECRET: 'synthetic-client-secret',
      SERVICE_PRIVATE_KEY: 'synthetic-private-key',
      VENDOR_CUSTOM_HEADERS: 'Authorization: Bearer x',
      CLOUD_ACCESS_KEY_ID: 'synthetic-access-key-id',
      CUSTOM_API_TOKEN: 'synthetic-api-token',
    };

    const result = buildProcessEnv(undefined, undefined, inherited, 'darwin');

    // Non-secret & intentionally preserved vars survive
    expect(result.PATH).toBe('/usr/bin:/bin');
    expect(result.HOME).toBe('/Users/tester');
    expect(result.USER).toBe('tester');
    expect(result.SHELL).toBe('/bin/zsh');
    expect(result.TMPDIR).toBe('/tmp');
    expect(result.LANG).toBe('en_US.UTF-8');
    expect(result.LC_ALL).toBe('en_US.UTF-8');
    expect(result.HTTP_PROXY).toBe('http://proxy.example.invalid:8080');
    expect(result.NODE_ENV).toBe('production');
    expect(result.GH_TOKEN).toBe('synthetic-gh-token');
    expect(result.GITHUB_TOKEN).toBe('synthetic-github-token');
    expect(result.NPM_TOKEN).toBe('synthetic-npm-token');
    expect(result.CUSTOM_FLAG).toBe('enabled');

    // Boundary + sensitive keys are stripped
    for (const stripped of [
      'MAVIS_ACCESS_TOKEN',
      '__MAVIS_PARENT_ACCESS_TOKEN',
      'ELECTRON_RUN_AS_NODE',
      'MINIMAX_DATA_DIR',
      'ASR_PROXY_TOKEN',
      'MCODE_PROVIDER_API_KEY',
      'OPENAI_API_KEY',
      'INPUT_OPENAI_API_KEY',
      'ANTHROPIC_BEDROCK_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_SESSION_TOKEN',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'AZURE_CLIENT_SECRET',
      'ACTIONS_RUNTIME_TOKEN',
      'FIGMA_API_TOKEN',
      'FOO_ACCESS_TOKEN',
      'MY_CLIENT_SECRET',
      'SERVICE_PRIVATE_KEY',
      'VENDOR_CUSTOM_HEADERS',
      'CLOUD_ACCESS_KEY_ID',
      'CUSTOM_API_TOKEN',
    ]) {
      expect(result).not.toHaveProperty(stripped);
    }
  });

  it('always preserves explicit server config and injected env vars even when secret-shaped', () => {
    const inherited: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'inherited-should-strip',
      FOO_ACCESS_TOKEN: 'inherited-access-should-strip',
    };

    const result = buildProcessEnv(
      {
        MY_API_KEY: 'explicit-config-key',
        OPENAI_API_KEY: 'explicit-config-override',
        SESSION_OVERRIDE_TOKEN: 'from-config',
      },
      {
        SESSION_OVERRIDE_TOKEN: 'from-injected',
        INJECTED_ACCESS_TOKEN: 'explicit-injected-access',
      },
      inherited,
      'linux',
    );

    expect(result.PATH).toBe('/usr/bin');
    expect(result.MY_API_KEY).toBe('explicit-config-key');
    expect(result.OPENAI_API_KEY).toBe('explicit-config-override');
    expect(result.SESSION_OVERRIDE_TOKEN).toBe('from-injected');
    expect(result.INJECTED_ACCESS_TOKEN).toBe('explicit-injected-access');
    expect(result).not.toHaveProperty('FOO_ACCESS_TOKEN');
  });

  it('scrubs case-insensitively and resolves key collisions cleanly on win32', () => {
    const inherited: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      openai_api_key: 'inherited-lower-key',
      input_anthropic_api_key: 'inherited-input-lower',
    };

    const result = buildProcessEnv(
      {
        PATH: 'C:\\Tools',
        OpenAI_Api_Key: 'explicit-win-key',
      },
      undefined,
      inherited,
      'win32',
    );

    expect(result.PATH).toBe('C:\\Tools');
    expect(result).not.toHaveProperty('Path');
    expect(result.OpenAI_Api_Key).toBe('explicit-win-key');
    expect(result).not.toHaveProperty('openai_api_key');
    expect(result).not.toHaveProperty('input_anthropic_api_key');
  });

  it('disables pi-mcp inheritEnv so scrubbed process.env keys are never re-injected at spawn', () => {
    const transport = createStdioTransport({
      type: 'stdio',
      command: 'some-mcp-server',
      args: [],
      env: { EXPLICIT_API_KEY: 'kept' },
    });

    expect(transport.options.inheritEnv).toBe(false);
    expect(transport.options.env?.EXPLICIT_API_KEY).toBe('kept');
  });
});
