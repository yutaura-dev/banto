import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { descendants, isZombie, parseStat, readProcessTable, stopDescendants, type ProcessEntry } from "../src/process-tree";

const TABLE: ProcessEntry[] = [
  { pid: 1, ppid: 0, startTime: 1 },
  { pid: 100, ppid: 1, startTime: 10 },
  { pid: 101, ppid: 100, startTime: 11 },
  { pid: 102, ppid: 101, startTime: 12 },
  { pid: 103, ppid: 102, startTime: 13 },
  { pid: 200, ppid: 1, startTime: 20 },
  { pid: 201, ppid: 200, startTime: 21 },
];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("descendants", () => {
  it("孫やその先まで含めた子孫を返し、根と無関係なプロセスは含めない", () => {
    expect(descendants(100, TABLE).map((entry) => entry.pid).sort()).toEqual([101, 102, 103]);
  });

  it("子のないプロセスには空を返す", () => {
    expect(descendants(103, TABLE)).toEqual([]);
  });
});

describe("parseStat", () => {
  it("名前に空白や括弧を含むプロセスでも、親の PID と開始時刻を読む", () => {
    const stat = "4242 (npm exec (chrome) x) S 4200 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0";

    expect(parseStat(stat)).toEqual({ pid: 4242, ppid: 4200, startTime: 987654 });
  });

  it("終わって回収を待つだけのプロセスを見分ける", () => {
    expect(isZombie("4242 (sleep) Z 4200 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654")).toBe(true);
    expect(isZombie("4242 (a) Z) S 4200 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654")).toBe(false);
  });

  it("形の崩れた行は読まない", () => {
    expect(parseStat("garbage")).toBeUndefined();
  });
});

describe("stopDescendants", () => {
  it("子孫に SIGTERM を送り、待ったあとも残るものにだけ SIGKILL を送る", async () => {
    const sent: { pid: number; signal: string }[] = [];
    let reads = 0;
    const result = await stopDescendants(100, {
      graceMs: 0,
      readTable: async () => (reads++ === 0 ? TABLE : TABLE.filter((entry) => entry.pid !== 101)),
      kill: (pid, signal) => void sent.push({ pid, signal }),
      sleep: async () => {},
    });

    expect(sent.filter((call) => call.signal === "SIGTERM").map((call) => call.pid).sort()).toEqual([101, 102, 103]);
    expect(sent.filter((call) => call.signal === "SIGKILL").map((call) => call.pid).sort()).toEqual([102, 103]);
    expect(result).toEqual({ terminated: 3, killed: 2 });
  });

  it("親が先に終わって親が変わった子孫にも、SIGKILL を送る", async () => {
    const sent: { pid: number; signal: string }[] = [];
    let reads = 0;
    const orphaned = TABLE.filter((entry) => entry.pid !== 101 && entry.pid !== 102).map((entry) => (entry.pid === 103 ? { ...entry, ppid: 1 } : entry));
    await stopDescendants(100, {
      graceMs: 0,
      readTable: async () => (reads++ === 0 ? TABLE : orphaned),
      kill: (pid, signal) => void sent.push({ pid, signal }),
      sleep: async () => {},
    });

    expect(sent.filter((call) => call.signal === "SIGKILL").map((call) => call.pid)).toEqual([103]);
  });

  it("待つあいだに PID が別のプロセスに使い回されたら、そのプロセスには SIGKILL を送らない", async () => {
    const sent: { pid: number; signal: string }[] = [];
    let reads = 0;
    const reused = TABLE.map((entry) => (entry.pid === 103 ? { pid: 103, ppid: 1, startTime: 999 } : entry));
    await stopDescendants(100, {
      graceMs: 0,
      readTable: async () => (reads++ === 0 ? TABLE : reused),
      kill: (pid, signal) => void sent.push({ pid, signal }),
      sleep: async () => {},
    });

    expect(sent.filter((call) => call.signal === "SIGKILL").map((call) => call.pid).sort()).toEqual([101, 102]);
  });

  it("子孫が無ければ、待たずに終わる", async () => {
    let slept = false;
    const result = await stopDescendants(103, {
      graceMs: 1_000,
      readTable: async () => TABLE,
      kill: () => {},
      sleep: async () => void (slept = true),
    });

    expect(result).toEqual({ terminated: 0, killed: 0 });
    expect(slept).toBe(false);
  });

  it("SIGTERM のあと子孫がみな終われば、待ちを打ち切って SIGKILL を送らない", async () => {
    const sent: string[] = [];
    let reads = 0;
    let slept = 0;
    await stopDescendants(100, {
      graceMs: 5_000,
      pollMs: 100,
      readTable: async () => (reads++ === 0 ? TABLE : TABLE.filter((entry) => ![101, 102, 103].includes(entry.pid))),
      kill: (_pid, signal) => void sent.push(signal),
      sleep: async (ms) => void (slept += ms),
    });

    expect(sent.filter((signal) => signal === "SIGKILL")).toEqual([]);
    expect(slept).toBeLessThan(5_000);
  });

  it("実際に起こした孫のプロセスまで止める", async () => {
    const shell = spawn("sh", ["-c", "sleep 30 & sleep 30 & wait"], { stdio: "ignore" });
    const root = shell.pid ?? 0;
    let children: ProcessEntry[] = [];
    for (let attempt = 0; attempt < 50 && children.length < 2; attempt++) {
      await Bun.sleep(20);
      children = descendants(root, await readProcessTable());
    }
    expect(children.length).toBe(2);

    await stopDescendants(root, { graceMs: 200 });

    expect(children.filter((child) => alive(child.pid))).toEqual([]);
    shell.kill("SIGKILL");
  });
});
