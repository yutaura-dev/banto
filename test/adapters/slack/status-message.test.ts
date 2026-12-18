import { describe, expect, it } from "bun:test";
import { planStatusSurface, statusBlocks } from "../../../src/adapters/slack/status-message";

describe("statusBlocks", () => {
  it("いまの様子を見出しにし、使った道具をタスクとして並べた plan ブロックにする", () => {
    expect(statusBlocks({ title: "手代に依頼 を実行中", tasks: [{ id: "t-1", title: "手代に依頼", status: "in_progress" }] })).toEqual([
      { type: "plan", title: "番頭: 手代に依頼 を実行中", tasks: [{ task_id: "t-1", title: "手代に依頼", status: "in_progress" }] },
    ]);
  });

  it("まだ道具を使っていないときは、いまの様子を 1 つのタスクとして出す（plan はタスクを 1 つ以上要る）", () => {
    expect(statusBlocks({ title: "考え中…", tasks: [] })).toEqual([
      { type: "plan", title: "番頭: 考え中…", tasks: [{ task_id: "now", title: "考え中…", status: "in_progress" }] },
    ]);
  });
});

function fakeClient() {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  return {
    calls,
    client: {
      chat: {
        postMessage: async (args: Record<string, unknown>) => {
          calls.push({ method: "postMessage", args });
          return { ts: "111.222" };
        },
        update: async (args: Record<string, unknown>) => void calls.push({ method: "update", args }),
        delete: async (args: Record<string, unknown>) => void calls.push({ method: "delete", args }),
      },
    },
  };
}

describe("planStatusSurface", () => {
  it("チャンネルのトップレベルに出し、同じ投稿を書き換え、消す", async () => {
    const { client, calls } = fakeClient();
    const surface = planStatusSurface(client, { channel: "C-main", token: "xoxb-test" });

    const handle = await surface.post({ title: "考え中…", tasks: [] });
    await handle.update({ title: "Read を実行中", tasks: [] });
    await handle.remove();

    expect(calls.map((call) => call.method)).toEqual(["postMessage", "update", "delete"]);
    expect(calls[0]?.args).toMatchObject({ channel: "C-main", token: "xoxb-test", text: "番頭: 考え中…" });
    expect(calls[0]?.args).not.toHaveProperty("thread_ts");
    expect(calls[1]?.args).toMatchObject({ channel: "C-main", ts: "111.222", text: "番頭: Read を実行中" });
    expect(calls[2]?.args).toMatchObject({ channel: "C-main", ts: "111.222" });
  });

  it("投稿の位置が返ってこなければ、失敗として扱う", async () => {
    const client = { chat: { postMessage: async () => ({}), update: async () => {}, delete: async () => {} } };
    const surface = planStatusSurface(client, { channel: "C-main", token: "xoxb-test" });

    await expect(surface.post({ title: "考え中…", tasks: [] })).rejects.toThrow();
  });
});
