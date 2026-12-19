import { bareRepo, checkoutRepo, type Git, type GitRepo } from "../git";
import type { PullRequestRef } from "./review";
import type { RepoTarget } from "./target";

export type CommandRunner = (command: string, args: string[], options: { cwd: string; timeout: number; signal?: AbortSignal }) => Promise<{ stdout: string }>;

/**
 * 手代の worktree。checkout は元の checkout、repo は worktree を名指した git の場所（src/git.ts）。
 * git に worktree の .git のファイルから探させない理由は workspace.ts の worktreeRepo と同じ
 */
export type WorkerWorktree = { checkout: string; repo: GitRepo };

/** gh と git の 1 回の呼び出しの期限。GitHub が応えないときに、レビューの段がいつまでも止まらないようにする */
export const GH_TIMEOUT_MS = 2 * 60 * 1000;

/** PR の番号が正の安全な整数でなければ投げる。ref の名前や gh の引数に組み込む前に、形の崩れた値を止めるため */
export function assertPullRequestNumber(number: number): void {
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`PR の番号の形を読めませんでした: ${String(number)}`);
}

/** 見つけた PR が、依頼の PR と取り違えたものだったときに投げる。gh や git の失敗と分けて記録するため */
export class PullRequestMismatchError extends Error {}

const NO_PULL_REQUEST = /no pull requests found/i;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;

/**
 * GitHub の PR の URL から owner・repo の名前・番号を読む。形が違えば undefined。
 * . で始まる名前を断る理由: owner と名前は mirror の置き場所のパスに組み込むので、.. で外へ出させないため
 */
export function parsePullRequestUrl(url: string): { owner: string; name: string; number: number } | undefined {
  const [, owner, name, number] = PR_URL.exec(url) ?? [];
  if (owner === undefined || name === undefined || number === undefined || owner.startsWith(".") || name.startsWith(".")) return undefined;
  return { owner, name, number: Number(number) };
}

/**
 * worktree の今のブランチに紐づく、開いた PR を引く（ADR-0026）。
 * 報告の文の URL を使わない理由: 手代は参考にした別の PR の URL も書くので、どれがこの仕事の PR か決められないため。
 * ブランチを banto の git で読んで gh に名指す理由: gh に手代の worktree で git を動かさせないため。
 * PR が無ければ（HEAD がブランチに無いときも）undefined を返す。gh そのものが失敗したら（ネットワークなど）PR の有無が分からないので投げる。
 * 依頼のリポジトリの PR でない、head が fork、head が worktree の HEAD と違う、のどれかなら、
 * 別の PR を取り違えてレビューしないよう投げる
 */
export async function findPullRequest(worktree: WorkerWorktree, target: Pick<RepoTarget, "org" | "repo">, run: CommandRunner, git: Git): Promise<PullRequestRef | undefined> {
  const branch = await currentBranch(worktree, git);
  if (branch === undefined) return undefined;
  let stdout: string;
  try {
    ({ stdout } = await run("gh", ["pr", "view", branch, "--repo", `${target.org}/${target.repo}`, "--json", "number,url,state,headRefOid,isCrossRepository"], {
      cwd: worktree.checkout,
      timeout: GH_TIMEOUT_MS,
    }));
  } catch (error) {
    const stderr = commandError(error);
    if (NO_PULL_REQUEST.test(stderr)) return undefined;
    throw new Error(stderr);
  }
  const { number, url, state, headRefOid, isCrossRepository } = JSON.parse(stdout) as Record<string, unknown>;
  if (typeof number !== "number" || typeof url !== "string" || typeof state !== "string" || typeof headRefOid !== "string" || typeof isCrossRepository !== "boolean") {
    throw new Error(`gh pr view の出力を読めませんでした: ${stdout.slice(0, 200)}`);
  }
  assertPullRequestNumber(number);
  if (state !== "OPEN") return undefined;
  const parsed = parsePullRequestUrl(url);
  if (parsed?.owner.toLowerCase() !== target.org.toLowerCase() || parsed.name.toLowerCase() !== target.repo.toLowerCase()) {
    throw new PullRequestMismatchError(`PR（${url}）が依頼のリポジトリ（${target.org}/${target.repo}）のものではありません`);
  }
  if (isCrossRepository) throw new PullRequestMismatchError(`PR（${url}）の head が fork にあります`);
  const head = (await gitOrThrow(git, ["rev-parse", "HEAD"], worktree.checkout, worktree.repo)).trim();
  if (head !== headRefOid) throw new PullRequestMismatchError(`PR の head（${headRefOid}）が worktree の HEAD（${head}）と違います。push していない変更か、別の PR です`);
  return { number, url, headSha: headRefOid };
}

