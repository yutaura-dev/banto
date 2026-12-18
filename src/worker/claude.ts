import type { RunPlan } from "./plan";

export type RunnablePlan = Exclude<RunPlan, { kind: "ignore" }>;

export type ClaudeOutcome = { ok: true; text: string; deniedTools: string[] } | { ok: false; error: string };

export function buildClaudeArgs(plan: RunnablePlan): string[] {
  const session = plan.kind === "start" ? ["--session-id", plan.sessionId] : ["--resume", plan.sessionId];
  // --permission-prompts none: 承認の中継ができるまでは、確認が要る操作をすべて拒否させる。
  // 主人の承認なしに操作が進む経路を作らないため（charter: 承認は主人だけが出せる）。
  return ["-p", "--output-format", "json", ...session, "--permission-prompts", "none"];
}

type ResultJson = {
  type?: unknown;
  is_error?: unknown;
  result?: unknown;
  permission_denials?: unknown;
};

export function parseClaudeOutput(stdout: string): ClaudeOutcome {
  const result = findResultJson(stdout);
  if (result === undefined) {
    return { ok: false, error: `claude の出力に結果がありません: ${stdout.slice(0, 500)}` };
  }
  const text = typeof result.result === "string" ? result.result : "";
  if (result.is_error === true) {
    return { ok: false, error: text };
  }
  return { ok: true, text, deniedTools: deniedToolNames(result.permission_denials) };
}

function findResultJson(stdout: string): ResultJson | undefined {
  for (const line of stdout.split("\n").reverse()) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as ResultJson;
      if (parsed.type === "result") return parsed;
    } catch {
      continue;
    }
  }
  return undefined;
}

function deniedToolNames(denials: unknown): string[] {
  if (!Array.isArray(denials)) return [];
  const names = denials.map((denial) => (denial as { tool_name?: unknown }).tool_name).filter((name) => typeof name === "string");
  return [...new Set(names as string[])];
}
