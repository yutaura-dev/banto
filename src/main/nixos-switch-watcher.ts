import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { escape } from "./prompt";

export type NixosSwitchOutcome = "succeeded" | "failed" | "timed-out";

/** systemctl show の ActiveState / Result / InvocationID */
export type SwitchUnitState = { activeState: string; result: string; invocationId: string };

export type SwitchUnit = {
  state: (sha: string) => Promise<SwitchUnitState>;
  /** nixos-switch@<sha>.service を始める。終わりは待たない */
  start: (sha: string) => Promise<void>;
  journalTail: (sha: string, invocationId: string) => Promise<string>;
};

/**
 * 見張りの途中。before は始める前の InvocationID、seen は始めたあとに見た今回の InvocationID
 */
export type PendingSwitch = { sha: string; before: string; seen?: string; startedAt: number };

export type PendingSwitchStore = {
  load: () => Promise<PendingSwitch[]>;
  save: (pending: readonly PendingSwitch[]) => Promise<void>;
};

export type NixosSwitchWatcherDeps = {
  unit: SwitchUnit;
  store: PendingSwitchStore;
  /** 番頭のセッションに押し込む */
  push: (text: string) => void;
  /** 失敗したときの journal の末尾（伏せたあと）を会話の場に出す */
  reportFailure: (sha: string, log: string) => Promise<void>;
  redact: (text: string) => string;
  clock: { now: () => number; sleep: (ms: number) => Promise<void> };
  intervalMs: number;
  timeoutMs: number;
  log?: (message: string, fields: Record<string, unknown>) => void;
};

const FINISHED_STATES: ReadonlySet<string> = new Set(["inactive", "failed"]);
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * 主人が承認した nixos-switch@<sha>.service の終わりを見張り、<nixos-switch-report> を番頭に渡す（ADR-0020）。
 *
 * 前の起動と今回を InvocationID で見分ける理由: 同じ sha の unit が前に失敗していると、始めた直後はまだ
 * 前の起動の ActiveState=failed が見えていて、それを今回の結果と取り違えるため。
 *
 * D-Bus の PropertiesChanged を購読せず数秒おきに systemctl show を見る理由: switch は数分かかり数秒の遅れは
 * 問題にならず、購読するには D-Bus の依存を足すことになるため。
 */
export class NixosSwitchWatcher {
  private readonly watching = new Map<string, PendingSwitch>();
  private saving: Promise<void> = Promise.resolve();
  private stopped = false;
  private readonly log: (message: string, fields: Record<string, unknown>) => void;

  constructor(private readonly deps: NixosSwitchWatcherDeps) {
    this.log = deps.log ?? ((message, fields) => console.warn(message, fields));
  }

  isWatching(sha: string): boolean {
    return this.watching.has(sha);
  }

  async start(sha: string): Promise<{ done: Promise<void> }> {
    const before = (await this.deps.unit.state(sha)).invocationId;
    const pending: PendingSwitch = { sha, before, startedAt: this.deps.clock.now() };
    // 始める前に残す理由: 始めた直後に banto が止まっても、立ち上がり直したあとに見張りを続けられるようにするため
    this.watching.set(sha, pending);
    await this.save();
    try {
      await this.deps.unit.start(sha);
    } catch (error) {
      this.watching.delete(sha);
      await this.save();
      throw error;
    }
    return { done: this.watch(pending) };
  }

  /** 記録に残っていた見張りを続ける。banto が立ち上がり直したときに呼ぶ */
  async resume(): Promise<Promise<void>[]> {
    const pending = await this.deps.store.load();
    return pending.filter(({ sha }) => !this.watching.has(sha)).map((entry) => {
      this.watching.set(entry.sha, entry);
      return this.watch(entry);
    });
  }

  /** 見張りをやめる。記録は残すので、立ち上がり直したあとに resume で続く */
  stop(): void {
    this.stopped = true;
  }

