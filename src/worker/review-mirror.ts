import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bareRepo, LOCAL_GIT_TIMEOUT_MS, type Git } from "../git";
import { assertPullRequestNumber, GH_TIMEOUT_MS } from "./pull-request";
import type { PullRequestRef } from "./review";

const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;

/**
 * まだ何も取れていない mirror の fetch の期限。
 * 2 回目からの期限（GH_TIMEOUT_MS）にしない理由: 大きなリポジトリの最初の取得は数分では終わらず、
 * 切れるたびに残骸を消して最初からやり直すので、いつまでも作り終わらないため
 */
export const MIRROR_FIRST_FETCH_TIMEOUT_MS = 30 * 60 * 1000;

export function githubOriginUrl(owner: string, name: string): string {
  return `https://github.com/${owner}/${name}.git`;
}

/** originUrl はテストで GitHub の代わりを名指すための口。signal は banto を止めるときの合図 */
export type ReviewMirrorOptions = { originUrl?: (owner: string, name: string) => string; signal?: AbortSignal };

// 同じ bare clone に、作る・取る・材料を取るを並べて走らせないための鎖。
// 並べない理由: 次の sync が消す fetch の残骸を、走っている別の fetch のものと見分けられないため
const chains = new Map<string, Promise<unknown>>();

/**
 * mirror に触る task を、同じ mirror の sync や他の task と並べずに走らせる。
 * signal が来たら、前の task を待たずに抜ける。抜けても鎖の順番は崩さない（task は前が終わってから、中断されていなければ動く）
 */
export function onReviewMirror<T>(mirror: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = chains.get(mirror) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(() => {
      signal?.throwIfAborted();
      return task();
    });
  chains.set(mirror, current);
  const forget = () => {
    if (chains.get(mirror) === current) chains.delete(mirror);
  };
  current.then(forget, forget);
  return signal === undefined ? current : raceAbort(current, signal);
}

/**
 * レビューの材料と使い捨ての checkout の元にする、banto 専用の bare clone を用意し、PR の head を取る（ADR-0026）。
 * 主人の作業場所の checkout を元にしない理由: 手代の sandbox はその .git の objects に書けるので、
 * レビュー役に GitHub の PR と違う中身を読ませうるため。root は banto の state の下で、手代の sandbox から読み書きできない。
 * origin の URL を主人の checkout の remote から読まない理由: 確かめた PR の URL の owner と name から組み立てれば、
 * 手代が触れうる場所の値に頼らずに済むため。
 * 取った head が PR の headRefOid と違えば投げる。返すのは bare clone の場所
 */
export async function syncReviewMirror(root: string, pr: PullRequestRef, git: Git, options: ReviewMirrorOptions = {}): Promise<string> {
  assertPullRequestNumber(pr.number);
  const [, owner, name] = PR_URL.exec(pr.url) ?? [];
  if (owner === undefined || name === undefined || owner.startsWith(".") || name.startsWith(".")) throw new Error(`PR の URL の形を読めませんでした: ${pr.url}`);
  const mirror = join(root, owner, `${name}.git`);
  const url = (options.originUrl ?? githubOriginUrl)(owner, name);
  return onReviewMirror(mirror, () => sync(root, mirror, url, pr, git, options.signal), options.signal);
}

