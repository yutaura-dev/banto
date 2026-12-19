import { describe, expect, it } from "bun:test";
import { slackOutgoingMessage } from "../../../src/adapters/slack/message-link";

const CARD_URL = "https://example.slack.com/archives/C0000000000/p1700000000000200?thread_ts=1700000000.000100&cid=C0000000000";

describe("slackOutgoingMessage", () => {
  it("Slack のメッセージへのリンクが無ければ markdown のまま送る", () => {
    const text = "**太字** と [記事](https://example.com/a) と `code`";

    expect(slackOutgoingMessage(text)).toEqual({ markdown: text });
  });

  it("markdown のリンクで Slack のメッセージを指していれば、mrkdwn の <url|文> にして text で送る", () => {
    expect(slackOutgoingMessage(`承認のカードは [こちら](${CARD_URL})`)).toEqual({ raw: `承認のカードは <${CARD_URL}|こちら>` });
  });

  it("裸の URL で Slack のメッセージを指していても、mrkdwn のリンクにする", () => {
    expect(slackOutgoingMessage(`カード: ${CARD_URL}`)).toEqual({ raw: `カード: <${CARD_URL}|${CARD_URL}>` });
  });

  it("mrkdwn にするときも、太字・コード・箇条書きは mrkdwn の書き方で残す", () => {
    const text = [`**承認待ち** です（\`deploy\`）`, "", `- [カード](${CARD_URL})`, "- もう 1 つ"].join("\n");

    expect(slackOutgoingMessage(text)).toEqual({ raw: [`*承認待ち* です（\`deploy\`）`, "", `• <${CARD_URL}|カード>`, "• もう 1 つ"].join("\n") });
  });
});
