import { describe, expect, it } from "bun:test";
import { acceptsMessage } from "../../src/worker/accept";
import type { WorkerMessage } from "../../src/worker/message";

const OWNER = "owner-1";

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: OWNER, text: "調べて", startsThread: true, ...overrides };
}

describe("acceptsMessage", () => {
  it("主人の投稿は受け付ける", () => {
    expect(acceptsMessage(message(), new Set([OWNER]))).toBe(true);
  });

  it("主人以外の投稿は受け付けない", () => {
    expect(acceptsMessage(message({ authorId: "someone-else" }), new Set([OWNER]))).toBe(false);
  });

  it("信頼する送り手が誰もいなければ何も受け付けない", () => {
    expect(acceptsMessage(message(), new Set())).toBe(false);
  });

  it("本文が空白だけの投稿は受け付けない", () => {
    expect(acceptsMessage(message({ text: "  \n " }), new Set([OWNER]))).toBe(false);
  });
});
