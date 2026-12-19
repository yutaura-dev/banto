import type { PullRequestRef } from "./review";
import type { RepoTarget } from "./target";

export type CommandRunner = (command: string, args: string[], options: { cwd: string; timeout: number }) => Promise<{ stdout: string }>;

/** gh と git の 1 回の呼び出しの期限。GitHub が応えないときに、レビューの段がいつまでも止まらないようにする */
export const GH_TIMEOUT_MS = 2 * 60 * 1000;

/** 見つけた PR が、依頼の PR と取り違えたものだったときに投げる。gh や git の失敗と分けて記録するため */
export class PullRequestMismatchError extends Error {}

const NO_PULL_REQUEST = /no pull requests found/i;
const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/;

/**
 * worktree の今のブランチに紐づく、開いた PR を引く（ADR-0026）。
 * 報告の文の URL を使わない理由: 手代は参考にした別の PR の URL も書くので、どれがこの仕事の PR か決められないため。
 * PR が無ければ undefined を返す。gh そのものが失敗したら（ネットワークなど）PR の有無が分からないので投げる。
 * 依頼のリポジトリの PR でない、head が fork、head が worktree の HEAD と違う、のどれかなら、
 * 別の PR を取り違えてレビューしないよう投げる
 */
export async function findPullRequest(cwd: string, target: Pick<RepoTarget, "org" | "repo">, run: CommandRunner): Promise<PullRequestRef | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await run("gh", ["pr", "view", "--json", "number,url,state,headRefOid,isCrossRepository"], { cwd, timeout: GH_TIMEOUT_MS }));
  } catch (error) {
    const stderr = commandError(error);
    if (NO_PULL_REQUEST.test(stderr)) return undefined;
    throw new Error(stderr);
  }
  const { number, url, state, headRefOid, isCrossRepository } = JSON.parse(stdout) as Record<string, unknown>;
  if (typeof number !== "number" || typeof url !== "string" || typeof state !== "string" || typeof headRefOid !== "string" || typeof isCrossRepository !== "boolean") {
    throw new Error(`gh pr view の出力を読めませんでした: ${stdout.slice(0, 200)}`);
  }
  if (state !== "OPEN") return undefined;
  const [, owner, repo] = PR_URL.exec(url) ?? [];
  if (owner?.toLowerCase() !== target.org.toLowerCase() || repo?.toLowerCase() !== target.repo.toLowerCase()) {
    throw new PullRequestMismatchError(`PR（${url}）が依頼のリポジトリ（${target.org}/${target.repo}）のものではありません`);
  }
  if (isCrossRepository) throw new PullRequestMismatchError(`PR（${url}）の head が fork にあります`);
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd, timeout: GH_TIMEOUT_MS })).stdout.trim();
  if (head !== headRefOid) throw new PullRequestMismatchError(`PR の head（${headRefOid}）が worktree の HEAD（${head}）と違います。push していない変更か、別の PR です`);
  return { number, url, headSha: headRefOid };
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
 * レビュー役に渡す差分と PR の情報を取る（ADR-0026）。checkout は head の SHA を切り出した使い捨ての checkout。
 * banto の側で取る理由: レビュー役に Bash を持たせないため。
 * 差分とファイルの一覧を gh pr diff ではなく git で取る理由: 名前を変えたファイルの元の名前、バイナリ、mode だけの変更、
 * 引用の要る名前まで、-z の出力で漏れなく取るため。
 * 取れなければ投げる。差分を読めないまま「問題なし」にさせないため
 */
export async function fetchReviewMaterials(checkout: string, pr: PullRequestRef, run: CommandRunner): Promise<ReviewMaterials> {
  const detailsText = await runOrThrow(run, "gh", ["pr", "view", String(pr.number), "--json", "title,body,baseRefName,baseRefOid,headRefName,headRefOid"], checkout);
  const details = JSON.parse(detailsText) as Record<string, unknown>;
  if (details.headRefOid !== pr.headSha) throw new Error(`差分を取るあいだに PR の head が ${pr.headSha} から動きました`);
  const { baseRefName, baseRefOid } = details;
  if (typeof baseRefName !== "string" || !BRANCH_NAME.test(baseRefName) || typeof baseRefOid !== "string" || !SHA.test(baseRefOid)) {
    throw new Error("PR の base の名前か SHA の形を読めませんでした");
  }
  // base を取ってくる理由: worktree を作ったあとに base が進んでいると、手元に base の SHA が無く merge-base を引けないため
  await runOrThrow(run, "git", ["fetch", "--quiet", "--no-tags", "origin", `refs/heads/${baseRefName}`], checkout);
  const mergeBase = (await runOrThrow(run, "git", ["merge-base", baseRefOid, pr.headSha], checkout)).trim();
  const files = parseNameStatus(await runOrThrow(run, "git", ["diff", "--name-status", "-z", "--find-renames", "--no-ext-diff", mergeBase, pr.headSha], checkout));
  if (files.length === 0) throw new Error(`PR #${pr.number} に変えたファイルがありません`);
  // --no-ext-diff と --no-textconv を付ける理由: PR の .gitattributes から、主人の設定にある外部の diff を動かさせないため
  const diff = await runOrThrow(run, "git", ["diff", "--patch", "--find-renames", "--no-ext-diff", "--no-textconv", mergeBase, pr.headSha], checkout);
  const projectInstructions = await readProjectInstructions(checkout, pr.headSha, run);
  return {
    diff,
    details: JSON.stringify({ ...details, changedFiles: files }, null, 2),
    files,
    diffLines: diff.split("\n").length,
    ...(projectInstructions === undefined ? {} : { projectInstructions }),
  };
}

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
async function readProjectInstructions(checkout: string, headSha: string, run: CommandRunner): Promise<string | undefined> {
  const entry = await runOrThrow(run, "git", ["ls-tree", "-l", "-z", headSha, "--", "CLAUDE.md"], checkout);
  const match = /^(\d{6}) blob ([0-9a-f]{40}) +(\d+)\tCLAUDE\.md\0?$/.exec(entry);
  if (match === null) return undefined;
  const [, mode = "", blob = "", size = ""] = match;
  if (!REGULAR_FILE_MODES.has(mode) || Number(size) > MAX_PROJECT_INSTRUCTIONS_BYTES) return undefined;
  return runOrThrow(run, "git", ["cat-file", "blob", blob], checkout);
}

async function runOrThrow(run: CommandRunner, command: string, args: string[], cwd: string): Promise<string> {
  try {
    return (await run(command, args, { cwd, timeout: GH_TIMEOUT_MS })).stdout;
  } catch (error) {
    throw new Error(commandError(error));
  }
}

function commandError(error: unknown): string {
  const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
  if (stderr !== "") return stderr;
  return error instanceof Error ? error.message : String(error);
}
