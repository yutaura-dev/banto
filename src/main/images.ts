import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";

/** 番頭の作業ディレクトリの下の、画像の置き場の名前。番頭が書いてよいのはここだけ（ADR-0023） */
export const MAIN_IMAGES_DIR_NAME = "images";

export function mainImagesDir(mainCwd: string): string {
  return join(resolve(mainCwd), MAIN_IMAGES_DIR_NAME);
}

/** 番頭が Slack に上げてよい画像の大きさの上限。グラフや図には十分で、誤って大きなものを上げない大きさ */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type ImageType = "png" | "jpeg" | "gif" | "webp";

export type ImageFile = { kind: "image"; filename: string; type: ImageType; bytes: Uint8Array };
export type ImageRefusal = { kind: "refused"; reason: string };

const EXTENSIONS: Record<string, ImageType> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".gif": "gif", ".webp": "webp" };

/**
 * 番頭の画像の置き場の中の画像を、Slack に上げるために読む。
 * 置き場の外・symlink・画像でない中身を断る理由: 番頭は外から届く文（手代の報告など）も読むので、
 * 誘導されて .env*.local や秘密のファイルを「画像」として上げる経路にしないため（ADR-0023）
 */
export async function readImageForUpload(imagesDir: string, path: string): Promise<ImageFile | ImageRefusal> {
  const rel = relative(resolve(imagesDir), resolve(imagesDir, path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return refused(`画像の置き場（${imagesDir}）の外のファイルは上げられません: ${path}`);
  const extension = extname(rel).toLowerCase();
  // SVG を断る理由: Slack は SVG をプレビューせずファイルとして出すので、主人がスマホで見られないため
  if (extension === ".svg") return refused("SVG は Slack で画像として表示されません。PNG に書き出して（rsvg-convert やヘッドレスのブラウザなど）から上げてください");
  const expected = EXTENSIONS[extension];
  if (expected === undefined) return refused(`画像（png / jpg / gif / webp）の拡張子ではありません: ${path}`);

  let candidate: string;
  let real: string;
  try {
    candidate = join(await realpath(imagesDir), rel);
    real = await realpath(candidate);
  } catch {
    return refused(`ファイルがありません: ${path}`);
  }
  // 行き先が置き場の中でも symlink を断る理由: 確かめたあとに行き先を差し替えられると、外のファイルを読むことになるため
  if (real !== candidate) return refused(`symlink を通るパスは上げられません: ${path}`);

  const bytes = await readRegularFile(real);
  if (bytes.kind === "refused") return refused(`${bytes.reason}: ${path}`);
  const type = detectImageType(bytes.bytes);
  if (type === undefined) return refused(`中身が画像（png / jpg / gif / webp）ではありません: ${path}`);
  if (type !== expected) return refused(`拡張子（${extension}）と中身の種類（${type}）が合いません: ${path}`);
  return { kind: "image", filename: rel.split("/").at(-1) ?? rel, type, bytes: bytes.bytes };
}

async function readRegularFile(path: string): Promise<{ kind: "read"; bytes: Uint8Array } | ImageRefusal> {
  let handle;
  try {
    // O_NOFOLLOW で開く理由: realpath で確かめたあとに、最後の名前を symlink に差し替えられても外を読まないため
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return refused("ファイルを開けません");
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return refused("ふつうのファイルではありません");
    if (stats.size > MAX_IMAGE_BYTES) return refused(`大きすぎます（${stats.size} バイト。上限は ${MAX_IMAGE_BYTES} バイト）`);
    return { kind: "read", bytes: new Uint8Array(await handle.readFile()) };
  } finally {
    await handle.close();
  }
}

function detectImageType(bytes: Uint8Array): ImageType | undefined {
  const startsWith = (prefix: number[], offset = 0) => prefix.every((byte, i) => bytes[offset + i] === byte);
  const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith([0xff, 0xd8, 0xff])) return "jpeg";
  if (startsWith(ascii("GIF87a")) || startsWith(ascii("GIF89a"))) return "gif";
  if (startsWith(ascii("RIFF")) && startsWith(ascii("WEBP"), 8)) return "webp";
  return undefined;
}

function refused(reason: string): ImageRefusal {
  return { kind: "refused", reason };
}

export type ImageSweepOptions = { now: number; maxAgeMs: number };

/**
 * 画像の置き場で、最後に書き換えてから maxAgeMs を過ぎたファイルを消す。ディレクトリは残す。
 * symlink はたどらず、古ければ symlink そのものを消す。置き場の外のファイルを消さないため。
 * 置き場そのものやその下のディレクトリが symlink なら、中へ入らない
 */
export async function sweepOldImages(dir: string, { now, maxAgeMs }: ImageSweepOptions): Promise<string[]> {
  const removed: string[] = [];
  const visit = async (current: string): Promise<void> => {
    // readdir の前に lstat で確かめる理由: readdir は symlink のディレクトリをたどるので、
    // 置き場そのものを外のディレクトリへの symlink に差し替えられると、外のファイルを消してしまうため
    if (!(await isRealDirectory(current))) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
        continue;
      }
      try {
        if (now - (await lstat(path)).mtimeMs <= maxAgeMs) continue;
        await rm(path, { force: true });
        removed.push(path);
      } catch {
        // 走査の途中で消えたファイルは飛ばす
      }
    }
  };
  await visit(dir);
  return removed;
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}
