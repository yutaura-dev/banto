import { pendingDenial, type RequestResult } from "../worker/approval-desk";
import { retryWithSameShaFollowUp } from "./approval-result";
import type { ToolResult } from "./tools";

export type DeployDeps = {
  /** origin の main の先頭の sha */
  mainHead: () => Promise<string>;
  /** 監督役にデプロイを頼む。入れ替えは監督役が別のプロセスで行う */
  startDeploy: (sha: string) => Promise<void>;
  /** 監督役そのもの（deploy/banto-deploy と unit）の入れ替え（ADR-0017） */
  supervisor: {
    /** sha の中身と入っているものが違う監督役のファイル */
    changes: (sha: string) => Promise<readonly string[]>;
    /** sha の中身に入れ替え、入れ替えたファイルを返す */
    install: (sha: string) => Promise<readonly string[]>;
  };
  /**
   * 主人の許可を求める。待たずに返し、同じカードの入力への許可があれば granted、無ければ #main にカードを出す（ADR-0027）。
   * 入力は deployCardInput で、監督役が変わるならそのファイルもカードに書く
   */
  requestApproval: (cardInput: Record<string, unknown>) => Promise<RequestResult>;
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * 番頭の deploy の道具。主人がカードで sha を見て許可したときだけ監督役を起こす（ADR-0009）。
 * SDK の承認に任せず道具の中で尋ねる理由: 番頭は auto で動くので、分類器が主人に尋ねずに
 * デプロイを通しうるため。道具の中で尋ねれば、承認の設定がどう変わっても人の判断が必ず挟まる（ADR-0010）
 *
 * 監督役が変わる sha では、同じカードで監督役の入れ替えも尋ねる（ADR-0017）。監督役は banto が壊れても
 * 外から巻き戻す安全網なので、主人がカードで変わるファイルを見て許したときだけ入れ替える
 *
 * 主人の答えは待たない（ADR-0027）。許可が届いたら番頭が同じ sha で呼び直し、そのときに main の先頭と監督役の変わり方を
 * 確かめ直してから許可と突き合わせる。承認を待つあいだに main が進んでも、古い sha を入れないため
 */
export function createDeployHandler({ mainHead, startDeploy, supervisor, requestApproval }: DeployDeps) {
  return async ({ sha }: { sha: string }): Promise<ToolResult> => {
    if (!FULL_SHA.test(sha)) return failure(`sha は 40 桁の 16 進数で指定してください: ${sha}`);
    // 先頭に限る理由: 主人が承認したのは「いまの main を入れる」ことで、古いコミットへの巻き戻しや、main に無いコミットを入れる道にしないため
    const head = await mainHead();
    if (sha !== head) return failure(`origin/main の先頭は ${head} です。${sha} はデプロイできません`);
    // 確かめられないまま尋ねない理由: 「監督役は変わらない」と見せたカードで、変わる sha を入れてしまわないため
    let supervisorChanges: readonly string[];
    try {
      supervisorChanges = await supervisor.changes(sha);
    } catch (error) {
      return failure(`監督役が変わるかを確かめられなかったので、デプロイしませんでした: ${errorText(error)}`);
    }
    const approval = await requestApproval(deployCardInput(sha, supervisorChanges));
    if (approval.kind !== "granted") return failure(pendingDenial(approval, retryWithSameShaFollowUp("deploy")));
    let replaced: readonly string[] = [];
    if (supervisorChanges.length > 0) {
      try {
        replaced = await supervisor.install(sha);
      } catch (error) {
        return failure(
          `監督役の入れ替えに失敗したので、デプロイを始めませんでした: ${errorText(error)}。入れ替える前のファイルは <ファイル>.prev に残っています。主人に伝えてください`,
        );
      }
    }
    await startDeploy(sha);
    const supervisorNote = replaced.length > 0 ? `監督役（${replaced.join(", ")}）を入れ替えてから、` : "";
    return {
      content: [
        {
          type: "text",
          text: `${supervisorNote}${sha} のデプロイを始めました。結果は監督役が #main に投稿し、終わると <deploy-report> が届きます。主人の声かけを待たずに、届いたら続きを始めてください`,
        },
      ],
    };
  };
}

/** 主人のカードに出す入力。監督役が変わるときだけ、入れ替えることと変わるファイルを書く */
export function deployCardInput(sha: string, supervisorChanges: readonly string[]): Record<string, unknown> {
  if (supervisorChanges.length === 0) return { sha };
  return {
    sha,
    supervisor: "監督役も入れ替えます（入れ替える前のものは .prev に残します）",
    supervisorFiles: [...supervisorChanges],
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
