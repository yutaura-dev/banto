import { describe, expect, it } from "bun:test";
import { slackImageUploader, type SlackFilesApi } from "../../../src/adapters/slack/file-upload";
import { MissingUploadPermission } from "../../../src/main/post-image";

const BYTES = Uint8Array.from([1, 2, 3]);

function setup(overrides: Partial<SlackFilesApi["files"]> = {}) {
  const calls: { method: string; args: unknown }[] = [];
  const client: SlackFilesApi = {
    files: {
      getUploadURLExternal: async (args) => {
        calls.push({ method: "getUploadURLExternal", args });
        return { upload_url: "https://files.example/upload", file_id: "F1" };
      },
      completeUploadExternal: async (args) => {
        calls.push({ method: "completeUploadExternal", args });
        return {};
      },
      ...overrides,
    },
  };
  const sent: { url: string; body: unknown }[] = [];
  const upload = slackImageUploader({
    client,
    token: "xoxb-test",
    mainChannel: "CMAIN",
    target: (threadId) => {
      const [, channel = "", threadTs = ""] = threadId.split(":");
      return { channel, threadTs };
    },
    fetch: async (url, init) => {
      sent.push({ url: String(url), body: init?.body });
      return new Response("OK", { status: 200 });
    },
  });
  return { upload, calls, sent };
}

describe("slackImageUploader", () => {
  it("アップロード先を受け取り、中身を送ってから、#main のトップレベルに文を添えて共有する", async () => {
    const { upload, calls, sent } = setup();

    await upload({ text: "グラフです", altText: "棒グラフ", filename: "chart.png", bytes: BYTES });

    expect(calls).toEqual([
      { method: "getUploadURLExternal", args: { token: "xoxb-test", filename: "chart.png", length: 3, alt_text: "棒グラフ" } },
      {
        method: "completeUploadExternal",
        args: { token: "xoxb-test", files: [{ id: "F1", title: "chart.png" }], channel_id: "CMAIN", initial_comment: "グラフです" },
      },
    ]);
    expect(sent).toEqual([{ url: "https://files.example/upload", body: BYTES }]);
  });

  it("スレッドを指定したら、そのチャンネルのスレッドに共有する", async () => {
    const { upload, calls } = setup();

    await upload({ threadId: "slack:CMAIN:1700000000.000100", text: "x", filename: "a.png", bytes: BYTES });

    expect(calls[1]?.args).toMatchObject({ channel_id: "CMAIN", thread_ts: "1700000000.000100" });
  });

  it("alt が無ければ alt_text を送らない", async () => {
    const { upload, calls } = setup();

    await upload({ text: "x", filename: "a.png", bytes: BYTES });

    expect(calls[0]?.args).not.toHaveProperty("alt_text");
  });

  it("missing_scope で断られたら、files:write が足りないことを示すエラーにする", async () => {
    const { upload } = setup({
      getUploadURLExternal: async () => {
        throw Object.assign(new Error("An API error occurred: missing_scope"), { data: { ok: false, error: "missing_scope", needed: "files:write" } });
      },
    });

    await expect(upload({ text: "x", filename: "a.png", bytes: BYTES })).rejects.toBeInstanceOf(MissingUploadPermission);
  });

  it("中身の送り先が断ったら、共有せずにエラーにする", async () => {
    const calls: string[] = [];
    const upload = slackImageUploader({
      client: {
        files: {
          getUploadURLExternal: async () => ({ upload_url: "https://files.example/upload", file_id: "F1" }),
          completeUploadExternal: async () => void calls.push("complete"),
        },
      },
      token: "t",
      mainChannel: "C",
      target: () => ({ channel: "C", threadTs: "" }),
      fetch: async () => new Response("bad", { status: 500 }),
    });

    await expect(upload({ text: "x", filename: "a.png", bytes: BYTES })).rejects.toThrow("500");
    expect(calls).toEqual([]);
  });
});
