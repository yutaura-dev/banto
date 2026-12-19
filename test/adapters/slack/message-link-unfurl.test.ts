import { describe, expect, it } from "bun:test";
import { MessageLinkUnfurl } from "../../../src/adapters/slack/message-link-unfurl";

const WORKSPACE = "https://example.slack.com/";
const CARD_LINK = "https://example.slack.com/archives/C123/p1700000000000200?thread_ts=1700000000.000100&cid=C123";

function fakeChat() {
  const calls: Record<string, unknown>[] = [];
  const postMessage = async (args: Record<string, unknown>) => {
    calls.push(args);
    return { ok: true, ts: "1.0" };
  };
  return { calls, client: { chat: { postMessage } } };
}

function installed(workspaceUrl: string | undefined) {
  const { client, calls } = fakeChat();
  const unfurl = new MessageLinkUnfurl(() => workspaceUrl);
  unfurl.install(client);
  return { client, calls, unfurl };
}

describe("MessageLinkUnfurl", () => {
  it("許した投稿が自分のワークスペースのメッセージのリンクを含むと、unfurl_links を true にする", async () => {
    const { client, calls, unfurl } = installed(WORKSPACE);

    await unfurl.allow(() => client.chat.postMessage({ channel: "C-main", markdown_text: `承認待ちです: ${CARD_LINK}`, unfurl_links: false }));

    expect(calls[0]).toMatchObject({ unfurl_links: true });
  });

  it("text で送る投稿のリンクも見る", async () => {
    const { client, calls, unfurl } = installed(WORKSPACE);

    await unfurl.allow(() => client.chat.postMessage({ channel: "C-main", text: `<${CARD_LINK}|カード>`, unfurl_links: false }));

    expect(calls[0]).toMatchObject({ unfurl_links: true });
  });

  it("メッセージのリンクが無い投稿は、渡されたとおりに送る", async () => {
    const { client, calls, unfurl } = installed(WORKSPACE);

    await unfurl.allow(() =>
      client.chat.postMessage({ channel: "C-main", markdown_text: "PR です https://github.com/o/r/pull/1", unfurl_links: false }),
    );

    expect(calls[0]).toMatchObject({ unfurl_links: false });
  });

  it("別のワークスペースのメッセージのリンクでは unfurl しない", async () => {
    const { client, calls, unfurl } = installed(WORKSPACE);

    await unfurl.allow(() =>
      client.chat.postMessage({ channel: "C-main", markdown_text: "https://other.slack.com/archives/C9/p1700000000000200", unfurl_links: false }),
    );

    expect(calls[0]).toMatchObject({ unfurl_links: false });
  });

  it("ワークスペースの URL が分かるまでは unfurl しない", async () => {
    const { client, calls, unfurl } = installed(undefined);

    await unfurl.allow(() => client.chat.postMessage({ channel: "C-main", markdown_text: CARD_LINK, unfurl_links: false }));

    expect(calls[0]).toMatchObject({ unfurl_links: false });
  });

  it("許していない投稿は、メッセージのリンクを含んでいても unfurl しない", async () => {
    const { client, calls } = installed(WORKSPACE);

    await client.chat.postMessage({ channel: "C-worker", markdown_text: CARD_LINK, unfurl_links: false });

    expect(calls[0]).toMatchObject({ unfurl_links: false });
  });

  it("await をはさんだ先の投稿にも、許しが引き継がれる", async () => {
    const { client, calls, unfurl } = installed(WORKSPACE);
    const post = unfurl.allowing(async (text: string) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await client.chat.postMessage({ channel: "C-main", markdown_text: text, unfurl_links: false });
    });

    await post(CARD_LINK);

    expect(calls[0]).toMatchObject({ unfurl_links: true });
  });
});
