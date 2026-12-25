import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';

import {
  runtimeToolMcpServerOf,
  withRuntimeToolMcpServer,
  type RuntimeTool,
} from '../../../src/tools/index.js';

function frozenTool(name: string): RuntimeTool {
  return Object.freeze({
    def: Object.freeze({
      name,
      description: 'Synthetic frozen tool',
      schema: Object.freeze(Type.Object({})),
    }),
    impl: Object.freeze({
      execute: async () => ({
        tool_name: name,
        text: 'ok',
        content: [{ type: 'text' as const, text: 'ok' }],
      }),
    }),
  });
}

describe('runtime tool MCP provenance', () => {
  it('stamps a frozen tool via shallow copy without mutating it and preserves def/impl identity', () => {
    const original = frozenTool('mcp__browser__goto');

    const stamped = withRuntimeToolMcpServer(original, 'mcode-browser');

    expect(stamped).not.toBe(original);
    expect(stamped.def).toBe(original.def);
    expect(stamped.impl).toBe(original.impl);
    expect(runtimeToolMcpServerOf(original)).toBeUndefined();
    expect(runtimeToolMcpServerOf(stamped)).toBe('mcode-browser');
  });

  it('overrides an inherited stamp on a frozen tool and survives object spread', () => {
    const first = Object.freeze(withRuntimeToolMcpServer(frozenTool('mcp__srv__op'), 'old-server'));

    const second = withRuntimeToolMcpServer(first, 'new-server');
    const spreadCopy: RuntimeTool = { ...second };

    expect(runtimeToolMcpServerOf(first)).toBe('old-server');
    expect(runtimeToolMcpServerOf(second)).toBe('new-server');
    expect(runtimeToolMcpServerOf(spreadCopy)).toBe('new-server');
    expect(second.def).toBe(first.def);
    expect(second.impl).toBe(first.impl);
  });
});
