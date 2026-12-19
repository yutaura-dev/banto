import { describe, expect, it } from "bun:test";
import type { ApprovalRequest } from "../../src/worker/agent";
import {
  ApprovalDesk,
  canonicalJson,
  ASKED_OWNER,
  pendingDenial,
  type ApprovalOutcome,
  type ApprovalSettlement,
  type ApprovalState,
  type CardRef,
  type Requester,
} from "../../src/worker/approval-desk";

const OWNER = "owner-1";
const MINUTE = 60_000;
const MAIN: Requester = { kind: "main" };
const WORKER: Requester = { kind: "worker", threadId: "thread-1", origin: "delegate" };

type SetupOptions = { initial?: ApprovalState; maxPending?: number; postFails?: boolean; settleFails?: boolean };

function setup({ initial = { pending: [], grants: [] }, maxPending = 20, postFails = false, settleFails = false }: SetupOptions = {}) {
  const clock = { now: 1_000_000 };
  let nextId = 0;
  const posted: { requester: Requester; request: ApprovalRequest }[] = [];
  const settledCards: { card: CardRef; request: ApprovalRequest; outcome: ApprovalOutcome }[] = [];
  const saved: ApprovalState[] = [];
  const settlements: ApprovalSettlement[] = [];
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const cardErrors: unknown[] = [];
  const desk = new ApprovalDesk({
    approverIds: new Set([OWNER]),
    cards: {
      post: async (requester, request) => {
        if (postFails) throw new Error("Slack が落ちています");
        posted.push({ requester, request });
        return { card: { threadId: "card-thread", messageId: `m-${posted.length}` }, url: `https://example.invalid/m-${posted.length}` };
      },
      settle: async (card, request, outcome) => {
        if (settleFails) throw new Error("msg_too_long");
        settledCards.push({ card, request, outcome });
      },
    },
    store: { save: async (state) => void saved.push(structuredClone(state)) },
    initial,
    timeoutMs: 60 * MINUTE,
    maxPending,
    now: () => clock.now,
    newId: () => `a-${++nextId}`,
    onSettled: (settlement) => void settlements.push(settlement),
    log: (event, fields) => void logs.push({ event, fields }),
    onCardError: (error) => void cardErrors.push(error),
  });
  return { desk, clock, posted, settledCards, saved, settlements, logs, cardErrors };
}

describe("canonicalJson", () => {
  it("鍵の順番が違うだけの入力は、同じ文字列になる", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: "s" } })).toBe(canonicalJson({ a: { c: "s", d: [1, { x: 1, y: 2 }] }, b: 1 }));
  });

  it("配列の順番が違えば、違う文字列になる", () => {
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
  });
});

