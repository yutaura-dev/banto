import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import type { ToolResult } from "./tools";

export type DeployDeps = {
  /** origin の main の先頭の sha */
  mainHead: () => Promise<string>;
  /** 監督役にデプロイを頼む。入れ替えは監督役が別のプロセスで行う */
  startDeploy: (sha: string) => Promise<void>;
  /** 主人に #main のカードで、この sha を入れてよいか尋ねる */
  askOwner: (sha: string) => Promise<ApprovalOutcome>;
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * 番頭の deploy の道具。主人がカードで sha を見て許可したときだけ監督役を起こす（ADR-0009）。
 * SDK の承認に任せず道具の中で尋ねる理由: 番頭は auto で動くので、分類器が主人に尋ねずに
 * デプロイを通しうるため。道具の中で尋ねれば、承認の設定がどう変わっても人の判断が必ず挟まる（ADR-0010）
 */
export function createDeployHandler({ mainHead, startDeploy, askOwner }: DeployDeps) {
  return async ({ sha }: { sha: string }): Promise<ToolResult> => {
    if (!FULL_SHA.test(sha)) return failure(`sha は 40 桁の 16 進数で指定してください: ${sha}`);
    // 先頭に限る理由: 主人が承認したのは「いまの main を入れる」ことで、古いコミットへの巻き戻しや、main に無いコミットを入れる道にしないため
    const head = await mainHead();
    if (sha !== head) return failure(`origin/main の先頭は ${head} です。${sha} はデプロイできません`);
    const outcome = await askOwner(sha);
    if (outcome.kind !== "allow") return failure(denialMessage(outcome));
    await startDeploy(sha);
    return {
      content: [
        {
          type: "text",
          text: `${sha} のデプロイを始めました。結果は監督役が #main に投稿し、終わると <deploy-report> が届きます。主人の声かけを待たずに、届いたら続きを始めてください`,
        },
      ],
    };
  };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
