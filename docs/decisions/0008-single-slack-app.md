# ADR-0008: Slack app は番頭と手代で 1 つにする

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

ADR-0002 では番頭と手代で Slack app（bot）を分けた。router が「番頭からの依頼」と「手代自身の投稿」を、投稿者の bot ID で見分けるためだった。

ADR-0007 で番頭と手代の受け渡しをプロセスの中に移し、router は会話の場からは主人の投稿だけを受け付けるようになった。bot の投稿を見分ける必要はもう無い。

一方、app を分けたまま同じプロセスで動かすと、`slack run` が 1 回に 1 つの app のトークンしか渡さないため、開発のときから 2 つ目の app のトークンを手で写す必要がある。常駐させるときも、トークンを 2 組管理することになる。

## Decision

- Slack app は `banto` の 1 つにし、#main と #worker の両方に入れる。定義は `slack-apps/banto/` に置く
- トークンは `BANTO_SLACK_BOT_TOKEN` / `BANTO_SLACK_APP_TOKEN` の 1 組にする
- 番頭と手代の投稿は、`chat:write.customize` で投稿ごとに名前（とアイコン）を変えて見分けられるようにする

ADR-0002 のうち「番頭と手代の bot を分ける」部分をこの ADR で置き換える。

## Alternatives Considered

- **ADR-0002 のとおり 2 つの app に分ける**: 分ける理由が無くなったうえ、トークンの管理と開発の手間が倍になる

## Consequences

### Positive

- `slack run` 1 つで番頭と手代を同じプロセスで動かせる。常駐のトークンも 1 組で済む

### Negative

- 投稿者の bot ID では番頭と手代を見分けられない。見分ける必要が出たら、投稿のメタデータで持たせる

### Neutral

- 自分の投稿に反応して回り続けるのは、今と同じく自分の投稿（`isMe`）を除いて防ぐ

## References

- [ADR-0002: 番頭は Channels、手代はスレッドごとのセッションにする](0002-main-and-worker-architecture.md)
- [ADR-0007: 番頭と手代の受け渡しはプロセスの中で行い、会話の場には記録として残す](0007-in-process-handoff-between-main-and-worker.md)
