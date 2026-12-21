import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DESKTOP_BASH_MAX_BYTES } from '@mavis/agent-tools/desktop';
import type { ConversationSteerInput } from '@mavis/conversation-contract';

import {
  buildBackgroundTaskDeliveryInput,
  buildBackgroundTaskDeliveryPrompt,
  CANCELED_TASK_OUTPUT_MAX_BYTES,
  MAX_DELIVERY_BATCH_BODY_BYTES,
  startConversationBackgroundTaskDeliveryTurn,
} from '../../src/background-task/conversation-delivery.js';
import type { BackgroundTask } from '../../src/background-task/domain.js';
import { LocalBackgroundTaskService } from '../../src/background-task/service.js';
import { FsLocalTaskOutputStore, SqliteLocalBackgroundTaskStore } from '../../src/background-task/store.js';
import { closeLocalRuntimeDb } from '../../src/persistence/db.js';
import type { LocalTaskRunnerHostWithSessionLookup } from '../../src/api/local-task-host.js';
import type { LocalSessionRecord } from '../../src/sessions/controller.js';

/**
 * Owner override of verdict 09 §3.1 (2026-11-06): the wake envelope carries the
 * task's FULL output body from the same store `task_output` reads, so the model
 * answers without an extra `task_output` turn. No truncation or size limit is
 * introduced (owner rule); an empty output keeps the legacy envelope without
 * the field, and a host that cannot serve a body degrades to the legacy notice.
 */

const OWNER = 'session-owner';
const NOW_MS = 90_000;

