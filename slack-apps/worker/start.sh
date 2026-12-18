#!/usr/bin/env bash
# slack run の start hook。Slack CLI が渡すトークンを banto の設定名に移して手代の router を起動する。
# SLACK_* のまま読まない理由: 番頭（main）の app と同じプロセス環境に並んだときに、どちらの app のトークンか区別できなくなるため。
set -euo pipefail
export BANTO_WORKER_SLACK_BOT_TOKEN="$SLACK_BOT_TOKEN"
export BANTO_WORKER_SLACK_APP_TOKEN="$SLACK_APP_TOKEN"
# リポジトリのルートで動かす理由: bun がルートの .env / .env.local を自動で読むため。
cd "$(dirname "$0")/../.."
exec bun run src/worker/main.ts
