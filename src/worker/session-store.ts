import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionLookup, WorkerSession } from "./plan";

export class FileSessionStore implements SessionLookup {
  private constructor(
    private readonly path: string,
    private readonly sessions: Map<string, WorkerSession>,
  ) {}

  static async open(path: string): Promise<FileSessionStore> {
    return new FileSessionStore(path, await readSessions(path));
  }

  get(threadId: string): WorkerSession | undefined {
    return this.sessions.get(threadId);
  }

  async set(threadId: string, session: WorkerSession): Promise<void> {
    this.sessions.set(threadId, session);
    await mkdir(dirname(this.path), { recursive: true });
    // 一時ファイルに書いてから rename する理由: 書き込み途中で落ちても、
    // 対応表が半端な JSON になって全スレッドの続きを失うことがないようにするため。
    const temporaryPath = `${this.path}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(Object.fromEntries(this.sessions), null, 2));
    await rename(temporaryPath, this.path);
  }
}

async function readSessions(path: string): Promise<Map<string, WorkerSession>> {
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
  // 作業ディレクトリの無い古い形式を捨てる理由: セッションは作業ディレクトリごとに保存され、違う場所では再開できないため
  return new Map(Object.entries(parsed).filter((entry): entry is [string, WorkerSession] => isWorkerSession(entry[1])));
}

function isWorkerSession(value: unknown): value is WorkerSession {
  const { sessionId, cwd } = (value ?? {}) as Record<string, unknown>;
  return typeof value === "object" && typeof sessionId === "string" && typeof cwd === "string";
}
