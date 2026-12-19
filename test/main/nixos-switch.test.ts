import { describe, expect, it } from "bun:test";
import { createNixosSwitchHandler } from "../../src/main/nixos-switch";
import type { ApprovalOutcome } from "../../src/worker/approval";

const HEAD = "a".repeat(40);

type SetupOptions = { head?: string; outcome?: ApprovalOutcome; running?: string[]; startFails?: boolean };

function setup({ head = HEAD, outcome = { kind: "allow", by: "owner-1" }, running = [], startFails = false }: SetupOptions = {}) {
  const asked: string[] = [];
  const started: string[] = [];
  const nixosSwitch = createNixosSwitchHandler({
    mainHead: async () => head,
    askOwner: async (sha) => {
      asked.push(sha);
      return outcome;
    },
    switcher: {
      isWatching: (sha) => running.includes(sha),
      start: async (sha) => {
        if (startFails) throw new Error("Access denied");
        started.push(sha);
      },
    },
  });
  return { nixosSwitch, asked, started };
}

describe("createNixosSwitchHandler", () => {
  it("NixOS 設定の main の先頭の sha で、主人が許可したら switch の unit を始める", async () => {
    const { nixosSwitch, asked, started } = setup();

    const result = await nixosSwitch({ sha: HEAD });

    expect(asked).toEqual([HEAD]);
    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("始めたら、終わると <nixos-switch-report> が届くことをチーフに返す", async () => {
    const { nixosSwitch } = setup();

    const result = await nixosSwitch({ sha: HEAD });

    expect(JSON.stringify(result.content)).toContain("<nixos-switch-report>");
  });

  it("main の先頭と違う sha は、主人に尋ねずに断る", async () => {
    const { nixosSwitch, asked, started } = setup();

    const result = await nixosSwitch({ sha: "b".repeat(40) });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(HEAD);
  });

  it("40 桁の sha でなければ、main の先頭を見る前に断る", async () => {
    const { nixosSwitch, asked, started } = setup({ head: "main; rm -rf /" });

    const result = await nixosSwitch({ sha: "main; rm -rf /" });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("main の先頭を確かめられなければ、主人に尋ねずに理由を返す", async () => {
    const nixosSwitch = createNixosSwitchHandler({
      mainHead: async () => {
        throw new Error("could not resolve host");
      },
      askOwner: async () => ({ kind: "allow", by: "owner-1" }),
      switcher: { isWatching: () => false, start: async () => {} },
    });

    const result = await nixosSwitch({ sha: HEAD });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("could not resolve host");
  });

  it("同じ sha の switch を見張っている途中なら、主人に尋ねずに断る", async () => {
    const { nixosSwitch, asked, started } = setup({ running: [HEAD] });

    const result = await nixosSwitch({ sha: HEAD });

    expect(asked).toEqual([]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("主人が断ったら、switch を始めずに断られたことを返す", async () => {
    const { nixosSwitch, started } = setup({ outcome: { kind: "deny", by: "owner-1" } });

    const result = await nixosSwitch({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("主人が拒否しました");
  });

  it("unit を始められなければ、理由を返す", async () => {
    const { nixosSwitch } = setup({ startFails: true });

    const result = await nixosSwitch({ sha: HEAD });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Access denied");
  });
});