describe("ApprovalDesk", () => {
  describe("承認を求める", () => {
    it("許可が無ければカードを出し、待たずに asked を返す", async () => {
      const { desk, posted } = setup();

      const result = await desk.request(WORKER, "Bash", { command: "rm -rf build" });

      expect(result).toEqual({ kind: "asked", id: "a-1", url: "https://example.invalid/m-1" });
      expect(posted).toEqual([{ requester: WORKER, request: { id: "a-1", toolName: "Bash", input: { command: "rm -rf build" } } }]);
    });

    it("決着していない同じ中身の承認があれば、カードを重ねて出さない", async () => {
      const { desk, posted } = setup();
      await desk.request(WORKER, "Bash", { command: "rm -rf build" });

      const again = await desk.request(WORKER, "Bash", { command: "rm -rf build" });

      expect(again).toEqual({ kind: "already-asked", id: "a-1" });
      expect(posted).toHaveLength(1);
    });

    it("同じ中身でも、求めた相手が違えば別のカードを出す", async () => {
      const { desk, posted } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });

      await desk.request(MAIN, "Bash", { command: "ls" });

      expect(posted).toHaveLength(2);
    });

    it("決着していないカードが上限に達していたら、カードを出さずに断る", async () => {
      const { desk, posted, logs } = setup({ maxPending: 2 });
      await desk.request(WORKER, "Bash", { command: "a" });
      await desk.request(WORKER, "Bash", { command: "b" });

      const result = await desk.request(WORKER, "Bash", { command: "c" });

      expect(result).toEqual({ kind: "too-many", limit: 2 });
      expect(posted).toHaveLength(2);
      expect(logs.at(-1)).toEqual({ event: "refused", fields: { requester: "worker:thread-1", toolName: "Bash", pending: 2, limit: 2 } });
    });

    it("カードを出せなければ、承認待ちに残さずに失敗を返す", async () => {
      const { desk } = setup({ postFails: true });

      const result = await desk.request(WORKER, "Bash", { command: "ls" });

      expect(result).toEqual({ kind: "card-failed", error: "Slack が落ちています" });
      expect(desk.pendingCount()).toBe(0);
    });

    it("カードを出したら、承認待ちとして記録し、件数をログに出す", async () => {
      const { desk, saved, logs } = setup();

      await desk.request(WORKER, "Bash", { command: "ls" });

      expect(saved.at(-1)?.pending).toEqual([
        {
          id: "a-1",
          requester: WORKER,
          toolName: "Bash",
          input: { command: "ls" },
          card: { threadId: "card-thread", messageId: "m-1" },
          askedAt: 1_000_000,
          expiresAt: 1_000_000 + 60 * MINUTE,
        },
      ]);
      expect(logs).toEqual([{ event: "asked", fields: { id: "a-1", requester: "worker:thread-1", toolName: "Bash", askedAt: new Date(1_000_000).toISOString(), pending: 1 } }]);
    });
  });

  describe("主人が答える", () => {
    it("主人が許可すると、カードを書き換え、相手に allow を知らせる", async () => {
      const { desk, settledCards, settlements } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });

      const result = await desk.decide("a-1", OWNER, "allow");

      expect(result).toBe("accepted");
      expect(settledCards).toEqual([
        { card: { threadId: "card-thread", messageId: "m-1" }, request: { id: "a-1", toolName: "Bash", input: { command: "ls" } }, outcome: { kind: "allow", by: OWNER } },
      ]);
      expect(settlements).toEqual([{ id: "a-1", requester: WORKER, toolName: "Bash", input: { command: "ls" }, outcome: { kind: "allow", by: OWNER } }]);
      expect(desk.pendingCount()).toBe(0);
    });

    it("カードの書き換えに失敗しても、決着と知らせは止めず、失敗を知らせる", async () => {
      const { desk, settlements, cardErrors } = setup({ settleFails: true });
      await desk.request(WORKER, "Bash", { command: "ls" });

      expect(await desk.decide("a-1", OWNER, "allow")).toBe("accepted");

      expect(settlements).toHaveLength(1);
      expect(cardErrors).toHaveLength(1);
      expect((await desk.request(WORKER, "Bash", { command: "ls" })).kind).toBe("granted");
    });

    it("主人以外の操作は受け付けず、承認待ちのまま残す", async () => {
      const { desk, settlements } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });

      expect(await desk.decide("a-1", "someone-else", "allow")).toBe("not-approver");

      expect(settlements).toEqual([]);
      expect(desk.pendingCount()).toBe(1);
    });

    it("知らない ID や、決着済みの ID への操作は unknown を返す", async () => {
      const { desk } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "deny");

      expect(await desk.decide("a-1", OWNER, "allow")).toBe("unknown");
      expect(await desk.decide("a-9", OWNER, "allow")).toBe("unknown");
    });

    it("決着したら、出した時刻とかかった時間をログに出す", async () => {
      const { desk, clock, logs } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      clock.now += 5 * MINUTE;

      await desk.decide("a-1", OWNER, "deny");

      expect(logs.at(-1)).toEqual({
        event: "settled",
        fields: { id: "a-1", requester: "worker:thread-1", toolName: "Bash", outcome: "deny", askedAt: new Date(1_000_000).toISOString(), elapsedMs: 5 * MINUTE, pending: 0 },
      });
    });
  });

  describe("許可を使う", () => {
    it("許可のあと、同じ相手が同じ中身で呼ぶと 1 回だけ通る", async () => {
      const { desk, posted } = setup();
      await desk.request(WORKER, "Edit", { file_path: "a.ts", old_string: "x", new_string: "y" });
      await desk.decide("a-1", OWNER, "allow");

      const first = await desk.request(WORKER, "Edit", { new_string: "y", old_string: "x", file_path: "a.ts" });
      const second = await desk.request(WORKER, "Edit", { file_path: "a.ts", old_string: "x", new_string: "y" });

      expect(first).toEqual({ kind: "granted", id: "a-1" });
      expect(second).toEqual({ kind: "asked", id: "a-2", url: "https://example.invalid/m-2" });
      expect(posted).toHaveLength(2);
    });

    it("中身が少しでも違えば、許可は効かず、もう一度カードを出す", async () => {
      const { desk } = setup();
      await desk.request(WORKER, "Bash", { command: "rm -rf build" });
      await desk.decide("a-1", OWNER, "allow");

      const result = await desk.request(WORKER, "Bash", { command: "rm -rf build/" });

      expect(result.kind).toBe("asked");
    });

    it("道具の名前が違えば、許可は効かない", async () => {
      const { desk } = setup();
      await desk.request(WORKER, "Write", { file_path: "a.ts", content: "x" });
      await desk.decide("a-1", OWNER, "allow");

      expect((await desk.request(WORKER, "Edit", { file_path: "a.ts", content: "x" })).kind).toBe("asked");
    });

    it("別の相手の許可は使えない", async () => {
      const { desk } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "allow");

      expect((await desk.request({ kind: "worker", threadId: "thread-2", origin: "delegate" }, "Bash", { command: "ls" })).kind).toBe("asked");
      expect((await desk.request(MAIN, "Bash", { command: "ls" })).kind).toBe("asked");
    });

    it("拒否された中身は通らず、もう一度カードを出す", async () => {
      const { desk } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "deny");

      expect((await desk.request(WORKER, "Bash", { command: "ls" })).kind).toBe("asked");
    });

    it("許可は、期限を過ぎると使えない", async () => {
      const { desk, clock } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "allow");
      clock.now += 60 * MINUTE + 1;

      expect((await desk.request(WORKER, "Bash", { command: "ls" })).kind).toBe("asked");
    });

    it("許可を使ったら記録から消し、ログに出す", async () => {
      const { desk, saved, logs } = setup();
      await desk.request(WORKER, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "allow");

      await desk.request(WORKER, "Bash", { command: "ls" });

      expect(saved.at(-1)?.grants).toEqual([]);
      expect(logs.at(-1)).toEqual({ event: "grant-used", fields: { id: "a-1", requester: "worker:thread-1", toolName: "Bash", pending: 0 } });
    });

    it("許可には入力の本文を残さない", async () => {
      const { desk, saved } = setup();
      await desk.request(WORKER, "Write", { file_path: "a.ts", content: "secret-ish" });

      await desk.decide("a-1", OWNER, "allow");

      expect(JSON.stringify(saved.at(-1)?.grants)).not.toContain("secret-ish");
      expect(saved.at(-1)?.pending).toEqual([]);
    });
  });

  describe("期限", () => {
    it("期限を過ぎたカードは、見回りで expired にし、相手に知らせる", async () => {
      const { desk, clock, settledCards, settlements } = setup();
      await desk.request(MAIN, "Bash", { command: "ls" });
      clock.now += 60 * MINUTE;

      await desk.expire();

      expect(settledCards.map((card) => card.outcome)).toEqual([{ kind: "expired" }]);
      expect(settlements).toEqual([{ id: "a-1", requester: MAIN, toolName: "Bash", input: { command: "ls" }, outcome: { kind: "expired" } }]);
      expect(desk.pendingCount()).toBe(0);
    });

    it("期限の前のカードは、見回りでもそのまま残す", async () => {
      const { desk, clock, settlements } = setup();
      await desk.request(MAIN, "Bash", { command: "ls" });
      clock.now += 60 * MINUTE - 1;

      await desk.expire();

      expect(settlements).toEqual([]);
      expect(desk.pendingCount()).toBe(1);
    });

    it("期限を過ぎた許可は、見回りで記録から消してログに出す", async () => {
      const { desk, clock, saved, logs } = setup();
      await desk.request(MAIN, "Bash", { command: "ls" });
      await desk.decide("a-1", OWNER, "allow");
      clock.now += 60 * MINUTE;

      await desk.expire();

      expect(saved.at(-1)?.grants).toEqual([]);
      expect(logs.at(-1)).toEqual({ event: "grant-expired", fields: { id: "a-1", requester: "main", toolName: "Bash", pending: 0 } });
    });
  });

  describe("再起動", () => {
    it("記録から読んだ承認待ちは、主人がボタンを押せば決着し、許可も使える", async () => {
      const first = setup();
      await first.desk.request(WORKER, "Bash", { command: "ls" });
      const restarted = setup({ initial: first.saved.at(-1) });

      expect(await restarted.desk.decide("a-1", OWNER, "allow")).toBe("accepted");
      expect(restarted.settledCards.map((card) => card.card)).toEqual([{ threadId: "card-thread", messageId: "m-1" }]);
      expect(await restarted.desk.request(WORKER, "Bash", { command: "ls" })).toEqual({ kind: "granted", id: "a-1" });
    });

    it("記録から読んだ許可も、1 回だけ使える", async () => {
      const first = setup();
      await first.desk.request(MAIN, "mcp__banto__deploy", { sha: "a".repeat(40) });
      await first.desk.decide("a-1", OWNER, "allow");
      const restarted = setup({ initial: first.saved.at(-1) });

      expect((await restarted.desk.request(MAIN, "mcp__banto__deploy", { sha: "a".repeat(40) })).kind).toBe("granted");
      expect((await restarted.desk.request(MAIN, "mcp__banto__deploy", { sha: "a".repeat(40) })).kind).toBe("asked");
    });
  });

  it("相手ごとの承認待ちの件数を数えられる", async () => {
    const { desk } = setup();
    await desk.request(WORKER, "Bash", { command: "a" });
    await desk.request(WORKER, "Bash", { command: "b" });
    await desk.request(MAIN, "Bash", { command: "c" });

    expect(desk.pendingCount(WORKER)).toBe(2);
    expect(desk.pendingCount({ kind: "worker", threadId: "thread-1", origin: "owner" })).toBe(2);
    expect(desk.pendingCount(MAIN)).toBe(1);
    expect(desk.pendingCount()).toBe(3);
  });
});

describe("pendingDenial", () => {
  it("カードを出したときは、決めた文に承認の ID と続け方を添える", () => {
    const text = pendingDenial({ kind: "asked", id: "a-1" }, "続け方");

    expect(text.startsWith(ASKED_OWNER)).toBe(true);
    expect(text).toContain("a-1");
    expect(text).toContain("続け方");
  });

  it("同じ中身の承認を求め済みのときも、待たずにほかを進めるよう伝える", () => {
    const text = pendingDenial({ kind: "already-asked", id: "a-1" }, "続け方");

    expect(text).toContain("すでに主人に求めています");
    expect(text).toContain("ほかにできることを先に進めてください");
    expect(text).toContain("続け方");
  });

  it("上限で断ったときは、行っていないことと上限の数を伝える", () => {
    expect(pendingDenial({ kind: "too-many", limit: 20 }, "続け方")).toContain("20 件");
  });

  it("カードを出せなかったときは、行っていないことと理由を伝える", () => {
    expect(pendingDenial({ kind: "card-failed", error: "Slack が落ちています" }, "続け方")).toContain("Slack が落ちています");
  });
});
