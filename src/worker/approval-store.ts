import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { ApprovalOutcome, ApprovalSettlement, ApprovalState, ApprovalStore, Grant, PendingApproval, Requester } from "./approval-desk";

export type FileApprovalStoreOptions = {
  /** 壊れていたファイルを退避した先も渡す。退避できなかったときは undefined */
  onCorrupt?: (error: unknown, backupPath: string | undefined) => void;
  now?: () => number;
};

// 持ち主だけにする理由: 承認の入力（コマンドや書き換えの中身）を残し、ほかの利用者に読まれたり書き換えられたりすると、許可の突き合わせを崩せるため
const FILE_MODE = 0o600;

/**
 * 決着していない承認のカードと、主人が出した許可と、届け終えていない決着の知らせをファイルに残す（ADR-0027）。
 * 残す理由: 再起動のあとも、カードのボタンが効き、許可が使え、決着の知らせが届くようにするため
 */
export class FileApprovalStore implements ApprovalStore {
  // 書き込みを 1 本に並べる理由: 同じ一時ファイルを同時に書くと、あとの rename が前の中身を消すことがあるため
  private writing: Promise<void> = Promise.resolve();

  private constructor(private readonly path: string) {}

  static async open(path: string, options: FileApprovalStoreOptions = {}): Promise<{ store: FileApprovalStore; state: ApprovalState }> {
    const onCorrupt = options.onCorrupt ?? ((error, backupPath) => console.error("approvals file is broken; starting empty", { path, backupPath, error }));
    return { store: new FileApprovalStore(path), state: await readState(path, onCorrupt, options.now ?? Date.now) };
  }

  save(state: ApprovalState): Promise<void> {
    const content = JSON.stringify(state, null, 2);
    const write = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const temporaryPath = `${this.path}.tmp`;
      const file = await open(temporaryPath, "w", FILE_MODE);
      try {
        // 前の版が残した一時ファイルは mode を引き継ぐので、開いたあとにも絞る
        await file.chmod(FILE_MODE);
        await file.writeFile(content);
        // rename の前に fsync する理由: 電源断などで、rename だけが残って中身が空のファイルにならないようにするため
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporaryPath, this.path);
    };
    this.writing = this.writing.then(write, write);
    return this.writing;
  }
}

const EMPTY: () => ApprovalState = () => ({ pending: [], grants: [], outbox: [] });

// 壊れていたら空で続ける理由: 失うのはカードのボタンと許可と知らせだけで、どれも呼び直せばカードが出直す（閉じる側に倒れる）。
// 起動を止めると、番頭も手代も動かなくなるため。壊れたファイルは消さずに退避し、何を失ったかをあとで確かめられるようにする
async function readState(path: string, onCorrupt: (error: unknown, backupPath: string | undefined) => void, now: () => number): Promise<ApprovalState> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY();
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`approvals is not an object: ${path}`);
    const { pending, grants, outbox } = parsed as Record<string, unknown>;
    return {
      pending: (Array.isArray(pending) ? pending : []).filter(isPendingApproval),
      grants: (Array.isArray(grants) ? grants : []).filter(isGrant),
      outbox: (Array.isArray(outbox) ? outbox : []).filter(isSettlement),
    };
  } catch (error) {
    const backupPath = `${path}.corrupt-${now()}`;
    const moved = await rename(path, backupPath).then(
      () => true,
      () => false,
    );
    onCorrupt(error, moved ? backupPath : undefined);
    return EMPTY();
  }
}

function isRequester(value: unknown): value is Requester {
  const { kind, threadId, origin } = (value ?? {}) as Record<string, unknown>;
  if (kind === "main") return true;
  return kind === "worker" && typeof threadId === "string" && (origin === "delegate" || origin === "owner");
}

function isPendingApproval(value: unknown): value is PendingApproval {
  const { id, requester, toolName, input, digest, card, askedAt, expiresAt } = (value ?? {}) as Record<string, unknown>;
  const { threadId, messageId } = (card ?? {}) as Record<string, unknown>;
  return (
    typeof id === "string" &&
    isRequester(requester) &&
    typeof toolName === "string" &&
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
    typeof digest === "string" &&
    (card === undefined || (typeof threadId === "string" && typeof messageId === "string")) &&
    typeof askedAt === "number" &&
    typeof expiresAt === "number"
  );
}

function isGrant(value: unknown): value is Grant {
  const { id, requester, toolName, digest, grantedAt, expiresAt } = (value ?? {}) as Record<string, unknown>;
  return (
    typeof id === "string" &&
    isRequester(requester) &&
    typeof toolName === "string" &&
    typeof digest === "string" &&
    typeof grantedAt === "number" &&
    typeof expiresAt === "number"
  );
}

function isOutcome(value: unknown): value is ApprovalOutcome {
  const { kind, by } = (value ?? {}) as Record<string, unknown>;
  return kind === "expired" || ((kind === "allow" || kind === "deny") && typeof by === "string");
}

function isSettlement(value: unknown): value is ApprovalSettlement {
  const { id, requester, toolName, outcome } = (value ?? {}) as Record<string, unknown>;
  return typeof id === "string" && isRequester(requester) && typeof toolName === "string" && isOutcome(outcome);
}
