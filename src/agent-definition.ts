import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findInvisible, parsePersonaFile, PERSONA_ROLES, type Persona, type PersonaRole } from "./persona";

/**
 * agent の定義（ADR-0037 の段 1）。banto のリポジトリの agents/<id>/ に置く。
 * agent.md の frontmatter が欄、本文が人格の文、instructions.md が定義の役割の文（仕事の回しかた）。
 * 役割の文と権限の欄は、ここ（リポジトリの中）からだけ読む。チーフが書ける状態ディレクトリの人格ファイルからは、
 * 今までどおり名前・アイコン・人格の文だけを読む（src/persona.ts の PersonaFiles）
 */
export type AgentId = PersonaRole;

export type AgentDefinition = {
  id: AgentId;
  /** リポジトリの既定の人格。状態ディレクトリの人格ファイルが無いときに使う */
  persona: Persona;
  /** 定義の役割の文。差し込み（{{NAME}}）は、組み立てる側が renderInstructions で埋める */
  instructions: string;
  tools: { banto: readonly string[]; disallow: readonly string[] };
  // ここから下の欄は、段 1 では読み込んで形を確かめるだけで、効かせていない（FIXED_FIELDS）
  channels: { listen: readonly string[]; post: readonly string[] };
  checkin: boolean;
  repos: readonly string[];
  mergeRepos: readonly string[];
  delegatesTo: readonly string[];
  questionsTo: string;
};

export type ParsedAgentDefinition = { kind: "definition"; definition: AgentDefinition } | { kind: "broken"; reason: string };

/** banto が読める定義の形の版 */
const SCHEMA_VERSION = 1;

/** 段 1 で読む欄。これ以外の欄は、承認者・permissionMode・トークンのような線そのものも、まだ読めない skills も、読まずに断る */
const KNOWN_FIELDS = new Set(["schema", "id", "display_name", "icon_emoji", "channels", "checkin", "tools", "repos", "merge_repos", "delegates_to", "questions_to"]);

/**
 * 役ごとに、基盤が渡せる道具。定義の tools.banto はこの中から選ぶ。
 * 役ごとに分ける理由: 担当の env_keys は run の worktree に範囲を絞って作り、チーフの道具はチーフのセッションに結び付いているため、
 * もう一方の役の道具を定義に書かれても、渡す手が無い
 */
const AVAILABLE_BANTO_TOOLS: Record<AgentId, ReadonlySet<string>> = {
  chief: new Set(["reply", "post", "post_image", "delegate", "continue", "answer", "settings", "change_settings", "deploy", "nixos_switch"]),
  developer: new Set(["env_keys"]),
};

type FixedFields = Pick<AgentDefinition, "channels" | "checkin" | "repos" | "mergeRepos" | "delegatesTo" | "questionsTo">;

/**
 * 段 1 では効かせていない欄の、今の振る舞い。定義の値がこれと違えば断る。
 * 断る理由: 効かない欄を書き換えた PR が、効いたように見えたまま入らないようにするため。
 * 効かせるのは段 2 以降（関係は段 5、チャンネルは段 6 など）で、そのときこの決め打ちを外す
 */
