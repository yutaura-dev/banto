# ADR-0002: 番頭は Channels、手代はスレッドごとのセッションにする

- **Status**: Accepted（番頭を Channels で動かす部分は [ADR-0006](0006-main-runs-as-long-lived-agent-sdk-session.md) で置き換え。手代の起動手段は [ADR-0004](0004-agent-sdk-and-chat-sdk-for-worker.md) で変更。番頭と手代の受け渡しは [ADR-0007](0007-in-process-handoff-between-main-and-worker.md) で置き換え。bot を分ける部分は [ADR-0008](0008-single-slack-app.md) で置き換え）
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

charter の 4 つの性質のうち、**連続性**（流れを全部知っている 1 人と話す）と**委任**（手を分けて並行に進める）は、セッションに求める性質が逆になる。

- 番頭: 1 つの文脈がずっと続いてほしい
- 手代: スレッドごとに文脈が切れ、並行して動いてほしい

Claude Code には、会話の場とセッションをつなぐ方法が 2 系統ある。

- **Channels**（research preview）: MCP サーバーが、**動いている 1 つのセッション**に外の出来事を押し込む。双方向で、承認要求の中継もできる
- **セッションを外から起動・再開する**: `claude -p --session-id` / `--resume` を、受け口のプロセスが呼ぶ

Channels では、スレッドごとにセッションを立てられない。既存の 3rd party の Slack channel でも「スレッドごとのセッション分離」は bridge 側の状態の分離にとどまり、Claude の文脈は全スレッドで共有されている。

## Decision

- **番頭**は Channels を使う。会話の場の出来事を、常駐する 1 つのセッションに押し込む
- **手代**は router を使う。スレッドとセッション ID の対応表を持ち、新しい投稿なら `claude -p --session-id` で始め、スレッドへの返信なら `--resume` で続ける
- 番頭から手代への依頼も、手代から番頭への報告も、**会話の場への投稿**として行う。主人が見て、割り込めるようにするため
- 番頭と手代の bot は分ける。router が「番頭からの依頼」と「手代自身の投稿」を、ユーザー ID だけで見分けられるようにするため

## Alternatives Considered

- **すべて Channels（1 セッション）**: 並行に動かず、スレッドどうしの文脈が混ざる
- **すべて router（スレッドごと）**: 番頭の「流れを全部知っている」連続性が失われる
- **Agent SDK で自作**: API key での認証が前提になり、サブスクリプションの枠で動かせない（charter の前提に反する）
- **既存の 3rd party の Slack channel を使う**: 手代の要件（スレッドごとのセッション）を満たさない。番頭側では参考にする

## Consequences

### Positive

- 番頭の連続性と、手代の並行性・独立性を両立できる
- 番頭と手代のやりとりがすべて会話の場に残り、主人が追える・割り込める

### Negative

- 常駐プロセスが 2 種類になる（番頭のセッションと router）
- 番頭は対話モードの `claude` なので端末が要り、systemd から直接は起動できない
- 自作の channel は許可リストに載っていないので、開発用フラグで起動する必要がある

### Neutral

- 手代は 1 往復ごとにプロセスを起動するので、毎回数秒の起動時間がかかる

## References

- [Claude Code: Channels](https://code.claude.com/docs/en/channels)
- [Claude Code: Channels reference](https://code.claude.com/docs/en/channels-reference)
