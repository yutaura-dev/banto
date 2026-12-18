import { describe, expect, it } from "bun:test";
import { chatSdkWebClient, SlackPersonas, type Persona } from "../../../src/adapters/slack/persona";

const MAIN: Persona = { username: "番頭", iconEmoji: ":older_man:" };
const WORKER: Persona = { username: "手代", iconEmoji: ":boy:" };

function platformError(error: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`An API error occurred: ${error}`), { code: "slack_webapi_platform_error", data: { ok: false, error, ...extra } });
}

function fakeChat(respond: (method: string, args: Record<string, unknown>) => unknown = () => ({ ok: true, ts: "1.0" })) {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const method = (name: string) => async (args: Record<string, unknown>) => {
    calls.push({ method: name, args });
    const result = respond(name, args);
    if (result instanceof Error) throw result;
    return result;
  };
  return { calls, client: { chat: { postMessage: method("postMessage"), startStream: method("startStream"), update: method("update") } } };
}

describe("SlackPersonas", () => {
  it("番頭として話している間の投稿に、番頭の名前とアイコンを付ける", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-main", text: "はい" }));

    expect(calls[0]?.args).toEqual({ channel: "C-main", text: "はい", username: "番頭", icon_emoji: ":older_man:" });
  });

  it("流し始め（chat.startStream）にも名前とアイコンを付ける", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(WORKER, () => client.chat.startStream({ channel: "C-worker", thread_ts: "1.0" }));

    expect(calls[0]?.args).toMatchObject({ username: "手代", icon_emoji: ":boy:" });
  });

  it("await をはさんだ先の投稿にも、話し手が引き継がれる", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(WORKER, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await client.chat.postMessage({ channel: "C-worker", text: "あとで" });
    });

    expect(calls[0]?.args).toMatchObject({ username: "手代" });
  });

  it("関数を話し手つきに包むと、呼ぶたびにその話し手として投稿する", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);
    const post = personas.speaking(WORKER, (text: string) => client.chat.postMessage({ channel: "C-worker", text }));

    await post("はい");

    expect(calls[0]?.args).toMatchObject({ text: "はい", username: "手代" });
  });

  it("話し手が決まっていない投稿は、そのまま送る", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await client.chat.postMessage({ channel: "C-main", text: "はい" });

    expect(calls[0]?.args).toEqual({ channel: "C-main", text: "はい" });
  });

  it("書き換え（chat.update）には付けない（Slack が受け付けない）", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(MAIN, () => client.chat.update({ channel: "C-main", ts: "1.0", text: "書き換え" }));

    expect(calls[0]?.args).toEqual({ channel: "C-main", ts: "1.0", text: "書き換え" });
  });

  it("scope が足りないと断られたら、名前とアイコンを外して送り直し、以後は付けない", async () => {
    const { client, calls } = fakeChat((_method, args) =>
      "username" in args ? platformError("missing_scope", { needed: "chat:write.customize" }) : { ok: true, ts: "1.0" },
    );
    const warnings: unknown[] = [];
    const personas = new SlackPersonas({ onUnavailable: (error) => warnings.push(error) });
    personas.install(client);

    const sent = await personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-main", text: "はい" }));
    await personas.speakAs(WORKER, () => client.chat.postMessage({ channel: "C-worker", text: "次" }));

    expect(sent).toEqual({ ok: true, ts: "1.0" });
    expect(calls.map((call) => "username" in call.args)).toEqual([true, false, false]);
    expect(warnings).toHaveLength(1);
  });

  it("外して送り直しても失敗したら、その失敗を返し、以後も付けるのをやめない", async () => {
    const { client, calls } = fakeChat(() => platformError("missing_scope", { needed: "chat:write" }));
    const personas = new SlackPersonas();
    personas.install(client);

    await expect(personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-main", text: "はい" }))).rejects.toThrow(/missing_scope/);
    await expect(personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-main", text: "次" }))).rejects.toThrow();

    expect(calls.map((call) => "username" in call.args)).toEqual([true, false, true, false]);
  });

  it("scope 以外の失敗では送り直さない", async () => {
    const { client, calls } = fakeChat(() => platformError("channel_not_found"));
    const personas = new SlackPersonas();
    personas.install(client);

    await expect(personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-x", text: "はい" }))).rejects.toThrow(/channel_not_found/);

    expect(calls).toHaveLength(1);
  });
});

describe("chatSdkWebClient", () => {
  it("Chat SDK の Slack adapter が投稿に使う WebClient を取り出す", () => {
    const { client } = fakeChat();

    expect(chatSdkWebClient({ _client: client })).toBe(client);
  });

  it("形が変わって取り出せないときは undefined を返す", () => {
    expect(chatSdkWebClient({})).toBeUndefined();
    expect(chatSdkWebClient({ _client: { chat: {} } })).toBeUndefined();
  });
});
