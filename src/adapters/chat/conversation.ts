import type { StreamChunk } from "chat";
import type { ApprovalRequest } from "../../worker/agent";
import type { ApprovalOutcome, CardRef } from "../../worker/approval-desk";
import type { Conversation, ReplyStream } from "../../worker/router";
import { ChunkChannel, realPacing, type Pacing } from "./chunk-channel";
import { ProgressCard } from "./progress-card";
import { approvalCard, settledApprovalCard } from "./render";
import { splitForMessage } from "./split-text";

/** Chat SDK の Thread のうち、banto が使う部分。 */
export type ChatThread = {
  /** threadId は、投稿が属するスレッド。チャンネルのトップレベルへの投稿では、その投稿が始めるスレッドになる */
  post(content: AsyncIterable<StreamChunk> | ReturnType<typeof approvalCard>): Promise<{ id: string; threadId?: string }>;
};

/** 出したメッセージを、スレッドとメッセージの ID で書き換える口。立ち上がり直したあとも承認のカードを書き換えるのに使う */
export type EditMessage = (threadId: string, messageId: string, content: ReturnType<typeof approvalCard>) => Promise<unknown>;

/** スレッドの中のメッセージへのリンクを作る口。作れなかったときは undefined。 */
export type MessageUrl = (threadId: string, messageId: string) => Promise<string | undefined>;

/** 返信をスレッドに流す口。会話の場の固有の設定（誰に向けて流すかなど）は、渡す側が持つ。 */
export type StreamReply = (threadId: string, chunks: AsyncIterable<StreamChunk>) => Promise<unknown>;

export type ChatConversationOptions = {
  streamReply?: StreamReply;
  pacing?: Pacing;
  /** 1 通の返信に積む文字数の上限。超える分は次の投稿に流す */
  messageLimit?: number;
  /** 投稿に失敗したときの知らせ。手代は止めない */
  onError?: (error: unknown, threadId: string) => void;
  /** 承認のカードへのリンクの作り方。渡さなければカードにリンクは付かない */
  messageUrl?: MessageUrl;
  /** 承認のカードを決着の形に書き換える口。渡さなければ書き換えは失敗する */
  editMessage?: EditMessage;
};

// カードの更新のあいだにあける時間。手代が 3 人同時に動いても、chat.appendStream の Tier 4（毎分 100 回ほど）に収まる長さ
const CARD_UPDATE_INTERVAL_MS = 2_000;
// Slack の markdown_text は 1 通 12,000 文字まで。超えると msg_too_long で断られる。
// 上限ちょうどにしない理由: Chat SDK が流すときに markdown を書き換えて文字が増えることがあり、カードの文字も同じ 1 通に積まれるため
export const DEFAULT_MESSAGE_LIMIT = 8_000;

type Segment = { chunks: ChunkChannel; posting: Promise<void>; used: number; failed: boolean };

export class ChatConversation implements Conversation {
  private readonly streamReply: StreamReply;
  private readonly pacing: Pacing;
  private readonly messageLimit: number;
  private readonly onError: (error: unknown, threadId: string) => void;
  private readonly messageUrl: MessageUrl | undefined;
  private readonly editMessage: EditMessage | undefined;

  constructor(
    private readonly thread: (threadId: string) => ChatThread,
    private readonly ownerId: string,
    options: ChatConversationOptions = {},
  ) {
    this.streamReply = options.streamReply ?? ((threadId, chunks) => this.thread(threadId).post(chunks));
    this.pacing = options.pacing ?? realPacing(CARD_UPDATE_INTERVAL_MS);
    this.messageLimit = options.messageLimit ?? DEFAULT_MESSAGE_LIMIT;
    this.onError = options.onError ?? ((error, threadId) => console.error("posting a reply failed", { threadId, error }));
    this.messageUrl = options.messageUrl;
    this.editMessage = options.editMessage;
  }

  openReply(threadId: string): ReplyStream {
    const card = new ProgressCard();
    let segment = this.openSegment(threadId, Promise.resolve());
    const nextSegment = () => {
      segment.chunks.close();
      segment = this.openSegment(threadId, segment.posting);
    };
    const place = (chunk: StreamChunk) => {
      const size = chunkSize(chunk);
      // 失敗した投稿に積まない理由: 流し手はもう読んでおらず、積んだ分は主人に届かないため
      if (segment.failed || (segment.used > 0 && segment.used + size > this.messageLimit)) nextSegment();
      segment.used += size;
      segment.chunks.push(chunk);
    };
    const send = (chunk: StreamChunk) => {
      if (chunk.type !== "markdown_text") return place(chunk);
      splitForMessage(chunk.text, this.messageLimit).forEach((text, i) => {
        if (i > 0) nextSegment();
        place({ ...chunk, text });
      });
    };
    return {
      push: (event) => {
        for (const chunk of card.push(event)) send(chunk);
      },
      finish: async () => {
        for (const chunk of card.finish()) send(chunk);
        segment.chunks.close();
        await segment.posting;
      },
    };
  }

  /** 承認のカードを出し、書き換えに使う場所と、カードそのものへのリンクを返す。 */
  async postApprovalRequest(threadId: string, request: ApprovalRequest): Promise<{ card: CardRef; url: string | undefined }> {
    const sent = await this.thread(threadId).post(approvalCard(request, this.ownerId));
    // リンクを作れなくても失敗にしない理由: カードはもう出ており、失敗にすると押せるボタンを承認待ちから外してしまうため
    const url = await this.messageUrl?.(threadId, sent.id).catch((error: unknown) => {
      this.onError(error, threadId);
      return undefined;
    });
    return { card: { threadId: sent.threadId ?? threadId, messageId: sent.id }, url };
  }

  /** 承認のカードを、決着を書き込んだ形に置き換える。押せるボタンが残ると二重の操作を招き、誰がどう判断したかの記録も残らないため */
  async settleApprovalRequest(card: CardRef, request: ApprovalRequest, outcome: ApprovalOutcome): Promise<void> {
    if (this.editMessage === undefined) throw new Error("承認のカードを書き換える口がありません");
    await this.editMessage(card.threadId, card.messageId, settledApprovalCard(request, outcome));
  }

  private openSegment(threadId: string, after: Promise<void>): Segment {
    const chunks = new ChunkChannel(this.pacing);
    const segment: Segment = { chunks, posting: Promise.resolve(), used: 0, failed: false };
    // 前の投稿が終わってから流す理由: 並べて流すと、続きの投稿が前の投稿より上に出ることがあるため。
    // ここで失敗を受け止める理由: finish で待つまで受け手がいないと、そのあいだの失敗が unhandled rejection になってプロセスごと落ちるため
    segment.posting = after
      .then(() => this.streamReply(threadId, chunks))
      .then(
        () => undefined,
        (error: unknown) => {
          segment.failed = true;
          this.onError(error, threadId);
        },
      );
    return segment;
  }
}

/** 1 通の枠をどれだけ使うか。カードの details は更新ごとに書き足されるので、足していく。 */
function chunkSize(chunk: StreamChunk): number {
  switch (chunk.type) {
    case "markdown_text":
      return chunk.text.length;
    case "task_update":
      return chunk.title.length + (chunk.details?.length ?? 0) + (chunk.output?.length ?? 0);
    default:
      return JSON.stringify(chunk).length;
  }
}
