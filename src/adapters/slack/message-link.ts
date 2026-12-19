import { SlackFormatConverter } from "@chat-adapter/slack";

const SLACK_MESSAGE_LINK = /https:\/\/[a-z0-9.-]+\.slack\.com\/archives\//i;
const converter = new SlackFormatConverter();

/**
 * Chat SDK に渡す投稿の形を選ぶ。Slack のメッセージへのリンクを含むときだけ、markdown を mrkdwn に直して text で送る。
 *
 * markdown（chat.postMessage の markdown_text）で送らない理由: iOS の Slack は markdown ブロックの中の
 * メッセージへのリンクを押すと、message_ts を付けてもスレッドの先頭で開き、スレッドの中のカードへ飛ばないため。
 * 主人が投稿した同じ URL（rich_text のリンク）は飛べる。
 * rich_text ブロックを自分で組まず mrkdwn の text にした理由: Chat SDK の投稿は text とカードしか送れず、
 * ブロックを送るには Chat SDK を通さず WebClient を直に呼ぶことになって、スレッドの解決やメンションの書き換えを自前で持つことになるため。
 * text の <url|文> は app の投稿のリンクとして昔からある形で、markdown ブロックとは別の描き方になる（iOS で飛べるかはデプロイ後に確かめる）。
 * 全部の投稿を text にしない理由: mrkdwn は見出しと表を持たず（見出しは平文、表はコードブロックの ASCII になる）、
 * 箇条書きも「•」の行になるので、リンクの無い投稿まで見た目を落とさないため。
 */
export function slackOutgoingMessage(markdown: string): { markdown: string } | { raw: string } {
  if (!SLACK_MESSAGE_LINK.test(markdown)) return { markdown };
  // toResponseUrlText を使う理由: markdown を mrkdwn に直す処理（astToMrkdwn）は private で、公開されている入口はこれだけのため
  return { raw: converter.toResponseUrlText({ markdown }) };
}
