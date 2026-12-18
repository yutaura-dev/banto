import { join } from "node:path";

export type WorkerConfig = {
  ownerId: string;
  slack: { botToken: string; appToken: string; channelId: string };
  workerCwd: string;
  maxConcurrency: number;
  sessionStorePath: string;
  claudeCommand: string;
};

type Env = Record<string, string | undefined>;

const REQUIRED_KEYS = [
  "BANTO_OWNER_SLACK_USER_ID",
  "BANTO_WORKER_SLACK_BOT_TOKEN",
  "BANTO_WORKER_SLACK_APP_TOKEN",
  "BANTO_WORKER_SLACK_CHANNEL_ID",
  "BANTO_WORKER_CWD",
] as const;

const DEFAULT_MAX_CONCURRENCY = 3;

export function loadWorkerConfig(env: Env): WorkerConfig {
  const missing = REQUIRED_KEYS.filter((key) => !env[key]);
  if (missing.length > 0) throw new Error(`missing required env: ${missing.join(", ")}`);
  const required = (key: (typeof REQUIRED_KEYS)[number]) => env[key] as string;

  return {
    ownerId: required("BANTO_OWNER_SLACK_USER_ID"),
    slack: {
      botToken: required("BANTO_WORKER_SLACK_BOT_TOKEN"),
      appToken: required("BANTO_WORKER_SLACK_APP_TOKEN"),
      channelId: required("BANTO_WORKER_SLACK_CHANNEL_ID"),
    },
    workerCwd: required("BANTO_WORKER_CWD"),
    maxConcurrency: parseMaxConcurrency(env.BANTO_WORKER_MAX_CONCURRENCY),
    sessionStorePath: join(stateDir(env), "worker-sessions.json"),
    claudeCommand: env.BANTO_CLAUDE_COMMAND || "claude",
  };
}

function parseMaxConcurrency(value: string | undefined): number {
  if (!value) return DEFAULT_MAX_CONCURRENCY;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`BANTO_WORKER_MAX_CONCURRENCY must be a positive integer: ${value}`);
  return parsed;
}

function stateDir(env: Env): string {
  if (env.BANTO_STATE_DIR) return env.BANTO_STATE_DIR;
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "banto");
  return join(env.HOME ?? "", ".local", "state", "banto");
}
