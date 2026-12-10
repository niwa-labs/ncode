import { describe, expect, it, vi } from 'vitest';

import { callMatrixTool } from '../../src/cloud/matrix-tools/client.js';
import type { MatrixToolContext } from '../../src/cloud/matrix-tools/types.js';
import { LocalWebSearchTool } from '../../src/desktop/local-web-search.js';
import type { LocalRuntimeToolContext } from '../../src/desktop/types.js';

const TOOL_CTX: LocalRuntimeToolContext = {
  sessionId: 'ses-web-search',
  turnId: 'turn-1',
  toolCallId: 'call-1',
};

const MATRIX_CTX: MatrixToolContext = {
  sessionId: 'ses-web-search',
  turnId: 'turn-1',
};

describe('callMatrixTool programmatic payload & LocalWebSearchTool error handling', () => {
  it('returns programmatic.data from callMatrixTool and preserves it with completeness in LocalWebSearchTool', async () => {
    const postJson = vi.fn(async () => ({
      base_resp: { status_code: 0 },
      code: 0,
      results: [{ title: 'Ncode', url: 'https://example.test/ncode' }],
    }));
    const raw = await callMatrixTool({
      toolName: 'web_search',
      path: '/matrix/api/v1/mcp/web_search',
      input: { q: 'ncode' },
      ctx: MATRIX_CTX,
      archonServer: { postJson },
    });

    expect(raw.programmatic).toEqual({
      data: {
        code: 0,
        results: [{ title: 'Ncode', url: 'https://example.test/ncode' }],
      },
    });

    const tool = new LocalWebSearchTool({
      search: async () => raw,
    });
    const wrapped = await tool.execute(TOOL_CTX, { q: 'ncode' });

    expect(wrapped.isError).toBe(false);
    expect(wrapped.programmatic).toEqual({
      data: {
        code: 0,
        results: [{ title: 'Ncode', url: 'https://example.test/ncode' }],
      },
      completeness: { truncated: false },
    });
  });

  it('marks LocalWebSearchTool isError=true when Matrix returns details.ok=false and drops programmatic payload', async () => {
    const postJson = vi.fn(async () => ({
      base_resp: { status_code: 1001 },
    }));
    const failed = await callMatrixTool({
      toolName: 'web_search',
      path: '/matrix/api/v1/mcp/web_search',
      input: { q: 'ncode' },
      ctx: MATRIX_CTX,
      archonServer: { postJson },
    });
    expect(failed.isError).toBeUndefined();
    expect(failed.details).toMatchObject({ ok: false });

    const tool = new LocalWebSearchTool({
      search: async () => failed,
    });
    const wrapped = await tool.execute(TOOL_CTX, { q: 'ncode' });

    expect(wrapped.isError).toBe(true);
    expect((wrapped.output as { mcp: { isError: boolean } }).mcp.isError).toBe(true);
    expect(wrapped.programmatic).toBeUndefined();
  });

  it('marks LocalWebSearchTool isError=true when search payload carries error code >= 400 and no results', async () => {
    const postJson = vi.fn(async () => ({
      base_resp: { status_code: 0 },
      code: 400,
      message: 'empty query',
      results: [],
    }));
    const raw = await callMatrixTool({
      toolName: 'web_search',
      path: '/matrix/api/v1/mcp/web_search',
      input: { q: '' },
      ctx: MATRIX_CTX,
      archonServer: { postJson },
    });

    const tool = new LocalWebSearchTool({
      search: async () => raw,
    });
    const wrapped = await tool.execute(TOOL_CTX, { q: '' });

    expect(wrapped.isError).toBe(true);
    expect((wrapped.output as { mcp: { isError: boolean } }).mcp.isError).toBe(true);
    expect(wrapped.programmatic).toBeUndefined();
  });

  it('keeps payloads with code >= 400 non-error when results are present, or when code is absent', async () => {
    const withResults = await new LocalWebSearchTool({
      search: async () => ({
        tool_name: 'web_search',
        text: '{}',
        content: [{ type: 'text', text: '{}' }],
        details: { ok: true },
        programmatic: { data: { code: 400, results: [{ title: 'fallback hit' }] } },
      }),
    }).execute(TOOL_CTX, { q: 'fallback' });

    expect(withResults.isError).toBe(false);
    expect(withResults.programmatic?.completeness).toEqual({ truncated: false });

    const withoutCode = await new LocalWebSearchTool({
      search: async () => ({
        tool_name: 'web_search',
        text: '{}',
        content: [{ type: 'text', text: '{}' }],
        details: { ok: true },
        programmatic: { data: { results: [] } },
      }),
    }).execute(TOOL_CTX, { q: 'no-code' });

    expect(withoutCode.isError).toBe(false);
    expect(withoutCode.programmatic?.completeness).toEqual({ truncated: false });
  });
});
