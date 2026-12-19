import { chmod, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { bareRepo, checkoutRepo, LOCAL_GIT_TIMEOUT_MS, type Git } from "../git";
import { GH_TIMEOUT_MS } from "./pull-request";
import type { PullRequestRef } from "./review";

const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;

// 同じ bare clone に、作るのと取るのを並べて走らせないための鎖
const chains = new Map<string, Promise<unknown>>();

/**
 * レビューの材料と使い捨ての checkout の元にする、banto 専用の bare clone を用意し、PR の head を取る（ADR-0026）。
 * 主人の作業場所の checkout を元にしない理由: 手代の sandbox はその .git の objects に書けるので、
 * レビュー役に GitHub の PR と違う中身を読ませうるため。root は banto の state の下で、手代の sandbox から読み書きできない。
 * checkout から読むのは、最初に作るときの origin の URL だけ（.git の config は手代の sandbox で書けない）。
 * 取った head が PR の headRefOid と違えば投げる。返すのは bare clone の場所
 */
export async function syncReviewMirror(root: string, checkout: string, pr: PullRequestRef, git: Git): Promise<string> {
  const [, owner, name] = PR_URL.exec(pr.url) ?? [];
  if (owner === undefined || name === undefined || owner.startsWith(".") || name.startsWith(".")) throw new Error(`PR の URL の形を読めませんでした: ${pr.url}`);
  const mirror = join(root, owner, `${name}.git`);
  const previous = chains.get(mirror) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => sync(root, mirror, checkout, pr, git));
  chains.set(mirror, current);
  try {
    return await current;
  } finally {
    if (chains.get(mirror) === current) chains.delete(mirror);
  }
}

async function sync(root: string, mirror: string, checkout: string, pr: PullRequestRef, git: Git): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const repo = bareRepo(mirror);
  const options = { cwd: mirror, repo, timeout: GH_TIMEOUT_MS };
  if (!(await isDirectory(join(mirror, "objects")))) {
    const url = (await git(["config", "--get", "remote.origin.url"], { cwd: checkout, repo: checkoutRepo(checkout), timeout: LOCAL_GIT_TIMEOUT_MS })).trim();
    if (url === "") throw new Error("元の checkout に origin の URL がありません");
    await mkdir(dirname(mirror), { recursive: true, mode: 0o700 });
    await git(["init", "--quiet", "--bare", mirror], { cwd: dirname(mirror), timeout: LOCAL_GIT_TIMEOUT_MS });
    await git(["config", "remote.origin.url", url], { ...options, timeout: LOCAL_GIT_TIMEOUT_MS });
  }
  const ref = `refs/banto/pull/${pr.number}/head`;
  // refs/pull/<n>/head を取る理由: PR の head のブランチの名前を、手代や gh の出力から引かずに済むため
  await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", `+refs/pull/${pr.number}/head:${ref}`], options);
  const fetched = (await git(["rev-parse", "--verify", `${ref}^{commit}`], { ...options, timeout: LOCAL_GIT_TIMEOUT_MS })).trim();
  if (fetched !== pr.headSha) throw new Error(`GitHub から取った PR の head（${fetched}）が、確かめた head（${pr.headSha}）と違います`);
  return mirror;
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}
