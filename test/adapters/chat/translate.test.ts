import { describe, expect, it } from "bun:test";
import { toWorkerMessage, type IncomingChatMessage } from "../../../src/adapters/chat/translate";

const WORKER_CHANNEL = "slack:C-worker";

function incoming(overrides: Partial<IncomingChatMessage> = {}): IncomingChatMessage {
  return {
    channelId: WORKER_CHANNEL,
    threadId: `${WORKER_CHANNEL}:100.000`,
    messageId: "100.000",
    authorId: "U-owner",
    authorIsBot: false,
    authorIsMe: false,
    text: "調べて",
    ...overrides,
  };
}

describe("toWorkerMessage", () => {
  it("スレッドの最初の投稿は、スレッドを始める投稿になる", () => {
    expect(toWorkerMessage(incoming(), WORKER_CHANNEL)).toEqual({
      threadId: `${WORKER_CHANNEL}:100.000`,
      authorId: "U-owner",
      text: "調べて",
      startsThread: true,
    });
  });

  it("スレッドへの返信は、そのスレッドの続きになる", () => {
    expect(toWorkerMessage(incoming({ messageId: "200.000" }), WORKER_CHANNEL)?.startsThread).toBe(false);
  });

  it("手代のチャンネル以外の投稿は扱わない", () => {
    expect(toWorkerMessage(incoming({ channelId: "slack:C-other" }), WORKER_CHANNEL)).toBeUndefined();
  });

  it("bot の投稿と、自分の投稿は扱わない", () => {
    expect(toWorkerMessage(incoming({ authorIsBot: true }), WORKER_CHANNEL)).toBeUndefined();
    expect(toWorkerMessage(incoming({ authorIsBot: "unknown", authorIsMe: true }), WORKER_CHANNEL)).toBeUndefined();
  });
});
