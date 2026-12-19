import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { SessionLookup, WorkerSession } from "./plan";
import type { RunTarget } from "./run-journal";

/** 対応表の 1 行。lastActiveAt は手代が最後に動いた時刻（エポックミリ秒）で、worktree の片付けの判断に使う（ADR-0015）。 */
export type SessionEntry = { threadId: string; session: WorkerSession; lastActiveAt: number };

/**
 * delegated は番頭が delegate で始めた印と依頼のリポジトリ、continues は番頭が continue で続けた回数、
 * takenOver は主人がスレッドに返信して引き取ったこと（ADR-0028）
 */
type StoredSession = WorkerSession & { lastActiveAt: string; delegated?: RunTarget; continues?: number; takenOver?: true };

/** 壊れていた対応表を退避したことの知らせ。backupPath は退避した先 */
export type SessionStoreCorruption = { path: string; backupPath: string; error: unknown };

export type FileSessionStoreOptions = { now?: () => number; onCorrupt?: (report: SessionStoreCorruption) => void };

export class FileSessionStore implements SessionLookup {
  // 書き込みを 1 本に並べる理由: 同じ一時ファイルを同時に書くと、あとの rename が失敗したり、書きかけの中身が本体になったりするため
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly sessions: Map<string, StoredSession>,
    private readonly now: () => number,
  ) {}

  static async open(path: string, { now = Date.now, onCorrupt = reportCorruption }: FileSessionStoreOptions = {}): Promise<FileSessionStore> {
    const { sessions, filled } = await readSessions(path, now(), onCorrupt);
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

  continues(threadId: string): number {
    return this.sessions.get(threadId)?.continues ?? 0;
  }

  async countContinue(threadId: string): Promise<void> {
    const stored = this.sessions.get(threadId);
    if (stored === undefined) return;
    this.sessions.set(threadId, { ...stored, continues: (stored.continues ?? 0) + 1 });
    await this.save();
  }

  /**
   * 番頭が始めた印と、続けた回数を外し、主人が引き取ったことを覚える。主人が引き取ったスレッドに、番頭が continue で手を入れないようにする。
   * 引き取ったことを覚える理由: 前の版のスレッドに起動時に印を補うとき（markDelegated）、引き取ったスレッドに印を戻さないため
   */
  async forgetDelegated(threadId: string): Promise<void> {
    const stored = this.sessions.get(threadId);
    if (stored === undefined || (stored.delegated === undefined && stored.continues === undefined && stored.takenOver === true)) return;
    const { delegated: _delegated, continues: _continues, ...rest } = stored;
    this.sessions.set(threadId, { ...rest, takenOver: true });
    await this.save();
  }

  takenOver(threadId: string): boolean {
    return this.sessions.get(threadId)?.takenOver === true;
  }

  /**
   * 前の版で番頭が始めたスレッドに、番頭が始めた印を補う。印・続けた回数・主人が引き取った印のどれも無い行だけに付け、付けたら true を返す。
   * 起動時に、手代の受け付けを始める前にだけ呼ぶ（ADR-0028）
   */
  async markDelegated(threadId: string, target: RunTarget): Promise<boolean> {
    const stored = this.sessions.get(threadId);
    if (stored === undefined || stored.delegated !== undefined || stored.continues !== undefined || stored.takenOver === true) return false;
    this.sessions.set(threadId, { ...stored, delegated: { org: target.org, repo: target.repo } });
    await this.save();
    return true;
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

  private save(): Promise<void> {
    const write = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      // 一時ファイルに書いてから rename する理由: 書き込み途中で落ちても、
      // 対応表が半端な JSON になって全スレッドの続きを失うことがないようにするため。
      const temporaryPath = `${this.path}.tmp`;
      // 中身を書く直前に作る理由: 並んで待つあいだの変更も含めた、その時点の最新を書くため
      await writeFile(temporaryPath, JSON.stringify(Object.fromEntries(this.sessions), null, 2));
      await rename(temporaryPath, this.path);
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}

async function readSessions(
  path: string,
  openedAtMs: number,
  onCorrupt: (report: SessionStoreCorruption) => void,
): Promise<{ sessions: Map<string, StoredSession>; filled: boolean }> {
  const openedAt = new Date(openedAtMs).toISOString();
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { sessions: new Map(), filled: false };
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`session store is not an object: ${path}`);
  } catch (error) {
    // 壊れていたら退避して空で続ける理由: 起動を止めると、監督役が再起動を繰り返すだけで番頭も手代も動かず、主人が手で直すまで戻らないため。
    // 空で上書きして既存スレッドの続きを失わないよう、元の中身は退避した先に残し、主人が読んで戻せるようにする
    const backupPath = `${path}.corrupt-${openedAt.replace(/[:.]/g, "-")}`;
    await rename(path, backupPath);
    onCorrupt({ path, backupPath, error });
    return { sessions: new Map(), filled: false };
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
    const { continues } = value as { continues?: unknown };
    sessions.set(threadId, {
      sessionId: value.sessionId,
      cwd: value.cwd,
      lastActiveAt: known ? lastActiveAt : openedAt,
      ...(delegated === undefined ? {} : { delegated }),
      // 読めない回数を 0 にしない理由: 壊れた値で回数の上限を外さないよう、上限に達したものとして扱うため
      ...(continues === undefined ? {} : { continues: typeof continues === "number" && Number.isInteger(continues) && continues >= 0 ? continues : Number.MAX_SAFE_INTEGER }),
      // true 以外の値も引き取った印として読む理由: 壊れた値で、引き取ったスレッドに番頭の印を戻させないため
      ...((value as { takenOver?: unknown }).takenOver === undefined ? {} : { takenOver: true as const }),
    });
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

function reportCorruption({ path, backupPath, error }: SessionStoreCorruption): void {
  console.error("worker sessions file is broken; moved it aside and started empty", { event: "session-store-corrupt", path, backupPath, error });
}

/**
 * 対応表を退避して空で起動したことの、番頭への知らせ。起動は正常に見えるので、journald だけでは主人が気づけないため。
 * 退避先はファイル名だけを載せる理由: state のディレクトリの場所（ホームのパス）を会話の場に出さないため。壊れた中身も載せない
 */
export function sessionStoreCorruptionNotice({ backupPath }: SessionStoreCorruption): string {
  return (
    `<banto-notice kind="session-store-corrupt">担当の対応表（worker-sessions.json）が壊れていたので、${basename(backupPath)} に退避して空で起動しました。` +
    "これまでの担当のスレッドは、返信しても続きません（新しい依頼として扱われ、continue も断られます）。主人に伝えてください。" +
    "退避したファイルを直して戻せば、続きを再開できます。</banto-notice>"
  );
}
