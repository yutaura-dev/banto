import { AsyncLocalStorage } from "node:async_hooks";
import type { PersonaFiles, PersonaRole } from "../../persona";

/** 投稿に出す名前とアイコン。chat:write.customize の scope が要る。 */
export type Persona = { username: string; iconEmoji: string };

/**
 * 話し手。決まった名前とアイコンか、送るたびに読み出す関数。
 * 関数を受ける理由: 人格ファイルはチーフが書き換えられるので、再起動を待たずに次の投稿から変えるため（ADR-0029）
 */
export type Speaker = Persona | (() => Promise<Persona>);

type ChatMethod = (args: Record<string, unknown>) => Promise<unknown>;

/** Slack の WebClient のうち、名前とアイコンを付ける呼び出し。chat.update は受け付けないので含めない。 */
export type PersonaChatApi = { chat: { postMessage: ChatMethod; startStream: ChatMethod } };

export type SlackPersonasOptions = {
  /** scope が足りず、名前とアイコンを付けるのをやめたときに 1 度だけ呼ぶ */
  onUnavailable?: (error: unknown) => void;
  /** 話し手を読み出せず、名前とアイコンを付けずに送ったときに呼ぶ */
  onPersonaError?: (error: unknown) => void;
};

const CUSTOMIZED_METHODS = ["postMessage", "startStream"] as const;

/**
 * いま誰が話しているか（チーフか担当か）を覚え、その間の投稿に名前とアイコンを付ける。
 *
 * 呼び出しに引数で渡さず AsyncLocalStorage で覚える理由: 投稿の多くは Chat SDK（Thread.post とネイティブの流し方）を通り、
 * Chat SDK には投稿ごとに名前やアイコンを渡す口が無いため。WebClient の呼び出しを包み、話し手は呼び出しの文脈から読む。
 * WebClient の requestInterceptor を使わない理由: 送る直前の本文は直列化済みで書き換えにくく、断られたときに送り直せないため。
 */
export class SlackPersonas {
  private readonly speaker = new AsyncLocalStorage<Speaker>();
  private unavailable = false;

  constructor(private readonly options: SlackPersonasOptions = {}) {}

  speakAs<T>(speaker: Speaker, fn: () => T): T {
    return this.speaker.run(speaker, fn);
  }

  speaking<A extends unknown[], R>(speaker: Speaker, fn: (...args: A) => R): (...args: A) => R {
    return (...args) => this.speakAs(speaker, () => fn(...args));
  }

  install(client: PersonaChatApi): void {
    for (const method of CUSTOMIZED_METHODS) {
      const original = client.chat[method].bind(client.chat);
      client.chat[method] = (args) => this.send(original, args);
    }
  }

  private async send(original: ChatMethod, args: Record<string, unknown>): Promise<unknown> {
    const speaker = this.speaker.getStore();
    if (speaker === undefined || this.unavailable) return original(args);
    const persona = await this.resolve(speaker);
    if (persona === undefined) return original(args);
    try {
      return await original({ ...args, username: persona.username, icon_emoji: persona.iconEmoji });
    } catch (error) {
      // Slack の文書は chat:write.customize が無いときの振る舞いを書いていないので、missing_scope なら付けずに送り直す。
      // 送り直しが通ったときだけ付けるのをやめる理由: 足りないのが chat:write など別の scope なら、名前のせいではないため
      if (slackErrorCode(error) !== "missing_scope") throw error;
      const sent = await original(args);
      this.unavailable = true;
      this.options.onUnavailable?.(error);
      return sent;
    }
  }

  // 読み出せなくても投稿は止めない理由: 名前とアイコンは見分けるための補助で、主人への知らせを落とすほうが困るため
  private async resolve(speaker: Speaker): Promise<Persona | undefined> {
    if (typeof speaker !== "function") return speaker;
    try {
      return await speaker();
    } catch (error) {
      this.options.onPersonaError?.(error);
      return undefined;
    }
  }
}

/** 人格ファイルの役の名前とアイコンを、送るたびに読み出す話し手 */
export function personaFrom(files: Pick<PersonaFiles, "get">, role: PersonaRole): Speaker {
  return async () => {
    const persona = await files.get(role);
    return { username: persona.name, iconEmoji: persona.iconEmoji };
  };
}

/**
 * Chat SDK の Slack adapter が投稿に使う WebClient を取り出す。取り出せなければ undefined。
 * 公開の webClient を使わない理由: adapter は投稿を内部の _client で送り、webClient は別のインスタンスを返すため。
 * 内部の名前に頼るので、版が上がって形が変わったら undefined を返し、名前とアイコンを付けない今の表示に落とす。
 */
export function chatSdkWebClient(adapter: object): PersonaChatApi | undefined {
  return asPersonaChatApi((adapter as { _client?: unknown })._client);
}

/**
 * 名前とアイコンを付けられる形の client なら、その型で返す。
 * 型の代入でなく中身を確かめる理由: WebClient の引数の型は Record<string, unknown> より狭く、そのままでは代入できないため
 */
export function asPersonaChatApi(client: unknown): PersonaChatApi | undefined {
  if (typeof client !== "object" || client === null || !("chat" in client)) return undefined;
  const chat = client.chat;
  if (typeof chat !== "object" || chat === null) return undefined;
  const methods = chat as Record<string, unknown>;
  return CUSTOMIZED_METHODS.every((method) => typeof methods[method] === "function") ? (client as PersonaChatApi) : undefined;
}

export function slackErrorCode(error: unknown): unknown {
  if (typeof error !== "object" || error === null || !("data" in error)) return undefined;
  const data = error.data;
  return typeof data === "object" && data !== null && "error" in data ? data.error : undefined;
}
