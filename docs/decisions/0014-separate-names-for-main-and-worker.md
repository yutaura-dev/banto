# ADR-0014: 番頭と手代の投稿を、名前とアイコンで見分けられるようにする

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

ADR-0008 で Slack app を 1 つにし、番頭と手代の投稿は `chat:write.customize` で名前を変えて見分けることにした。しかし実装はまだで、どちらの投稿も app の名前（`banto`）と同じアイコンで出ていた。主人には、どの投稿が番頭のものか手代のものか分かりにくかった。

banto の投稿の経路はいくつもある。

| 経路 | 使う API | 誰の投稿か |
|------|----------|------------|
| Chat SDK の `Thread.post` / `Channel.post`（番頭の `post` / `reply`、#worker への依頼の記録、承認のカード） | `chat.postMessage`、カードの書き換えは `chat.update` | 番頭か手代 |
| 手代の返信のネイティブの流し方（`src/adapters/slack/stream.ts`） | `chat.startStream` / `chat.appendStream` / `chat.stopStream` | 手代 |
| 番頭の様子の plan ブロック（`src/adapters/slack/status-message.ts`） | `chat.postMessage` / `chat.update` / `chat.delete` | 番頭 |
| 監督役（`deploy/banto-deploy`）の curl | `chat.postMessage` / `chat.update` | 監督役 |

Slack の文書で確かめたこと:

- `chat.postMessage` は `username` / `icon_emoji` / `icon_url` を受け付け、`chat:write.customize` の scope が要る。`icon_emoji` は `icon_url` より優先される
- `chat.startStream` も `username` / `icon_emoji` / `icon_url` を受け付ける
- `chat.update` は受け付けない。名前を付けて出した投稿を書き換えたときに表示がどうなるかは書かれていない
- scope が無いときに `username` を付けて送るとどうなるか（失敗するのか、無視されるのか）は書かれていない

Chat SDK（`@chat-adapter/slack`）には、投稿ごとに名前やアイコンを渡す口が無い。

## Decision

- 番頭は「番頭」と `:older_man:`、手代は「手代」と `:boy:` を既定にし、`BANTO_MAIN_SLACK_USERNAME` / `BANTO_MAIN_SLACK_ICON_EMOJI` / `BANTO_WORKER_SLACK_USERNAME` / `BANTO_WORKER_SLACK_ICON_EMOJI` で変えられるようにする。アイコンは絵文字だけにする（`icon_url` は使わない）。画像を置く場所を持たずに済むため
- **誰が話しているかを `AsyncLocalStorage` で覚え、Slack の WebClient の `chat.postMessage` と `chat.startStream` を包んで `username` と `icon_emoji` を足す**（`src/adapters/slack/persona.ts`）。`app.ts` で、番頭の経路（`post` / `reply`、依頼の記録、番頭の承認カード、様子の plan ブロック）と手代の経路（返信の流し、手代の承認カード）を、それぞれの話し手で包む
  - Chat SDK の adapter は内部の `_client` で投稿し、公開の `webClient` は別のインスタンスを返す。`_client` を取り出して包み、取り出せない形に変わっていたら警告を出して名前を付けない（今の表示に落とす）
  - 様子の plan ブロックは `slack.client`（`webClient`）から送るので、こちらも包む
- `chat.update` には付けない（受け付けないため）。書き換えた投稿の名前が残るかは、実機で確かめる
- **scope が足りないときは今の表示に落とす**。名前を付けて送って `missing_scope` で断られたら、名前を外して送り直す。送り直しが通ったら、以後は名前を付けずに送り、警告を 1 度だけ出す。送り直しも断られたら、名前のせいではないので、その失敗をそのまま返す
- 手代の名前に番号やリポジトリ名を入れない。手代は 1 スレッドに 1 人で、スレッドの先頭の依頼に `[<org>/<repo>]` が書いてあり、どの手代かはスレッドで分かるため
- **監督役の投稿は変えず、app の名前（`banto`）のまま出す**。番頭と手代が名前を持てば、app の名前で出る投稿は監督役だけになり、見分けられる

## Alternatives Considered

- **WebClient の `requestInterceptor` で名前を足す**: 送る直前の本文は直列化済みで書き換えにくく、`missing_scope` で断られたときに送り直せない
- **Chat SDK を通さず、すべての投稿を Web API で直接送る**: 流し方の途中での切り替え（10 分で流しが切れたときの続き）やカードの組み立てを自前で持つことになる（ADR-0013 と同じ理由で Chat SDK に任せる）
- **チャンネルとスレッドで話し手を推し量る**（#main は番頭、#worker のスレッドは手代）: 番頭が #worker のスレッドに書く一言（手代を始められなかったとき）を手代と取り違える
- **監督役を「監督役」の名前にする**: 監督役は本体が壊れたときにも動く小さな bash で、scope が無いときの送り直しを持たせると複雑になる（#16 で plan ブロックが弾かれたときに text だけに切り替える処理が入り、さらに分岐が増える）。既定の名前のままでも見分けられるので、必要になったらそのときに足す
- **手代の名前にリポジトリ名を入れる**: 手代の投稿のたびにリポジトリ名が並ぶだけで、スレッドの中では見分ける役に立たない。リポジトリの名前を router から返信の経路へ渡す手間も増える

## Consequences

### Positive

- #main と #worker で、番頭・手代・監督役の投稿を名前とアイコンで見分けられる
- scope が無くても投稿は失敗せず、今の表示のまま出る

### Negative

- Chat SDK の内部の `_client` に頼る。版が上がって形が変わると、名前が付かなくなる（起動時に警告が出る）
- `AsyncLocalStorage` で話し手を渡すので、新しい投稿の経路を足すときに包み忘れると、その投稿は app の名前で出る
- 主人が `chat:write.customize` の付いた app を入れていなければ、scope を足して入れ直すまで名前は変わらない

### Neutral

- manifest（`slack-apps/banto/manifest.json`）には ADR-0008 のときから `chat:write.customize` が入っている

## References

- [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage)
- [chat.startStream](https://docs.slack.dev/reference/methods/chat.startStream)
- [chat.update](https://docs.slack.dev/reference/methods/chat.update)
- [chat:write.customize](https://docs.slack.dev/reference/scopes/chat.write.customize)
- [ADR-0008](0008-single-slack-app.md)、[ADR-0013](0013-show-progress-while-working.md)
