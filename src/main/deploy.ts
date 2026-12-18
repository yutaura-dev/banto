import type { ToolResult } from "./tools";

export type DeployDeps = {
  /** origin の main の先頭の sha */
  mainHead: () => Promise<string>;
  /** 監督役にデプロイを頼む。入れ替えは監督役が別のプロセスで行う */
  startDeploy: (sha: string) => Promise<void>;
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * 番頭の deploy の道具。承認なしには通さない（allowedTools に入れない）ので、
 * 主人がカードで sha を見て許可したときだけ呼ばれる（ADR-0009）。
 */
export function createDeployHandler({ mainHead, startDeploy }: DeployDeps) {
  return async ({ sha }: { sha: string }): Promise<ToolResult> => {
    if (!FULL_SHA.test(sha)) return failure(`sha は 40 桁の 16 進数で指定してください: ${sha}`);
    // 先頭に限る理由: 主人が承認したのは「いまの main を入れる」ことで、古いコミットへの巻き戻しや、main に無いコミットを入れる道にしないため
    const head = await mainHead();
    if (sha !== head) return failure(`origin/main の先頭は ${head} です。${sha} はデプロイできません`);
    await startDeploy(sha);
    return { content: [{ type: "text", text: `${sha} のデプロイを始めました。結果は監督役が #main に投稿します` }] };
  };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
