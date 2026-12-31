import { describe, expect, it, vi } from 'vitest';
import { withNcodeUserAgent } from '@mavis/shared/product-build-identity';
import { ACCOUNT_ON_HOLD_MESSAGE } from '../../src/account-hold.js';

import { TuiMatrixAccountClient } from '../../src/account/matrix-account-client.js';
import { resolveTuiRuntimeFailure } from '../../src/tui/controller/runtime/runtime-error-presentation.js';

describe('MiniMax managed account status', () => {
  it('maps a held managed account to a non-retryable notice and leaves BYOK errors alone', () => {
    for (const failure of [
      resolveTuiRuntimeFailure('Account restricted', 40321),
      resolveTuiRuntimeFailure('Account restricted', undefined, { code: 'account_on_hold' }),
    ]) {
      expect(failure).toEqual({ content: ACCOUNT_ON_HOLD_MESSAGE, retryable: false });
    }

    // A custom provider's own 40321 must not turn into a MiniMax account hold.
    const byok = resolveTuiRuntimeFailure('upstream error 40321', 40321, {
      errorSource: 'byok_upstream',
      errorProviderId: 'custom_provider:openai',
    });
    expect(byok.content).not.toBe(ACCOUNT_ON_HOLD_MESSAGE);
    expect(byok.content).toContain('upstream error 40321');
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
