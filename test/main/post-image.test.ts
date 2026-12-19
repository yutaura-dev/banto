import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostImageHandler, MissingUploadPermission, type ImageUpload } from "../../src/main/post-image";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let imagesDir: string;

beforeEach(async () => {
  imagesDir = await mkdtemp(join(tmpdir(), "banto-post-image-"));
  await writeFile(join(imagesDir, "chart.png"), PNG);
});

afterEach(async () => {
  await rm(imagesDir, { recursive: true, force: true });
});

function setup(upload: (image: ImageUpload) => Promise<void> = async () => {}) {
  const uploads: ImageUpload[] = [];
  const handler = createPostImageHandler({
    imagesDir,
    upload: async (image) => {
      uploads.push(image);
      await upload(image);
    },
    isMainThread: (threadId) => threadId.startsWith("main:"),
  });
  return { handler, uploads };
}

describe("createPostImageHandler", () => {
  it("thread_id が無ければ、#main のトップレベルに文と alt を添えて上げる", async () => {
    const { handler, uploads } = setup();

    const result = await handler({ path: "chart.png", text: "今週の件数です", alt_text: "曜日ごとの件数の棒グラフ" });

    expect(result.isError).toBeUndefined();
    expect(uploads).toEqual([{ text: "今週の件数です", altText: "曜日ごとの件数の棒グラフ", filename: "chart.png", bytes: PNG }]);
  });

  it("thread_id があれば、そのスレッドに上げる", async () => {
    const { handler, uploads } = setup();

    await handler({ path: "chart.png", text: "図です", thread_id: "main:1" });

    expect(uploads[0]).toMatchObject({ threadId: "main:1", text: "図です" });
  });

  it("チーフの場でないスレッドには上げない", async () => {
    const { handler, uploads } = setup();

    const result = await handler({ path: "chart.png", text: "x", thread_id: "worker:1" });

    expect(uploads).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("置き場の外のファイルは上げず、理由をチーフに返す", async () => {
    const { handler, uploads } = setup();

    const result = await handler({ path: "../.env.local", text: "x" });

    expect(uploads).toEqual([]);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("外");
  });

  it("files:write が無くて断られたら、主人に app へ足してもらうよう分かる文で返す", async () => {
    const { handler } = setup(async () => {
      throw new MissingUploadPermission("files:write");
    });

    const result = await handler({ path: "chart.png", text: "x" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("files:write");
    expect(result.content[0]?.text).toContain("入れ直");
  });

  it("ほかの理由で上げられなければ、その理由をチーフに返す", async () => {
    const { handler } = setup(async () => {
      throw new Error("ratelimited");
    });

    const result = await handler({ path: "chart.png", text: "x" });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("ratelimited");
  });
});
