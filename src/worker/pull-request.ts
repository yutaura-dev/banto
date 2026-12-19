import { join } from "node:path";
import type { PullRequestRef } from "./review";
import type { RepoTarget } from "./target";

export type CommandRunner = (command: string, args: string[], options: { cwd: string; timeout: number }) => Promise<{ stdout: string }>;

/** gh と git の 1 回の呼び出しの期限。GitHub が応えないときに、レビューの段がいつまでも止まらないようにする */
export const GH_TIMEOUT_MS = 2 * 60 * 1000;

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
    throw new Error(`PR（${url}）が依頼のリポジトリ（${target.org}/${target.repo}）のものではありません`);
  }
  if (isCrossRepository) throw new Error(`PR（${url}）の head が fork にあります`);
  const head = (await run("git", ["rev-parse", "HEAD"], { cwd, timeout: GH_TIMEOUT_MS })).stdout.trim();
  if (head !== headRefOid) throw new Error(`PR の head（${headRefOid}）が worktree の HEAD（${head}）と違います。push していない変更か、別の PR です`);
  return { number, url, headSha: headRefOid };
}

/** banto が取った、レビュー役に読ませるもの。files は差分にあるファイル、projectInstructions はリポジトリの CLAUDE.md の写し */
export type ReviewMaterials = { diff: string; details: string; files: string[]; diffLines: number; projectInstructions?: string };

/**
 * レビュー役に渡す差分と PR の情報を取る（ADR-0026）。
 * banto の側で取る理由: レビュー役に Bash を持たせないため。
 * 取れなければ投げる。差分を読めないまま「問題なし」にさせないため
 */
export async function fetchReviewMaterials(
  cwd: string,
  pr: PullRequestRef,
  run: CommandRunner,
  readText: (path: string) => Promise<string | undefined>,
): Promise<ReviewMaterials> {
  const diff = await runOrThrow(run, "gh", ["pr", "diff", String(pr.number)], cwd);
  if (diff.trim() === "") throw new Error(`PR #${pr.number} の差分が空でした`);
  const detailsText = await runOrThrow(run, "gh", ["pr", "view", String(pr.number), "--json", "title,body,files,baseRefName,headRefName,headRefOid"], cwd);
  const details = JSON.parse(detailsText) as Record<string, unknown>;
  if (details.headRefOid !== pr.headSha) throw new Error(`差分を取るあいだに PR の head が ${pr.headSha} から動きました`);
  const projectInstructions = await readText(join(cwd, "CLAUDE.md"));
  return {
    diff,
    details: JSON.stringify(details, null, 2),
    files: [...new Set([...detailFiles(details.files), ...diffFiles(diff)])],
    diffLines: diff.split("\n").length,
    ...(projectInstructions === undefined ? {} : { projectInstructions }),
  };
}

async function runOrThrow(run: CommandRunner, command: string, args: string[], cwd: string): Promise<string> {
  try {
    return (await run(command, args, { cwd, timeout: GH_TIMEOUT_MS })).stdout;
  } catch (error) {
    throw new Error(commandError(error));
  }
}

function detailFiles(files: unknown): string[] {
  if (!Array.isArray(files)) return [];
  return files.flatMap((file) => {
    const path = (file as { path?: unknown } | null)?.path;
    return typeof path === "string" ? [path] : [];
  });
}

// 差分の見出しからも拾う理由: gh の files は件数の上限で切れることがあり、名前を変えたファイルの元の名前も入らないため
function diffFiles(diff: string): string[] {
  const files: string[] = [];
  for (const line of diff.split("\n")) {
    const match = /^(?:--- a\/|\+\+\+ b\/|rename from |rename to |copy from |copy to )(.+)$/.exec(line);
    if (match?.[1] !== undefined) files.push(match[1]);
  }
  return files;
}

function commandError(error: unknown): string {
  const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
  if (stderr !== "") return stderr;
  return error instanceof Error ? error.message : String(error);
}
