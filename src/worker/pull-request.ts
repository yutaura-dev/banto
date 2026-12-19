import type { PullRequestRef } from "./review";

export type CommandRunner = (command: string, args: string[], options: { cwd: string }) => Promise<{ stdout: string }>;

const NO_PULL_REQUEST = /no pull requests found/i;

/**
 * worktree の今のブランチに紐づく、開いた PR を引く（ADR-0026）。
 * 報告の文の URL を使わない理由: 手代は参考にした別の PR の URL も書くので、どれがこの仕事の PR か決められないため。
 * PR が無ければ undefined を返し、gh そのものが失敗したら（ネットワークなど）PR の有無が分からないので投げる。
 */
export async function findPullRequest(cwd: string, run: CommandRunner): Promise<PullRequestRef | undefined> {
  let stdout: string;
  try {
    ({ stdout } = await run("gh", ["pr", "view", "--json", "number,url,state"], { cwd }));
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    if (NO_PULL_REQUEST.test(stderr)) return undefined;
    throw new Error(stderr.trim() === "" ? (error instanceof Error ? error.message : String(error)) : stderr.trim());
  }
  const { number, url, state } = JSON.parse(stdout) as Record<string, unknown>;
  if (typeof number !== "number" || typeof url !== "string" || typeof state !== "string") throw new Error(`gh pr view の出力を読めませんでした: ${stdout.slice(0, 200)}`);
  return state === "OPEN" ? { number, url } : undefined;
}