const FIXED_FIELDS: Record<AgentId, FixedFields> = {
  chief: {
    channels: { listen: ["#main"], post: ["#main", "#worker"] },
    checkin: false,
    repos: [],
    mergeRepos: ["yutaura-dev/banto"],
    delegatesTo: ["developer"],
    questionsTo: "owner",
  },
  developer: {
    channels: { listen: ["#worker"], post: ["#worker"] },
    checkin: true,
    repos: ["*"],
    mergeRepos: [],
    delegatesTo: [],
    questionsTo: "requester",
  },
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
// Claude Code の道具の名前の形。外す道具に、名前でない文字列（ルールの書き方など）を紛れ込ませないため
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
// 今の役割の文の数倍。誤って大きなファイルを置いても、読み込みで止める
const MAX_INSTRUCTIONS_BYTES = 64 * 1024;
const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;

/** 基盤の決まりの文と、定義の役割の文の境に置く見出し。基盤の決まりの文が優先すると、ここで伝える */
export const DEFINITION_INSTRUCTIONS_HEADING = [
  "# 仕事の回しかた（この agent の定義の役割の文）",
  "",
  "ここから下は、この agent の定義にある仕事の回しかたです。上の基盤の決まりと食い違うときは、上の決まりに従ってください。",
].join("\n");

/** 基盤の決まりの文の後ろに、定義の役割の文を足す。基盤を先に置く理由: 決まりごとを先に読ませ、定義の文はその中での仕事の回しかたとして読ませるため */
export function composeRoleInstructions(base: string, definitionInstructions: string): string {
  return `${base.trimEnd()}\n\n${DEFINITION_INSTRUCTIONS_HEADING}\n\n${definitionInstructions.trim()}\n`;
}

/**
 * 役割の文の差し込み（{{NAME}}）を、コードが持つ値で埋める。知らない名前があれば投げる。
 * 差し込みにする理由: 続けられる回数や画像の大きさの上限など、コードの定数と文がずれないようにするため
 */
export function renderInstructions(text: string, variables: Readonly<Record<string, string>>): string {
  return text.replace(PLACEHOLDER, (_match, name: string) => {
    const value = variables[name];
    if (value === undefined) throw new Error(`役割の文に知らない差し込み {{${name}}} があります`);
    return value;
  });
}

/** 定義の tools.banto を、Agent SDK の allowedTools の名前にする */
export function bantoAllowedTools(definition: AgentDefinition): string[] {
  return definition.tools.banto.map((name) => `mcp__banto__${name}`);
}

export function parseAgentDefinition(id: AgentId, agentMd: string, instructionsMd: string): ParsedAgentDefinition {
  const persona = parsePersonaFile(agentMd);
  if (persona.kind === "broken") return broken(`agent.md: ${persona.reason}`);
  const fields = frontmatterFields(agentMd);
  if (typeof fields === "string") return broken(`agent.md: ${fields}`);

  const unknown = Object.keys(fields).filter((key) => !KNOWN_FIELDS.has(key));
  if (unknown.length > 0) return broken(`agent.md: 読めない欄 ${unknown.join(", ")} があります（承認者・permissionMode・トークンなどは定義に置けません。skills などはまだ読めません）`);
  if (fields.schema !== SCHEMA_VERSION) return broken(`agent.md: schema は ${SCHEMA_VERSION} にしてください`);
  if (fields.id !== id) return broken(`agent.md: id は、ディレクトリの名前と同じ ${id} にしてください`);

  const tools = readTools(id, fields.tools);
  if (typeof tools === "string") return broken(`agent.md: ${tools}`);
  const fixed = readFixedFields(fields);
  if (typeof fixed === "string") return broken(`agent.md: ${fixed}`);
  const mismatch = (Object.keys(FIXED_FIELDS[id]) as (keyof FixedFields)[]).find((key) => !Bun.deepEquals(fixed[key], FIXED_FIELDS[id][key]));
  if (mismatch !== undefined) {
    return broken(`agent.md: ${FIELD_NAMES[mismatch]} は段 1 ではまだ効かせていないので、今の振る舞い（${JSON.stringify(FIXED_FIELDS[id][mismatch])}）と同じにしてください`);
  }

  const instructions = readInstructions(instructionsMd);
  if (instructions.kind === "broken") return broken(`instructions.md: ${instructions.reason}`);
  return { kind: "definition", definition: { id, persona: persona.persona, instructions: instructions.text, tools, ...fixed } };
}

const FIELD_NAMES: Record<keyof FixedFields, string> = {
  channels: "channels",
  checkin: "checkin",
  repos: "repos",
  mergeRepos: "merge_repos",
  delegatesTo: "delegates_to",
  questionsTo: "questions_to",
};

function frontmatterFields(agentMd: string): Record<string, unknown> | string {
  const match = FRONTMATTER.exec(agentMd);
  if (match === null) return "frontmatter（--- で囲んだ部分）がありません";
  const fields: unknown = Bun.YAML.parse(match[1] ?? "");
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return "frontmatter が key: value の形ではありません";
  return fields as Record<string, unknown>;
}

function readTools(id: AgentId, value: unknown): AgentDefinition["tools"] | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "tools は banto と disallow を持つ形にしてください";
  const { banto, disallow, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return `tools に読めない欄 ${Object.keys(rest).join(", ")} があります`;
  if (!isStringList(banto)) return "tools.banto は道具の名前の並びにしてください";
  const unavailable = banto.filter((name) => !AVAILABLE_BANTO_TOOLS[id].has(name));
  if (unavailable.length > 0) return `tools.banto の ${unavailable.join(", ")} は、${id} には渡せない道具です`;
  if (!isStringList(disallow) || disallow.some((name) => !TOOL_NAME.test(name))) return "tools.disallow は Claude Code の道具の名前の並びにしてください";
  return { banto, disallow };
}

function readFixedFields(fields: Record<string, unknown>): FixedFields | string {
  const { channels, checkin, repos, merge_repos: mergeRepos, delegates_to: delegatesTo, questions_to: questionsTo } = fields;
  if (typeof channels !== "object" || channels === null || Array.isArray(channels)) return "channels は listen と post を持つ形にしてください";
  const { listen, post, ...rest } = channels as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !isStringList(listen) || !isStringList(post)) return "channels は listen と post（チャンネル名の並び）だけを持つ形にしてください";
  if (typeof checkin !== "boolean") return "checkin は true か false にしてください";
  if (!isStringList(repos)) return "repos はリポジトリの並びにしてください";
  if (!isStringList(mergeRepos)) return "merge_repos はリポジトリの並びにしてください";
  if (!isStringList(delegatesTo)) return "delegates_to は agent の id の並びにしてください";
  if (typeof questionsTo !== "string") return "questions_to は requester・owner・agent の id のどれかにしてください";
  return { channels: { listen, post }, checkin, repos, mergeRepos, delegatesTo, questionsTo };
}

