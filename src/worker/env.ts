// 手代に banto の設定と Slack のトークン（Slack CLI が SLACK_* で渡す分を含む）を見せない理由:
// 手代は外から届いたテキストで動くので、トークンを読めると、誘導されて外へ漏らす経路になるため。
const HIDDEN_ENV_PREFIXES = ["BANTO_", "SLACK_"];
// API の認証情報を渡さない理由: 環境にあると claude.ai のログインより優先され、
// 手代がサブスクリプションの枠ではなく API の従量課金で動いてしまうため（charter の前提）。
const HIDDEN_ENV_KEYS = new Set(["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]);

function isHidden(key: string): boolean {
  return HIDDEN_ENV_KEYS.has(key) || HIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

export function workerEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !isHidden(entry[0])),
  );
}
