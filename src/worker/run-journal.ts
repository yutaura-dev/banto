import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** run を始めたのが番頭の依頼か、主人の投稿か。 */
export type RunOrigin = "delegate" | "owner";

/** 終わっていない手代の run の記録。resumes は banto が止まったあとに自動で再開した回数（ADR-0018）。 */
export type RunRecord = { threadId: string; origin: RunOrigin; resumes: number };

export type RunJournal = {
  list(): readonly RunRecord[];
  add(record: RunRecord): Promise<void>;
  remove(threadId: string): Promise<void>;
};

export type FileRunJournalOptions = {
  /** 前の版が番頭の側に残した、番頭が頼んだ run のスレッドの配列（ADR-0016）。開くときに取り込んで消す */
  legacyDelegatedPath?: string;
  onCorrupt?: (error: unknown) => void;
};

/**
 * 手代の run のうち、終わっていないものをファイルに残す。
 * 残す理由: banto が落ちたり入れ替わったりすると run は途中で消え、メモリの記録も消えるので、
 * 立ち上がり直したあとに、止まった run を続きから再開するか、止まったことを知らせるのに使うため。
 */
export class FileRunJournal implements RunJournal {
  // 書き込みを 1 本に並べる理由: 同じ一時ファイルを同時に書くと、あとの rename が前の中身を消すことがあるため
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly records: Map<string, RunRecord>,
  ) {}

  static async open(path: string, options: FileRunJournalOptions = {}): Promise<FileRunJournal> {
    const onCorrupt = options.onCorrupt ?? ((error) => console.warn("worker runs file is broken; starting empty", { path, error }));
    const journal = new FileRunJournal(path, await readRecords(path, onCorrupt));
    if (options.legacyDelegatedPath !== undefined) await journal.importLegacy(options.legacyDelegatedPath, onCorrupt);
    return journal;
  }

  list(): readonly RunRecord[] {
    return [...this.records.values()].map((record) => ({ ...record }));
  }

  add(record: RunRecord): Promise<void> {
    this.records.set(record.threadId, { ...record });
    return this.save();
  }

  remove(threadId: string): Promise<void> {
    if (!this.records.delete(threadId)) return this.writing;
    return this.save();
  }

  private async importLegacy(legacyPath: string, onCorrupt: (error: unknown) => void): Promise<void> {
    const content = await readIfExists(legacyPath);
    if (content === undefined) return;
    for (const threadId of parseArray(content, legacyPath, onCorrupt)) {
      if (typeof threadId === "string" && !this.records.has(threadId)) this.records.set(threadId, { threadId, origin: "delegate", resumes: 0 });
    }
    // 書いてから消す理由: 消してから書く途中で落ちると、取り込んだ記録をどちらのファイルからも失うため
    await this.save();
    await rm(legacyPath, { force: true });
  }

  private save(): Promise<void> {
    const content = JSON.stringify([...this.records.values()], null, 2);
    const write = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temporaryPath = `${this.path}.tmp`;
      await writeFile(temporaryPath, content);
      await rename(temporaryPath, this.path);
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readRecords(path: string, onCorrupt: (error: unknown) => void): Promise<Map<string, RunRecord>> {
  const content = await readIfExists(path);
  const records = new Map<string, RunRecord>();
  if (content === undefined) return records;
  for (const value of parseArray(content, path, onCorrupt)) {
    if (isRunRecord(value)) records.set(value.threadId, { threadId: value.threadId, origin: value.origin, resumes: value.resumes });
  }
  return records;
}

// 手代の対応表と違い、壊れていたら空で続ける理由: 失うのは止まった run の再開と知らせだけで、起動を止めると番頭も手代も動かなくなるため
function parseArray(content: string, path: string, onCorrupt: (error: unknown) => void): unknown[] {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed)) throw new Error(`worker runs is not an array: ${path}`);
    return parsed;
  } catch (error) {
    onCorrupt(error);
    return [];
  }
}

function isRunRecord(value: unknown): value is RunRecord {
  const { threadId, origin, resumes } = (value ?? {}) as Record<string, unknown>;
  return typeof threadId === "string" && (origin === "delegate" || origin === "owner") && typeof resumes === "number" && Number.isInteger(resumes) && resumes >= 0;
}
