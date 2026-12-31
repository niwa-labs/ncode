import { describe, expect, it } from "vitest";
import { openV2SessionStream } from "../../../application/conversation/session-stream-delivery.js";
import { SessionStreamService } from "./session-stream-service.js";

function fixture(maxItems = 2000) {
  const service = new SessionStreamService({
    messages: { listAfter: async () => ({ status: "ok", messages: [] }) },
    ring: { maxItems },
  });
  let sequence = 0;
  const write = (
    kind: "runtime-event" | "turn-terminal" = "runtime-event",
    turnId = "turn",
  ) =>
    service.write({
      sessionId: "session",
      turnId,
      identity: String(++sequence),
      kind,
      data: { sequence },
      createdAtMs: sequence,
    }).frame;
  return { service, write };
}

async function consume(source: AsyncIterable<unknown>) {
  const frames = [];
  for await (const frame of source) frames.push(frame);
  return frames;
}

describe("session stream backpressure", () => {
  it("retains a 600-frame burst while the client has no credits, including terminal", async () => {
    const { service, write } = fixture();
    const reservation = service.reserve("session");
    reservation.bindTurn("turn");
    const expected = Array.from({ length: 600 }, () => write());
    expected.push(write("turn-terminal"));
    reservation.complete();
    expect(await consume(reservation.source)).toEqual(expected);
    service.dispose();
  });

  it("resumes after a cursor and catches live bursts without duplicates", async () => {
    const { service, write } = fixture();
    const anchor = write();
    const first = write();
    const resumed = service.resume({
      sessionId: "session",
      afterCursor: anchor.cursor,
    });
    expect((await resumed.next()).value).toEqual(first);
    const expected = Array.from({ length: 400 }, () => write());
    expected.push(write("turn-terminal"));
    expect(await consume(resumed)).toEqual(expected);
    service.dispose();
  });

  it("returns explicit resync when a paused live reader falls behind retention", async () => {
    const { service, write } = fixture(3);
    const reserved = service.reserve("session");
    for (let i = 0; i < 10; i++) write();
    expect((await reserved.source.next()).value).toMatchObject({
      kind: "resync-required",
      data: { reason: "evicted" },
    });
    expect((await reserved.source.next()).done).toBe(true);
    service.dispose();
  });

  it("does not replay retained assistant deltas after restoring their durable message", async () => {
    const completed = { msg_id: "answer", role: "assistant", msg_content: "complete answer" };
    const service = new SessionStreamService({
      messages: { listAfter: async () => ({ status: "ok", messages: [completed] }) },
      ring: { maxBytes: 2_000 },
    });
    const reader = service.reserve("session");
    function writeChunk(messageId: string, index: number, content: Record<string, string>) {
      return service.write({
        sessionId: "session",
        turnId: "turn",
        identity: `${messageId}:${index}`,
        kind: "runtime-event",
        data: JSON.stringify({
          type: 3,
          agent_message_chunk: { msg_id: messageId, chunk_index: index, ...content },
        }),
      }).frame;
    }
    writeChunk("answer", 0, { thinking_content: "earlier reasoning ".repeat(150) });
    writeChunk("answer", 1, { thinking_content: "retained reasoning" });
    const covered = writeChunk("answer", 2, { msg_content: "retained answer" });
    const nextStep = writeChunk("next", 0, { msg_content: "live follow-up" });
    expect((await reader.source.next()).value.kind).toBe("resync-required");

    const recovered = await consume(service.resume({
      sessionId: "session",
      afterMsgId: "user",
      waitForTerminal: false,
    }));
    expect(recovered).toEqual([
      expect.objectContaining({
        kind: "durable-message",
        data: completed,
        cursor: covered.cursor,
      }),
      nextStep,
    ]);
    expect(await consume(service.resume({
      sessionId: "session",
      afterCursor: covered.cursor,
      waitForTerminal: false,
    }))).toEqual([nextStep]);
    reader.close();
    service.dispose();
  });

  it("wakes a pending reader on retention overflow without throwing", async () => {
    const { service, write } = fixture(1);
    const reserved = service.reserve("session");
    const pending = reserved.source.next();
    const first = write();
    for (let i = 0; i < 10; i++) write();
    expect((await pending).value).toEqual(first);
    expect((await reserved.source.next()).value.kind).toBe("resync-required");
    reserved.close();
    service.dispose();
  });

  it("completion drains only the captured turn and never the next one", async () => {
    const { service, write } = fixture();
    const reserved = service.reserve("session");
    reserved.bindTurn("turn");
    write("runtime-event", "other");
    const expected = write();
    reserved.complete();
    write("runtime-event", "next");
    expect(await consume(reserved.source)).toEqual([expected]);
    service.dispose();
  });

  it("closing the session wakes pending readers", async () => {
    const { service } = fixture();
    const reserved = service.reserve("session");
    const pending = reserved.source.next();
    service.deleteSession("session");
    expect((await pending).done).toBe(true);
  });
});

