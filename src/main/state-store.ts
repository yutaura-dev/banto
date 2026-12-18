import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

type MainStateData = { sessionId?: string; cursor?: string };

/** 番頭のセッション ID と、会話の場で最後に受け取った投稿の位置。 */
export class FileMainState {
  private constructor(
    private readonly path: string,
    private data: MainStateData,
  ) {}

  static async open(path: string): Promise<FileMainState> {
    return new FileMainState(path, await readState(path));
  }

  get sessionId(): string | undefined {
    return this.data.sessionId;
  }

  get cursor(): string | undefined {
    return this.data.cursor;
  }

  saveSessionId(sessionId: string): Promise<void> {
    return this.save({ ...this.data, sessionId });
  }

  saveCursor(cursor: string): Promise<void> {
    return this.save({ ...this.data, cursor });
  }

  private async save(data: MainStateData): Promise<void> {
    this.data = data;
    await mkdir(dirname(this.path), { recursive: true });
    const temporaryPath = `${this.path}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(data, null, 2));
    await rename(temporaryPath, this.path);
  }
}

async function readState(path: string): Promise<MainStateData> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  // 壊れていても空として続けない理由: 空で上書きすると、番頭が新しいセッションで始まり、それまでの流れを失うため。
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`main state is not an object: ${path}`);
  const { sessionId, cursor } = parsed as Record<string, unknown>;
  return {
    ...(typeof sessionId === "string" ? { sessionId } : {}),
    ...(typeof cursor === "string" ? { cursor } : {}),
  };
}
