import { describe, expect, it } from 'vitest';

import {
  extractEnvVarReference,
  inspectProviderSecret,
  isEnvVarReference,
  resolveProviderSecret,
} from '../../src/provider-secret.js';

describe('provider-secret', () => {
  it('detects and extracts ${ENV_VAR} references', () => {
    expect(extractEnvVarReference('${OPENAI_API_KEY}')).toBe('OPENAI_API_KEY');
    expect(extractEnvVarReference('  ${_MY_KEY_2}  ')).toBe('_MY_KEY_2');
    expect(extractEnvVarReference('${123_INVALID}')).toBeUndefined();
    expect(extractEnvVarReference('sk-plain-key')).toBeUndefined();
    expect(extractEnvVarReference(42)).toBeUndefined();

    expect(isEnvVarReference('${OPENAI_API_KEY}')).toBe(true);
    expect(isEnvVarReference('sk-plain-key')).toBe(false);
  });

  it('resolves plaintext and environment variable secrets', () => {
    expect(
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '  sk-live-secret  ',
      }),
    ).toBe('sk-live-secret');

    expect(
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '${MY_PROVIDER_KEY}',
        env: { MY_PROVIDER_KEY: '  sk-from-env  ' },
      }),
    ).toBe('sk-from-env');

    expect(
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: undefined,
      }),
    ).toBeUndefined();

    expect(
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '   ',
      }),
    ).toBeUndefined();
  });

  it('throws clear errors on non-string values or unset environment variables', () => {
    expect(() =>
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: ['sk-a'],
      }),
    ).toThrow(
      'Provider "custom_provider:test": options.apiKey must be a string or a `${NAME}` environment variable reference, received a list.',
    );

    expect(() =>
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: 12345,
      }),
    ).toThrow('received a number.');

    expect(() =>
      resolveProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '${UNSET_TEST_KEY}',
        env: {},
      }),
    ).toThrow(
      'Provider "custom_provider:test": options.apiKey references environment variable "UNSET_TEST_KEY", which is not set.',
    );
  });

  it('inspects secrets without throwing when an environment variable is unset', () => {
    expect(
      inspectProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '',
      }),
    ).toEqual({ configured: false });

    expect(
      inspectProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: 'sk-plain-1234',
      }),
    ).toEqual({ configured: true, source: 'plaintext', secret: 'sk-plain-1234' });

    expect(
      inspectProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '${SET_KEY}',
        env: { SET_KEY: 'sk-env-9999' },
      }),
    ).toEqual({ configured: true, source: 'env', secret: 'sk-env-9999' });

    expect(
      inspectProviderSecret({
        field: 'options.apiKey',
        provider: 'custom_provider:test',
        value: '${MISSING_KEY}',
        env: {},
      }),
    ).toEqual({ configured: true, source: 'env' });
  });
});
