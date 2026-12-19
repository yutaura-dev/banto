import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import type { ToolResult } from "./tools";

export type NixosSwitchDeps = {
  /** 主人の NixOS 設定のリポジトリ（BANTO_NIXOS_REPO）の、GitHub の main の先頭の sha */
  mainHead: () => Promise<string>;
  /** 主人に #main のカードで、この sha に switch してよいか尋ねる */
  askOwner: (sha: string) => Promise<ApprovalOutcome>;
  switcher: {
    isWatching: (sha: string) => boolean;
    /** nixos-switch@<sha>.service を始め、終わりを見張り始める */
    start: (sha: string) => Promise<unknown>;
  };
};

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * 番頭の nixos_switch の道具（ADR-0020）。主人がカードで sha を見て許可したときだけ、root の
 * nixos-switch@<sha>.service を始める。道具の中で尋ねる理由は deploy と同じ（ADR-0010）
 */
export function createNixosSwitchHandler({ mainHead, askOwner, switcher }: NixosSwitchDeps) {
  return async ({ sha }: { sha: string }): Promise<ToolResult> => {
    if (!FULL_SHA.test(sha)) return failure(`sha は 40 桁の 16 進数で指定してください: ${sha}`);
    let head: string;
    try {
      head = await mainHead();
    } catch (error) {
      return failure(`NixOS 設定の main の先頭を確かめられなかったので、switch しませんでした: ${errorText(error)}`);
    }
    // 先頭に限る理由: 主人が承認するのは「いまの main を入れる」ことで、古い設定への巻き戻しの道にしないため。
    // main に無いコミットは unit の側でも断るが、カードを出す前にここで止める
    if (sha !== head) return failure(`NixOS 設定の main の先頭は ${head} です。${sha} には switch できません`);
    // 重ねて始めない理由: 同じ unit を見張る道が 2 つになると、番頭に同じ知らせが二度届くため
    if (switcher.isWatching(sha)) return failure(`${sha} の switch はまだ終わっていません。<nixos-switch-report> を待ってください`);
    const outcome = await askOwner(sha);
    if (outcome.kind !== "allow") return failure(denialMessage(outcome));
    try {
      await switcher.start(sha);
    } catch (error) {
      return failure(`switch の unit を始められませんでした: ${errorText(error)}`);
    }
    return {
      content: [
        {
          type: "text",
          text: `${sha} への NixOS の switch を始めました。終わると <nixos-switch-report> が届きます。主人の声かけを待たずに、届いたら続きを始めてください`,
        },
      ],
    };
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
