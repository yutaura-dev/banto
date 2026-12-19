import { describe, expect, it } from "bun:test";
import { createNixosSwitchHandler } from "../../src/main/nixos-switch";
import type { RequestResult } from "../../src/worker/approval-desk";

const HEAD = "a".repeat(40);

type SetupOptions = { head?: string; result?: RequestResult; running?: string[]; startFails?: boolean };

function setup({ head = HEAD, result = { kind: "granted", id: "a-1" }, running = [], startFails = false }: SetupOptions = {}) {
  const asked: string[] = [];
  const started: string[] = [];
  const state = { head, result };
  const nixosSwitch = createNixosSwitchHandler({
    mainHead: async () => state.head,
    requestApproval: async (input) => {
      asked.push(String(input.sha));
      return state.result;
    },
    switcher: {
      isWatching: (sha) => running.includes(sha),
      start: async (sha) => {
        if (startFails) throw new Error("Access denied");
        started.push(sha);
      },
    },
  });
  return { nixosSwitch, asked, started, state };
}

describe("createNixosSwitchHandler", () => {
  it("NixOS 設定の main の先頭の sha で、主人が許可したら switch の unit を始める", async () => {
    const { nixosSwitch, asked, started } = setup();

    const result = await nixosSwitch({ sha: HEAD });

    expect(asked).toEqual([HEAD]);
    expect(started).toEqual([HEAD]);
    expect(result.isError).toBeUndefined();
  });

  it("始めたら、終わると <nixos-switch-report> が届くことを番頭に返す", async () => {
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
      requestApproval: async () => ({ kind: "granted", id: "a-1" }),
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

  it("許可が無ければ、待たずにカードを出したことと、許可が届いたら同じ sha で呼び直すことを返し、switch を始めない", async () => {
    const { nixosSwitch, started } = setup({ result: { kind: "asked", id: "a-1" } });

    const result = await nixosSwitch({ sha: HEAD });

    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("主人に承認を求めました");
    expect(JSON.stringify(result.content)).toContain("<approval-result>");
    expect(JSON.stringify(result.content)).toContain("同じ sha");
  });

  it("許可のあとに呼び直したとき、main の先頭が動いていれば、許可を使わずに断る", async () => {
    const { nixosSwitch, started, asked, state } = setup({ result: { kind: "asked", id: "a-1" } });
    await nixosSwitch({ sha: HEAD });
    state.head = "b".repeat(40);
    state.result = { kind: "granted", id: "a-1" };

    const result = await nixosSwitch({ sha: HEAD });

    expect(asked).toEqual([HEAD]);
    expect(started).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("unit を始められなければ、理由を返す", async () => {
    const { nixosSwitch } = setup({ startFails: true });

    const result = await nixosSwitch({ sha: HEAD });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("Access denied");
  });
});
