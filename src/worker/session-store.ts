import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionLookup, WorkerSession } from "./plan";
import type { RunTarget } from "./run-journal";

/** 対応表の 1 行。lastActiveAt は手代が最後に動いた時刻（エポックミリ秒）で、worktree の片付けの判断に使う（ADR-0015）。 */
export type SessionEntry = { threadId: string; session: WorkerSession; lastActiveAt: number };

type StoredSession = WorkerSession & { lastActiveAt: string; delegated?: RunTarget };

export type FileSessionStoreOptions = { now?: () => number };

export class FileSessionStore implements SessionLookup {
  private constructor(
    private readonly path: string,
    private readonly sessions: Map<string, StoredSession>,
    private readonly now: () => number,
  ) {}

  static async open(path: string, { now = Date.now }: FileSessionStoreOptions = {}): Promise<FileSessionStore> {
    const { sessions, filled } = await readSessions(path, new Date(now()).toISOString());
    const store = new FileSessionStore(path, sessions, now);
    // 時刻の無い対応にすぐ書き戻す理由: 書き戻さないと再起動のたびに「開いた時刻」が進み、いつまでも片付けられないため
    if (filled) await store.save();
    return store;
  }

  get(threadId: string): WorkerSession | undefined {
    const stored = this.sessions.get(threadId);
    return stored === undefined ? undefined : { sessionId: stored.sessionId, cwd: stored.cwd };
  }

  entries(): SessionEntry[] {
    return [...this.sessions].map(([threadId, { sessionId, cwd, lastActiveAt }]) => ({
      threadId,
      session: { sessionId, cwd },
      lastActiveAt: Date.parse(lastActiveAt),
    }));
  }

  delegatedTarget(threadId: string): RunTarget | undefined {
    const delegated = this.sessions.get(threadId)?.delegated;
    return delegated === undefined ? undefined : { ...delegated };
  }

  async set(threadId: string, session: WorkerSession, delegated?: RunTarget): Promise<void> {
    this.sessions.set(threadId, {
      sessionId: session.sessionId,
      cwd: session.cwd,
      lastActiveAt: this.timestamp(),
      ...(delegated === undefined ? {} : { delegated: { org: delegated.org, repo: delegated.repo } }),
    });
    await this.save();
  }

  /** 手代が動いたことを記録する。対応の無いスレッドは無視する。 */
  async touch(threadId: string): Promise<void> {
    const stored = this.sessions.get(threadId);
    if (stored === undefined) return;
    this.sessions.set(threadId, { ...stored, lastActiveAt: this.timestamp() });
    await this.save();
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    // 一時ファイルに書いてから rename する理由: 書き込み途中で落ちても、
    // 対応表が半端な JSON になって全スレッドの続きを失うことがないようにするため。
    const temporaryPath = `${this.path}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(Object.fromEntries(this.sessions), null, 2));
    await rename(temporaryPath, this.path);
  }
}

async function readSessions(path: string, openedAt: string): Promise<{ sessions: Map<string, StoredSession>; filled: boolean }> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sessions: new Map(), filled: false };
    throw error;
  }
  // 壊れていても空として続けない理由: 空で上書き保存すると、既存スレッドの続きが二度と再開できなくなる。
  const parsed: unknown = JSON.parse(content);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`session store is not an object: ${path}`);
  }
  const sessions = new Map<string, StoredSession>();
  let filled = false;
  for (const [threadId, value] of Object.entries(parsed)) {
    // 作業ディレクトリの無い古い形式を捨てる理由: セッションは作業ディレクトリごとに保存され、違う場所では再開できないため
    if (!isWorkerSession(value)) continue;
    const { lastActiveAt } = value as { lastActiveAt?: unknown };
    // 時刻の無い対応を「開いた時刻」で埋める理由: いつ動いたか分からないものを古いと見なすと、動いている最中のものまで片付けうるため
    const known = typeof lastActiveAt === "string" && !Number.isNaN(Date.parse(lastActiveAt));
    if (!known) filled = true;
    const delegated = readDelegated((value as { delegated?: unknown }).delegated);
    sessions.set(threadId, { sessionId: value.sessionId, cwd: value.cwd, lastActiveAt: known ? lastActiveAt : openedAt, ...(delegated === undefined ? {} : { delegated }) });
  }
  return { sessions, filled };
}

function isWorkerSession(value: unknown): value is WorkerSession {
  const { sessionId, cwd } = (value ?? {}) as Record<string, unknown>;
  return typeof value === "object" && typeof sessionId === "string" && typeof cwd === "string";
}

// 読めない印を捨てて対応は残す理由: 主人の返信で続ける道は残し、番頭の continue だけを断る側に倒すため
function readDelegated(value: unknown): RunTarget | undefined {
  const { org, repo } = (value ?? {}) as Record<string, unknown>;
  return typeof org === "string" && typeof repo === "string" ? { org, repo } : undefined;
}
