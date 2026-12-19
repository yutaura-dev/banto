import { readImageForUpload } from "./images";
import type { ToolResult } from "./tools";

/** 会話の場に上げる画像。threadId が無ければ #main のトップレベルに出す。 */
export type ImageUpload = { threadId?: string; text: string; altText?: string; filename: string; bytes: Uint8Array };

/** 会話の場の app に、ファイルを上げる権限が無くて断られたことを示す。scope は足りない権限の名前 */
export class MissingUploadPermission extends Error {
  constructor(readonly scope: string) {
    super(`missing permission: ${scope}`);
  }
}

export type PostImageDeps = {
  imagesDir: string;
  upload: (image: ImageUpload) => Promise<void>;
  isMainThread: (threadId: string) => boolean;
};

export type PostImageInput = { path: string; text: string; thread_id?: string; alt_text?: string };

export function createPostImageHandler({ imagesDir, upload, isMainThread }: PostImageDeps) {
  return async ({ path, text, thread_id, alt_text }: PostImageInput): Promise<ToolResult> => {
    // 番頭の場に限る理由は reply と同じ: 手代のスレッドに番頭の投稿が混ざると、手代が主人の指示と取り違えるため
    if (thread_id !== undefined && !isMainThread(thread_id)) return failure(`thread_id ${thread_id} はチーフの場のスレッドではありません`);
    const image = await readImageForUpload(imagesDir, path);
    if (image.kind === "refused") return failure(`画像を上げませんでした: ${image.reason}`);
    try {
      await upload({
        ...(thread_id === undefined ? {} : { threadId: thread_id }),
        text,
        ...(alt_text === undefined ? {} : { altText: alt_text }),
        filename: image.filename,
        bytes: image.bytes,
      });
      return { content: [{ type: "text", text: "sent" }] };
    } catch (error) {
      if (error instanceof MissingUploadPermission) {
        return failure(
          `app に ${error.scope} の権限が無く、画像を上げられませんでした。主人に、app の設定で ${error.scope} を足して入れ直してもらうよう伝えてください（docs/slack-app.md）。それまでは文で伝えてください`,
        );
      }
      return failure(`画像を上げられませんでした: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
