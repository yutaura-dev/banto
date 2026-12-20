/**
 * レビュー役が使える道具の決まり（ADR-0026）。PreToolUse の hook から、subagent の呼び出しも含めて使う。
 * 道具の名前の許可リストにする理由: レビュー役は信頼できない diff を読む役で、主人の設定にある allow ルールや MCP の道具を通すと、
 * diff に書かれた指示で書き換えや外への送信をされうるため。
 * Bash をコマンドの中身で許す仕組みを持たない理由: 文字列の判定は抜けられるので、要る情報は banto の側で取って渡す
 */

export type ToolDecision = { allow: true } | { allow: false; reason: string };

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Grep",
  "Glob",
  // outputFormat の結果を返す道具
  "StructuredOutput",
]);

// webapp-review が専門レビュワーを起動する道具。名前が版で変わったので両方
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** webapp-review が頼める専門レビュワー（yutaura-toolkit の agents）。レビュー役の plugin にもこれだけを入れる */
export const SPECIALIST_REVIEWERS: readonly string[] = [
  "api-design-reviewer",
  "audit-trail-reviewer",
  "authn-reviewer",
  "authz-reviewer",
  "client-security-reviewer",
  "concurrency-reviewer",
  "db-design-reviewer",
  "legal-reviewer",
  "marketing-reviewer",
  "payment-reviewer",
  "performance-reviewer",
  "security-reviewer",
  "sre-reviewer",
  "supply-chain-reviewer",
];

export const REVIEWER_PLUGIN_NAME = "yutaura-toolkit";

// 専門レビュワーを頼むときに受け付ける入力。許可リストにする理由: isolation（worktree を作らせる）・run_in_background
// （期限と結果の確かめの外で動かす）・model（主人の決めたモデルの外で動かす）のように、道具の版が上がると増える入力を、
// 一つずつ断り漏らさないため。webapp-review が専門レビュワーを頼むのに要るのは、この 3 つだけ
const ALLOWED_SUBAGENT_INPUTS: ReadonlySet<string> = new Set(["description", "prompt", "subagent_type"]);

const WEBAPP_REVIEW_SKILLS: ReadonlySet<string> = new Set(["yutaura-toolkit:webapp-review", "webapp-review"]);

export function isWebappReviewSkill(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === "Skill" && typeof input.skill === "string" && WEBAPP_REVIEW_SKILLS.has(input.skill);
}

export function isSubagentTool(toolName: string): boolean {
  return SUBAGENT_TOOLS.has(toolName);
}

export function reviewerToolDecision(toolName: string, input: Record<string, unknown>): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName) || isWebappReviewSkill(toolName, input)) return { allow: true };
  if (SUBAGENT_TOOLS.has(toolName)) return subagentDecision(input);
  if (toolName === "Bash") return { allow: false, reason: "レビュー役は Bash を使えません。差分と PR の情報は banto が置いたファイルを Read で読み、ほかのファイルは Read・Grep・Glob で読んでください" };
  if (toolName === "Skill") return { allow: false, reason: "レビュー役が使える Skill は webapp-review だけです" };
  return { allow: false, reason: `レビュー役は読むだけの役なので、${toolName} は使えません` };
}

function subagentDecision(input: Record<string, unknown>): ToolDecision {
  const type = input.subagent_type;
  const name = typeof type === "string" && type.startsWith(`${REVIEWER_PLUGIN_NAME}:`) ? type.slice(REVIEWER_PLUGIN_NAME.length + 1) : type;
  if (typeof name !== "string" || !SPECIALIST_REVIEWERS.includes(name)) {
    return { allow: false, reason: `レビュー役が頼めるのは専門レビュワー（${SPECIALIST_REVIEWERS.join(", ")}）だけです` };
  }
  const forbidden = Object.keys(input).filter((key) => !ALLOWED_SUBAGENT_INPUTS.has(key) && input[key] !== undefined);
  if (forbidden.length > 0) return { allow: false, reason: `専門レビュワーを頼むときに ${forbidden.join("・")} は指定できません` };
  return { allow: true };
}
