/** 担当を止める時間の区切り（ADR-0032） */
export type ShutdownTimings = {
  /** 止め始めてから、動いている担当が自分で終わるのを待つ時間 */
  drainMs: number;
  /** 担当を中断してから、run が終わるのを待つ時間 */
  abortMs: number;
};

export type ShutdownSteps = {
  /** 動いている担当がすべて終わったら解決する */
  drain: Promise<void>;
  /** 動いている担当の query を中断する */
  abortWorkers: () => void;
  /** 担当やチーフが起こした子のプロセスを止める */
  stopChildren: () => Promise<void>;
};

/** drained は待つうちに終わった、aborted は中断して終わった、forced は中断しても終わらず待ちを打ち切った */
export type ShutdownResult = "drained" | "aborted" | "forced";

/**
 * 動いている担当を、決まった時間のうちに止める。
 * 待ち → 中断 → 子のプロセスの片付けの順にする理由: 承認や相談を取り消された担当はすぐ自分で終わるので、まずそれを待ち、
 * 道具を実行中で合図の届かない担当だけを中断するため。中断に応じない担当がいても、時間で打ち切って子のプロセスを止める
 */
export async function stopWorkers(steps: ShutdownSteps, timings: ShutdownTimings): Promise<ShutdownResult> {
  let result: ShutdownResult = "drained";
  if (!(await settlesWithin(steps.drain, timings.drainMs))) {
    steps.abortWorkers();
    result = (await settlesWithin(steps.drain, timings.abortMs)) ? "aborted" : "forced";
  }
  // 担当が終わっていても片付ける理由: チーフや、終わった担当の CLI が残した MCP サーバーなどの孫が、banto の終わりで親を失って残るため
  await steps.stopChildren().catch((error: unknown) => console.error("stopping child processes failed", { error }));
  return result;
}

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  try {
    return await Promise.race([promise.then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
