/** process のうち、最後の守りを付けるのに使う部分。 */
export type GuardedProcess = { on(event: "unhandledRejection" | "uncaughtException", listener: (reason: unknown) => void): unknown };

export type ProcessGuardDeps = {
  log: (message: string, error: unknown) => void;
  exit: (code: number) => void;
};

/**
 * どこにも受け止められなかった失敗の扱い（ADR-0016）。
 * - unhandledRejection は続ける: ほとんどが外とのやり取り（投稿など）の失敗で、落とすと動いている手代がみな止まるため
 * - uncaughtException は終える: 状態が半端なまま残っているかもしれないため。systemd が立ち上げ直す
 */
export function installProcessGuards(proc: GuardedProcess, { log, exit }: ProcessGuardDeps): void {
  proc.on("unhandledRejection", (reason) => log("unhandled rejection; keeping banto running", reason));
  proc.on("uncaughtException", (error) => {
    log("uncaught exception; exiting so that systemd restarts banto", error);
    exit(1);
  });
}
