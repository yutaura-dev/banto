import { acceptsMessage } from "../worker/accept";
import type { MainMessage } from "./message";
import { formatForMain } from "./prompt";

export type MainInboxDeps = {
  trustedAuthorIds: ReadonlySet<string>;
  session: { push(text: string, threadId: string, origin: "owner"): void };
  state: { saveCursor(cursor: string): Promise<void> };
};

/** 会話の場から届いた投稿を、送り手を確かめて番頭のセッションに渡す。 */
// 覚えておく件数の上限。再送や取り戻しで重なるのは直近の投稿だけなので、古いものから忘れてよい
const REMEMBERED_MESSAGES = 1_000;

export class MainInbox {
  private readonly seen = new Set<string>();

  constructor(private readonly deps: MainInboxDeps) {}

  /** messages は古い順に並んでいること。 */
  async receive(messages: readonly MainMessage[]): Promise<void> {
    // 二度渡さない理由: 起動直後は、止まっていた間の取り戻しと会話の場の再送の両方から同じ投稿が届き、番頭が二度答えてしまうため
    const fresh = messages.filter((message) => !this.seen.has(message.messageId));
    const last = fresh.at(-1);
    if (last === undefined) return;
    for (const message of fresh) this.remember(message.messageId);
    const accepted = fresh.filter((message) => acceptsMessage(message, this.deps.trustedAuthorIds));
    const lastAccepted = accepted.at(-1);
    // まとめて 1 回で渡す理由: 止まっていた間の投稿を 1 件ずつ渡すと、番頭が前後の文脈を知らないまま 1 件目に答え始めるため
    if (lastAccepted !== undefined) this.deps.session.push(formatForMain(accepted), lastAccepted.threadId, "owner");
    await this.deps.state.saveCursor(last.messageId);
  }

  private remember(messageId: string): void {
    this.seen.add(messageId);
    if (this.seen.size <= REMEMBERED_MESSAGES) return;
    const oldest = this.seen.values().next().value;
    if (oldest !== undefined) this.seen.delete(oldest);
  }
}
