import { plainText } from "./persona";

/**
 * プロセスの中で「立ち上げ直しを頼んだ」ことを覚える印。チーフの道具用と回復用の立ち上げ直しで共有し、二重に頼まないため
 */
export class RestartLatch {
  requested = false;
}

export type ChiefToolsRestartDeps = {
  /** 許した変更を効かせる処理がすべて終わるまで待つ */
  idle: () => Promise<void>;
  /** banto-deploy@*.service が動いているか。確かめられなければ投げる */
  deployRunning: () => Promise<boolean>;
  /** banto を立ち上げ直すよう頼む（終わりは待たない） */
  restart: () => Promise<void>;
  /** #main に知らせる。届かなくても投げない */
  notify: (text: string) => Promise<void>;
  latch?: RestartLatch;
};

const DEPLOYING =
  "チーフの道具の変更は許されて記録しましたが、デプロイが動いているので、banto を立ち上げ直していません。banto を立ち上げ直せば効きます。デプロイが終わったら、立ち上げ直しを頼んでください。";

/**
 * 主人が許したチーフの道具の変更を効かせるため、banto を立ち上げ直す。チーフの道具はセッションを始めるときにしか渡せないため。
 * - 許した変更をすべて記録し終えてから頼む: 途中で止めて、ほかの許しの記録を切らないため
 * - デプロイ中は立ち上げ直さない: 監督役の入れ替えやデプロイの途中で banto を止めないため。確かめられないときも、デプロイ中とみなす
 */
export async function restartForChiefTools(deps: ChiefToolsRestartDeps): Promise<"restarted" | "deploying" | "failed" | "already"> {
  await deps.idle();
  if (deps.latch?.requested === true) return "already";
  let deploying: boolean;
  try {
    deploying = await deps.deployRunning();
  } catch {
    deploying = true;
  }
  if (deploying) {
    await deps.notify(DEPLOYING);
    return "deploying";
  }
  try {
    if (deps.latch !== undefined) deps.latch.requested = true;
    await deps.restart();
  } catch (error) {
    if (deps.latch !== undefined) deps.latch.requested = false;
    await deps.notify(
      `チーフの道具の変更は許されて記録しましたが、banto を立ち上げ直せませんでした（${plainText(error instanceof Error ? error.message : String(error))}）。banto を立ち上げ直せば効きます。`,
    );
    return "failed";
  }
  return "restarted";
}

