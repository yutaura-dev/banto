import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ApprovalState, ApprovalStore, Grant, PendingApproval, Requester } from "./approval-desk";

export type FileApprovalStoreOptions = { onCorrupt?: (error: unknown) => void };

/**
 * 決着していない承認のカードと、主人が出した許可をファイルに残す（ADR-0027）。
 * 残す理由: 再起動のあとも、カードのボタンが効き、許可が使えるようにするため
 */
export class FileApprovalStore implements ApprovalStore {
  // 書き込みを 1 本に並べる理由: 同じ一時ファイルを同時に書くと、あとの rename が前の中身を消すことがあるため
  private writing: Promise<void> = Promise.resolve();

  private constructor(private readonly path: string) {}

  static async open(path: string, options: FileApprovalStoreOptions = {}): Promise<{ store: FileApprovalStore; state: ApprovalState }> {
    const onCorrupt = options.onCorrupt ?? ((error) => console.warn("approvals file is broken; starting empty", { path, error }));
    return { store: new FileApprovalStore(path), state: await readState(path, onCorrupt) };
  }

  save(state: ApprovalState): Promise<void> {
    const content = JSON.stringify(state, null, 2);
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

// 壊れていたら空で続ける理由: 失うのはカードのボタンと許可だけで、どちらも呼び直せばカードが出直す（閉じる側に倒れる）。
// 起動を止めると、番頭も手代も動かなくなるため
async function readState(path: string, onCorrupt: (error: unknown) => void): Promise<ApprovalState> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pending: [], grants: [] };
    throw error;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`approvals is not an object: ${path}`);
    const { pending, grants } = parsed as Record<string, unknown>;
    return {
      pending: (Array.isArray(pending) ? pending : []).filter(isPendingApproval),
      grants: (Array.isArray(grants) ? grants : []).filter(isGrant),
    };
  } catch (error) {
    onCorrupt(error);
    return { pending: [], grants: [] };
  }
}

function isRequester(value: unknown): value is Requester {
  const { kind, threadId, origin } = (value ?? {}) as Record<string, unknown>;
  if (kind === "main") return true;
  return kind === "worker" && typeof threadId === "string" && (origin === "delegate" || origin === "owner");
}

function isPendingApproval(value: unknown): value is PendingApproval {
  const { id, requester, toolName, input, card, askedAt, expiresAt } = (value ?? {}) as Record<string, unknown>;
  const { threadId, messageId } = (card ?? {}) as Record<string, unknown>;
  return (
    typeof id === "string" &&
    isRequester(requester) &&
    typeof toolName === "string" &&
    typeof input === "object" &&
    input !== null &&
    !Array.isArray(input) &&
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
