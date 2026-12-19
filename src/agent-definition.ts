import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findInvisible, parsePersonaFile, PERSONA_ROLES, type Persona, type PersonaRole } from "./persona";

/**
 * agent の定義（ADR-0037 の段 1・段 2）。banto のリポジトリの agents/<id>/ に置く。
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
  // ここから下は権限の欄。読み込みでは形だけを確かめる。基盤が守る線の検査と、権限を広げる変更のカードは、
  // 読み込みの後で src/agent-definition-gate.ts が行い、主人が許した値（最後に効いた定義）だけを効かせる（ADR-0037 段 2）
  tools: { banto: readonly string[]; disallow: readonly string[] };
  channels: { listen: readonly string[]; post: readonly string[] };
  checkin: boolean;
  repos: readonly string[];
  mergeRepos: readonly string[];
  delegatesTo: readonly string[];
  questionsTo: string;
  skills: readonly string[];
};

export type ParsedAgentDefinition = { kind: "definition"; definition: AgentDefinition } | { kind: "broken"; reason: string };

/** banto が読める定義の形の版 */
const SCHEMA_VERSION = 1;

/** 読む欄。これ以外の欄（承認者・permissionMode・トークンのような、基盤が守る線そのもの）は、読まずに断る */
const KNOWN_FIELDS = new Set(["schema", "id", "display_name", "icon_emoji", "channels", "checkin", "tools", "repos", "merge_repos", "delegates_to", "questions_to", "skills"]);

type PermissionFields = Pick<AgentDefinition, "tools" | "channels" | "checkin" | "repos" | "mergeRepos" | "delegatesTo" | "questionsTo" | "skills">;

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
// Claude Code の道具の名前の形。外す道具に、名前でない文字列（ルールの書き方など）を紛れ込ませないため
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
// 基盤の道具・agent の id・skill の名前の形
const PLAIN_NAME = /^[a-z0-9][a-z0-9_:-]*$/;
// チャンネル名は # を付けて書く（ADR-0037「話せるチャンネル」）。ID や鍵の名前を書かせないため、Slack のチャンネル名に使える文字に限る
const CHANNEL_NAME = /^#[a-z0-9][a-z0-9_-]*$/;
// repos の形: *、org/*、org/repo
const REPO_PATTERN = /^(\*|[A-Za-z0-9_-][A-Za-z0-9._-]*\/(\*|[A-Za-z0-9_-][A-Za-z0-9._-]*))$/;
const REPO_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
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

export function parseAgentDefinition(id: AgentId, agentMd: string, instructionsMd: string): ParsedAgentDefinition {
  const persona = parsePersonaFile(agentMd);
  if (persona.kind === "broken") return broken(`agent.md: ${persona.reason}`);
  const fields = frontmatterFields(agentMd);
  if (typeof fields === "string") return broken(`agent.md: ${fields}`);

  const unknown = Object.keys(fields).filter((key) => !KNOWN_FIELDS.has(key));
  if (unknown.length > 0) return broken(`agent.md: 読めない欄 ${unknown.join(", ")} があります（承認者・permissionMode・トークンなどは定義に置けません。skills などはまだ読めません）`);
  if (fields.schema !== SCHEMA_VERSION) return broken(`agent.md: schema は ${SCHEMA_VERSION} にしてください`);
  if (fields.id !== id) return broken(`agent.md: id は、ディレクトリの名前と同じ ${id} にしてください`);

  const permissions = readPermissionFields(fields);
  if (typeof permissions === "string") return broken(`agent.md: ${permissions}`);

  const instructions = readInstructions(instructionsMd);
  if (instructions.kind === "broken") return broken(`instructions.md: ${instructions.reason}`);
  return { kind: "definition", definition: { id, persona: persona.persona, instructions: instructions.text, ...permissions } };
}

function frontmatterFields(agentMd: string): Record<string, unknown> | string {
  const match = FRONTMATTER.exec(agentMd);
  if (match === null) return "frontmatter（--- で囲んだ部分）がありません";
  const fields: unknown = Bun.YAML.parse(match[1] ?? "");
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return "frontmatter が key: value の形ではありません";
  return fields as Record<string, unknown>;
}

function readTools(value: unknown): AgentDefinition["tools"] | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "tools は banto と disallow を持つ形にしてください";
  const { banto, disallow, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return `tools に読めない欄 ${Object.keys(rest).join(", ")} があります`;
  if (!isStringList(banto) || banto.some((name) => !PLAIN_NAME.test(name))) return "tools.banto は基盤の道具の名前の並びにしてください";
  if (!isStringList(disallow) || disallow.some((name) => !TOOL_NAME.test(name))) return "tools.disallow は Claude Code の道具の名前の並びにしてください";
  return { banto, disallow };
}

function readPermissionFields(fields: Record<string, unknown>): PermissionFields | string {
  const tools = readTools(fields.tools);
  if (typeof tools === "string") return tools;
  const { channels, checkin, repos, merge_repos: mergeRepos, delegates_to: delegatesTo, questions_to: questionsTo, skills = [] } = fields;
  if (typeof channels !== "object" || channels === null || Array.isArray(channels)) return "channels は listen と post を持つ形にしてください";
  const { listen, post, ...rest } = channels as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !isStringList(listen) || !isStringList(post)) return "channels は listen と post（チャンネル名の並び）だけを持つ形にしてください";
  const badChannel = [...listen, ...post].find((name) => !CHANNEL_NAME.test(name));
  if (badChannel !== undefined) return `channels のチャンネル名は #name の形で書いてください（${badChannel}）`;
  if (typeof checkin !== "boolean") return "checkin は true か false にしてください";
  if (!isStringList(repos) || repos.some((repo) => !REPO_PATTERN.test(repo))) return "repos は *、org/*、org/repo の並びにしてください";
  if (!isStringList(mergeRepos) || mergeRepos.some((repo) => !REPO_NAME.test(repo))) return "merge_repos は org/repo の並びにしてください";
  if (!isStringList(delegatesTo) || delegatesTo.some((id) => !PLAIN_NAME.test(id))) return "delegates_to は agent の id の並びにしてください";
  if (typeof questionsTo !== "string" || !PLAIN_NAME.test(questionsTo)) return "questions_to は requester・owner・agent の id のどれかにしてください";
  if (!isStringList(skills) || skills.some((name) => !PLAIN_NAME.test(name))) return "skills は skill の名前の並びにしてください";
  return { tools, channels: { listen, post }, checkin, repos, mergeRepos, delegatesTo, questionsTo, skills };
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
