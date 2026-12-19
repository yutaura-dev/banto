# ADR-0022: 番頭の post / reply に Block Kit のブロックを添えられるようにし、断られたら文で送り直す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 主人

## Context

主人は、番頭の返事で表や並べた比較（section の fields、table、context、divider など）を、場合に応じて使いたい。番頭の post / reply の道具は markdown の文しか受け付けず、Chat SDK の投稿にも Block Kit のブロックをそのまま送る口が無い（文字列・markdown・カードに限られる）。

## Decision

- post / reply の道具に、任意の `blocks`（Block Kit のブロックの配列）を足す。`text` は今までどおり必須にし、blocks があるときは通知と代わりの文にする
- blocks は zod で最低限の形（1〜50 個の配列、各要素に type がある）だけを確かめる。ブロックの種類ごとの形は Slack に任せる
- blocks のある投稿だけ、Chat SDK を通さず Slack の `chat.postMessage` を直接呼ぶ。名前とアイコンは、その WebClient に入れた SlackPersonas が付ける（ADR-0014）
- Slack が blocks の形のせいで断ったとき（`invalid_blocks`、`invalid_blocks_format`、`msg_blocks_too_long`）は、理由をログに残し、text を今までどおり markdown の投稿で送り直す。道具の結果には、文で送ったことと理由を返す。ほかの失敗（権限・レート制限など）は送り直さず、今までどおりエラーで返す
- main の側では blocks を中身を見ない「レイアウト」として扱い、Slack のエラーコードを `LayoutRejectedError` に直すのは adapter の役目にする

## Alternatives Considered

- **ブロックの種類ごとに zod で厳しく確かめる**: Block Kit の種類は増え続け（table など）、写すと Slack に追いつけない。細かな誤りは Slack の invalid_blocks と送り直しで受け止められる
- **断られたら番頭にエラーを返し、直させる**: 番頭が直す前にターンを終えると、主人への返事が丸ごと失われる
- **Chat SDK のカード（JSX）で表を組む**: カードで描けるものに限られ、table ブロックなど主人が使いたい形を出せない

## Consequences

### Positive

- 状態の一覧や比較を、表やフィールドで見やすく出せる
- blocks の誤りがあっても、返事は文で届く

### Negative

- blocks のある投稿は Chat SDK の分割（長い文を何通かに分ける）を通らない。text は 1 通に収まる長さで書く前提になる
- Slack の Web API を直接呼ぶ場所が、番頭の様子（ADR-0013）に続いて 1 つ増える

### Neutral

- 普段の返事は今までどおり text だけで、Chat SDK を通る

## References

- [ADR-0013: 番頭と手代が動いているあいだ、会話の場に様子を出す](0013-show-progress-while-working.md)
- [ADR-0014: 番頭と手代の投稿を、名前とアイコンで見分けられるようにする](0014-separate-names-for-main-and-worker.md)
- `src/adapters/slack/blocks-message.ts`、`src/main/tools.ts`