  private async watch(pending: PendingSwitch): Promise<void> {
    const deadline = pending.startedAt + this.deps.timeoutMs;
    while (!this.stopped) {
      if (this.deps.clock.now() >= deadline) return this.finish(pending, "timed-out");
      try {
        const state = await this.deps.unit.state(pending.sha);
        const outcome = judge(pending, state);
        if (outcome !== undefined) return this.finish(pending, outcome, state.invocationId || pending.seen || "");
        if (state.invocationId !== "" && state.invocationId !== pending.before && state.invocationId !== pending.seen) {
          pending.seen = state.invocationId;
          await this.save();
        }
      } catch (error) {
        // 一度読めなかっただけで見張りをやめない理由: systemctl の一時的な失敗で、知らせが番頭に届かなくなるため
        this.log("nixos switch state check failed", { sha: pending.sha, error });
      }
      await this.deps.clock.sleep(this.deps.intervalMs);
    }
  }

  private async finish(pending: PendingSwitch, outcome: NixosSwitchOutcome, invocationId = ""): Promise<void> {
    // 渡す前に消す理由: 消せないまま渡すと、立ち上がり直すたびに同じ知らせを番頭に渡すため
    this.watching.delete(pending.sha);
    await this.save().catch((error: unknown) => this.log("nixos switch pending save failed", { error }));
    if (outcome === "failed") await this.reportFailure(pending.sha, invocationId);
    this.deps.push(formatNixosSwitchReport(pending.sha, outcome));
  }

  private async reportFailure(sha: string, invocationId: string): Promise<void> {
    let log: string;
    try {
      log = await this.deps.unit.journalTail(sha, invocationId);
    } catch (error) {
      log = `journal を読めませんでした: ${error instanceof Error ? error.message : String(error)}`;
    }
    await this.deps.reportFailure(sha, this.deps.redact(log)).catch((error: unknown) => this.log("nixos switch failure report failed", { sha, error }));
  }

  private save(): Promise<void> {
    // つなげて書く理由: 見張りが並ぶと書き込みが重なり、古い中身で上書きしうるため
    const snapshot = [...this.watching.values()].map((entry) => ({ ...entry }));
    this.saving = this.saving.catch(() => {}).then(() => this.deps.store.save(snapshot));
    return this.saving;
  }
}

function judge(pending: PendingSwitch, state: SwitchUnitState): NixosSwitchOutcome | undefined {
  const { activeState, result, invocationId } = state;
  if (!FINISHED_STATES.has(activeState)) return undefined;
  if (invocationId !== "" && invocationId !== pending.before) {
    return activeState === "inactive" && result === "success" ? "succeeded" : "failed";
  }
  // 動いているのを見た起動の記録が消えていれば、成功として扱う。成功した oneshot の unit は systemd が
  // 片付けて InvocationID が消えるが、失敗した unit は reset-failed するまで failed のまま残るため
  if (pending.seen !== undefined && invocationId !== pending.seen) return "succeeded";
  return undefined;
}

/** systemctl show -p ActiveState -p Result -p InvocationID の出力を読む。行の順は -p の順と限らないので、名前で読む */
export function parseUnitState(stdout: string): SwitchUnitState {
  const values = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return { activeState: values.get("ActiveState") ?? "", result: values.get("Result") ?? "", invocationId: values.get("InvocationID") ?? "" };
}

export function formatNixosSwitchReport(sha: string, outcome: NixosSwitchOutcome): string {
  return `<nixos-switch-report sha="${escape(sha)}" outcome="${escape(outcome)}" />`;
}

export class FilePendingSwitchStore implements PendingSwitchStore {
  constructor(private readonly path: string) {}

  async load(): Promise<PendingSwitch[]> {
    let content: string;
    try {
      content = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed: unknown = JSON.parse(content);
    return Array.isArray(parsed) ? parsed.filter(isPendingSwitch) : [];
  }

  async save(pending: readonly PendingSwitch[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    // 一時ファイルから rename する理由: 書いている途中で止まると、壊れた中身が残って見張りを続けられなくなるため
    await writeFile(`${this.path}.tmp`, JSON.stringify(pending));
    await rename(`${this.path}.tmp`, this.path);
  }
}

function isPendingSwitch(value: unknown): value is PendingSwitch {
  if (typeof value !== "object" || value === null) return false;
  const { sha, before, seen, startedAt } = value as Record<string, unknown>;
  return (
    typeof sha === "string" &&
    FULL_SHA.test(sha) &&
    typeof before === "string" &&
    (seen === undefined || typeof seen === "string") &&
    typeof startedAt === "number"
  );
}
