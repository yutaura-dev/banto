import { readFile, rm } from "node:fs/promises";
import { escape } from "./prompt";

export type DeployOutcome = "deployed" | "check-failed" | "rolled-back" | "broken";

export type DeployResult = { sha: string; outcome: DeployOutcome; running: string; finishedAt: string };

export type DeployResultWatcherDeps = {
  /** 監督役（deploy/banto-deploy）がデプロイの終わりに書く結果のファイル */
  path: string;
  push: (text: string) => void;
  log?: (message: string, fields: Record<string, unknown>) => void;
};

const OUTCOMES: ReadonlySet<string> = new Set<DeployOutcome>(["deployed", "check-failed", "rolled-back", "broken"]);
const FULL_SHA = /^[0-9a-f]{40}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * 監督役が残したデプロイの結果を、<deploy-report> として番頭のセッションに渡す（ADR-0012）。
 * 結果のファイルがあるときだけ渡すので、クラッシュからの復帰などデプロイ以外の再起動では何も渡さない。
 */
export class DeployResultWatcher {
  private checking: Promise<void> | undefined;
  private readonly log: (message: string, fields: Record<string, unknown>) => void;

  constructor(private readonly deps: DeployResultWatcherDeps) {
    this.log = deps.log ?? ((message, fields) => console.warn(message, fields));
  }

  /** 結果のファイルがあれば渡して消す。確かめている途中に呼ばれたら、その確かめが終わるのを待つだけにする。 */
  check(): Promise<void> {
    // 重ねて読まない理由: 2 つの確かめが消す前に同じファイルを読むと、番頭に同じ知らせが二度届くため
    this.checking ??= this.take().finally(() => (this.checking = undefined));
    return this.checking;
  }

  private async take(): Promise<void> {
    let content: string;
    try {
      content = await readFile(this.deps.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    // 渡す前に消す理由: 消せないまま渡すと、確かめるたびに同じ知らせを番頭に渡し続けるため
    await rm(this.deps.path, { force: true });
    const result = parseDeployResult(content);
    if (result === undefined) {
      this.log("deploy result ignored", { path: this.deps.path });
      return;
    }
    this.deps.push(formatDeployReport(result));
  }
}

export function parseDeployResult(content: string): DeployResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { sha, outcome, running, finishedAt } = parsed as Record<string, unknown>;
  if (typeof sha !== "string" || !FULL_SHA.test(sha)) return undefined;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) return undefined;
  if (typeof running !== "string" || (running !== "" && !FULL_SHA.test(running))) return undefined;
  if (typeof finishedAt !== "string" || !ISO_TIME.test(finishedAt)) return undefined;
  return { sha, outcome: outcome as DeployOutcome, running, finishedAt };
}

export function formatDeployReport({ sha, outcome, running, finishedAt }: DeployResult): string {
  return `<deploy-report sha="${escape(sha)}" outcome="${escape(outcome)}" running="${escape(running)}" finished_at="${escape(finishedAt)}" />`;
}