/**
 * worktree の今のブランチが origin に push されているか。PR が見つからないときに、相談にするかを決めるのに使う（ADR-0026）。
 * HEAD がブランチに無ければ false。origin に届かなければ投げる
 */
export async function isBranchPushed(worktree: WorkerWorktree, git: Git): Promise<boolean> {
  const branch = await currentBranch(worktree, git);
  if (branch === undefined) return false;
  const listed = await gitOrThrow(git, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`], worktree.checkout, checkoutRepo(worktree.checkout));
  return listed.trim() !== "";
}

async function currentBranch(worktree: WorkerWorktree, git: Git): Promise<string | undefined> {
  const branch = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: worktree.checkout, repo: worktree.repo, timeout: GH_TIMEOUT_MS }).then(
    (stdout) => stdout.trim(),
    () => undefined,
  );
  if (branch === undefined || branch === "") return undefined;
  if (!BRANCH_NAME.test(branch)) throw new Error("worktree のブランチの名前の形を読めませんでした");
  return branch;
}

/** banto が取った、レビュー役に読ませるもの。files は差分にあるファイル、projectInstructions はリポジトリの CLAUDE.md の写し */
export type ReviewMaterials = { diff: string; details: string; files: string[]; diffLines: number; projectInstructions?: string };

/** CLAUDE.md の写しの大きさの上限。超えたら渡さない。役割の文に見せかけた大きな文でレビュー役の文脈を埋めさせないため */
export const MAX_PROJECT_INSTRUCTIONS_BYTES = 64 * 1024;

const SHA = /^[0-9a-f]{40}$/;
// ブランチの名前として受け付ける形。- で始まる名前を断る理由: git の引数で option として読まれないようにするため
const BRANCH_NAME = /^(?!-)[A-Za-z0-9._/-]+$/;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);

/**
 * レビュー役に渡す差分と PR の情報を取る（ADR-0026）。mirror は banto 専用の bare clone（review-mirror.ts）で、PR の head を取ってある。
 * 主人の作業場所の checkout で取らない理由: 手代の sandbox はその .git の objects に書けるので、GitHub の PR と違う中身を返させうるため。
 * 使い捨ての checkout で取らない理由: 取るものはどれもコミットと ref だけで決まり、作業ツリーが要らないため。
 * banto の側で取る理由: レビュー役に Bash を持たせないため。
 * 差分とファイルの一覧を gh pr diff ではなく git で取る理由: 名前を変えたファイルの元の名前、バイナリ、mode だけの変更、
 * 引用の要る名前まで、-z の出力で漏れなく取るため。
 * 取れなければ投げる。差分を読めないまま「問題なし」にさせないため
 */
export async function fetchReviewMaterials(mirror: string, pr: PullRequestRef, run: CommandRunner, git: Git, options: ReviewMaterialsOptions = {}): Promise<ReviewMaterials> {
  assertPullRequestNumber(pr.number);
  const { signal } = options;
  const inCheckout = (args: string[]) => gitOrThrow(git, args, mirror, bareRepo(mirror), signal);
  const { owner, name } = parsePullRequestUrl(pr.url) ?? {};
  if (owner === undefined || name === undefined) throw new Error(`PR の URL の形を読めませんでした: ${pr.url}`);
  // --repo で名指す理由: gh に checkout の remote を git で読ませないため
  const detailsText = await runOrThrow(run, "gh", ["pr", "view", String(pr.number), "--repo", `${owner}/${name}`, "--json", "title,body,baseRefName,baseRefOid,headRefName,headRefOid"], mirror, signal);
  const details = JSON.parse(detailsText) as Record<string, unknown>;
  if (details.headRefOid !== pr.headSha) throw new Error(`差分を取るあいだに PR の head が ${pr.headSha} から動きました`);
  const { baseRefName, baseRefOid } = details;
  if (typeof baseRefName !== "string" || !BRANCH_NAME.test(baseRefName) || typeof baseRefOid !== "string" || !SHA.test(baseRefOid)) {
    throw new Error("PR の base の名前か SHA の形を読めませんでした");
  }
  // gh を鎖の外で呼ぶ理由: mirror に触らない GitHub の API の待ちで、同じ mirror の sync や別のレビューを止めないため
  const onMirror = options.onMirror ?? ((task) => task());
  const { files, diff, projectInstructions } = await onMirror(async () => {
    // base を取ってくる理由: worktree を作ったあとに base が進んでいると、手元に base の SHA が無く merge-base を引けないため。
    // --no-write-fetch-head にする理由: 使うのは object だけで、FETCH_HEAD を同じ mirror の別の fetch と書き合わないため。
    // gc と maintenance を走らせない理由は review-mirror.ts の sync と同じ
    await inCheckout(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--no-auto-maintenance", "origin", `refs/heads/${baseRefName}`]);
    const mergeBase = (await inCheckout(["merge-base", baseRefOid, pr.headSha])).trim();
    const files = parseNameStatus(await inCheckout(["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", mergeBase, pr.headSha]));
    if (files.length === 0) throw new Error(`PR #${pr.number} に変えたファイルがありません`);
    // --no-ext-diff と --no-textconv を付ける理由: PR の .gitattributes から、主人の設定にある外部の diff を動かさせないため
    const diff = await inCheckout(["diff", "--patch", "--find-renames", "--no-ext-diff", "--no-textconv", mergeBase, pr.headSha]);
    return { files, diff, projectInstructions: await readProjectInstructions(pr.headSha, inCheckout) };
  });
  return {
    diff,
    details: JSON.stringify({ ...details, changedFiles: files }, null, 2),
    files,
    diffLines: diff.split("\n").length,
    ...(projectInstructions === undefined ? {} : { projectInstructions }),
  };
}

