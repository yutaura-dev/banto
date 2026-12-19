import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bareRepo, checkoutRepo, type Git, type GitRepo } from "../git";
import { GH_TIMEOUT_MS } from "./pull-request";

/**
 * レビュー役 1 回分の置き場所（ADR-0026）。dir の下に、head を切り出した checkout と、banto が取ったものと、レビュー役の plugin を置く。
 * source は checkout を切り出した元（banto 専用の bare clone、review-mirror.ts）。git の worktree の登録を片付けるのに使う。
 */
export type ReviewWorkspace = { dir: string; checkout: string; source: string };

const SOURCE_FILE = "source";
const CHECKOUT_DIR = "checkout";
// placeMaterials が読むだけにするディレクトリ。消す前に書けるように戻す
export const MATERIALS_DIR = "materials";

/**
 * root（banto の state の下）に、head の SHA を切り出した使い捨ての checkout を作る。source は banto 専用の bare clone（review-mirror.ts）。
 * 手代の worktree をレビュー役の cwd にしない理由: 手代の worktree には、コミットしていないファイルや、
 * .worktreeinclude で写したファイルがあり、レビュー役に PR の外のものを読ませうるため。
 * 手代の worktree からも、主人の作業場所の checkout からも切り出さない理由: どちらも手代の sandbox から .git に書けるので、
 * git に別の設定を読ませたり、GitHub の PR と違う中身を返させたりしうるため。
 * state の下に置く理由: 手代の sandbox から読めない場所で、レビュー役に渡すものを手代に書き換えさせないため。
 * 手代が .git に仕込んだ hook・fsmonitor・filter を動かさないのは、固めた git（src/git.ts）に任せる
 */
export async function createReviewWorkspace(root: string, source: string, headSha: string, git: Git): Promise<ReviewWorkspace> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const dir = await mkdtemp(join(root, "review-"));
  // 先に元を書く理由: checkout を作る途中で落ちても、次の起動で git の登録まで片付けられるようにするため
  await writeFile(join(dir, SOURCE_FILE), source, { mode: 0o600 });
  const checkout = join(dir, CHECKOUT_DIR);
  try {
    await git(["worktree", "add", "--quiet", "--detach", checkout, headSha], { cwd: source, repo: bareRepo(source), timeout: GH_TIMEOUT_MS });
  } catch (error) {
    await discardCheckout(source, checkout, git);
    await removeReviewWorkspace(dir, git);
    throw error;
  }
  return { dir, checkout, source };
}

const NOT_A_WORKTREE = /is not a working tree/;

/**
 * 作りかけの checkout の登録を外す。ロックが残っていると prune では外れないので、外してから --force で消す。
 * 失敗しても投げない理由: 片付けの失敗で、作れなかった元の理由を隠さないため。次の起動でもう一度片付ける
 */
async function discardCheckout(source: string, checkout: string, git: Git): Promise<void> {
  const options = { cwd: source, repo: bareRepo(source), timeout: GH_TIMEOUT_MS };
  await git(["worktree", "unlock", checkout], options).catch(() => {});
  await git(["worktree", "remove", "--force", "--force", checkout], options).catch((error: unknown) => {
    // checkout を作る前に失敗したときは、消すものが無いだけなので黙る
    if (NOT_A_WORKTREE.test(String((error as { stderr?: unknown }).stderr ?? ""))) return;
    console.warn("removing half-made review checkout failed", { checkout, error });
  });
}

/** 置き場所を消し、git の worktree の登録も片付ける。失敗しても投げない（次の起動でもう一度片付ける） */
export async function removeReviewWorkspace(dir: string, git: Git): Promise<void> {
  try {
    const source = await readFile(join(dir, SOURCE_FILE), "utf8").catch(() => undefined);
    await chmod(join(dir, MATERIALS_DIR), 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    if (source === undefined) return;
    // remove ではなく prune にする理由: ディレクトリはもう消したので、残った登録だけを片付ければよいため
    await git(["worktree", "prune"], { cwd: source, repo: await leftoverSourceRepo(source), timeout: GH_TIMEOUT_MS });
  } catch (error) {
    console.warn("removing review workspace failed", { dir, error });
  }
}

/** 前の版の banto は、主人の作業場所の checkout から切り出していた。その置き場所が残っていても、元の登録を片付けられるようにする */
async function leftoverSourceRepo(source: string): Promise<GitRepo> {
  const isCheckout = await stat(join(source, ".git")).then((s) => s.isDirectory(), () => false);
  return isCheckout ? checkoutRepo(source) : bareRepo(source);
}

/**
 * 起動したときにある置き場所。前の banto が残したものなので、cleanupReviewLeftovers で片付ける。
 * 一覧を取るのと消すのを分ける理由: 消すのは git を呼んで時間がかかりうるので、起動を待たせずにあとで回し、
 * そのあいだに再開したレビューが作った置き場所は消さないため
 */
export async function listReviewLeftovers(root: string): Promise<string[]> {
  const entries = await readdir(root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  });
  return entries.map((entry) => join(root, entry));
}

/** listReviewLeftovers で取った置き場所を片付ける。片付けようとした数を返す */
export async function cleanupReviewLeftovers(leftovers: readonly string[], git: Git): Promise<number> {
  // 1 件ずつ待つ理由: 同じ checkout の git の登録を、並べて書き換えて競わせないため。失敗は removeReviewWorkspace の中で 1 件ごとに受け止める
  for (const dir of leftovers) await removeReviewWorkspace(dir, git);
  return leftovers.length;
}

/**
 * 主人の Claude Code の installed_plugins.json から、name の plugin の入った場所を引く。見つからなければ undefined。
 * 主人の設定を読ませずに plugin を渡すため、場所だけを banto の側で引く（ADR-0026）
 */
export async function installedPluginPath(installedPluginsFile: string, name: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(installedPluginsFile, "utf8");
  } catch (error) {
    // 無いのは plugin を入れていないだけなので黙る。読めないのは主人が直すべきことなので、理由ごと出す
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("reading installed plugins failed", { file: installedPluginsFile, error });
    return undefined;
  }
  try {
    const { plugins } = JSON.parse(text) as { plugins?: Record<string, unknown> };
    for (const [key, installs] of Object.entries(plugins ?? {})) {
      if (!key.startsWith(`${name}@`) || !Array.isArray(installs)) continue;
      const path = (installs[0] as { installPath?: unknown } | undefined)?.installPath;
      if (typeof path === "string") return path;
    }
    return undefined;
  } catch (error) {
    console.warn("parsing installed plugins failed", { file: installedPluginsFile, error });
    return undefined;
  }
}
