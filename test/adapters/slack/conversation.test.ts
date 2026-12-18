import { describe, expect, it } from "bun:test";
import { SlackConversation, type PostMessage } from "../../../src/adapters/slack/conversation";

function recorder() {
  const posts: Parameters<PostMessage>[0][] = [];
  const postMessage: PostMessage = async (args) => void posts.push(args);
  return { posts, postMessage };
}

describe("SlackConversation", () => {
  it("返信を、スレッド ID が指すチャンネルのスレッドに Markdown で投稿する", async () => {
    const { posts, postMessage } = recorder();

    await new SlackConversation(postMessage).reply("C-worker:100.000", "**終わりました**");

    expect(posts).toEqual([{ channel: "C-worker", thread_ts: "100.000", markdown_text: "**終わりました**" }]);
  });

  it("投稿 1 件の上限を超える返信は、順に分けて投稿する", async () => {
    const { posts, postMessage } = recorder();
    const long = Array.from({ length: 3 }, (_, i) => String(i).repeat(8)).join("\n");

    await new SlackConversation(postMessage, 10).reply("C-worker:100.000", long);

    expect(posts.map((post) => post.markdown_text)).toEqual(["00000000", "11111111", "22222222"]);
  });
});