export type RecoveryRestartDeps = {
  idle: () => Promise<void>;
  deployRunning: () => Promise<boolean>;
  restart: () => Promise<void>;
  notify: (text: string) => Promise<void>;
  /** banto が止まり始めたか */
  stopping: () => boolean;
  sleep: (ms: number) => Promise<void>;
  latch: RestartLatch;
  log: (message: string, fields?: Record<string, unknown>) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

const DEFAULT_INITIAL_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 5 * 60_000;

const RECOVERY_DEPLOYING =
  "agent の定義の記録を読み直して最低限の値から抜けるため、banto を立ち上げ直します。デプロイが動いているあいだは待ち、終わったら立ち上げ直します。";

/**
 * 最低限の値から抜けるため（記録が読めるようになった、保留した担当の run を再開できるようになった）、banto を立ち上げ直す。
 * 再開や読み直しの結果をプロセスの中で効かせず、立ち上げ直したあとの起動の確かめに任せる理由:
 * 確かめた時点と動かす時点のあいだに状態が変わりうるのと、主人の返信と二重に再開しうるため。
 * 立ち上げ直せるか止まり始めるまで、間を倍々に（上限つきで）あけて頼み直す。デプロイ中は待ち、知らせは一度だけ出す
 */
export async function restartForRecovery(deps: RecoveryRestartDeps): Promise<"restarted" | "already" | "stopped"> {
  const max = deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  let delay = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  let deployNoticed = false;
  for (;;) {
    if (deps.stopping()) return "stopped";
    if (deps.latch.requested) return "already";
    await deps.idle();
    let deploying: boolean;
    try {
      deploying = await deps.deployRunning();
    } catch {
      deploying = true;
    }
    if (deps.stopping()) return "stopped";
    if (deps.latch.requested) return "already";
    if (deploying) {
      if (!deployNoticed) {
        deployNoticed = true;
        await deps.notify(RECOVERY_DEPLOYING);
      }
    } else {
      try {
        deps.latch.requested = true;
        await deps.restart();
        return "restarted";
      } catch (error) {
        deps.latch.requested = false;
        deps.log("restarting banto to leave the minimum values failed; will retry", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    await deps.sleep(delay);
    delay = Math.min(delay * 2, max);
  }
}

export type ProbedKind = "fresh" | "ok" | "newer" | "corrupt" | "unreadable";

export type UnreadableWatchDeps = {
  /** 記録を読み直して分類だけを返す。書かない */
  probe: () => Promise<ProbedKind>;
  sleep: (ms: number) => Promise<void>;
  stopping: () => boolean;
  now: () => number;
  /** 最後に回復のために立ち上げ直した時刻。state の外（$XDG_RUNTIME_DIR の下）に置く */
  readLastRecovery: () => Promise<number | undefined>;
  writeLastRecovery: (at: number) => Promise<void>;
  restartForRecovery: () => Promise<unknown>;
  notify: (text: string) => Promise<void>;
  log: (message: string, fields?: Record<string, unknown>) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

// 回復の立ち上げ直しを、この間に二度はしない。読めたり読めなかったりして、立ち上げ直しが周期的に続かないようにするため
const RECOVERY_COOLDOWN_MS = 30 * 60_000;
const SUMMARY_INTERVAL_MS = 60 * 60_000;

const CHECK_STEPS =
  "確かめる手順: `journalctl --user -u banto.service` で `agent definitions record` の行を見る。" +
  "state の `agent-definitions-applied.json` と `agent-definitions-written.json`（既定は `~/.local/state/banto/` の下）を `ls -l` で見て、banto を動かすユーザーが読めるかを確かめる。";

const FRESH_TEXT =
  "agent の定義の記録を読み直したところ、印も記録も無くなりました。立ち上げ直すと段 1 の値で動き、主人が狭めた値より広がりうるので、立ち上げ直しません。" +
  "state を初期化したのでなければ、確かめてください。初期化したのなら、banto を立ち上げ直してください。読み直しはやめます。\n" +
  CHECK_STEPS;

const FLAPPING_TEXT =
  "agent の定義の記録が読めたり読めなかったりしているので（30 分以内に一度、回復のために立ち上げ直しています）、もう一度は立ち上げ直さず、読み直しもやめます。最低限の値のまま動きます。" +
  "ファイルを確かめてから、banto を立ち上げ直してください。\n" +
  CHECK_STEPS;

/**
 * 読めない記録（unreadable）を、書かずに読み直し続ける。読めるようになったら（ok・壊れた・新しい版）、回復のために立ち上げ直す。
 * 印も記録も無くなったら（fresh）、立ち上げ直さない: 段 1 の値で動き、主人が狭めた値より、人の確かめなしに広がるため。
 * ログは状態が変わったときと、1 時間ごとの要約だけにする
 */
export async function watchUnreadableRecord(deps: UnreadableWatchDeps): Promise<"restarted" | "fresh" | "flapping" | "stopped"> {
  const max = deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  let delay = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  let attempts = 0;
  let lastSummary = deps.now();
  deps.log("agent definitions record is unreadable; probing it until it can be read");
  for (;;) {
    await deps.sleep(delay);
    delay = Math.min(delay * 2, max);
    if (deps.stopping()) return "stopped";
    const kind = await deps.probe();
    attempts++;
    if (kind === "unreadable") {
      if (deps.now() - lastSummary >= SUMMARY_INTERVAL_MS) {
        deps.log("agent definitions record is still unreadable", { attempts });
        lastSummary = deps.now();
      }
      continue;
    }
    deps.log("agent definitions record changed while probing", { kind, attempts });
    if (kind === "fresh") {
      await deps.notify(FRESH_TEXT);
      return "fresh";
    }
    const last = await deps.readLastRecovery();
    if (last !== undefined && deps.now() - last < RECOVERY_COOLDOWN_MS) {
      await deps.notify(FLAPPING_TEXT);
      return "flapping";
    }
    await deps.writeLastRecovery(deps.now());
    await deps.restartForRecovery();
    return "restarted";
  }
}
