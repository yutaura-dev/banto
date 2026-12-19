import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseVerdict, type PullRequestRef, type ReviewVerdict } from "./review";

/** run を始めたのが番頭の依頼か、主人の投稿か。 */
export type RunOrigin = "delegate" | "owner";

/** 番頭が頼んだ run のリポジトリ。PR が依頼のリポジトリのものかを確かめるのに使う（ADR-0026） */
export type RunTarget = { org: string; repo: string };

/**
 * 手代の run が終わり、PR のレビューの段に進んだあとの進み具合（ADR-0026）。
 * report は手代の最初の報告、reviews は終えたレビューの回数、fixes は手代に直させ終えた回数、
 * fixing は手代に直させている途中か、verdict は最後に終えたレビューの結果、files はその PR の diff にあるファイル、
 * alerts は banto が差分から見つけた相談の理由、sensitiveFixPaths は手代に直させた機微なパスへの指摘のパス。
 * pluginCommit は最後のレビューに使った webapp-review の commit（ADR-0030）。
 */
export type ReviewProgress = {
  report: string;
  reviews: number;
  fixes: number;
  fixing: boolean;
  /** 段に入った時刻（ミリ秒）。段全体の期限を再起動をまたいで測る */
  startedAt: number;
  pr?: PullRequestRef;
  verdict?: ReviewVerdict;
  files?: string[];
  alerts?: string[];
  sensitiveFixPaths?: string[];
  pluginCommit?: string;
};

/**
 * 終わっていない手代の run の記録。resumes は banto が止まったあとに自動で再開した回数（ADR-0018）。
 * target は番頭が頼んだ run のリポジトリ。review があるのは、手代の作業を終えてレビューの段にいる run（ADR-0026）。
 * prompt は、番頭が continue で渡した文のうち、まだ手代のセッションが受け取っていないもの（印を付けない元の文）。
 * 手代のセッションが動き始めたら消す。印は渡すときにコードが付けるので、記録には残さない（ADR-0028）
 */
export type RunRecord = { threadId: string; origin: RunOrigin; resumes: number; target?: RunTarget; review?: ReviewProgress; prompt?: string };

/**
 * 記録に残す番頭の文の上限（UTF-8 のバイト数）。
 * 32 KB にする理由: 番頭の依頼文はふつう数 KB で、記録は書き込みのたびに全体を書き直すため、長すぎる文で記録を膨らませないため
 */
export const MAX_RECORDED_PROMPT_BYTES = 32 * 1024;

export const TRUNCATED_PROMPT_NOTE = "【banto の注記: 依頼が長すぎたため、ここで切り詰めました。続きは番頭に確かめてください】";

/** 上限を超える文は、文字の切れ目で切り詰めて、切り詰めたことの注記を残す */
export function recordablePrompt(prompt: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(prompt).length <= MAX_RECORDED_PROMPT_BYTES) return prompt;
  const suffix = `\n\n${TRUNCATED_PROMPT_NOTE}`;
  const budget = MAX_RECORDED_PROMPT_BYTES - encoder.encode(suffix).length;
  let bytes = 0;
  let kept = "";
  for (const char of prompt) {
    bytes += encoder.encode(char).length;
    if (bytes > budget) break;
    kept += char;
  }
  return `${kept}${suffix}`;
}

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
      // 0600 にする理由: 手代の報告とレビューの指摘（直していない弱点を含む）が入るため
      await writeFile(temporaryPath, content, { mode: 0o600 });
      // 前に落ちて残った一時ファイルは mode が効かないので、念のため合わせる
      await chmod(temporaryPath, 0o600);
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
    if (!isRunRecord(value)) continue;
    const review = readReviewProgress((value as { review?: unknown }).review);
    const target = readTarget((value as { target?: unknown }).target);
    const { prompt } = value as { prompt?: unknown };
    // 読めない進み具合を捨てて残す理由: 手代の run として続ければ、終わったあとにもう一度レビューの段に進めるため
    records.set(value.threadId, {
      threadId: value.threadId,
      origin: value.origin,
      resumes: value.resumes,
      ...(target === undefined ? {} : { target }),
      ...(review === undefined ? {} : { review }),
      // 読むときも切り詰める理由: 書いたときの上限を、ファイルの中身で外させないため
      ...(typeof prompt === "string" ? { prompt: recordablePrompt(prompt) } : {}),
    });
  }
  return records;
}

// 壊れていたら空で続ける理由: 起動を止めると番頭も手代も動かなくなるため。
// 手代の対応表（session-store）と違って退避しない理由: 失うのは止まった run の再開と知らせだけで、対応表のように既存スレッドの続きを失わないため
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

function readReviewProgress(value: unknown): ReviewProgress | undefined {
  const { report, reviews, fixes, fixing, startedAt, pr, verdict, files, alerts, sensitiveFixPaths, pluginCommit } = (value ?? {}) as Record<string, unknown>;
  if (typeof report !== "string" || !isCount(reviews) || !isCount(fixes) || typeof fixing !== "boolean" || !isCount(startedAt)) return undefined;
  const parsedPr = isPullRequestRef(pr) ? { number: pr.number, url: pr.url, headSha: pr.headSha } : undefined;
  const parsedVerdict = verdict === undefined ? undefined : parseVerdict(verdict);
  return {
    report,
    reviews,
    fixes,
    fixing,
    startedAt,
    ...(parsedPr === undefined ? {} : { pr: parsedPr }),
    ...(parsedVerdict === undefined ? {} : { verdict: parsedVerdict }),
    ...(isStrings(files) ? { files } : {}),
    ...(isStrings(alerts) ? { alerts } : {}),
    ...(isStrings(sensitiveFixPaths) ? { sensitiveFixPaths } : {}),
    ...(typeof pluginCommit === "string" ? { pluginCommit } : {}),
  };
}

function readTarget(value: unknown): RunTarget | undefined {
  const { org, repo } = (value ?? {}) as Record<string, unknown>;
  return typeof org === "string" && typeof repo === "string" ? { org, repo } : undefined;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPullRequestRef(value: unknown): value is PullRequestRef {
  const { number, url, headSha } = (value ?? {}) as Record<string, unknown>;
  return typeof number === "number" && typeof url === "string" && typeof headSha === "string";
}
