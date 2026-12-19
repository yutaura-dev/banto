import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { bareRepo, GitExitError, GitTimeoutError, LOCAL_GIT_TIMEOUT_MS, type Git } from "../git";
import { errorMessage } from "./error-message";
import { assertPullRequestNumber, GH_TIMEOUT_MS, parsePullRequestUrl } from "./pull-request";
import type { PullRequestRef } from "./review";

/**
 * まだ何も取れていない mirror の fetch の期限。
 * 2 回目からの期限（GH_TIMEOUT_MS）にしない理由: 大きなリポジトリの最初の取得は数分では終わらず、
 * 切れるたびに残骸を消して最初からやり直すので、いつまでも作り終わらないため
 */
export const MIRROR_FIRST_FETCH_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 最初の取得で、HTTP で何も流れないまま待つ秒数。2 回目からは既定の 60 秒のまま。
 * 延ばす理由: 大きなリポジトリでは GitHub が pack を用意するあいだ何も流れず、60 秒で git が自分で抜けるため。
 * --progress で server に進み具合を流させる手を取らない理由: 進み具合は stderr に積もり、
 * 失敗したときに GitExitError の文（番頭に届く失敗の理由）へ数十分ぶんの進み具合がそのまま入るため
 */
export const MIRROR_FIRST_FETCH_LOW_SPEED_TIME_S = 300;

export function githubOriginUrl(owner: string, name: string): string {
  return `https://github.com/${owner}/${name}.git`;
}

/**
 * 最初の取得が期限切れか長くかかって失敗した repo を、取り直さずにすぐ失敗させる長さ。
 * すぐ取り直さない理由: 届かない・大きすぎる repo では、レビューを頼まれるたびに最初の取得の長い期限まで待たされ、
 * そのあいだ同じ mirror の鎖に並んだ別のレビューも止まるため
 */
export const MIRROR_FIRST_FETCH_RETRY_AFTER_MS = 30 * 60 * 1000;

/**
 * 最初の取得の失敗を覚える、かかった時間の下限。期限切れで落ちたものは、かかった時間を問わず覚える。
 * すぐ落ちた失敗を覚えない理由: DNS の一時的な失敗や GitHub の 5xx は数秒で落ち、すぐ取り直せば通りうるのに、
 * 覚えると banto を立ち上げ直すまで最大 30 分その repo のレビューが止まるため
 */
export const MIRROR_FIRST_FETCH_SLOW_FAILURE_MS = 5 * 60 * 1000;

/** originUrl と now はテストで GitHub と時計の代わりを名指すための口。signal は banto を止めるときの合図 */
export type ReviewMirrorOptions = { originUrl?: (owner: string, name: string) => string; signal?: AbortSignal; now?: () => number };

// 同じ bare clone に、作る・取る・材料を取るを並べて走らせないための鎖。
// 並べない理由: 次の sync が消す fetch の残骸を、走っている別の fetch のものと見分けられないため
const chains = new Map<string, Promise<unknown>>();

// 最初の取得が期限切れか長くかかって失敗した mirror と、その時刻と理由。banto を立ち上げ直せば忘れてよい（立ち上げ直しは取り直してよい合図とみなす）
const failedFirstFetches = new Map<string, { at: number; reason: string }>();

/**
 * mirror に触る task を、同じ mirror の sync や他の task と並べずに走らせる。
 * signal が来たら、前の task を待たずに抜ける。抜けても鎖の順番は崩さない（task は前が終わってから、中断されていなければ動く）
 */
export function onReviewMirror<T>(mirror: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = chains.get(mirror);
  const queuedAt = Date.now();
  let startedAt: number | undefined;
  if (previous !== undefined) console.log("review mirror: waiting", { mirror });
  const current = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(() => {
      signal?.throwIfAborted();
      startedAt = Date.now();
      return task();
    });
  chains.set(mirror, current);
  const onAbort = () => {
    if (startedAt === undefined) console.log("review mirror: gave up waiting", { mirror, waitedMs: Date.now() - queuedAt });
  };
  if (previous !== undefined) signal?.addEventListener("abort", onAbort, { once: true });
  const settle = () => {
    signal?.removeEventListener("abort", onAbort);
    if (chains.get(mirror) === current) chains.delete(mirror);
    if (previous !== undefined && startedAt !== undefined) console.log("review mirror: left", { mirror, waitedMs: startedAt - queuedAt, heldMs: Date.now() - startedAt });
  };
  current.then(settle, settle);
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
  const { owner, name } = parsePullRequestUrl(pr.url) ?? {};
  if (owner === undefined || name === undefined) throw new Error(`PR の URL の形を読めませんでした: ${pr.url}`);
  // refs/pull/<n>/head を取る理由: PR の head のブランチの名前を、手代や gh の出力から引かずに済むため
  return syncMirrorRef(root, { owner, name }, { remote: `refs/pull/${pr.number}/head`, local: `refs/banto/pull/${pr.number}/head` }, git, options, async (mirror, fetched) => {
    if (fetched !== pr.headSha) throw new Error(`GitHub から取った PR の head（${fetched}）が、確かめた head（${pr.headSha}）と違います`);
    return mirror;
  });
}

