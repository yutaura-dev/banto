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
  // webapp-review が専門レビュワーを起動する道具。名前が版で変わったので両方
  "Agent",
  "Task",
  // outputFormat の結果を返す道具
  "StructuredOutput",
]);

const WEBAPP_REVIEW_SKILLS: ReadonlySet<string> = new Set(["yutaura-toolkit:webapp-review", "webapp-review"]);

export function isWebappReviewSkill(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === "Skill" && typeof input.skill === "string" && WEBAPP_REVIEW_SKILLS.has(input.skill);
}

export function reviewerToolDecision(toolName: string, input: Record<string, unknown>): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName) || isWebappReviewSkill(toolName, input)) return { allow: true };
  if (toolName === "Bash") return { allow: false, reason: "レビュー役は Bash を使えません。差分と PR の情報は banto が置いたファイルを Read で読み、ほかのファイルは Read・Grep・Glob で読んでください" };
  if (toolName === "Skill") return { allow: false, reason: "レビュー役が使える Skill は webapp-review だけです" };
  return { allow: false, reason: `レビュー役は読むだけの役なので、${toolName} は使えません` };
}