describe("long answer recovery", () => {
  const answer = { msg_id: "answer", role: "assistant", msg_content: "done", turnId: "turn" };

  function longAnswer() {
    const service = new SessionStreamService({
      messages: { listAfter: async () => ({ status: "ok", messages: [answer] }) },
      ring: { maxItems: 20 },
    });
    let sequence = 0;
    const write = (
      kind: "message-committed" | "runtime-event" | "turn-terminal",
      data: unknown,
      turnId = "turn",
    ) => service.write({ sessionId: "session", turnId, identity: String(++sequence), kind, data }).frame;
    const chunk = (index: number) =>
      write("runtime-event", { type: 3, agent_message_chunk: { msg_id: "answer", chunk_index: index } });
    return { service, write, chunk };
  }

  async function payloads(source: AsyncIterable<{ readonly dataJson?: string }>) {
    const result: unknown[] = [];
    for await (const { dataJson } of source)
      result.push(dataJson === "[DONE]" ? dataJson : JSON.parse(dataJson ?? "null"));
    return result;
  }

  async function follow(
    service: SessionStreamService,
    options: { waitForTerminal: boolean; settledStatus?: string; afterMsgId?: string },
  ) {
    const opened = openV2SessionStream(
      service.resume({
        sessionId: "session",
        turnId: "turn",
        afterMsgId: options.afterMsgId ?? "user",
        waitForTerminal: options.waitForTerminal,
      }),
      {
        turnId: "turn",
        ...(options.settledStatus ? { settledStatus: options.settledStatus } : {}),
        confirm: async () => options.settledStatus ?? "completed",
      },
    );
    if (!opened.ok) throw new Error("The stream did not open");
    return payloads(opened.source);
  }

  it("keeps the unread tail when an answer longer than the ring completes", async () => {
    const { service, write, chunk } = longAnswer();
    const reader = service.reserve("session");
    for (let index = 0; index < 30; index += 1) {
      chunk(index);
      if (index < 25) await reader.source.next();
    }
    write("message-committed", { messages: [answer] });
    write("turn-terminal", { status: "completed" });
    reader.complete();
    const tail = (await consume(reader.source)) as { kind: string }[];
    expect(tail.map(({ kind }) => kind)).toEqual([
      ...Array.from({ length: 5 }, () => "runtime-event"),
      "message-committed",
      "turn-terminal",
    ]);
    service.dispose();
  });

  it.each([true, false])(
    "replays the followed terminal that predates the resume (waiting: %s)",
    async (waitForTerminal) => {
      const { service, write } = longAnswer();
      write("message-committed", { messages: [answer] });
      write("turn-terminal", { status: "failed", error: "provider failure" });
      write("message-committed", { messages: [{ msg_id: "next", role: "user" }] }, "next");
      const frames = await follow(service, { waitForTerminal, settledStatus: "failed" });
      expect(frames.slice(-2)).toEqual([
        { type: "session_status", session_status: { type: "error", message: "provider failure" } },
        "[DONE]",
      ]);
      expect(frames.filter((frame) => frame === "[DONE]")).toHaveLength(1);
      service.dispose();
    },
  );

  it("reports the recorded outcome when the terminal is no longer retained", async () => {
    const { service } = longAnswer();
    const frames = await follow(service, { waitForTerminal: false, settledStatus: "completed" });
    expect(frames.slice(-2)).toEqual([
      { type: "session_status", session_status: { type: "finished" } },
      "[DONE]",
    ]);
    service.dispose();
  });

  it("does not confirm the end of an unsettled Turn or across a replay gap", async () => {
    const { service } = longAnswer();
    expect(await follow(service, { waitForTerminal: false })).not.toContain("[DONE]");
    const gap = new SessionStreamService({
      messages: { listAfter: async () => ({ status: "missing-anchor" }) },
    });
    const frames = await follow(gap, { waitForTerminal: false, settledStatus: "completed" });
    expect(frames.at(-1)).toEqual({ type: "resume_overflow" });
    service.dispose();
    gap.dispose();
  });
});
