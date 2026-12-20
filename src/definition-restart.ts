import { plainText } from "./persona";

/**
 * プロセスの中で「立ち上げ直しを頼んだ」ことを覚える印。チーフの道具用と回復用の立ち上げ直しで共有し、二重に頼まないため。
 * 頼んだ時刻を持つ理由: 頼んだのに止まり始めないとき、印を立てたままにして、ほかの経路の立ち上げ直しまで止めないため
 */
export class RestartLatch {
  requestedAt: number | undefined;

  get requested(): boolean {
    return this.requestedAt !== undefined;
  }

  request(at: number): void {
    this.requestedAt = at;
  }

  release(): void {
    this.requestedAt = undefined;
  }
}

export type RestartDeps = {
  /** 許した変更を効かせる処理がすべて終わるまで待つ */
  idle: () => Promise<void>;
  /** banto-deploy@*.service が動いているか。確かめられなければ投げる */
  deployRunning: () => Promise<boolean>;
  /** banto を立ち上げ直すよう頼む（終わりは待たない） */
  restart: () => Promise<void>;
  /** #main に知らせる。届かなくても投げない */
  notify: (text: string) => Promise<void>;
  /** banto が止まり始めたか */
  stopping: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  latch: RestartLatch;
  log: (message: string, fields?: Record<string, unknown>) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

export type RestartResult = "restarted" | "already" | "stopped" | "stuck" | "gave-up";

const DEFAULT_INITIAL_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 5 * 60_000;
// 頼んでから止まり始めるまでの目安。systemctl の --no-block の restart は、ふつう数秒で SIGTERM が届く
const STUCK_AFTER_MS = 3 * 60_000;
const SUMMARY_INTERVAL_MS = 60 * 60_000;
// デプロイを待つ上限。デプロイはふつう数分で終わるので、これを超えたら人に任せる
const WAIT_LIMIT_MS = 2 * 60 * 60_000;

const MANUAL_RESTART = "手で立ち上げ直すときは `systemctl --user restart banto.service` を実行してください。";

type RestartTexts = { deploying: string; unknown: string; late: string; failed: (error: string) => string };

const CHIEF_TOOLS_TEXTS: RestartTexts = {
  deploying: "チーフの道具の変更は許されて記録しました。デプロイが動いているので、終わるのを待ってから banto を立ち上げ直します。",
  unknown: "チーフの道具の変更は許されて記録しました。デプロイが動いているかを確かめられないので、確かめられるまで待ってから banto を立ち上げ直します。",
  late: `チーフの道具の変更を効かせるための立ち上げ直しを、2 時間待ちましたが、デプロイが終わらないか、動いているかを確かめられません。待つのをやめるので、手で立ち上げ直してください。${MANUAL_RESTART}`,
  failed: (error) => `チーフの道具の変更は許されて記録しましたが、banto を立ち上げ直せませんでした（${error}）。間を置いて頼み直します。${MANUAL_RESTART}`,
};

const RECOVERY_TEXTS: RestartTexts = {
  deploying: "agent の定義の記録を読み直して最低限の値から抜けるため、banto を立ち上げ直します。デプロイが動いているので、終わるのを待ってから立ち上げ直します。",
  unknown: "agent の定義の記録を読み直して最低限の値から抜けるため、banto を立ち上げ直します。デプロイが動いているかを確かめられないので、確かめられるまで待ちます。",
  late: `最低限の値から抜けるための立ち上げ直しを、2 時間待ちましたが、デプロイが終わらないか、動いているかを確かめられません。待つのをやめるので、手で立ち上げ直してください。${MANUAL_RESTART}`,
  failed: (error) => `最低限の値から抜けるため banto を立ち上げ直そうとしましたが、できませんでした（${error}）。間を置いて頼み直します。${MANUAL_RESTART}`,
};

const STUCK_TEXT = `banto の立ち上げ直しを頼みましたが、数分たっても止まり始めません。立ち上げ直しの印を外しました。${MANUAL_RESTART}`;

/**
 * 主人が許したチーフの道具の変更を効かせるため、banto を立ち上げ直す。チーフの道具はセッションを始めるときにしか渡せないため。
 * 許した変更をすべて記録し終えてから頼む: 途中で止めて、ほかの許しの記録を切らないため
 */
export function restartForChiefTools(deps: RestartDeps): Promise<RestartResult> {
  return restartWhenReady(deps, CHIEF_TOOLS_TEXTS);
}

/**
 * 最低限の値から抜けるため（記録が読めるようになった、保留した担当の run を再開できるようになった）、banto を立ち上げ直す。
 * 再開や読み直しの結果をプロセスの中で効かせず、立ち上げ直したあとの起動の確かめに任せる理由:
 * 確かめた時点と動かす時点のあいだに状態が変わりうるのと、主人の返信と二重に再開しうるため
 */
export function restartForRecovery(deps: RestartDeps): Promise<RestartResult> {
  return restartWhenReady(deps, RECOVERY_TEXTS);
}

/**
 * デプロイが動いていないときに立ち上げ直す。デプロイ中（確かめられないときも含む）は、監督役の入れ替えやデプロイの途中で banto を止めないよう待つ。
 * - 待つ理由ごとに一度だけ知らせ、1 時間ごとに要約を log に出し、2 時間を超えたら手で立ち上げ直すよう知らせてやめる
 * - 立ち上げ直しに失敗したら、初めての失敗だけ知らせ、間を倍々に（上限つきで）あけて頼み直す
 * - 頼んだのに止まり始めなければ、印を外して知らせる
 */
async function restartWhenReady(deps: RestartDeps, texts: RestartTexts): Promise<RestartResult> {
  const max = deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  let delay = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const started = deps.now();
  let lastSummary = started;
  const noticed = new Set<"deploy" | "unknown">();
  let failureNoticed = false;
  for (;;) {
    if (deps.stopping()) return "stopped";
    if (deps.latch.requested) return "already";
    await deps.idle();
    let waitingFor: "deploy" | "unknown" | undefined;
    try {
      waitingFor = (await deps.deployRunning()) ? "deploy" : undefined;
    } catch {
      waitingFor = "unknown";
    }
    if (deps.stopping()) return "stopped";
    if (deps.latch.requested) return "already";
    if (waitingFor !== undefined) {
      if (!noticed.has(waitingFor)) {
        noticed.add(waitingFor);
        await deps.notify(waitingFor === "deploy" ? texts.deploying : texts.unknown);
      }
      if (deps.now() - started >= WAIT_LIMIT_MS) {
        await deps.notify(texts.late);
        deps.log("gave up waiting to restart banto", { waitingFor, minutes: Math.round((deps.now() - started) / 60_000) });
        return "gave-up";
      }
      if (deps.now() - lastSummary >= SUMMARY_INTERVAL_MS) {
        deps.log("still waiting to restart banto", { waitingFor, minutes: Math.round((deps.now() - started) / 60_000) });
        lastSummary = deps.now();
      }
    } else {
      try {
        deps.latch.request(deps.now());
        await deps.restart();
        return await confirmStopping(deps);
      } catch (error) {
        deps.latch.release();
        const message = error instanceof Error ? error.message : String(error);
        deps.log("restarting banto failed; will retry", { error: message });
        if (!failureNoticed) {
          failureNoticed = true;
          await deps.notify(texts.failed(plainText(message)));
        }
      }
    }
    await deps.sleep(delay);
    delay = Math.min(delay * 2, max);
  }
}

async function confirmStopping(deps: RestartDeps): Promise<RestartResult> {
  await deps.sleep(STUCK_AFTER_MS);
  if (deps.stopping()) return "restarted";
  const at = deps.latch.requestedAt;
  if (at === undefined || deps.now() - at < STUCK_AFTER_MS) return "restarted";
  deps.latch.release();
  deps.log("banto did not start stopping after the restart was requested; released the latch");
  await deps.notify(STUCK_TEXT);
  return "stuck";
}

export type ProbedKind = "fresh" | "ok" | "newer" | "corrupt" | "unreadable";

export type UnreadableWatchDeps = {
  /** 記録を読み直して分類だけを返す。書かない */
  probe: () => Promise<ProbedKind>;
  sleep: (ms: number) => Promise<void>;
  stopping: () => boolean;
  now: () => number;
  /** 最後に回復のために立ち上げ直した時刻。state の外（$XDG_RUNTIME_DIR の下）に置く。置く場所が無ければ "unavailable" */
  readLastRecovery: () => Promise<number | undefined | "unavailable">;
  writeLastRecovery: (at: number) => Promise<void>;
  restartForRecovery: () => Promise<unknown>;
  notify: (text: string) => Promise<void>;
  log: (message: string, fields?: Record<string, unknown>) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
};

// 回復の立ち上げ直しを、この間に二度はしない。読めたり読めなかったりして、立ち上げ直しが周期的に続かないようにするため
const RECOVERY_COOLDOWN_MS = 30 * 60_000;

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

const NO_RUNTIME_DIR_TEXT =
  "agent の定義の記録が読めるようになりましたが、回復の時刻を置く場所（$XDG_RUNTIME_DIR）が無いので、立ち上げ直しが周期的に続いていないかを確かめられません。自動では立ち上げ直さず、最低限の値のまま動きます。" +
  "ファイルを確かめてから、banto を立ち上げ直してください。\n" +
  CHECK_STEPS;

function stampWriteFailedText(error: string): string {
  return (
    `agent の定義の記録が読めるようになりましたが、回復の時刻を残せないので（${error}）、立ち上げ直しが周期的に続いていないかを確かめられません。自動では立ち上げ直さず、最低限の値のまま動きます。` +
    "ファイルを確かめてから、banto を立ち上げ直してください。\n" +
    CHECK_STEPS
  );
}

/**
 * 読めない記録（unreadable）を、書かずに読み直し続ける。読めるようになったら（ok・壊れた・新しい版）、回復のために立ち上げ直す。
 * 印も記録も無くなったら（fresh）、立ち上げ直さない: 段 1 の値で動き、主人が狭めた値より、人の確かめなしに広がるため。
 * 周期を確かめられないとき（時刻を置く場所が無い・書けない）も立ち上げ直さない。どの失敗でも投げない（banto を落とさないため）。
 * ログは状態が変わったときと、1 時間ごとの要約だけにする
 */
export async function watchUnreadableRecord(deps: UnreadableWatchDeps): Promise<"restarted" | "fresh" | "flapping" | "unrecorded" | "stopped"> {
  const max = deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  let delay = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  let attempts = 0;
  let lastSummary = deps.now();
  deps.log("agent definitions record is unreadable; probing it until it can be read");
  for (;;) {
    await deps.sleep(delay);
    delay = Math.min(delay * 2, max);
    if (deps.stopping()) return "stopped";
    let kind: ProbedKind;
    try {
      kind = await deps.probe();
    } catch (error) {
      deps.log("probing the agent definitions record failed; treating it as unreadable", { error: errorText(error) });
      kind = "unreadable";
    }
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
    const last = await deps.readLastRecovery().catch(() => "unavailable" as const);
    if (last === "unavailable") {
      await deps.notify(NO_RUNTIME_DIR_TEXT);
      return "unrecorded";
    }
    // 今より先の時刻は退ける: 書き換えられた値で、回復の立ち上げ直しを止められないようにするため
    if (last !== undefined && last <= deps.now() && deps.now() - last < RECOVERY_COOLDOWN_MS) {
      await deps.notify(FLAPPING_TEXT);
      return "flapping";
    }
    try {
      await deps.writeLastRecovery(deps.now());
    } catch (error) {
      deps.log("recording the recovery time failed; not restarting automatically", { error: errorText(error) });
      await deps.notify(stampWriteFailedText(plainText(errorText(error))));
      return "unrecorded";
    }
    await deps.restartForRecovery();
    return "restarted";
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
