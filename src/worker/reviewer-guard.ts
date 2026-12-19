/**
 * レビュー役が使える道具の決まり（ADR-0026）。PreToolUse の hook から、subagent の呼び出しも含めて使う。
 * 許可リストにする理由: レビュー役は読むだけの役で、主人の設定にある allow ルールや MCP の道具を通すと、
 * 信頼できない diff に書かれた指示で書き換えや外への送信をされうるため
 */

export type ToolDecision = { allow: true } | { allow: false; reason: string };

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
  "Skill",
  // webapp-review が専門レビュワーを起動する道具。名前が版で変わったので両方
  "Agent",
  "Task",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "ToolSearch",
  // outputFormat の結果を返す道具
  "StructuredOutput",
]);

const GIT_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(["diff", "log", "show", "status", "rev-parse", "merge-base", "ls-files", "blame", "shortlog", "cat-file", "grep"]);
const GH_PR_READ_SUBCOMMANDS: ReadonlySet<string> = new Set(["diff", "view", "checks"]);
// 引数を付けずにパイプのあとでだけ使える絞り込み。ファイルを引数に取らせない理由: .env*.local などを読めてしまうため
const PIPE_FILTERS: ReadonlySet<string> = new Set(["head", "tail", "wc"]);
// git が読むだけのサブコマンドでもファイルに書いたり、ほかのコマンドを起動したりする引数
const GIT_UNSAFE_ARGS = [/^--output(=|$)/, /^-O/, /^--open-files-in-pager/, /^--ext-diff$/];

const STDERR_MERGES = /\s2>&1\b|\s2>\/dev\/null\b/g;

export function reviewerToolDecision(toolName: string, input: Record<string, unknown>): ToolDecision {
  if (READ_ONLY_TOOLS.has(toolName)) return { allow: true };
  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    return isReadOnlyCommand(command)
      ? { allow: true }
      : { allow: false, reason: "レビュー役の Bash は、読むだけのコマンド（gh pr diff / view / checks、git diff / log / show / status など）だけが使えます。ファイルは Read・Grep で読んでください" };
  }
  return { allow: false, reason: `レビュー役は読むだけの役なので、${toolName} は使えません` };
}

/**
 * 読むだけと決めたコマンドだけでできているか。シェルの読み解きは完全にはできないので、迷う形はすべて断る。
 * 通すのは、&& と || と | でつないだ、許可したコマンドだけ。
 */
export function isReadOnlyCommand(command: string): boolean {
  const normalized = command.replace(STDERR_MERGES, " ");
  if (normalized.trim() === "") return false;
  // ; と単独の & と改行を断る理由: 区切りの読み違いで、許可していないコマンドを後ろに続けられるため
  if (/[<>`;\n\r]|\$\(|\$\{|\(|\)/.test(normalized)) return false;
  if (/(^|[^&])&([^&]|$)/.test(normalized)) return false;
  for (const chain of normalized.split(/&&|\|\|/)) {
    const [first, ...filters] = chain.split("|");
    if (first === undefined || !isReadingCommand(words(first))) return false;
    if (!filters.every((filter) => isPipeFilter(words(filter)))) return false;
  }
  return true;
}

function words(segment: string): string[] {
  return segment.trim().split(/\s+/).filter((word) => word !== "");
}

function isReadingCommand([command, ...args]: string[]): boolean {
  switch (command) {
    case "git":
      return args[0] !== undefined && GIT_READ_SUBCOMMANDS.has(args[0]) && !args.some((arg) => GIT_UNSAFE_ARGS.some((unsafe) => unsafe.test(arg)));
    case "gh":
      return args[0] === "pr" && args[1] !== undefined && GH_PR_READ_SUBCOMMANDS.has(args[1]) && !args.includes("--web");
    case "ls":
    case "pwd":
      return true;
    default:
      return false;
  }
}

function isPipeFilter([command, ...args]: string[]): boolean {
  return command !== undefined && PIPE_FILTERS.has(command) && args.every((arg) => arg.startsWith("-") || /^\d+$/.test(arg));
}