/** GitHub の owner/name。URL はこれから組み立てる */
export type MirrorRepo = { owner: string; name: string };

/**
 * root の下の owner/name の bare clone に、GitHub の remote の ref を local の ref へ取り、取った commit を use に渡す。
 * use も mirror の鎖の中で動かす理由: 取った commit から読むあいだに、同じ mirror の別の sync が mirror を作り直さないようにするため。
 * 取れなければ投げる。前に取れていた local の ref を使って続けない
 */
export async function syncMirrorRef<T>(
  root: string,
  repo: MirrorRepo,
  ref: { remote: string; local: string },
  git: Git,
  options: ReviewMirrorOptions,
  use: (mirror: string, fetched: string) => Promise<T>,
): Promise<T> {
  const mirror = join(root, repo.owner, `${repo.name}.git`);
  const url = (options.originUrl ?? githubOriginUrl)(repo.owner, repo.name);
  return onReviewMirror(
    mirror,
    async () => {
      const fetched = await sync(root, mirror, url, ref, git, options.now ?? Date.now, options.signal);
      return use(mirror, fetched);
    },
    options.signal,
  );
}

async function sync(root: string, mirror: string, url: string, ref: { remote: string; local: string }, git: Git, now: () => number, signal?: AbortSignal): Promise<string> {
  throwIfFirstFetchFailedRecently(mirror, now());
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const repo = bareRepo(mirror);
  const local = { cwd: mirror, repo, timeout: LOCAL_GIT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) };
  await removeAbandonedCreations(mirror);
  const broken = await brokenMirrorReason(mirror, git, local);
  if (broken === undefined) {
    // 毎回設定し直す理由: 書き換えられた URL を使い続けず、確かめた値から組み立てた URL で取るため
    await git(["config", "remote.origin.url", url], local);
  } else {
    if (broken !== MISSING) console.warn("review mirror recreated", { mirror, reason: broken });
    await createMirror(mirror, url, git, signal);
  }
  await removeInterruptedFetchLeftovers(mirror);
  const first = !(await hasAnyRef(git, local));
  const timeout = first ? MIRROR_FIRST_FETCH_TIMEOUT_MS : GH_TIMEOUT_MS;
  if (first) console.log("review mirror: first fetch", { mirror, timeoutMs: timeout });
  const fetchStartedAt = now();
  try {
    // gc と maintenance を走らせない理由: 切り離して動く gc は鎖の外で pack を書き、次の sync の残骸の片付けと重なるため
    await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--no-auto-maintenance", "origin", `+${ref.remote}:${ref.local}`], { ...local, timeout, ...(first ? { httpLowSpeedTimeSeconds: MIRROR_FIRST_FETCH_LOW_SPEED_TIME_S } : {}) });
  } catch (error) {
    // 止める合図で切れたものは覚えない理由: repo の側の問題ではなく、立ち上げ直したあとすぐ取り直してよいため
    if (first && !signal?.aborted) {
      const elapsedMs = now() - fetchStartedAt;
      const reason = errorMessage(error);
      const remembered = error instanceof GitTimeoutError || elapsedMs > MIRROR_FIRST_FETCH_SLOW_FAILURE_MS;
      if (remembered) failedFirstFetches.set(mirror, { at: now(), reason });
      console.warn("review mirror: first fetch failed", { mirror, elapsedMs, remembered, reason });
    }
    throw error;
  }
  failedFirstFetches.delete(mirror);
  if (first) console.log("review mirror: first fetch done", { mirror, elapsedMs: now() - fetchStartedAt });
  const fetched = (await git(["rev-parse", "--verify", `${ref.local}^{commit}`], local)).trim();
  await logMirrorSize(mirror, git, local);
  return fetched;
}

function throwIfFirstFetchFailedRecently(mirror: string, now: number): void {
  const failed = failedFirstFetches.get(mirror);
  if (failed === undefined) return;
  const elapsed = now - failed.at;
  if (elapsed >= MIRROR_FIRST_FETCH_RETRY_AFTER_MS) {
    failedFirstFetches.delete(mirror);
    return;
  }
  const remainingMs = MIRROR_FIRST_FETCH_RETRY_AFTER_MS - elapsed;
  console.warn("review mirror: first fetch suppressed", { mirror, remainingMs });
  const minutes = (ms: number) => Math.ceil(ms / 60_000);
  throw new Error(
    `この repo の最初の取得が ${minutes(elapsed)} 分前に失敗したので、あと ${minutes(remainingMs)} 分は取り直しません。失敗の理由: ${failed.reason}`,
  );
}

