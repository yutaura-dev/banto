import { readdir, readFile } from "node:fs/promises";

/** startTime は /proc/<pid>/stat の starttime（起動からの clock tick）。PID の使い回しを見分けるのに使う */
export type ProcessEntry = { pid: number; ppid: number; startTime: number };

export type StopDescendantsOptions = {
  /** SIGTERM のあと、SIGKILL を送るまで待つ時間 */
  graceMs: number;
  /** 待つあいだに、子孫が残っているかを確かめる間隔。みな終われば待ちを打ち切る */
  pollMs?: number;
  readTable?: () => Promise<ProcessEntry[]>;
  kill?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  sleep?: (ms: number) => Promise<void>;
};

/** /proc/<pid>/stat の 1 行を読む。名前（2 つ目の欄）は空白や括弧を含みうるので、最後の ")" の後ろから数える */
export function parseStat(line: string): ProcessEntry | undefined {
  const close = line.lastIndexOf(")");
  const pid = Number.parseInt(line, 10);
  if (close < 0 || Number.isNaN(pid)) return undefined;
  // ")" の後ろは state(3) ppid(4) … starttime(22) と並ぶ
  const fields = line.slice(close + 2).split(" ");
  const ppid = Number(fields[1]);
  const startTime = Number(fields[19]);
  if (!Number.isInteger(ppid) || !Number.isInteger(startTime)) return undefined;
  return { pid, ppid, startTime };
}

/** 終わって親の回収を待つだけのプロセス。止める相手にも、待つ相手にも数えない */
export function isZombie(line: string): boolean {
  return line.slice(line.lastIndexOf(")") + 2, line.lastIndexOf(")") + 3) === "Z";
}

export async function readProcessTable(): Promise<ProcessEntry[]> {
  const names = await readdir("/proc");
  const entries = await Promise.all(
    names
      .filter((name) => /^\d+$/.test(name))
      // 読めないものを飛ばす理由: 一覧を取ってから読むまでに終わったプロセスは、stat が消えているため
      .map((name) => readFile(`/proc/${name}/stat`, "utf8").then((line) => (isZombie(line) ? undefined : parseStat(line)), () => undefined)),
  );
  return entries.filter((entry): entry is ProcessEntry => entry !== undefined);
}

/** root の子・孫・その先をすべて返す。root は含めない */
export function descendants(root: number, table: readonly ProcessEntry[]): ProcessEntry[] {
  const children = new Map<number, ProcessEntry[]>();
  for (const entry of table) children.set(entry.ppid, [...(children.get(entry.ppid) ?? []), entry]);
  const found: ProcessEntry[] = [];
  const queue = [root];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    for (const child of children.get(pid) ?? []) {
      found.push(child);
      queue.push(child.pid);
    }
  }
  return found;
}

/**
 * root の子孫に SIGTERM を送り、待っても残るものに SIGKILL を送る。
 * SIGKILL の相手を最初に見た子孫から選ぶ理由: 親が先に終わった孫は init に引き取られ、root からたどれなくなるため。
 * 開始時刻も照らす理由: 待つあいだに終わった PID が別のプロセスに使い回されていたら、無関係なプロセスを止めてしまうため
 */
export async function stopDescendants(root: number, options: StopDescendantsOptions): Promise<{ terminated: number; killed: number }> {
  const readTable = options.readTable ?? readProcessTable;
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const send = (pid: number, signal: "SIGTERM" | "SIGKILL"): void => {
    try {
      kill(pid, signal);
    } catch {
      // 送る前に終わっていたプロセスは、止める必要がない
    }
  };

  const targets = descendants(root, await readTable());
  if (targets.length === 0) return { terminated: 0, killed: 0 };
  for (const target of targets) send(target.pid, "SIGTERM");
  const pollMs = options.pollMs ?? 200;
  const alive = async (): Promise<ProcessEntry[]> => {
    const now = new Map((await readTable()).map((entry) => [entry.pid, entry.startTime]));
    return targets.filter((target) => now.get(target.pid) === target.startTime);
  };
  for (let waited = 0; waited < options.graceMs; waited += pollMs) {
    await sleep(Math.min(pollMs, options.graceMs - waited));
    if ((await alive()).length === 0) break;
  }

  const remaining = await alive();
  for (const target of remaining) send(target.pid, "SIGKILL");
  return { terminated: targets.length, killed: remaining.length };
}
