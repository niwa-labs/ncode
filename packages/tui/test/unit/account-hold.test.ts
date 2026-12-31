import { describe, expect, it, vi } from 'vitest';
import { withNcodeUserAgent } from '@mavis/shared/product-build-identity';
import type { CliService } from '@mavis/local-runtime-v2/cli-service';

import {
  ACCOUNT_HOLD_ERROR_CODE,
  AccountOnHoldError,
  TuiMatrixAccountClient,
  formatAccountHoldNotice,
  isAccountOnHoldFailure,
  resolveAccountAppealUrl,
} from '../../src/account/matrix-account-client.js';
import { requireTuiAgentAccess } from '../../src/application/login-gate.js';
import { runTuiLogin } from '../../src/cli/auth-command.js';
import { TuiRuntimeAdapter } from '../../src/runtime/adapter.js';
import { resolveTuiRuntimeFailure } from '../../src/tui/controller/runtime/runtime-error-presentation.js';

function createAccountCliService(
  response: Awaited<ReturnType<CliService['getAccountStatus']>>,
): CliService {
  return {
    getAccountStatus: vi.fn(async () => response),
  } as unknown as CliService;
}

describe('MiniMax managed account-on-hold (P1-5)', () => {
  it('checks /minimax-cloud/api/v1/user/account-hold for managed-login and caches the result', async () => {
    let nowMs = 1_700_000_000_000;
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json({
        statusInfo: { code: 0 },
        data: {
          on_hold: true,
          end_at: '2026-12-31T23:59:59Z',
        },
      }),
    );
    const client = new TuiMatrixAccountClient({
      authContextGetter: () => ({ accessToken: 'managed-token-1', realUserID: 'uid-1' }),
      region: 'en',
      buildEnv: 'prod',
      fetchImpl,
      now: () => nowMs,
      accountHoldCacheTtlMs: 30_000,
    });

    const first = await client.checkAccountHold(undefined, { authMode: 'managed-login' });
    const second = await client.checkAccountHold(undefined, { authMode: 'managed-login' });

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = fetchImpl.mock.calls[0] ?? [];
    expect(String(requestUrl)).toContain('https://code.minimax.io/minimax-cloud/api/v1/user/account-hold');
    expect(requestInit?.method).toBe('GET');
    expect((requestInit?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer managed-token-1',
    );
    expect(first).toEqual({
      onHold: true,
      endAt: '2026-12-31T23:59:59Z',
      appealUrl: 'https://code.minimax.io/account/appeal',
    });
    expect(second).toEqual(first);

    const notice = formatAccountHoldNotice(first!);
    expect(notice).toContain('Ncode');
    expect(notice).toContain('2026-12-31T23:59:59Z');
    expect(notice).toContain('https://code.minimax.io/account/appeal');
    expect(resolveAccountAppealUrl('cn', 'prod')).toBe('https://code.minimax.cn/account/appeal');

    // Expire cache and confirm force refresh re-fetches.
    nowMs += 31_000;
    fetchImpl.mockResolvedValueOnce(
      Response.json({
        statusInfo: { code: 0 },
        data: { on_hold: false },
      }),
    );
    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login' }),
    ).resolves.toEqual({
      onHold: false,
      appealUrl: 'https://code.minimax.io/account/appeal',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('recognizes HTTP 403 / 40321 / account_on_hold responses and fails open on transient errors', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            statusInfo: { code: ACCOUNT_HOLD_ERROR_CODE, message: 'account_on_hold' },
            data: { end_at: '2026-12-20T00:00:00Z' },
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockRejectedValueOnce(new Error('network down'));

    const client = new TuiMatrixAccountClient({
      authContextGetter: () => ({ accessToken: 'managed-token-2' }),
      region: 'cn',
      buildEnv: 'prod',
      fetchImpl,
    });

    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login' }),
    ).resolves.toEqual({
      onHold: true,
      endAt: '2026-12-20T00:00:00Z',
      appealUrl: 'https://code.minimax.cn/account/appeal',
    });

    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login', forceRefresh: true }),
    ).resolves.toBeUndefined();
  });

  it.each(['api-key', 'byok', 'oauth'])(
    'makes zero network calls when authMode is %s',
    async (authMode) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const client = new TuiMatrixAccountClient({
        authContextGetter: () => ({ accessToken: 'managed-token-unused' }),
        region: 'en',
        buildEnv: 'prod',
        fetchImpl,
      });

      await expect(client.checkAccountHold(undefined, { authMode })).resolves.toBeUndefined();
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('makes zero network calls when no access token is present and supports reportAccountHold caching', async () => {
    let token: string | undefined;
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new TuiMatrixAccountClient({
      authContextGetter: () => (token ? { accessToken: token } : undefined),
      region: 'en',
      buildEnv: 'prod',
      fetchImpl,
    });

    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login' }),
    ).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();

    token = 'managed-token-reported';
    const reported = client.reportAccountHold('2026-12-25T12:00:00Z');
    expect(reported).toEqual({
      onHold: true,
      endAt: '2026-12-25T12:00:00Z',
      appealUrl: 'https://code.minimax.io/account/appeal',
    });
    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login' }),
    ).resolves.toEqual(reported);
    expect(fetchImpl).not.toHaveBeenCalled();

    client.clearAccountHold();
    fetchImpl.mockResolvedValueOnce(
      Response.json({ statusInfo: { code: 0 }, data: { on_hold: false } }),
    );
    await expect(
      client.checkAccountHold(undefined, { authMode: 'managed-login' }),
    ).resolves.toEqual({
      onHold: false,
      appealUrl: 'https://code.minimax.io/account/appeal',
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('hydrates accountHold in TuiRuntimeAdapter ONLY for signed-in managed-login routes', async () => {
    const hold = {
      onHold: true,
      endAt: '2026-12-31T00:00:00Z',
      appealUrl: 'https://code.minimax.io/account/appeal',
    };
    const accountHoldGetter = vi.fn(async () => hold);

    const managedAdapter = new TuiRuntimeAdapter(
      createAccountCliService({
        selection: { defaultModel: 'minimax/MiniMax-M2.5' },
        provider: { id: 'minimax', authMode: 'managed-login' },
        auth: { tokenPresent: true },
        warnings: [],
      }),
      { accountHoldGetter },
    );

    const managedStatus = await managedAdapter.getAccountStatus(undefined, {
      includeMembership: false,
    });
    expect(accountHoldGetter).toHaveBeenCalledOnce();
    expect(accountHoldGetter).toHaveBeenCalledWith({ authMode: 'managed-login' });
    expect(managedStatus.status).toBe('warning');
    expect(managedStatus.accountHold).toEqual(hold);
    expect(managedStatus.warnings.some((w) => w.includes('Ncode') && w.includes('/account/appeal'))).toBe(
      true,
    );

    accountHoldGetter.mockClear();

    for (const nonManaged of [
      {
        selection: { defaultModel: 'custom/gpt-5' },
        provider: { id: 'custom_provider:openai', authMode: 'api-key' },
        auth: { tokenPresent: true },
        warnings: [],
      },
      {
        selection: { defaultModel: 'minimax/MiniMax-M2.5' },
        provider: { id: 'minimax', authMode: 'api-key' },
        auth: { tokenPresent: true },
        warnings: [],
      },
      {
        selection: { defaultModel: 'codex/gpt-5' },
        provider: { id: 'codex', authMode: 'oauth' },
        auth: { tokenPresent: true },
        warnings: [],
      },
      {
        selection: { defaultModel: 'minimax/MiniMax-M2.5' },
        provider: { id: 'minimax', authMode: 'managed-login' },
        auth: { tokenPresent: false },
        warnings: [],
      },
    ]) {
      const adapter = new TuiRuntimeAdapter(createAccountCliService(nonManaged), {
        accountHoldGetter,
      });
      const status = await adapter.getAccountStatus(undefined, { includeMembership: false });
      expect(status.accountHold).toBeUndefined();
    }
    expect(accountHoldGetter).not.toHaveBeenCalled();
  });

  it('throws non-retryable AccountOnHoldError before starting a managed-login turn and allows BYOK', async () => {
    const hold = {
      onHold: true,
      endAt: '2026-12-31T00:00:00Z',
      appealUrl: 'https://code.minimax.io/account/appeal',
    };
    const managedAccount = {
      status: 'warning' as const,
      authMode: 'managed-login',
      modelSource: 'token-plan' as const,
      managedTokenPresent: true,
      accountHold: hold,
      warnings: [],
    };

    let caught: unknown;
    try {
      await requireTuiAgentAccess({ getAccountStatus: async () => managedAccount });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AccountOnHoldError);
    const holdError = caught as AccountOnHoldError;
    expect(holdError.retryable).toBe(false);
    expect(holdError.code).toBe('account_on_hold');
    expect(holdError.statusCode).toBe(ACCOUNT_HOLD_ERROR_CODE);
    expect(holdError.endAt).toBe('2026-12-31T00:00:00Z');
    expect(holdError.appealUrl).toBe('https://code.minimax.io/account/appeal');
    expect(holdError.message).toContain('Ncode');
    expect(holdError.message).toContain('https://code.minimax.io/account/appeal');

    const byokAccount = {
      status: 'ready' as const,
      authMode: 'api-key',
      modelSource: 'byok' as const,
      managedTokenPresent: false,
      accountHold: hold,
      warnings: [],
    };
    await expect(
      requireTuiAgentAccess({ getAccountStatus: async () => byokAccount }),
    ).resolves.toBe(byokAccount);
  });

  it('maps 40321 / account_on_hold runtime failures to a non-retryable Ncode appeal notice', () => {
    const byCode = resolveTuiRuntimeFailure('Account restricted', ACCOUNT_HOLD_ERROR_CODE, {
      appealUrl: 'https://code.minimax.io/account/appeal',
    });
    expect(byCode.retryable).toBe(false);
    expect(byCode.content).toContain('Ncode');
    expect(byCode.content).toContain('https://code.minimax.io/account/appeal');
    expect(byCode.content).toContain('Code: 40321');
    expect(byCode.content).not.toContain('/retry');

    const byReason = resolveTuiRuntimeFailure('Upstream rejected request: account_on_hold', 403, {
      appealUrl: 'https://code.minimax.cn/account/appeal',
    });
    expect(byReason.retryable).toBe(false);
    expect(byReason.content).toContain('https://code.minimax.cn/account/appeal');
    expect(isAccountOnHoldFailure({ code: 'account_on_hold' })).toBe(true);
    expect(isAccountOnHoldFailure(undefined, 40321)).toBe(true);

    // BYOK upstream errors must not be rewritten into a MiniMax managed account hold notice.
    const byokFailure = resolveTuiRuntimeFailure('upstream error 40321', 40321, {
      errorSource: 'byok_upstream',
      errorProviderId: 'custom_provider:openai',
    });
    expect(byokFailure.content).not.toContain('/account/appeal');
  });

  it('renders the Ncode appeal notice after runTuiLogin when the managed account is on hold', async () => {
    const stderr: string[] = [];
    const login = vi.fn(async () => ({
      state: 'authenticated' as const,
      message: 'Signed in with MiniMax.',
      accountHold: {
        onHold: true,
        endAt: '2026-12-31T00:00:00Z',
        appealUrl: 'https://code.minimax.io/account/appeal',
      },
    }));

    const message = await runTuiLogin({
      region: 'en',
      openBrowser: false,
      createApplication: () => ({ login, logout: vi.fn() }),
      writeError: (value) => stderr.push(value),
    });

    expect(message).toBe('Signed in with MiniMax.');
    expect(stderr.join('')).toContain('Ncode');
    expect(stderr.join('')).toContain('2026-12-31T00:00:00Z');
    expect(stderr.join('')).toContain('https://code.minimax.io/account/appeal');
  });

  it('sends withNcodeUserAgent("MiniMaxCode") when fetching Token Plan quota', async () => {
    const seenHeaders = new Map<string, Headers>();
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      seenHeaders.set(target, new Headers(init?.headers));
      if (target.includes('/coding_plan/remains')) {
        return Response.json({
          base_resp: { status_code: 0 },
          model_remains: [
            {
              model_name: 'MiniMax-M2.7',
              current_interval_total_count: 100,
              current_interval_usage_count: 10,
              current_weekly_total_count: 1000,
              current_weekly_usage_count: 100,
            },
          ],
        });
      }
      if (target.includes('/user/info')) {
        return Response.json({ statusInfo: { code: 0 }, data: { userInfo: { realUserID: 'uid-1' } } });
      }
      if (target.includes('/get_user_extra_info')) {
        return Response.json({
          statusInfo: { code: 0 },
          data: {
            workspaces: [
              {
                workspace_type: 0,
                workspace_id: 'ws-1',
                has_token_plan: true,
                op_group_id: 'grp-1',
              },
            ],
          },
        });
      }
      return Response.json({
        statusInfo: { code: 0 },
        data: { has_token_plan: true, op_group_id: 'grp-1' },
      });
    });

    const client = new TuiMatrixAccountClient({
      authContextGetter: () => ({ accessToken: 'managed-token-1', realUserID: 'uid-1' }),
      region: 'en',
      buildEnv: 'prod',
      fetchImpl,
    });

    const status = await client.getTokenPlanAccountStatus(undefined, { forceRefresh: true });
    const quotaEntry = [...seenHeaders.entries()].find(([url]) => url.includes('/coding_plan/remains'));
    expect(status.quotaState).toBe('available');
    expect(quotaEntry?.[1].get('user-agent')).toBe(withNcodeUserAgent('MiniMaxCode'));
  });

  it('reads subscription_type and tier from the scoped membership response', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const target = String(url);
      if (target.includes('/coding_plan/remains')) {
        return Response.json({
          base_resp: { status_code: 0 },
          model_remains: [
            {
              model_name: 'general',
              current_interval_remaining_percent: 100,
              current_interval_status: 1,
              end_time: 1_700_003_600_000,
              current_weekly_remaining_percent: 90,
              current_weekly_status: 1,
              weekly_end_time: 1_700_600_000_000,
            },
          ],
        });
      }
      if (target.includes('/user/info')) {
        return Response.json({ statusInfo: { code: 0 }, data: { userInfo: { realUserID: 'uid-1' } } });
      }
      if (target.includes('/get_user_extra_info')) {
        return Response.json({
          statusInfo: { code: 0 },
          data: {
            workspaces: [
              {
                workspace_type: 0,
                workspace_id: 'ws-1',
                has_token_plan: true,
                op_group_id: 'grp-1',
                subscription_type: 'token_plan',
                token_plan_tier: 'Ultra',
              },
            ],
          },
        });
      }
      return Response.json({
        statusInfo: { code: 0 },
        data: {
          has_token_plan: true,
          op_group_id: 'grp-1',
          subscription_type: 'mplan',
          token_plan_tier: 'Explore',
        },
      });
    });

    const client = new TuiMatrixAccountClient({
      authContextGetter: () => ({ accessToken: 'managed-token-1', realUserID: 'uid-1' }),
      region: 'en',
      buildEnv: 'prod',
      fetchImpl,
    });

    const status = await client.getTokenPlanAccountStatus(undefined, { forceRefresh: true });
    expect(status.subscriptionType).toBe('mplan');
    expect(status.summary?.tier).toBe('Explore');
  });
});
