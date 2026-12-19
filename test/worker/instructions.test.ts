import { describe, expect, it } from "bun:test";
import { WORKER_INSTRUCTIONS } from "../../src/worker/instructions";

describe("手代の役割の文", () => {
  it(".env*.local は読めず、key の確かめには env_keys の道具を使うと伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain(".env*.local");
    expect(WORKER_INSTRUCTIONS).toContain("mcp__banto__env_keys");
  });

  it("書き込めるのは worktree の中だけだと伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("書き込めるのは作業ディレクトリ（このスレッドの worktree）の中だけです");
  });

  it("Bash の sandbox に断られた操作やホストを、別の手で回り込まず主人に相談するよう伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("sandbox");
    expect(WORKER_INSTRUCTIONS).toContain("dangerouslyDisableSandbox");
  });

  it("主人の承認を求めて断られたら、待たずにほかを進め、やることが無ければ何を待っているかを書いて終えると伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("主人に承認を求めました");
    expect(WORKER_INSTRUCTIONS).toContain("ほかにできることを先に進め");
    expect(WORKER_INSTRUCTIONS).toContain("何の承認を待っているか");
    expect(WORKER_INSTRUCTIONS).toContain("sleep");
  });

  it("許可は同じ入力の 1 回だけに効き、決着はスレッドの続きとして届くと伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("同じ入力");
    expect(WORKER_INSTRUCTIONS).toContain("続きとして");
  });

  it("許可は 30 分で切れ、作業場所の状態が変わると効かないと伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("30 分");
    expect(WORKER_INSTRUCTIONS).toContain("作業場所の状態");
  });

  it("決着の知らせは記録で、主人の新しい指示ではないと伝える", () => {
    expect(WORKER_INSTRUCTIONS).toContain("主人の新しい指示ではありません");
  });
});
