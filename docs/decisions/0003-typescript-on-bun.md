# ADR-0003: TypeScript on Bun で実装する

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

番頭側は Claude Code の Channels に従う MCP サーバーを書く必要がある。公式の channel plugin と channels reference の例は、TypeScript の MCP SDK を Bun で動かしている。Slack の Socket Mode も、公式 SDK（Bolt）の JavaScript 版がもっとも整っている。

## Decision

TypeScript で書き、Bun で実行・テストする。

## Alternatives Considered

- **Python**: 作者の既存の Slack 連携（ログインの中継）は Python で書かれている。ただし Channels の独自 capability の扱いは公式の例が TypeScript にしか無く、未検証の道を進むことになる
- **Node.js**: 動くが、Channels の公式 plugin が Bun を前提にしており、ランタイムを 2 つ抱えることになる

## Consequences

### Positive

- channels reference の例をそのまま参考にできる
- テストランナーと実行環境が Bun 1 つで揃う

### Negative

- 既存の Python の Slack 連携とはコードを共有できない（将来取り込むときは移植になる）
- Bun のアプリを Nix でパッケージにする方法は、Node より選択肢が少ない

## References

- [Claude Code: Channels reference](https://code.claude.com/docs/en/channels-reference)
