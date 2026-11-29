import { describe, expect, it, vi } from 'vitest';

import { TuiAcpUpdateProjector } from '../../src/acp/updates.js';
import { TuiTurnProjection } from '../../src/tui/controller/projection/turn-projection.js';
import { TranscriptStore } from '../../src/tui/transcript/store.js';

describe('model replacement projection across TUI and ACP', () => {
  it('projects generic model_replacement into a warning transcript cell in TUI', () => {
    const transcript = new TranscriptStore();
    const onChange = vi.fn();
    const projection = new TuiTurnProjection({
      transcript,
      now: () => 1_700_000_000_000,
      onChange,
    });

    projection.applyStreamEvent('turn-42', {
      type: 'generic',
      eventType: 'model_replacement',
      turnId: 'turn-42',
      timestamp: 1_700_000_000_123,
      data: {
        requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
        actualModel: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        tier: 'runtime_fallback',
        reason: 'requested_model_not_in_runtime_catalog',
      },
    });

    const cell = transcript.get('model-replacement:turn-42');
    expect(cell).toEqual({
      id: 'model-replacement:turn-42',
      kind: 'warning',
      status: 'succeeded',
      title: 'Model',
      content:
        'Requested model openai/gpt-5 was replaced with minimax/MiniMax-M2.5 (runtime_fallback: requested_model_not_in_runtime_catalog).',
      turnId: 'turn-42',
      createdAtMs: 1_700_000_000_123,
      updatedAtMs: 1_700_000_000_123,
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Malformed payloads and unrelated generic events are ignored
    projection.applyStreamEvent('turn-43', {
      type: 'generic',
      eventType: 'model_replacement',
      turnId: 'turn-43',
      data: { requestedModel: { providerId: 'openai' } },
    });
    projection.applyStreamEvent('turn-43', {
      type: 'generic',
      eventType: 'other_event',
      turnId: 'turn-43',
      data: {},
    });
    expect(transcript.length).toBe(1);
  });

  it('projects generic model_replacement into an ACP agent_message_chunk and ignores malformed payloads', () => {
    const projector = new TuiAcpUpdateProjector();

    expect(
      projector.project({
        type: 'generic',
        eventType: 'model_replacement',
        turnId: 'turn-1',
        data: {
          requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
          actualModel: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
          tier: 'runtime_selection',
          reason: 'runtime_selected_different_effective_model',
        },
      }),
    ).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Model replacement: requested openai/gpt-5, served by minimax/MiniMax-M2.5 (runtime_selection: runtime_selected_different_effective_model).',
        },
      },
    ]);

    expect(
      projector.project({
        type: 'generic',
        eventType: 'model_replacement',
        turnId: 'turn-2',
        data: {
          requestedModel: { providerId: 'openai', modelId: 'gpt-5' },
          actualModel: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        },
      }),
    ).toEqual([
      {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: 'Model replacement: requested openai/gpt-5, served by minimax/MiniMax-M2.5.',
        },
      },
    ]);

    expect(
      projector.project({
        type: 'generic',
        eventType: 'model_replacement',
        turnId: 'turn-3',
        data: {
          requestedModel: { providerId: '   ', modelId: 'gpt-5' },
          actualModel: { providerId: 'minimax', modelId: 'MiniMax-M2.5' },
        },
      }),
    ).toEqual([]);

    expect(
      projector.project({
        type: 'generic',
        eventType: 'todo_updated',
        turnId: 'turn-3',
        data: {},
      }),
    ).toEqual([]);
  });
});
