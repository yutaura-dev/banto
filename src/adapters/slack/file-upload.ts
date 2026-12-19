import { MissingUploadPermission, type ImageUpload } from "../../main/post-image";
import { slackErrorCode } from "./persona";

/** Slack の Web API のうち、ファイルを上げて共有するのに使う部分。files:write が要る。 */
export type SlackFilesApi = {
  files: {
    getUploadURLExternal(args: { token: string; filename: string; length: number; alt_text?: string }): Promise<{ upload_url?: string; file_id?: string }>;
    completeUploadExternal(args: {
      token: string;
      files: [{ id: string; title?: string }];
      channel_id: string;
      thread_ts?: string;
      initial_comment?: string;
    }): Promise<unknown>;
  };
};

export type SlackImageUploaderOptions = {
  client: SlackFilesApi;
  token: string;
  /** threadId が無いときに上げる #main のチャンネル */
  mainChannel: string;
  /** banto のスレッドの ID を、Slack のチャンネルとスレッドの ts にする */
  target: (threadId: string) => { channel: string; threadTs: string };
  fetch: (url: string, init: { method: "POST"; body: Uint8Array }) => Promise<Response>;
};

/**
 * files.getUploadURLExternal → 中身を POST → files.completeUploadExternal で上げ、その場に共有する（files.uploadV2 と同じ手順）。
 *
 * WebClient の filesUploadV2 を使わない理由: 返り値の形が入れ子で、missing_scope をどの段で断られたかが分かりにくく、
 * 中身の送り先を差し替えてテストできないため。
 * Chat SDK の投稿のファイル添付を使わない理由: alt_text を渡せず、文と画像が別々の投稿になるため。
 * 番頭の名前とアイコンを付けない理由: completeUploadExternal は username / icon_emoji を受け付けず、
 * 共有の投稿は app の名前で出るため。上げたあとに chat.postMessage の image ブロック（slack_file）で出し直す手は、
 * 上げた直後はファイルの処理が終わっておらず invalid_blocks で断られることがあり、待ち方が文書に無いので見送った（ADR-0023）
 */
export function slackImageUploader({ client, token, mainChannel, target, fetch }: SlackImageUploaderOptions) {
  return async ({ threadId, text, altText, filename, bytes }: ImageUpload): Promise<void> => {
    try {
      const { upload_url, file_id } = await client.files.getUploadURLExternal({
        token,
        filename,
        length: bytes.byteLength,
        ...(altText === undefined ? {} : { alt_text: altText }),
      });
      if (upload_url === undefined || file_id === undefined) throw new Error("ファイルの送り先（upload_url / file_id）が返ってきませんでした");
      const response = await fetch(upload_url, { method: "POST", body: bytes });
      if (!response.ok) throw new Error(`ファイルの中身を送れませんでした（HTTP ${response.status}）`);
      const where = threadId === undefined ? { channel: mainChannel, threadTs: "" } : target(threadId);
      await client.files.completeUploadExternal({
        token,
        files: [{ id: file_id, title: filename }],
        channel_id: where.channel,
        ...(where.threadTs === "" ? {} : { thread_ts: where.threadTs }),
        initial_comment: text,
      });
    } catch (error) {
      if (slackErrorCode(error) === "missing_scope") throw new MissingUploadPermission("files:write");
      throw error;
    }
  };
}
