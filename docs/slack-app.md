# 手代用の Slack app を用意する

手代（worker）用の app を 1 つ作る。番頭（main）用の app は Phase 2 で別に作る（[ADR-0002](decisions/0002-main-and-worker-architecture.md)）。

1. https://api.slack.com/apps で **Create New App → From a manifest** を選び、下の manifest を貼る
2. **Basic Information → App-Level Tokens** で `connections:write` のトークンを作る → `BANTO_WORKER_SLACK_APP_TOKEN`
3. ワークスペースにインストールし、**OAuth & Permissions** の Bot User OAuth Token を控える → `BANTO_WORKER_SLACK_BOT_TOKEN`
4. 手代用のチャンネルを作って bot を招待し、チャンネル ID を控える → `BANTO_WORKER_SLACK_CHANNEL_ID`
5. 自分の Slack ユーザー ID → `BANTO_OWNER_SLACK_USER_ID`

値はすべて `.env.local` に書く（公開リポジトリには置かない）。

```yaml
display_information:
  name: banto-worker
features:
  bot_user:
    display_name: banto-worker
    always_online: true
oauth_config:
  scopes:
    bot:
      - channels:history
      - groups:history
      - chat:write
settings:
  event_subscriptions:
    bot_events:
      - message.channels
      - message.groups
  socket_mode_enabled: true
```

`groups:history` / `message.groups` はチャンネルを private にする場合のため。public だけなら外してよい。

## 起動

```sh
bun run worker
```