function readInstructions(text: string): { kind: "text"; text: string } | { kind: "broken"; reason: string } {
  if (Buffer.byteLength(text) > MAX_INSTRUCTIONS_BYTES) return { kind: "broken", reason: `大きすぎます（上限は ${MAX_INSTRUCTIONS_BYTES} バイト）` };
  const normalized = text.replace(/\r\n?/g, "\n");
  // 見えない文字を拒む理由: 人格の文と同じく、主人が PR で読む文字列と、モデルが読む文字列を同じにするため（ADR-0029）
  const invisible = findInvisible(normalized);
  if (invisible !== undefined) {
    const line = normalized.slice(0, invisible.index).split("\n").length;
    return { kind: "broken", reason: `${line} 行目に見えない文字 ${invisible.label} があります` };
  }
  const trimmed = normalized.trim();
  if (trimmed === "") return { kind: "broken", reason: "役割の文がありません" };
  return { kind: "text", text: trimmed };
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.trim() !== "");
}

function broken(reason: string): ParsedAgentDefinition {
  return { kind: "broken", reason };
}

const REPO_AGENTS_DIR = fileURLToPath(new URL("../agents/", import.meta.url));

/**
 * リポジトリの agents/<id>/ から、チーフと担当の定義を読む。読めない・壊れているときは投げる。
 * 組み込みの値に落ちずに止める理由: 定義はリポジトリの中にあり、壊れていればデプロイの検査（テスト）か起動の確かめで落ちて、
 * 監督役が前のリリースに戻す（ADR-0009）。組み込みの写しを持つと、どちらが効いているかが分からなくなり、
 * 壊れた定義で黙って動き続けることになるため
 */
export async function loadAgentDefinitions(dir: string = REPO_AGENTS_DIR): Promise<Record<AgentId, AgentDefinition>> {
  const entries = await Promise.all(
    PERSONA_ROLES.map(async (id) => {
      let agentMd: string;
      let instructionsMd: string;
      try {
        [agentMd, instructionsMd] = await Promise.all([readFile(join(dir, id, "agent.md"), "utf8"), readFile(join(dir, id, "instructions.md"), "utf8")]);
      } catch (error) {
        throw new Error(`agent の定義 agents/${id}/ を読めません: ${error instanceof Error ? error.message : String(error)}`);
      }
      let parsed: ParsedAgentDefinition;
      try {
        parsed = parseAgentDefinition(id, agentMd, instructionsMd);
      } catch (error) {
        parsed = broken(`読めません: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (parsed.kind === "broken") throw new Error(`agent の定義 agents/${id}/ が壊れています: ${parsed.reason}`);
      return [id, parsed.definition] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<AgentId, AgentDefinition>;
}
