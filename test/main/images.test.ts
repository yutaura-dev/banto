import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { lutimes, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mainImagesDir, MAX_IMAGE_BYTES, readImageForUpload, sweepOldImages } from "../../src/main/images";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const GIF = new TextEncoder().encode("GIF89a......");
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

let root: string;
let imagesDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "banto-images-"));
  imagesDir = join(root, "main", "images");
  await mkdir(imagesDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("readImageForUpload", () => {
  it.each([
    ["chart.png", PNG, "png"],
    ["photo.jpg", JPEG, "jpeg"],
    ["photo.jpeg", JPEG, "jpeg"],
    ["anim.gif", GIF, "gif"],
    ["pic.webp", WEBP, "webp"],
  ] as const)("置き場の %s は、中身と拡張子が合っていれば読んで返す", async (name, bytes, type) => {
    await writeFile(join(imagesDir, name), bytes);

    const result = await readImageForUpload(imagesDir, name);

    expect(result).toEqual({ kind: "image", filename: name, type, bytes });
  });

  it("置き場の中の絶対パスも受け付ける", async () => {
    await mkdir(join(imagesDir, "sub"));
    await writeFile(join(imagesDir, "sub", "a.png"), PNG);

    const result = await readImageForUpload(imagesDir, join(imagesDir, "sub", "a.png"));

    expect(result.kind).toBe("image");
  });

  it("置き場の外を指すパスは断る", async () => {
    await writeFile(join(root, "main", "outside.png"), PNG);

    expect((await readImageForUpload(imagesDir, "../outside.png")).kind).toBe("refused");
    expect((await readImageForUpload(imagesDir, join(root, "main", "outside.png"))).kind).toBe("refused");
  });

  it("置き場の中の symlink は、行き先が置き場の中でも断る", async () => {
    await writeFile(join(imagesDir, "real.png"), PNG);
    await symlink(join(imagesDir, "real.png"), join(imagesDir, "link.png"));

    const result = await readImageForUpload(imagesDir, "link.png");

    expect(result).toMatchObject({ kind: "refused", reason: expect.stringContaining("symlink") });
  });

  it("途中のディレクトリが symlink で外を指していれば断る", async () => {
    await mkdir(join(root, "secret"));
    await writeFile(join(root, "secret", "a.png"), PNG);
    await symlink(join(root, "secret"), join(imagesDir, "door"));

    expect((await readImageForUpload(imagesDir, "door/a.png")).kind).toBe("refused");
  });

  it("画像でない中身は、拡張子が画像でも断る", async () => {
    await writeFile(join(imagesDir, "env.png"), "SLACK_BOT_TOKEN=xoxb-...");

    expect((await readImageForUpload(imagesDir, "env.png")).kind).toBe("refused");
  });

  it("中身と拡張子の種類が食い違えば断る", async () => {
    await writeFile(join(imagesDir, "a.gif"), PNG);

    expect((await readImageForUpload(imagesDir, "a.gif")).kind).toBe("refused");
  });

  it("画像の拡張子でないファイルは断る", async () => {
    await writeFile(join(imagesDir, ".env.local"), PNG);

    expect((await readImageForUpload(imagesDir, ".env.local")).kind).toBe("refused");
  });

  it("SVG は Slack で画像として見えないので、PNG にするよう促して断る", async () => {
    await writeFile(join(imagesDir, "diagram.svg"), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');

    const result = await readImageForUpload(imagesDir, "diagram.svg");

    expect(result).toMatchObject({ kind: "refused", reason: expect.stringContaining("PNG") });
  });

  it("上限より大きいファイルは断る", async () => {
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(PNG);
    await writeFile(join(imagesDir, "big.png"), big);

    expect((await readImageForUpload(imagesDir, "big.png")).kind).toBe("refused");
  });

  it("無いファイルとディレクトリは断る", async () => {
    await mkdir(join(imagesDir, "dir.png"));

    expect((await readImageForUpload(imagesDir, "missing.png")).kind).toBe("refused");
    expect((await readImageForUpload(imagesDir, "dir.png")).kind).toBe("refused");
  });
});

describe("sweepOldImages", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.parse("2026-12-19T00:00:00Z");

  async function fileAged(path: string, ageDays: number): Promise<void> {
    await writeFile(path, PNG);
    const time = new Date(NOW - ageDays * DAY);
    await utimes(path, time, time);
  }

  it("決めた日数より古いファイルだけを、下のディレクトリまで消す", async () => {
    await mkdir(join(imagesDir, "sub"));
    await fileAged(join(imagesDir, "old.png"), 8);
    await fileAged(join(imagesDir, "new.png"), 1);
    await fileAged(join(imagesDir, "sub", "old.html"), 10);

    const removed = await sweepOldImages(imagesDir, { now: NOW, maxAgeMs: 7 * DAY });

    expect(removed.sort()).toEqual([join(imagesDir, "old.png"), join(imagesDir, "sub", "old.html")]);
    expect(await readdir(imagesDir)).toEqual(expect.arrayContaining(["new.png", "sub"]));
    expect(await readdir(join(imagesDir, "sub"))).toEqual([]);
  });

  it("symlink の行き先はたどらず、置き場の外のファイルを消さない", async () => {
    await mkdir(join(root, "outside"));
    await fileAged(join(root, "outside", "keep.png"), 30);
    await symlink(join(root, "outside"), join(imagesDir, "door"));

    await sweepOldImages(imagesDir, { now: NOW, maxAgeMs: 7 * DAY });

    expect(await readdir(join(root, "outside"))).toEqual(["keep.png"]);
  });

  it("置き場の中の古いファイルの symlink は、symlink だけを消して行き先を残す", async () => {
    await fileAged(join(root, "keep.png"), 30);
    await symlink(join(root, "keep.png"), join(imagesDir, "link.png"));
    const time = new Date(NOW - 30 * DAY);
    await lutimes(join(imagesDir, "link.png"), time, time);

    const removed = await sweepOldImages(imagesDir, { now: NOW, maxAgeMs: 7 * DAY });

    expect(removed).toEqual([join(imagesDir, "link.png")]);
    expect(await readdir(root)).toEqual(expect.arrayContaining(["keep.png"]));
  });

  it("置き場そのものが symlink なら、行き先のファイルを消さない", async () => {
    await mkdir(join(root, "outside"));
    await fileAged(join(root, "outside", "keep.png"), 30);
    const linkedDir = join(root, "linked-images");
    await symlink(join(root, "outside"), linkedDir);

    const removed = await sweepOldImages(linkedDir, { now: NOW, maxAgeMs: 7 * DAY });

    expect(removed).toEqual([]);
    expect(await readdir(join(root, "outside"))).toEqual(["keep.png"]);
  });

  it("置き場が無ければ何もしない", async () => {
    expect(await sweepOldImages(join(root, "none"), { now: NOW, maxAgeMs: DAY })).toEqual([]);
  });
});

describe("mainImagesDir", () => {
  it("チーフの作業ディレクトリの下の images を画像の置き場にする", () => {
    expect(mainImagesDir("/state/main")).toBe("/state/main/images");
  });
});
