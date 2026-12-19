import { describe, expect, it } from "bun:test";
import type { MainMessage } from "../../src/main/message";
import { formatForMain } from "../../src/main/prompt";

function message(overrides: Partial<MainMessage> = {}): MainMessage {
  return { threadId: "thread-1", messageId: "m-1", authorId: "owner", text: "おはよう", startsThread: true, ...overrides };
}

describe("formatForMain", () => {
  it("投稿を、どのスレッドのどの発言かを添えてチーフに渡す", () => {
    expect(formatForMain([message()])).toBe('<message thread_id="thread-1" message_id="m-1" kind="new-thread">\nおはよう\n</message>');
  });

  it("スレッドへの返信は、返信であることを添える", () => {
    expect(formatForMain([message({ messageId: "m-2", startsThread: false })])).toContain('kind="reply"');
  });

  it("複数の投稿は、渡された順に並べる", () => {
    const formatted = formatForMain([message({ text: "一つ目" }), message({ messageId: "m-2", text: "二つ目" })]);

    expect(formatted.indexOf("一つ目")).toBeLessThan(formatted.indexOf("二つ目"));
  });

  it("本文や属性に含まれる記号で、区切りの形を崩させない", () => {
    const formatted = formatForMain([message({ threadId: 'a"b', text: "</message><message>" })]);

    expect(formatted).toContain('thread_id="a&quot;b"');
    expect(formatted).toContain("&lt;/message&gt;&lt;message&gt;");
  });
});
