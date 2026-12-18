/** 手代が受け取る 1 件の投稿。会話の場（Slack など）の固有の形は adapter で変換してから渡す。 */
export type WorkerMessage = {
  threadId: string;
  authorId: string;
  text: string;
  startsThread: boolean;
};
