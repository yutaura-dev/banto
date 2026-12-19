import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GH_TIMEOUT_MS, type CommandRunner } from "./pull-request";

/**
 * レビュー役 1 回分の置き場所（ADR-0026）。dir の下に、head を切り出した checkout と、banto が取ったものと、レビュー役の plugin を置く。
 * source は checkout を切り出した元（手代の worktree）。git の worktree の登録を片付けるのに使う。
 */
export type ReviewWorkspace = { dir: string; checkout: string; source: string };

const SOURCE_FILE = "source";
const CHECKOUT_DIR = "checkout";
// placeMaterials が読むだけにするディレクトリ。消す前に書けるように戻す
export const MATERIALS_DIR = "materials";

/**
 * root（banto の state の下）に、head の SHA を切り出した使い捨ての checkout を作る。
 * 手代の worktree をレビュー役の cwd にしない理由: 手代の worktree には、コミットしていないファイルや、
 * .worktreeinclude で写したファイルがあり、レビュー役に PR の外のものを読ませうるため。
 * state の下に置く理由: 手代の sandbox から読めない場所で、レビュー役に渡すものを手代に書き換えさせないため
 */
export async function createReviewWorkspace(root: string, source: string, headSha: string, run: CommandRunner): Promise<ReviewWorkspace> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const dir = await mkdtemp(join(root, "review-"));
  // 先に元を書く理由: checkout を作る途中で落ちても、次の起動で git の登録まで片付けられるようにするため
  await writeFile(join(dir, SOURCE_FILE), source, { mode: 0o600 });
  const checkout = join(dir, CHECKOUT_DIR);
  // hooksPath を空にする理由: checkout を作るときの post-checkout の hook を動かさないため
  await run("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--quiet", "--detach", checkout, headSha], { cwd: source, timeout: GH_TIMEOUT_MS });
  return { dir, checkout, source };
}

/** 置き場所を消し、git の worktree の登録も片付ける。失敗しても投げない（次の起動でもう一度片付ける） */
export async function removeReviewWorkspace(dir: string, run: CommandRunner): Promise<void> {
  const source = await readFile(join(dir, SOURCE_FILE), "utf8").catch(() => undefined);
  await chmod(join(dir, MATERIALS_DIR), 0o700).catch(() => {});
  await rm(dir, { recursive: true, force: true });
  if (source === undefined) return;
  // remove ではなく prune にする理由: ディレクトリはもう消したので、残った登録だけを片付ければよいため
  await run("git", ["worktree", "prune"], { cwd: source, timeout: GH_TIMEOUT_MS }).catch((error: unknown) =>
    console.warn("pruning review checkout failed", { source, error }),
  );
}

/** 起動したときに、前の banto が残した置き場所をすべて片付ける。消した数を返す */
export async function cleanupReviewLeftovers(root: string, run: CommandRunner): Promise<number> {
  const entries = await readdir(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) await removeReviewWorkspace(join(root, entry), run);
  return entries.length;
}

/**
 * 主人の Claude Code の installed_plugins.json から、name の plugin の入った場所を引く。見つからなければ undefined。
 * 主人の設定を読ませずに plugin を渡すため、場所だけを banto の側で引く（ADR-0026）
 */
export async function installedPluginPath(installedPluginsFile: string, name: string): Promise<string | undefined> {
  try {
    const { plugins } = JSON.parse(await readFile(installedPluginsFile, "utf8")) as { plugins?: Record<string, unknown> };
    for (const [key, installs] of Object.entries(plugins ?? {})) {
      if (!key.startsWith(`${name}@`) || !Array.isArray(installs)) continue;
      const path = (installs[0] as { installPath?: unknown } | undefined)?.installPath;
      if (typeof path === "string") return path;
    }
    return undefined;
  } catch {
    return undefined;
  }
}
