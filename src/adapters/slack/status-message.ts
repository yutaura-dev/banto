import type { StatusHandle, StatusSurface, StatusView } from "../../main/status";

/** Slack の Web API のうち、番頭の様子を出すのに使う部分。どれも chat:write で足りる。 */
export type SlackChatApi = {
  chat: {
    postMessage(args: { channel: string; token: string; text: string; blocks: unknown[] }): Promise<{ ts?: string }>;
    update(args: { channel: string; token: string; ts: string; text: string; blocks: unknown[] }): Promise<unknown>;
    delete(args: { channel: string; token: string; ts: string }): Promise<unknown>;
  };
};

export function statusBlocks(view: StatusView): unknown[] {
  // 道具がまだ無いときにいまの様子をタスクにする理由: plan ブロックは tasks を必須とし、空のときの描き方が決まっていないため
  const tasks = view.tasks.length > 0 ? view.tasks : [{ id: "now", title: view.title, status: "in_progress" as const }];
  // 話し手の名前を見出しに付けない理由: 投稿には人格の名前とアイコンが付き（ADR-0029）、付けると同じ名前が並ぶため
  return [{ type: "plan", title: view.title, tasks: tasks.map((task) => ({ task_id: task.id, title: task.title, status: task.status })) }];
}

/**
 * #main のトップレベルに 1 通出し、書き換え、消す。
 * Chat SDK を通さない理由: Chat SDK の投稿はカードとテキストに限られ、Slack の plan ブロックを送れないため。
 * スレッドに出さない理由: 番頭はトップレベルにも返事をするので、スレッドに出すと主人の投稿ごとにスレッドができ、通知も飛ぶため。
 */
export function planStatusSurface(client: SlackChatApi, target: { channel: string; token: string }): StatusSurface {
  const { channel, token } = target;
  return {
    post: async (view): Promise<StatusHandle> => {
      const { ts } = await client.chat.postMessage({ channel, token, text: view.title, blocks: statusBlocks(view) });
      if (ts === undefined) throw new Error("チーフの様子を出した投稿の位置（ts）が返ってきませんでした");
      return {
        update: async (next) => void (await client.chat.update({ channel, token, ts, text: next.title, blocks: statusBlocks(next) })),
        remove: async () => void (await client.chat.delete({ channel, token, ts })),
      };
    },
  };
}
