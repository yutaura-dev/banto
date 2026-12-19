/**
 * 番頭の投稿の口。layout は会話の場の形のレイアウト（Slack なら Block Kit のブロックの配列）で、main では中身を見ない。
 * layout のある投稿の text は、通知と、レイアウトを出せない場所での代わりの文になる。
 */
export type MainConversation = {
  post(text: string): Promise<void>;
  reply(threadId: string, text: string): Promise<void>;
  postLayout(text: string, layout: unknown[]): Promise<void>;
  replyLayout(threadId: string, text: string, layout: unknown[]): Promise<void>;
};

/** 会話の場がレイアウトの形を受け付けなかった。投稿そのものは届いていない。 */
export class LayoutRejectedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "LayoutRejectedError";
  }
}

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };

export type MainToolDeps = {
  conversation: MainConversation;
  isMainThread: (threadId: string) => boolean;
  /** レイアウトが断られ、text だけで送り直したときに呼ぶ */
  onLayoutRejected?: (reason: string) => void;
};

export function createMainToolHandlers({ conversation, isMainThread, onLayoutRejected }: MainToolDeps) {
  async function send(blocks: unknown[] | undefined, plain: () => Promise<void>, withLayout: (layout: unknown[]) => Promise<void>) {
    if (blocks === undefined) return attempt(plain);
    try {
      await withLayout(blocks);
      return sent("sent");
    } catch (error) {
      if (!(error instanceof LayoutRejectedError)) return failure(`投稿できませんでした: ${errorMessage(error)}`);
      // 文で送り直す理由: 番頭がレイアウトを直して送り直す前にターンを終えると、主人への返事が丸ごと失われるため
      onLayoutRejected?.(error.reason);
      const fallback = await attempt(plain);
      if (fallback.isError) return fallback;
      return sent(`blocks が断られたので文で送りました（${error.reason}）`);
    }
  }

  return {
    reply: async ({ thread_id, text, blocks }: { thread_id: string; text: string; blocks?: unknown[] }): Promise<ToolResult> => {
      // 番頭の場に限る理由: 手代のスレッドに番頭が書き込めると、手代が番頭の文を主人の指示と取り違える経路になるため
      if (!isMainThread(thread_id)) return failure(`thread_id ${thread_id} はチーフの場のスレッドではありません`);
      return send(
        blocks,
        () => conversation.reply(thread_id, text),
        (layout) => conversation.replyLayout(thread_id, text, layout),
      );
    },
    post: async ({ text, blocks }: { text: string; blocks?: unknown[] }): Promise<ToolResult> =>
      send(
        blocks,
        () => conversation.post(text),
        (layout) => conversation.postLayout(text, layout),
      ),
  };
}

async function attempt(send: () => Promise<void>): Promise<ToolResult> {
  try {
    await send();
    return sent("sent");
  } catch (error) {
    return failure(`投稿できませんでした: ${errorMessage(error)}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sent(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