async function sync(root: string, mirror: string, url: string, pr: PullRequestRef, git: Git, signal?: AbortSignal): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const repo = bareRepo(mirror);
  const local = { cwd: mirror, repo, timeout: LOCAL_GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) };
  await removeAbandonedCreations(mirror);
  // origin の有無で判定する理由: init のあと origin を設定する前に止まった mirror や、repository でなくなった mirror も、作り直す側に倒すため
  if (await hasOrigin(git, local)) {
    // 毎回設定し直す理由: 前の版の banto が主人の checkout から写した URL や、書き換えられた URL を使い続けないため
    await git(["config", "remote.origin.url", url], local);
  } else {
    await createMirror(mirror, url, git);
  }
  await removeInterruptedFetchLeftovers(mirror);
  const first = !(await hasAnyRef(git, local));
  const timeout = first ? MIRROR_FIRST_FETCH_TIMEOUT_MS : GH_TIMEOUT_MS;
  if (first) console.log("review mirror: first fetch", { mirror, timeoutMs: timeout });
  const ref = `refs/banto/pull/${pr.number}/head`;
  // refs/pull/<n>/head を取る理由: PR の head のブランチの名前を、手代や gh の出力から引かずに済むため
  await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/pull/${pr.number}/head:${ref}`], { ...local, timeout });
  const fetched = (await git(["rev-parse", "--verify", `${ref}^{commit}`], local)).trim();
  if (fetched !== pr.headSha) throw new Error(`GitHub から取った PR の head（${fetched}）が、確かめた head（${pr.headSha}）と違います`);
  await logMirrorSize(mirror, git, local);
  return mirror;
}

const CREATING_SUFFIX = ".creating-";

/**
 * 一時の場所で init と origin の設定まで済ませてから、rename で置く。
 * その場で init しない理由: 途中で止まると、origin の無い mirror や半端なディレクトリが残るため
 */
async function createMirror(mirror: string, url: string, git: Git): Promise<void> {
  const parent = dirname(mirror);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const creating = await mkdtemp(join(parent, `.${basename(mirror)}${CREATING_SUFFIX}`));
  try {
    await git(["init", "--quiet", "--bare", creating], { cwd: parent, timeout: LOCAL_GIT_TIMEOUT_MS });
    await git(["config", "remote.origin.url", url], { cwd: creating, repo: bareRepo(creating), timeout: LOCAL_GIT_TIMEOUT_MS });
    await rm(mirror, { recursive: true, force: true });
    await rename(creating, mirror);
  } catch (error) {
    await rm(creating, { recursive: true, force: true });
    throw error;
  }
}

/** createMirror が rename の前に止まって残した一時の場所を消す */
async function removeAbandonedCreations(mirror: string): Promise<void> {
  const parent = dirname(mirror);
  const prefix = `.${basename(mirror)}${CREATING_SUFFIX}`;
  const entries = await readdir(parent).catch(() => []);
  for (const entry of entries.filter((name) => name.startsWith(prefix))) await rm(join(parent, entry), { recursive: true, force: true });
}

/**
 * 止められた fetch が残した、受け取りかけの pack と隔離の置き場所を消す。
 * 消せる理由: 同じ mirror の fetch は onReviewMirror の鎖で並ばないので、ここにあるのは走っていない fetch のものだけのため
 */
async function removeInterruptedFetchLeftovers(mirror: string): Promise<void> {
  const pack = join(mirror, "objects", "pack");
  for (const entry of (await readdir(pack).catch(() => [])).filter((name) => name.startsWith("tmp_"))) await rm(join(pack, entry), { force: true });
  const objects = join(mirror, "objects");
  for (const entry of (await readdir(objects).catch(() => [])).filter((name) => name.startsWith("incoming-"))) await rm(join(objects, entry), { recursive: true, force: true });
}

async function hasOrigin(git: Git, options: Parameters<Git>[1]): Promise<boolean> {
  // 失敗の理由（repository でない・origin が無い）を分けない理由: どちらも作り直せば直るため
  return git(["config", "--get", "remote.origin.url"], options).then((url) => url.trim() !== "", () => false);
}

async function hasAnyRef(git: Git, options: Parameters<Git>[1]): Promise<boolean> {
  return (await git(["for-each-ref", "--count=1", "--format=%(refname)"], options)).trim() !== "";
}

/**
 * mirror の大きさをログに出す。refs/banto/pull/* は PR ごとに増えていくので、育ちすぎたら気づけるようにする。
 * 閉じた PR の ref を消さない理由: 消しても object は gc まで残り、並んで走るレビューの読む object を消す側に倒しうるため
 */
async function logMirrorSize(mirror: string, git: Git, options: Parameters<Git>[1]): Promise<void> {
  const counted = await git(["count-objects", "-v"], options).catch(() => "");
  const sizeKiB = Number(/^size-pack: (\d+)$/m.exec(counted)?.[1] ?? Number.NaN) + Number(/^size: (\d+)$/m.exec(counted)?.[1] ?? 0);
  if (Number.isFinite(sizeKiB)) console.log("review mirror synced", { mirror, sizeKiB });
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
