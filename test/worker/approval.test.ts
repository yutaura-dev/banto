import { describe, expect, it } from "bun:test";
import { ApprovalBook, denialMessage } from "../../src/worker/approval";

const OWNER = "owner-1";

describe("ApprovalBook", () => {
  it("主人が許可すると、待っている側に許可が届く", async () => {
    const book = new ApprovalBook(new Set([OWNER]));
    const waiting = book.wait("a-1");

    const result = book.decide("a-1", OWNER, "allow");

    expect(result).toBe("accepted");
    expect(await waiting).toEqual({ kind: "allow", by: OWNER });
  });

  it("主人が拒否すると、待っている側に拒否が届く", async () => {
    const book = new ApprovalBook(new Set([OWNER]));
    const waiting = book.wait("a-1");

    book.decide("a-1", OWNER, "deny");

    expect(await waiting).toEqual({ kind: "deny", by: OWNER });
  });

  it("主人以外の操作は受け付けず、待ち続ける", async () => {
    const book = new ApprovalBook(new Set([OWNER]));
    const waiting = book.wait("a-1");

    expect(book.decide("a-1", "someone-else", "allow")).toBe("not-approver");
    book.decide("a-1", OWNER, "deny");

    expect(await waiting).toEqual({ kind: "deny", by: OWNER });
  });

  it("一度決まった承認は、あとから変えられない", async () => {
    const book = new ApprovalBook(new Set([OWNER]));
    const waiting = book.wait("a-1");
    book.decide("a-1", OWNER, "deny");

    expect(book.decide("a-1", OWNER, "allow")).toBe("unknown");
    expect(await waiting).toEqual({ kind: "deny", by: OWNER });
  });

  it("待っていない承認への操作は受け付けない", () => {
    const book = new ApprovalBook(new Set([OWNER]));

    expect(book.decide("missing", OWNER, "allow")).toBe("unknown");
  });

  it("期限が来たら、期限切れとして終わる", async () => {
    const book = new ApprovalBook(new Set([OWNER]));

    const outcome = await book.wait("a-1", { timeoutMs: 5 });

    expect(outcome).toEqual({ kind: "expired" });
    expect(book.decide("a-1", OWNER, "allow")).toBe("unknown");
  });

  it("中断されたら、期限切れとして終わる", async () => {
    const book = new ApprovalBook(new Set([OWNER]));
    const controller = new AbortController();
    const waiting = book.wait("a-1", { signal: controller.signal });

    controller.abort();

    expect(await waiting).toEqual({ kind: "expired" });
  });

  it("取り消すと、待っている承認はすべて取り消しとして終わり、あとからの判断は受け付けない", async () => {
    const book = new ApprovalBook(new Set(["owner-1"]));
    const first = book.wait("a-1");
    const second = book.wait("a-2");

    book.cancelAll();

    expect(await first).toEqual({ kind: "cancelled" });
    expect(await second).toEqual({ kind: "cancelled" });
    expect(book.decide("a-1", "owner-1", "allow")).toBe("unknown");
  });
});

describe("denialMessage", () => {
  it("再起動で取り消したときは、立ち上がり直したあとに続きから再開するので、ここで止めて終えるよう手代に伝える", () => {
    const message = denialMessage({ kind: "cancelled" });

    expect(message).toContain("再開");
    expect(message).toContain("止めて");
  });
});
