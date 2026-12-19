import { z } from "zod";
import { LayoutRejectedError } from "../../main/tools";

export const MAX_BLOCKS_PER_MESSAGE = 50;

/**
 * 番頭が渡す Block Kit のブロックの配列の、最低限の形。
 * ブロックの種類ごとの形まで確かめない理由: Block Kit の種類は増え続け（table など）、ここで写すと Slack に追いつけないため。
 * 細かな誤りは Slack が invalid_blocks で断り、そのときは文で送り直す。
 */
export const slackBlocksSchema = z
  .array(z.looseObject({ type: z.string().min(1) }))
  .min(1)
  .max(MAX_BLOCKS_PER_MESSAGE);

/** Slack の Web API のうち、blocks つきの投稿に使う部分。chat:write で足りる。 */
export type SlackBlocksApi = {
  chat: { postMessage(args: { channel: string; token: string; text: string; blocks: unknown[]; thread_ts?: string }): Promise<unknown> };
};

// blocks の形のせいで断られたときのエラーコード。これ以外（権限・レート制限など）は文で送り直しても通らないので、そのまま投げる
const BLOCKS_REJECTION_CODES = new Set(["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long"]);

/**
 * blocks つきで 1 通投稿する。
 * Chat SDK を通さない理由: Chat SDK の投稿はテキスト・markdown・カードに限られ、Block Kit のブロックをそのまま送る口が無いため。
 * 名前とアイコンは、この client に入れた SlackPersonas が付ける。
 */
export async function postBlocks(
  client: SlackBlocksApi,
  token: string,
  target: { channel: string; threadTs?: string },
  text: string,
  blocks: unknown[],
): Promise<void> {
  try {
    await client.chat.postMessage({
      channel: target.channel,
      token,
      text,
      blocks,
      ...(target.threadTs === undefined ? {} : { thread_ts: target.threadTs }),
    });
  } catch (error) {
    const reason = blocksRejectionReason(error);
    if (reason === undefined) throw error;
    throw new LayoutRejectedError(reason);
  }
}

function blocksRejectionReason(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("data" in error)) return undefined;
  const data = error.data as { error?: unknown; response_metadata?: { messages?: unknown } } | null;
  if (typeof data?.error !== "string" || !BLOCKS_REJECTION_CODES.has(data.error)) return undefined;
  const messages = data.response_metadata?.messages;
  const details = Array.isArray(messages) ? messages.filter((message): message is string => typeof message === "string") : [];
  return details.length > 0 ? `${data.error}: ${details.join(" / ")}` : data.error;
}
