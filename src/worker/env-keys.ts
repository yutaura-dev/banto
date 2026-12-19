import { readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolResult } from "../main/tools";
import { SECRET_ENV_FILE_PATTERN } from "./file-access";

export type EnvKey = { key: string; empty: boolean };

const ASSIGNMENT = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/;
const QUOTES = new Set(['"', "'", "`"]);

/**
 * .env の形の文から、key と値が空かどうかだけを取り出す。
 * dotenv のライブラリを使わない理由: 値そのものを手元の変数に持たずに済ませたく、要るのは key と空かどうかだけで、
 * 依存を増やすほどの解釈（変数の展開など）は要らないため
 */
export function parseEnvKeys(text: string): EnvKey[] {
  const found = new Map<string, boolean>();
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const matched = ASSIGNMENT.exec((lines[index] ?? "").trim());
    if (matched === null) continue;
    const [, key = "", rest = ""] = matched;
    let value = rest.trimStart();
    const quote = value[0];
    if (quote !== undefined && QUOTES.has(quote)) {
      // 引用符が閉じるまで次の行を足す理由: 鍵の PEM のように改行を含む値の続きの行を、別の key と取り違えないため
      let body = value.slice(1);
      while (!body.includes(quote) && index + 1 < lines.length) body += `\n${lines[++index]}`;
      const closing = body.indexOf(quote);
      found.set(key, (closing === -1 ? body : body.slice(0, closing)) === "");
      continue;
    }
    value = value.replace(/(^|\s)#.*$/, "").trim();
    found.set(key, value === "");
  }
  return [...found].map(([key, empty]) => ({ key, empty }));
}

export type EnvKeysOptions = {
  /** 相対パスを解く起点。手代の作業ディレクトリ */
  cwd: string;
  /** 読んでよい場所。手代の worktree と、その元の checkout */
  roots: readonly string[];
};

/** 手代が .env*.local の値を見ずに、どの key が入っているかを確かめるための道具（ADR-0019）。 */
export function createEnvKeysHandler({ cwd, roots }: EnvKeysOptions) {
  return async ({ path }: { path: string }): Promise<ToolResult> => {
    const requested = isAbsolute(path) ? resolve(path) : resolve(cwd, path);
    if (!SECRET_ENV_FILE_PATTERN.test(basename(requested))) return failure(`${path} は .env*.local のファイルではありません`);
    const real = await realpath(requested).catch(() => undefined);
    if (real === undefined) return failure(`${path} が見つかりません`);
    // リンクの行き先でも確かめる理由: worktree の中に .env.local という名前のリンクを置けば、外のファイルの key を読めてしまうため
    if (!SECRET_ENV_FILE_PATTERN.test(basename(real))) return failure(`${path} の行き先は .env*.local のファイルではありません`);
    const realRoots = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
    if (!realRoots.some((root) => root !== undefined && isInside(root, real))) return failure(`${path} は worktree と元の checkout の外にあります`);
    try {
      return { content: [{ type: "text", text: JSON.stringify({ keys: parseEnvKeys(await readFile(real, "utf8")) }) }] };
    } catch (error) {
      return failure(`${path} を読めませんでした: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
