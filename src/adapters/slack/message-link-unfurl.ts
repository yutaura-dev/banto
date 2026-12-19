import { AsyncLocalStorage } from "node:async_hooks";

type ChatMethod = (args: Record<string, unknown>) => Promise<unknown>;

export type UnfurlChatApi = { chat: { postMessage: ChatMethod } };

/**
 * 許した投稿のうち、自分のワークスペースのメッセージのリンク（/archives/）を含むものだけ、chat.postMessage に unfurl_links: true を付ける。
 * 主人がリンクのプレビューを押すと、スレッドの先頭でなくスレッドの中のメッセージ（承認のカードなど）に直接飛べるようにするため。
 *
 * Chat SDK に渡さず WebClient を包む理由: Slack adapter は Thread.post の chat.postMessage に unfurl_links: false を固定で付け、
 * 呼び出し側から変える口が無いため（SlackPersonas と同じ理由）。
 * リンクを含む投稿だけにする理由: unfurl_links は 1 通の中のリンクすべてに効くので、いつも付けると #main が GitHub などのプレビューで埋まるため。
 * 別のワークスペースのリンクで付けない理由: Slack はそれを unfurl できず、同じ投稿の他のリンクのプレビューだけが増えるため。
 * ストリーミング（chat.startStream / appendStream）を包まない理由: 番頭の post / reply は chat.postMessage で送っており、
 * 流す投稿は unfurl_links を受け付けないため。
 */
export class MessageLinkUnfurl {
  private readonly allowed = new AsyncLocalStorage<true>();

  /** @param workspaceUrl auth.test の url（`https://<ws>.slack.com/`）。分かるまでは undefined を返し、unfurl しない */
  constructor(private readonly workspaceUrl: () => string | undefined) {}

  allow<T>(fn: () => T): T {
    return this.allowed.run(true, fn);
  }

  allowing<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args) => this.allow(() => fn(...args));
  }

  install(client: UnfurlChatApi): void {
    const original = client.chat.postMessage.bind(client.chat);
    client.chat.postMessage = (args) => original(this.shouldUnfurl(args) ? { ...args, unfurl_links: true } : args);
  }

  private shouldUnfurl(args: Record<string, unknown>): boolean {
    const workspaceUrl = this.workspaceUrl();
    if (this.allowed.getStore() !== true || workspaceUrl === undefined) return false;
    const archives = `${workspaceUrl.replace(/\/+$/, "")}/archives/`;
    return [args.markdown_text, args.text].some((body) => typeof body === "string" && body.includes(archives));
  }
}
