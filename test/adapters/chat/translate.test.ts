import { describe, expect, it } from "bun:test";
import { isThreadInChannel, toMainMessage, toWorkerMessage, type IncomingChatMessage } from "../../../src/adapters/chat/translate";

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

  it("担当のチャンネル以外の投稿は扱わない", () => {
    expect(toWorkerMessage(incoming({ channelId: "slack:C-other" }), WORKER_CHANNEL)).toBeUndefined();
  });

  it("bot の投稿と、自分の投稿は扱わない", () => {
    expect(toWorkerMessage(incoming({ authorIsBot: true }), WORKER_CHANNEL)).toBeUndefined();
    expect(toWorkerMessage(incoming({ authorIsBot: "unknown", authorIsMe: true }), WORKER_CHANNEL)).toBeUndefined();
  });
});

const MAIN_CHANNEL = "slack:C-main";

describe("toMainMessage", () => {
  it("チーフの場の投稿を、どのスレッドのどの発言かが分かる形にする", () => {
    expect(toMainMessage(incoming({ channelId: MAIN_CHANNEL, threadId: `${MAIN_CHANNEL}:100.000`, messageId: "200.000" }), MAIN_CHANNEL)).toEqual({
      threadId: `${MAIN_CHANNEL}:100.000`,
      messageId: "200.000",
      authorId: "U-owner",
      text: "調べて",
      startsThread: false,
    });
  });

  it("チーフの場以外の投稿と、bot や自分の投稿は扱わない", () => {
    expect(toMainMessage(incoming(), MAIN_CHANNEL)).toBeUndefined();
    expect(toMainMessage(incoming({ channelId: MAIN_CHANNEL, authorIsMe: true }), MAIN_CHANNEL)).toBeUndefined();
  });
});

describe("isThreadInChannel", () => {
  it("スレッドがそのチャンネルのものかを、ID の前置きで判定する", () => {
    expect(isThreadInChannel(`${MAIN_CHANNEL}:100.000`, MAIN_CHANNEL)).toBe(true);
    expect(isThreadInChannel(`${WORKER_CHANNEL}:100.000`, MAIN_CHANNEL)).toBe(false);
    expect(isThreadInChannel(`${MAIN_CHANNEL}0:100.000`, MAIN_CHANNEL)).toBe(false);
  });
});
