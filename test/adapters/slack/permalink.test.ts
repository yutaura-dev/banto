import { describe, expect, it } from "bun:test";
import { slackMessageUrl } from "../../../src/adapters/slack/permalink";

function fakeSlack(respond: (args: { channel: string; message_ts: string }) => Promise<{ permalink?: string }>) {
  const calls: { channel: string; message_ts: string }[] = [];
  return {
    calls,
    adapter: {
      client: {
        chat: {
          getPermalink: async (args: { channel: string; message_ts: string }) => {
            calls.push(args);
            return respond(args);
          },
        },
      },
      decodeThreadId: (threadId: string) => ({ channel: threadId.split(":")[1] ?? "" }),
    },
  };
}

describe("slackMessageUrl", () => {
  it("スレッドのチャンネルとメッセージの ts から、Slack が返すパーマリンクを返す", async () => {
    const { adapter, calls } = fakeSlack(async () => ({ permalink: "https://example.invalid/archives/C1/p2000?thread_ts=1.0" }));

    const url = await slackMessageUrl(adapter)("slack:C1:1.0", "2.000");

    expect(calls).toEqual([{ channel: "C1", message_ts: "2.000" }]);
    expect(url).toBe("https://example.invalid/archives/C1/p2000?thread_ts=1.0");
  });

  it("パーマリンクを得られなかったときは、失敗を知らせて undefined を返す", async () => {
    const errors: unknown[] = [];
    const { adapter } = fakeSlack(async () => {
      throw new Error("message_not_found");
    });

    const url = await slackMessageUrl(adapter, (error) => void errors.push(error))("slack:C1:1.0", "2.000");

    expect(url).toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});