const CREATING_INFIX = ".creating-";
const TRASH_INFIX = ".trash-";

/**
 * 一時の場所で init と origin の設定まで済ませてから、rename で置く。
 * その場で init しない理由: 途中で止まると、origin の無い mirror や半端なディレクトリが残るため。
 * 古い mirror をその場で rm しない理由: 消すあいだに止まると、半分消えた mirror が残るため。いったん脇へ rename してから消す
 */
async function createMirror(mirror: string, url: string, git: Git, signal?: AbortSignal): Promise<void> {
  const parent = dirname(mirror);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const creating = await mkdtemp(join(parent, `.${basename(mirror)}${CREATING_INFIX}`));
  const withSignal = signal === undefined ? {} : { signal };
  try {
    await git(["init", "--quiet", "--bare", creating], { cwd: parent, timeout: LOCAL_GIT_TIMEOUT_MS, ...withSignal });
    await git(["config", "remote.origin.url", url], { cwd: creating, repo: bareRepo(creating), timeout: LOCAL_GIT_TIMEOUT_MS, ...withSignal });
    // 退ける前に確かめる理由: 止める合図のあとに、古い mirror を退けてしまわないため
    signal?.throwIfAborted();
    const trash = join(parent, `.${basename(mirror)}${TRASH_INFIX}${randomBytes(3).toString("hex")}`);
    const moved = await rename(mirror, trash).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    await rename(creating, mirror);
    if (moved) await rm(trash, { recursive: true, force: true });
  } catch (error) {
    await rm(creating, { recursive: true, force: true });
    throw error;
  }
}

/** createMirror が止まって残した、作りかけの場所と退けた古い mirror を消す。名前の形まで確かめ、似た名前の別のものは消さない */
async function removeAbandonedCreations(mirror: string): Promise<void> {
  const parent = dirname(mirror);
  const leftover = new RegExp(`^\\.${escapeRegExp(basename(mirror))}(?:${escapeRegExp(CREATING_INFIX)}[A-Za-z0-9]{6}|${escapeRegExp(TRASH_INFIX)}[0-9a-f]{6})$`);
  const entries = await readdir(parent).catch(() => []);
  for (const entry of entries.filter((name) => leftover.test(name))) await rm(join(parent, entry), { recursive: true, force: true });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 消してよい fetch の残骸の古さ。これより新しいものは消さない。
 * 新しいものを残す理由: 鎖は banto のプロセスの中でしか並ばないので、外で走る git（前の版の banto の fetch が切り離して起こした gc など）が
 * いま書いている pack を消しうるため
 */
export const FETCH_LEFTOVER_MIN_AGE_MS = 60 * 60 * 1000;

async function removeInterruptedFetchLeftovers(mirror: string): Promise<void> {
  const objects = join(mirror, "objects");
  const pack = join(objects, "pack");
  const leftovers = [
    ...(await readdir(pack).catch(() => [])).filter((name) => name.startsWith("tmp_")).map((name) => join(pack, name)),
    ...(await readdir(objects).catch(() => [])).filter((name) => name.startsWith("incoming-")).map((name) => join(objects, name)),
  ];
  const cutoff = Date.now() - FETCH_LEFTOVER_MIN_AGE_MS;
  for (const path of leftovers) {
    const modified = await lstat(path).then((stats) => stats.mtimeMs, () => undefined);
    if (modified !== undefined && modified < cutoff) await rm(path, { recursive: true, force: true });
  }
}

const MISSING = "mirror がありません";

/**
 * mirror を作り直すべきなら、その理由を返す。使えるなら undefined。
 * 作り直すのは、作られていないと git が答えたとき（config が無い・repository でない・origin が無い）だけ。
 * 期限切れ・中断・起動の失敗では投げ直す理由: 壊れていない mirror を消すと、長い初回の取得をやり直し、
 * 同じ mirror から作った、走っている別のレビューの checkout も壊すため
 */
async function brokenMirrorReason(mirror: string, git: Git, options: Parameters<Git>[1]): Promise<string | undefined> {
  if (!(await exists(mirror))) return MISSING;
  if (!(await exists(join(mirror, "config")))) return "config がありません";
  try {
    return (await git(["config", "--get", "remote.origin.url"], options)).trim() === "" ? "origin の URL が空です" : undefined;
  } catch (error) {
    // 1 は「その key が無い」。init のあと origin を設定する前に止まった mirror
    if (error instanceof GitExitError && error.exitCode === 1) return "origin がありません";
    if (error instanceof GitExitError && /not a git repository/i.test(error.stderr)) return "repository でありません";
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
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