describe('background delivery wake envelope with the result body', () => {
  let dataDir = '';
  let steer: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    steer = vi.fn(async (input: ConversationSteerInput) => ({
      turnId: input.requestedTurnId!,
      mode: 'activated' as const,
      completion: Promise.resolve({ status: 'completed' } as never),
    }));
  });

  afterEach(async () => {
    if (!dataDir) return;
    closeLocalRuntimeDb(dataDir);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }).catch(
      () => undefined,
    );
    dataDir = '';
  });

  function makeHost(options: {
    service: LocalTaskRunnerHostWithSessionLookup['backgroundTaskService'];
  }): LocalTaskRunnerHostWithSessionLookup {
    return {
      runtimeConversation: { ingress: { steer } },
      backgroundTaskService: options.service,
      nowMs: () => NOW_MS,
      getSessionById: async () =>
        ({
          sessionId: OWNER,
          sessionType: 'root',
        }) as unknown as LocalSessionRecord,
    } as unknown as LocalTaskRunnerHostWithSessionLookup;
  }

  async function makeService(): Promise<LocalBackgroundTaskService> {
    dataDir = await mkdtemp(join(tmpdir(), 'background-delivery-body-'));
    return new LocalBackgroundTaskService({
      store: new SqliteLocalBackgroundTaskStore(dataDir, () => NOW_MS),
      outputStore: new FsLocalTaskOutputStore(dataDir),
      nowMs: () => NOW_MS,
    });
  }

  async function seedTerminalTask(
    service: LocalBackgroundTaskService,
    overrides: Partial<BackgroundTask> = {},
  ): Promise<BackgroundTask> {
    return service.create({
      taskId: overrides.taskId ?? 'bg_body_1',
      ownerSessionId: OWNER,
      kind: 'subagent',
      status: 'succeeded',
      description: 'Reporting child',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
      endedAt: NOW_MS + 10,
      ...overrides,
    });
  }

  it('includes the full output body in the wake steer, read from the task_output store', async () => {
    const service = await makeService();
    const host = makeHost({ service });
    await seedTerminalTask(service);
    await service.appendOutput({ taskId: 'bg_body_1', stream: 'final_result', content: 'the child report body' });

    const result = await startConversationBackgroundTaskDeliveryTurn({
      host,
      conversation: host.runtimeConversation!,
      ownerSessionId: OWNER,
      tasks: [(await service.get('bg_body_1'))!],
      observedTerminalCount: 1,
    });

    expect(result).toBe('delivered');
    expect(steer).toHaveBeenCalledTimes(1);
    const content = steer.mock.calls[0]![0].message.content as string;
    expect(content).toContain('<background-task-finished>');
    expect(content).toContain('<task task_id="bg_body_1" status="succeeded" description="Reporting child"');
    expect(content).toContain('<task_output>');
    expect(content).toContain('the child report body');
    // The instruction no longer sends the model through task_output for the body.
    expect(content).toContain('full output is included');
    expect(content).not.toContain('Use task_output with each task_id to read the results');
    // The idempotency key is untouched by the body.
    expect(steer.mock.calls[0]![0].idempotencyKey).toBe('bg_body_1');
  });

  it('reads a multi-chunk output in full (beyond the single 64KiB store page)', async () => {
    const service = await makeService();
    const chunk = 'x'.repeat(64 * 1024);
    const taskId = 'bg_body_paged';
    await seedTerminalTask(service, { taskId });
    await service.appendOutput({ taskId, stream: 'final_result', content: chunk });
    await service.appendOutput({ taskId, stream: 'final_result', content: 'TAIL-MARKER-9f2' });

    await expect(service.readFullOutput(taskId)).resolves.toContain('TAIL-MARKER-9f2');
    const full = await service.readFullOutput(taskId);
    expect(full).toHaveLength(chunk.length + 'TAIL-MARKER-9f2'.length);
  });

  it('omits the task_output field for an empty output and keeps the legacy notice', async () => {
    const service = await makeService();
    const host = makeHost({ service });
    await seedTerminalTask(service, { taskId: 'bg_body_empty' });

    const result = await startConversationBackgroundTaskDeliveryTurn({
      host,
      conversation: host.runtimeConversation!,
      ownerSessionId: OWNER,
      tasks: [(await service.get('bg_body_empty'))!],
      observedTerminalCount: 1,
    });

    expect(result).toBe('delivered');
    const content = steer.mock.calls[0]![0].message.content as string;
    expect(content).toContain('<task task_id="bg_body_empty" status="succeeded" description="Reporting child"');
    expect(content).toContain('/>');
    expect(content).not.toContain('<task_output>');
    // The legacy instruction survives for bodies-less envelopes.
    expect(content).toContain('Use task_output with each task_id to read the results');
  });

  it('escapes XML-significant characters in the body without truncating it', () => {
    const task = {
      taskId: 'bg_escape',
      ownerSessionId: OWNER,
      kind: 'subagent' as const,
      status: 'succeeded' as const,
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const body = '<note> a && b </note>';
    const prompt = buildBackgroundTaskDeliveryPrompt([task], new Map([[task.taskId, body]]));
    expect(prompt).toContain('&lt;note&gt; a &amp;&amp; b &lt;/note&gt;');
    expect(prompt).not.toContain('<note>');
  });

  it('degrades to the legacy envelope when the host cannot serve output bodies', async () => {
    const service = await makeService();
    // A plain object without readFullOutput — the shape older fakes and hosts pass.
    const legacyService = { get: (taskId: string) => service.get(taskId) } as unknown as LocalTaskRunnerHostWithSessionLookup['backgroundTaskService'];
    const host = makeHost({ service: legacyService });
    await seedTerminalTask(service, { taskId: 'bg_body_legacy' });
    await service.appendOutput({ taskId: 'bg_body_legacy', stream: 'final_result', content: 'unreachable body' });

    const result = await startConversationBackgroundTaskDeliveryTurn({
      host,
      conversation: host.runtimeConversation!,
      ownerSessionId: OWNER,
      tasks: [(await service.get('bg_body_legacy'))!],
      observedTerminalCount: 1,
    });

    expect(result).toBe('delivered');
    const content = steer.mock.calls[0]![0].message.content as string;
    expect(content).not.toContain('<task_output>');
    expect(content).toContain('Use task_output with each task_id to read the results');
  });

  it('keeps the batch byte bounds measuring the metadata envelope only', () => {
    const task = {
      taskId: 'bg_bounds',
      ownerSessionId: OWNER,
      kind: 'subagent' as const,
      status: 'succeeded' as const,
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    // The input builder without an outputs map (what selectDeliveryBatch calls)
    // stays within the historical budget shape regardless of any body.
    const input = buildBackgroundTaskDeliveryInput({
      ownerSessionId: OWNER,
      tasks: [task],
      observedTerminalCount: 1,
      requestedTurnId: 'turn_task_delivery_x',
    });
    expect(input.message.content).not.toContain('<task_output>');
    expect(input.idempotencyKey).toBe('bg_bounds');
  });

  it('truncates a 1.5 MB output to <= DESKTOP_BASH_MAX_BYTES with head+tail, task_output hint, and saved file path', async () => {
    const service = await makeService();
    const host = makeHost({ service });
    const taskId = 'bg_body_huge';
    await seedTerminalTask(service, { taskId });
    const lines: string[] = ['HEAD-MARKER-001'];
    for (let i = 0; i < 16_000; i += 1) {
      lines.push(`row-${i}-${'m'.repeat(90)}`);
    }
    lines.push('TAIL-MARKER-999');
    const payload = lines.join('\n');
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(1_500_000);
    await service.appendOutput({ taskId, stream: 'stdout', content: payload });

    const result = await startConversationBackgroundTaskDeliveryTurn({
      host,
      conversation: host.runtimeConversation!,
      ownerSessionId: OWNER,
      tasks: [(await service.get(taskId))!],
      observedTerminalCount: 1,
    });

    expect(result).toBe('delivered');
    const content = steer.mock.calls[0]![0].message.content as string;
    const match = content.match(/<task_output truncated="true" original_bytes="(\d+)">\n([\s\S]*?)\n    <\/task_output>/);
    expect(match).not.toBeNull();
    const reportedOriginalBytes = Number(match![1]);
    const bodyText = match![2]!;
    expect(reportedOriginalBytes).toBe(Buffer.byteLength(payload, 'utf8'));
    expect(Buffer.byteLength(bodyText, 'utf8')).toBeLessThanOrEqual(DESKTOP_BASH_MAX_BYTES);
    expect(bodyText).toContain('HEAD-MARKER-001');
    expect(bodyText).toContain('TAIL-MARKER-999');
    expect(bodyText).not.toContain('row-8000-');
    expect(bodyText).toContain(`task_output with task_id="${taskId}" and offset`);
    expect(bodyText).toContain('Full output:');
    expect(bodyText).toContain('output.log');
    expect(bodyText).toContain('read or grep');
    // Pre-sliced >512 KiB files must never invent fake line numbers.
    expect(bodyText).not.toMatch(/lines \d+–\d+ omitted/);
    // Footer reflects truncation.
    expect(content).toContain('Large task outputs were truncated to a head+tail preview');
  });

  it('caps canceled task output at <= 4 KiB', () => {
    const task: BackgroundTask = {
      taskId: 'bg_canceled',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'canceled',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const huge = Array.from({ length: 400 }, (_, i) => `canceled-line-${i}-${'c'.repeat(60)}`).join('\n');
    const prompt = buildBackgroundTaskDeliveryPrompt([task], new Map([[task.taskId, huge]]));
    const match = prompt.match(/<task_output truncated="true" original_bytes="(\d+)">\n([\s\S]*?)\n    <\/task_output>/);
    expect(match).not.toBeNull();
    expect(Buffer.byteLength(match![2]!, 'utf8')).toBeLessThanOrEqual(CANCELED_TASK_OUTPUT_MAX_BYTES);
    expect(match![2]!).toContain('canceled-line-0-');
    expect(match![2]!).toContain('canceled-line-399-');
    expect(match![2]!).toContain('task_output with task_id="bg_canceled" and offset');
  });

  it('collapses carriage-return progress frames via the shared output limiter without mutating disk logs', () => {
    const task: BackgroundTask = {
      taskId: 'bg_cr',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'succeeded',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const progress = `step 1%\rstep 50%\rstep 100%\r\nfinished\n`;
    const prompt = buildBackgroundTaskDeliveryPrompt([task], new Map([[task.taskId, progress]]));
    expect(prompt).toContain('step 100%\nfinished');
    expect(prompt).not.toContain('step 1%');
    expect(prompt).not.toContain('truncated="true"');
  });

  it('keeps a 32-task batch strictly under MAX_DELIVERY_BATCH_BODY_BYTES', () => {
    const tasks: BackgroundTask[] = Array.from({ length: 32 }, (_, i) => ({
      taskId: `bg_batch_${i}`,
      ownerSessionId: OWNER,
      kind: 'subagent' as const,
      status: 'succeeded' as const,
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    }));
    const body = Array.from({ length: 500 }, (_, i) => `item-${i}-${'b'.repeat(70)}`).join('\n');
    const outputs = new Map(tasks.map((task) => [task.taskId, body]));
    const prompt = buildBackgroundTaskDeliveryPrompt(tasks, outputs);
    const bodies = [...prompt.matchAll(/<task_output truncated="true" original_bytes="\d+">\n([\s\S]*?)\n    <\/task_output>/g)];
    expect(bodies).toHaveLength(32);
    const totalBodyBytes = bodies.reduce((sum, match) => sum + Buffer.byteLength(match[1]!, 'utf8'), 0);
    expect(totalBodyBytes).toBeLessThanOrEqual(MAX_DELIVERY_BATCH_BODY_BYTES);
  });

  it('emits a truncation notice without fake line numbers when a pre-sliced log shrinks below maxBytes after CR collapse', () => {
    const task: BackgroundTask = {
      taskId: 'bg_presliced_cr',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'succeeded',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const collapsedSlice = `${'tick 1%\r'.repeat(400)}tick 100%\nend`;
    const prompt = buildBackgroundTaskDeliveryPrompt(
      [task],
      new Map([
        [
          task.taskId,
          {
            content: collapsedSlice,
            rawBytes: 900_000,
            preSliced: true,
            outputUri: '/tmp/bg_presliced_cr/output.log',
          },
        ],
      ]),
    );
    expect(prompt).toContain('<task_output truncated="true" original_bytes="900000">');
    expect(prompt).toContain('tick 100%');
    expect(prompt).not.toContain('tick 1%');
    expect(prompt).not.toMatch(/lines \d+–\d+ omitted/);
    expect(prompt).toContain('Full output: /tmp/bg_presliced_cr/output.log');
  });

  it('uses water-filling so a mixed 15 succeeded + 17 canceled batch stays strictly <= MAX_DELIVERY_BATCH_BODY_BYTES', () => {
    const tasks: BackgroundTask[] = [
      ...Array.from({ length: 15 }, (_, i) => ({
        taskId: `bg_ok_${i}`,
        ownerSessionId: OWNER,
        kind: 'subagent' as const,
        status: 'succeeded' as const,
        createdAt: NOW_MS,
        updatedAt: NOW_MS,
      })),
      ...Array.from({ length: 17 }, (_, i) => ({
        taskId: `bg_cancel_${i}`,
        ownerSessionId: OWNER,
        kind: 'bash' as const,
        status: 'canceled' as const,
        createdAt: NOW_MS,
        updatedAt: NOW_MS,
      })),
    ];
    const body = Array.from({ length: 500 }, (_, i) => `row-${i}-${'z'.repeat(70)}`).join('\n');
    const outputs = new Map(tasks.map((task) => [task.taskId, body]));
    const prompt = buildBackgroundTaskDeliveryPrompt(tasks, outputs);
    const bodies = [
      ...prompt.matchAll(/<task_output truncated="true" original_bytes="\d+">\n([\s\S]*?)\n    <\/task_output>/g),
    ];
    expect(bodies).toHaveLength(32);
    const totalBodyBytes = bodies.reduce((sum, match) => sum + Buffer.byteLength(match[1]!, 'utf8'), 0);
    expect(totalBodyBytes).toBeLessThanOrEqual(MAX_DELIVERY_BATCH_BODY_BYTES);
  });

  it('emits exactly one truncation notice when a pre-sliced body fits raw budget but appending the notice overflows it', () => {
    const task: BackgroundTask = {
      taskId: 'bg_presliced_just_under',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'succeeded',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const justUnder = `${'x'.repeat(DESKTOP_BASH_MAX_BYTES - 50)}`;
    const prompt = buildBackgroundTaskDeliveryPrompt(
      [task],
      new Map([
        [
          task.taskId,
          {
            content: justUnder,
            rawBytes: 800_000,
            preSliced: true,
            outputUri: '/tmp/bg_presliced_just_under/output.log',
          },
        ],
      ]),
    );
    const match = prompt.match(/<task_output truncated="true" original_bytes="800000">\n([\s\S]*?)\n    <\/task_output>/);
    expect(match).not.toBeNull();
    expect(Buffer.byteLength(match![1]!, 'utf8')).toBeLessThanOrEqual(DESKTOP_BASH_MAX_BYTES);
    expect(match![1]!.match(/\[task output truncated:/g)).toHaveLength(1);
  });

  it('keeps XML-escaped <task_output> strictly <= maxBytes on an adversarial 30 KiB & / <tag> payload', () => {
    const task: BackgroundTask = {
      taskId: 'bg_xml_expand',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'succeeded',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const adversarial = '&<tag>'.repeat(5_500);
    expect(Buffer.byteLength(adversarial, 'utf8')).toBeGreaterThan(30 * 1024);
    const prompt = buildBackgroundTaskDeliveryPrompt([task], new Map([[task.taskId, adversarial]]));
    const match = prompt.match(/<task_output truncated="true" original_bytes="\d+">\n([\s\S]*?)\n    <\/task_output>/);
    expect(match).not.toBeNull();
    expect(Buffer.byteLength(match![1]!, 'utf8')).toBeLessThanOrEqual(DESKTOP_BASH_MAX_BYTES);
    expect(match![1]!).toContain('[task output truncated:');
    expect(match![1]!).not.toContain('<tag>');
  });

  it('preserves head+tail preview when raw output is < maxBytes but XML-escapes > maxBytes', () => {
    const task: BackgroundTask = {
      taskId: 'bg_xml_small_raw',
      ownerSessionId: OWNER,
      kind: 'bash',
      status: 'succeeded',
      createdAt: NOW_MS,
      updatedAt: NOW_MS,
    };
    const payload = '<a>'.repeat(2_800);
    expect(Buffer.byteLength(payload, 'utf8')).toBeLessThan(DESKTOP_BASH_MAX_BYTES);
    const prompt = buildBackgroundTaskDeliveryPrompt([task], new Map([[task.taskId, payload]]));
    const match = prompt.match(/<task_output truncated="true" original_bytes="8400">\n([\s\S]*?)\n    <\/task_output>/);
    expect(match).not.toBeNull();
    expect(Buffer.byteLength(match![1]!, 'utf8')).toBeLessThanOrEqual(DESKTOP_BASH_MAX_BYTES);
    expect(match![1]!).toContain('[task output truncated:');
    expect(match![1]!).toContain('&lt;a&gt;');
    expect(match![1]!).not.toContain('<a>');
  });
});
