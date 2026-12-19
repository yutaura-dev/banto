import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatSdkWebClient, personaFrom, SlackPersonas, type Persona } from "../../../src/adapters/slack/persona";
import { PersonaFiles } from "../../../src/persona";

const MAIN: Persona = { username: "チーフ", iconEmoji: ":older_man:" };
const WORKER: Persona = { username: "担当", iconEmoji: ":boy:" };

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
  it("チーフとして話している間の投稿に、チーフの名前とアイコンを付ける", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(MAIN, () => client.chat.postMessage({ channel: "C-main", text: "はい" }));

    expect(calls[0]?.args).toEqual({ channel: "C-main", text: "はい", username: "チーフ", icon_emoji: ":older_man:" });
  });

  it("流し始め（chat.startStream）にも名前とアイコンを付ける", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(WORKER, () => client.chat.startStream({ channel: "C-worker", thread_ts: "1.0" }));

    expect(calls[0]?.args).toMatchObject({ username: "担当", icon_emoji: ":boy:" });
  });

  it("await をはさんだ先の投稿にも、話し手が引き継がれる", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(WORKER, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await client.chat.postMessage({ channel: "C-worker", text: "あとで" });
    });

    expect(calls[0]?.args).toMatchObject({ username: "担当" });
  });

  it("関数を話し手つきに包むと、呼ぶたびにその話し手として投稿する", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);
    const post = personas.speaking(WORKER, (text: string) => client.chat.postMessage({ channel: "C-worker", text }));

    await post("はい");

    expect(calls[0]?.args).toMatchObject({ text: "はい", username: "担当" });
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

  it("話し手を読み出す関数を渡すと、送るたびに読み出した名前とアイコンを付ける", async () => {
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);
    let current: Persona = MAIN;
    const post = personas.speaking(async () => current, (text: string) => client.chat.postMessage({ channel: "C-main", text }));

    await post("一通目");
    current = { username: "老将", iconEmoji: ":tea:" };
    await post("二通目");

    expect(calls.map((call) => [call.args.username, call.args.icon_emoji])).toEqual([
      ["チーフ", ":older_man:"],
      ["老将", ":tea:"],
    ]);
  });

  it("話し手を読み出せなければ、名前とアイコンを付けずに送り、失敗を知らせる", async () => {
    const { client, calls } = fakeChat();
    const errors: unknown[] = [];
    const personas = new SlackPersonas({ onPersonaError: (error) => errors.push(error) });
    personas.install(client);

    await personas.speakAs(
      async () => {
        throw new Error("読めない");
      },
      () => client.chat.postMessage({ channel: "C-main", text: "はい" }),
    );

    expect(calls[0]?.args).toEqual({ channel: "C-main", text: "はい" });
    expect(errors).toHaveLength(1);
  });
});

describe("personaFrom", () => {
  it("人格ファイルの display_name と icon_emoji を、Slack に出す名前とアイコンにする", async () => {
    const root = await mkdtemp(join(tmpdir(), "banto-slack-persona-"));
    const dir = join(root, "agents");
    await mkdir(dir);
    await writeFile(join(dir, "chief.md"), '---\nname: chief\ndisplay_name: 王翦\nicon_emoji: ":banto-ousen:"\n---\n慎重。\n');
    const files = new PersonaFiles({
      dir,
      defaults: {
        chief: { name: "既定", iconEmoji: ":a:", character: "既定" },
        developer: { name: "既定", iconEmoji: ":b:", character: "既定" },
      },
      warn: () => {},
    });
    const { client, calls } = fakeChat();
    const personas = new SlackPersonas();
    personas.install(client);

    await personas.speakAs(personaFrom(files, "chief"), () => client.chat.postMessage({ channel: "C-main", text: "はい" }));

    expect(calls[0]?.args).toMatchObject({ username: "王翦", icon_emoji: ":banto-ousen:" });
    await rm(root, { recursive: true, force: true });
  });
});
