import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";

const run = promisify(execFile);

// diff の出力の上限。大きな生成物を抱えた worktree でも、承認のたびにメモリを使い切らないため
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * worktree の状態を 1 つの値にする（ADR-0027）。HEAD、git status、追跡しているファイルの HEAD からの差分のハッシュ。
 * 承認の中身に含め、カードを出したあとに作業場所が変われば許可を効かせないために使う。
 * status だけにしない理由: すでに変更済みのファイルの中身がさらに変わっても、status の行は同じままだから。
 * 読めなければ "unavailable" を返す。カードは出せるが、状態で突き合わせられないことを表す
 */
export async function worktreeState(cwd: string): Promise<string> {
  try {
    const git = (...args: string[]) => run("git", args, { cwd, maxBuffer: MAX_BUFFER, encoding: "buffer" }).then(({ stdout }) => stdout);
    const [head, status, diff] = await Promise.all([git("rev-parse", "HEAD"), git("status", "--porcelain=v1", "-z"), git("diff", "HEAD", "--binary")]);
    const hash = createHash("sha256");
    for (const part of [head, status, diff]) hash.update(part).update("\0");
    return hash.digest("hex");
  } catch {
    return "unavailable";
  }
}
