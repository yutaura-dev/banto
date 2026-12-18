export type MainConversation = {
  post(text: string): Promise<void>;
  reply(threadId: string, text: string): Promise<void>;
};

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: true };

export type MainToolDeps = {
  conversation: MainConversation;
  isMainThread: (threadId: string) => boolean;
};

export function createMainToolHandlers({ conversation, isMainThread }: MainToolDeps) {
  return {
    reply: async ({ thread_id, text }: { thread_id: string; text: string }): Promise<ToolResult> => {
      // 番頭の場に限る理由: 手代のスレッドに番頭が書き込めると、手代が番頭の文を主人の指示と取り違える経路になるため
      if (!isMainThread(thread_id)) return failure(`thread_id ${thread_id} は番頭の場のスレッドではありません`);
      return attempt(() => conversation.reply(thread_id, text));
    },
    post: async ({ text }: { text: string }): Promise<ToolResult> => attempt(() => conversation.post(text)),
  };
}

async function attempt(send: () => Promise<void>): Promise<ToolResult> {
  try {
    await send();
    return { content: [{ type: "text", text: "sent" }] };
  } catch (error) {
    return failure(`投稿できませんでした: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