/** signal は banto を止めるときの合図。onMirror は git の操作を mirror の鎖に並べる口（review-mirror.ts の onReviewMirror） */
export type ReviewMaterialsOptions = { signal?: AbortSignal; onMirror?: <T>(task: () => Promise<T>) => Promise<T> };

/** git diff --name-status -z の出力から、変えたファイルを拾う。名前を変えたものとコピーしたものは、元の名前と新しい名前の両方 */
export function parseNameStatus(output: string): string[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const files: string[] = [];
  for (let index = 0; index < fields.length; ) {
    const status = fields[index] ?? "";
    const paths = /^[RC]\d*$/.test(status) ? 2 : /^[ACDMTUX]$/.test(status) ? 1 : 0;
    if (paths === 0) throw new Error(`git diff --name-status の出力を読めませんでした: ${status.slice(0, 20)}`);
    const names = fields.slice(index + 1, index + 1 + paths);
    if (names.length !== paths) throw new Error("git diff --name-status の出力が途中で切れています");
    files.push(...names);
    index += 1 + paths;
  }
  return [...new Set(files)];
}

/**
 * head の CLAUDE.md を、git の中身として読む。
 * worktree のファイルを読まない理由: worktree のファイルは、PR の head の中身と同じとは限らないため。
 * 普通のファイルでないもの（symlink や submodule）は、中身も渡さない
 */
async function readProjectInstructions(headSha: string, inCheckout: (args: string[]) => Promise<string>): Promise<string | undefined> {
  const entry = await inCheckout(["ls-tree", "-l", "-z", headSha, "--", "CLAUDE.md"]);
  const match = /^(\d{6}) blob ([0-9a-f]{40}) +(\d+)\tCLAUDE\.md\0?$/.exec(entry);
  if (match === null) return undefined;
  const [, mode = "", blob = "", size = ""] = match;
  if (!REGULAR_FILE_MODES.has(mode) || Number(size) > MAX_PROJECT_INSTRUCTIONS_BYTES) return undefined;
  return inCheckout(["cat-file", "blob", blob]);
}

async function gitOrThrow(git: Git, args: string[], cwd: string, repo: GitRepo, signal?: AbortSignal): Promise<string> {
  try {
    return await git(args, { cwd, repo, timeout: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    throw new Error(commandError(error));
  }
}

async function runOrThrow(run: CommandRunner, command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  try {
    return (await run(command, args, { cwd, timeout: GH_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) })).stdout;
  } catch (error) {
    throw new Error(commandError(error));
  }
}

function commandError(error: unknown): string {
  const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
  if (stderr !== "") return stderr;
  return error instanceof Error ? error.message : String(error);
}
