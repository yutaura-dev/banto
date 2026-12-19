import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AgentId } from "./agent-definition";
import type { ToolResult } from "./main/tools";

type Handler<Input> = (input: Input) => Promise<ToolResult>;

/** チーフの banto の MCP サーバーに並べる道具の手続き。deploy と nixos_switch は、設定したときだけ並べる */
export type ChiefToolHandlers = {
  reply: Handler<{ thread_id: string; text: string; blocks?: unknown[] }>;
  post: Handler<{ text: string; blocks?: unknown[] }>;
  postImage: Handler<{ path: string; text: string; thread_id?: string; alt_text?: string }>;
  delegate: Handler<{ repo: string; prompt: string }>;
  continueWorker: Handler<{ thread_id: string; prompt: string }>;
  answer: Handler<{ thread_id: string; question_id: string; answers: string[] }>;
  showSettings: Handler<Record<string, never>>;
  changeSettings: Handler<{ changes: { key: string; op: "set" | "add" | "remove" | "unset"; value?: string }[] }>;
  deploy?: Handler<{ sha: string }>;
  nixosSwitch?: Handler<{ sha: string }>;
};

/** reply と post の blocks の形と、道具の説明に足す一文。会話の場に固有のものなので、組み立てる側（src/app.ts）が渡す */
export type BlocksOption = { schema: z.ZodType<unknown[]>; note: string };

/**
 * チーフの banto の道具。src/app.ts の中で並べず、ここで組み立てる理由: 組み立てた並びをテストで定義（agents/chief/agent.md の tools.banto）と
 * 突き合わせ、道具を足したのに定義を変え忘れた（またはその逆の）ずれで、テストが落ちるようにするため
 */
export function chiefBantoTools(handlers: ChiefToolHandlers & { blocks: BlocksOption }) {
  const { blocks } = handlers;
  return [
    tool(
      "reply",
      `#main のスレッドに返信する。主人がスレッドの中で話しているときだけ使う。${blocks.note}`,
      { thread_id: z.string(), text: z.string(), blocks: blocks.schema.optional() },
      handlers.reply,
    ),
    tool(
      "post",
      `#main のトップレベルに投稿する。主人のトップレベルの投稿への返事と、自分から話を切り出すときに使う。${blocks.note}`,
      { text: z.string(), blocks: blocks.schema.optional() },
      handlers.post,
    ),
    tool(
      "post_image",
      "画像の置き場（作業ディレクトリの下の images/）の画像（png / jpg / gif / webp、10 MB まで）を #main に上げる。path は置き場からの相対パスか置き場の中の絶対パス、text は添える短い文。thread_id を渡すとそのスレッドに、無ければ #main のトップレベルに出す。alt_text は何が描いてあるかの短い説明",
      { path: z.string(), text: z.string(), thread_id: z.string().optional(), alt_text: z.string().optional() },
      handlers.postImage,
    ),
    tool(
      "delegate",
      "担当に仕事を頼む。#worker に依頼を投稿し、そのスレッドで担当が動く。repo は <org>/<repo>（base を変えるなら <org>/<repo>@<branch>）。終わると <worker-report> が届く",
      { repo: z.string(), prompt: z.string() },
      handlers.delegate,
    ),
    tool(
      "continue",
      "あなたが delegate で始めた担当のスレッドを、同じセッションと作業場所のまま続けさせる。thread_id はそのスレッド、prompt は続きの依頼。担当が動いているあいだは断られる。終わると <worker-report> が届く",
      { thread_id: z.string(), prompt: z.string() },
      handlers.continueWorker,
    ),
    tool(
      "answer",
      "<worker-question> で届いた担当の相談に答える。thread_id と question_id はその相談の囲みにあるもの、answers は質問の番号の順に並べた答え（選択肢のラベルか、自由な文。複数選べる質問はカンマ区切り）",
      { thread_id: z.string(), question_id: z.string(), answers: z.array(z.string()) },
      handlers.answer,
    ),
    tool("settings", "banto の秘匿値でない設定のうち、change_settings で変えられる鍵ごとに、いま効いている値と出どころを返す。何も書き換えない", {}, handlers.showSettings),
    tool(
      "change_settings",
      "banto の秘匿値でない設定（設定のファイル）を変える。changes は { key, op, value } の配列で、op は set（値をまるごと）/ add・remove（並びの鍵にカンマ区切りの要素を足す・除く）/ unset（設定のファイルから消す）。主人の承認が要る。書いたら banto を立ち上げ直し、立ち上がると <settings-applied> が届く",
      { changes: z.array(z.object({ key: z.string(), op: z.enum(["set", "add", "remove", "unset"]), value: z.string().optional() })) },
      handlers.changeSettings,
    ),
    ...(handlers.deploy === undefined
      ? []
      : [tool("deploy", "origin/main の先頭のコミットを banto にデプロイする。sha は 40 桁で、git ls-remote で確かめた main の先頭を渡す。主人の承認が要る", { sha: z.string() }, handlers.deploy)]),
    ...(handlers.nixosSwitch === undefined
      ? []
      : [
          tool(
            "nixos_switch",
            "主人の NixOS 設定の GitHub の main の先頭のコミットに、ホストを switch する。sha は 40 桁で、git ls-remote で確かめた main の先頭を渡す。主人の承認が要る。終わると <nixos-switch-report> が届く",
            { sha: z.string() },
            handlers.nixosSwitch,
          ),
        ]),
  ];
}

/** 担当の banto の道具。ここで組み立てる理由は chiefBantoTools と同じ（agents/developer/agent.md の tools.banto と突き合わせる） */
export function developerBantoTools(handlers: { envKeys: Handler<{ path: string }> }) {
  return [
    tool(
      "env_keys",
      ".env*.local（.env.local、.env.development.local など）に書かれた key の一覧と、それぞれの値が空かどうかを返す。値は返さない。path は作業ディレクトリからの相対パスか、worktree か元の checkout の中の絶対パス",
      { path: z.string() },
      handlers.envKeys,
    ),
  ];
}

/**
 * agent ごとに持たせてよい基盤の道具（ADR-0037「道具の上限」）。コードが組み立てられる道具で、定義の tools.banto はこの中に限る。
 * 上限を超える定義は、読み込みのあとの検査で断る（src/agent-definition-policy.ts）。組み立てる並びとずれたら test/banto-tools.test.ts が落ちる
 */
export const BANTO_TOOL_LIMITS: Record<AgentId, readonly string[]> = {
  chief: ["reply", "post", "post_image", "delegate", "continue", "answer", "settings", "change_settings", "deploy", "nixos_switch"],
  developer: ["env_keys"],
};

export function keepTools<T extends { name: string }>(tools: readonly T[], allowed: readonly string[]): T[] {
  return tools.filter((definition) => allowed.includes(definition.name));
}

/**
 * 組み立てた banto の道具を、尋ねずに使わせる並び（allowedTools）にする。
 * 道具から作る理由: 手で並べると、道具を足したときに allowedTools だけ足し忘れたり、定義とずれたりするため。
 * 並べた道具を尋ねずに使わせてよい理由は、src/app.ts の allowedTools のところに書いてある
 */
export function bantoAllowedTools(tools: readonly { name: string }[]): string[] {
  return tools.map((definition) => `mcp__banto__${definition.name}`);
}
