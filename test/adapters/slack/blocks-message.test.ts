import { describe, expect, it } from "bun:test";
import { postBlocks, slackBlocksSchema } from "../../../src/adapters/slack/blocks-message";
import { LayoutRejectedError } from "../../../src/main/tools";

describe("slackBlocksSchema", () => {
  it("type のあるブロックの配列を受け付け、ブロックの中身はそのまま残す", () => {
    const blocks = [{ type: "divider" }, { type: "section", fields: [{ type: "mrkdwn", text: "a" }] }];

    expect(slackBlocksSchema.parse(blocks)).toEqual(blocks);
  });

  it("type の無いブロックは受け付けない", () => {
    expect(slackBlocksSchema.safeParse([{ text: "x" }]).success).toBe(false);
  });

  it("空の配列は受け付けない", () => {
    expect(slackBlocksSchema.safeParse([]).success).toBe(false);
  });

  it("ブロックは 50 個までにする（Slack のメッセージの上限）", () => {
    const divider = { type: "divider" };

    expect(slackBlocksSchema.safeParse(Array.from({ length: 50 }, () => divider)).success).toBe(true);
    expect(slackBlocksSchema.safeParse(Array.from({ length: 51 }, () => divider)).success).toBe(false);
  });
});

function slackError(code: string, messages?: string[]) {
  return Object.assign(new Error(`An API error occurred: ${code}`), {
    data: { ok: false, error: code, ...(messages === undefined ? {} : { response_metadata: { messages } }) },
  });
}

function fakeClient(fail?: Error) {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    client: {
      chat: {
        postMessage: async (args: Record<string, unknown>) => {
          calls.push(args);
          if (fail !== undefined) throw fail;
          return { ok: true, ts: "1.2" };
        },
      },
    },
  };
}

const BLOCKS = [{ type: "divider" }];

describe("postBlocks", () => {
  it("チャンネルのトップレベルに、text を通知とフォールバックの文にして blocks を送る", async () => {
    const { client, calls } = fakeClient();

    await postBlocks(client, "xoxb-test", { channel: "C-main" }, "要約", BLOCKS);

    expect(calls).toEqual([{ channel: "C-main", token: "xoxb-test", text: "要約", blocks: BLOCKS }]);
  });

  it("スレッドを指定したら、そのスレッドに返信する", async () => {
    const { client, calls } = fakeClient();

    await postBlocks(client, "xoxb-test", { channel: "C-main", threadTs: "9.9" }, "要約", BLOCKS);

    expect(calls[0]).toMatchObject({ channel: "C-main", thread_ts: "9.9" });
  });

  it("Slack が blocks を断ったら、理由つきの LayoutRejectedError にする", async () => {
    const { client } = fakeClient(slackError("invalid_blocks", ["[ERROR] unsupported type: tabel [json-pointer:/blocks/0/type]"]));

    const sent = postBlocks(client, "xoxb-test", { channel: "C-main" }, "要約", BLOCKS);

    await expect(sent).rejects.toBeInstanceOf(LayoutRejectedError);
    await expect(sent).rejects.toThrow("invalid_blocks: [ERROR] unsupported type: tabel [json-pointer:/blocks/0/type]");
  });

  it("blocks が長すぎると断られたときも、LayoutRejectedError にする", async () => {
    const { client } = fakeClient(slackError("msg_blocks_too_long"));

    await expect(postBlocks(client, "xoxb-test", { channel: "C-main" }, "要約", BLOCKS)).rejects.toBeInstanceOf(LayoutRejectedError);
  });

  it("blocks と関係のない失敗は、そのまま投げる", async () => {
    const failure = slackError("ratelimited");
    const { client } = fakeClient(failure);

    await expect(postBlocks(client, "xoxb-test", { channel: "C-main" }, "要約", BLOCKS)).rejects.toBe(failure);
  });
});
