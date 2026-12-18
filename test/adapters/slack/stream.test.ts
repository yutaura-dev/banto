import { describe, expect, it } from "bun:test";
import type { StreamChunk } from "chat";
import { nativeStreamReply, type NativeStreamOptions } from "../../../src/adapters/slack/stream";

async function* chunks(): AsyncIterable<StreamChunk> {
  yield { type: "markdown_text", text: "はい" };
}

function recorder(result: unknown) {
  const calls: { threadId: string; options: NativeStreamOptions }[] = [];
  const fallbacks: string[] = [];
  return {
    calls,
    fallbacks,
    adapter: {
      stream: async (threadId: string, _chunks: AsyncIterable<StreamChunk>, options: NativeStreamOptions) => {
        calls.push({ threadId, options });
        return result;
      },
    },
    fallback: async (threadId: string) => void fallbacks.push(threadId),
  };
}

describe("nativeStreamReply", () => {
  it("主人とワークスペースを宛先にして、タスクを流れの中に並べる形で流す", async () => {
    const { adapter, fallback, calls, fallbacks } = recorder({ id: "1.0" });
    const reply = nativeStreamReply(adapter, () => ({ userId: "U-owner", teamId: "T-1" }), fallback);

    await reply("slack:C:1", chunks());

    expect(calls).toEqual([{ threadId: "slack:C:1", options: { recipientUserId: "U-owner", recipientTeamId: "T-1", taskDisplayMode: "timeline" } }]);
    expect(fallbacks).toEqual([]);
  });

  it("ワークスペースが分からないときは、ネイティブの流し方を使わずに投稿で流す", async () => {
    const { adapter, fallback, calls, fallbacks } = recorder({ id: "1.0" });
    const reply = nativeStreamReply(adapter, () => ({ userId: "U-owner", teamId: undefined }), fallback);

    await reply("slack:C:1", chunks());

    expect(calls).toEqual([]);
    expect(fallbacks).toEqual(["slack:C:1"]);
  });

  it("ネイティブの流し方が使えないと返されたら、投稿で流す", async () => {
    const { adapter, fallback, fallbacks } = recorder(null);
    const reply = nativeStreamReply(adapter, () => ({ userId: "U-owner", teamId: "T-1" }), fallback);

    await reply("slack:C:1", chunks());

    expect(fallbacks).toEqual(["slack:C:1"]);
  });
});
