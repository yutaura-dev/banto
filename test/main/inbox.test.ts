import { describe, expect, it } from "bun:test";
import { MainInbox } from "../../src/main/inbox";
import type { MainMessage } from "../../src/main/message";

const OWNER = "owner-1";

function message(overrides: Partial<MainMessage> = {}): MainMessage {
  return { threadId: "thread-1", messageId: "m-1", authorId: OWNER, text: "おはよう", startsThread: true, ...overrides };
}

function setup() {
  const pushed: { text: string; threadId: string; origin: string }[] = [];
  const cursors: string[] = [];
  const inbox = new MainInbox({
    trustedAuthorIds: new Set([OWNER]),
    session: { push: (text, threadId, origin) => void pushed.push({ text, threadId, origin }) },
    state: { saveCursor: async (cursor) => void cursors.push(cursor) },
  });
  return { inbox, pushed, cursors };
}

describe("MainInbox", () => {
  it("主人の投稿を整えて番頭に渡し、最後に読んだ位置を保存する", async () => {
    const { inbox, pushed, cursors } = setup();

    await inbox.receive([message()]);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.text).toContain("おはよう");
    expect(pushed[0]?.threadId).toBe("thread-1");
    expect(cursors).toEqual(["m-1"]);
  });

  it("主人の投稿は、出どころを主人として番頭に渡す", async () => {
    const { inbox, pushed } = setup();

    await inbox.receive([message()]);

    expect(pushed[0]?.origin).toBe("owner");
  });

  it("止まっていた間の複数の投稿は、1 回にまとめて渡し、承認を出すスレッドは最後の投稿のものにする", async () => {
    const { inbox, pushed, cursors } = setup();

    await inbox.receive([message({ text: "一つ目" }), message({ threadId: "thread-2", messageId: "m-2", text: "二つ目" })]);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]?.text).toContain("一つ目");
    expect(pushed[0]?.text).toContain("二つ目");
    expect(pushed[0]?.threadId).toBe("thread-2");
    expect(cursors).toEqual(["m-2"]);
  });

  it("主人以外の投稿と空の投稿は番頭に渡さないが、読んだ位置は進める", async () => {
    const { inbox, pushed, cursors } = setup();

    await inbox.receive([message({ authorId: "someone" }), message({ messageId: "m-2", text: "  " })]);

    expect(pushed).toEqual([]);
    expect(cursors).toEqual(["m-2"]);
  });

  it("一度渡した投稿が再び届いても、番頭には渡さない", async () => {
    const { inbox, pushed } = setup();

    await inbox.receive([message()]);
    await inbox.receive([message(), message({ messageId: "m-2", text: "次" })]);

    expect(pushed).toHaveLength(2);
    expect(pushed[1]?.text).not.toContain("おはよう");
    expect(pushed[1]?.text).toContain("次");
  });

  it("何も届いていなければ、何もしない", async () => {
    const { inbox, pushed, cursors } = setup();

    await inbox.receive([]);

    expect(pushed).toEqual([]);
    expect(cursors).toEqual([]);
  });
});
