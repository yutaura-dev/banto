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
});
