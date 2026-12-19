import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** 番頭が頼んで、まだ終わっていない手代の run の記録。 */
export type DelegatedRuns = {
  list(): readonly string[];
  add(threadId: string): Promise<void>;
  remove(threadId: string): Promise<void>;
};

/**
 * 番頭が頼んだ手代の run のうち、終わっていないもののスレッドをファイルに残す。
 * 残す理由: banto が落ちたり入れ替わったりすると run は途中で消え、メモリの記録も消えるので、
 * 立ち上がり直したあとに、番頭が待っている手代が止まったことを知らせられないため。
 */
export class FileDelegatedRuns implements DelegatedRuns {
  // 書き込みを 1 本に並べる理由: 同じ一時ファイルを同時に書くと、あとの rename が前の中身を消すことがあるため
  private writing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly path: string,
    private readonly threads: Set<string>,
  ) {}

  static async open(path: string, onCorrupt: (error: unknown) => void = (error) => console.warn("delegated runs file is broken; starting empty", { path, error })): Promise<FileDelegatedRuns> {
    return new FileDelegatedRuns(path, await readThreads(path, onCorrupt));
  }

  list(): readonly string[] {
    return [...this.threads];
  }

  add(threadId: string): Promise<void> {
    this.threads.add(threadId);
    return this.save();
  }

  remove(threadId: string): Promise<void> {
    if (!this.threads.delete(threadId)) return this.writing;
    return this.save();
  }

  private save(): Promise<void> {
    const content = JSON.stringify([...this.threads], null, 2);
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

async function readThreads(path: string, onCorrupt: (error: unknown) => void): Promise<Set<string>> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  // 番頭の状態と違い、壊れていたら空で続ける理由: 失うのは止まった手代の知らせだけで、起動を止めると番頭も手代も動かなくなるため
  try {
    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed)) throw new Error(`delegated runs is not an array: ${path}`);
    return new Set(parsed.filter((threadId): threadId is string => typeof threadId === "string"));
  } catch (error) {
    onCorrupt(error);
    return new Set();
  }
}
