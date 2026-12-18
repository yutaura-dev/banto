import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionLookup } from "./plan";

export class FileSessionStore implements SessionLookup {
  private constructor(
    private readonly path: string,
    private readonly sessions: Map<string, string>,
  ) {}

  static async open(path: string): Promise<FileSessionStore> {
    return new FileSessionStore(path, await readSessions(path));
  }

  get(threadId: string): string | undefined {
    return this.sessions.get(threadId);
  }

  async set(threadId: string, sessionId: string): Promise<void> {
    this.sessions.set(threadId, sessionId);
    await mkdir(dirname(this.path), { recursive: true });
    // 一時ファイルに書いてから rename する理由: 書き込み途中で落ちても、
    // 対応表が半端な JSON になって全スレッドの続きを失うことがないようにするため。
    const temporaryPath = `${this.path}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(Object.fromEntries(this.sessions), null, 2));
    await rename(temporaryPath, this.path);
  }
}

async function readSessions(path: string): Promise<Map<string, string>> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  // 壊れていても空として続けない理由: 空で上書き保存すると、既存スレッドの続きが二度と再開できなくなる。
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`session store is not an object: ${path}`);
  }
  return new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}
