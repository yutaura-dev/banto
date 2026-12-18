# ADR-0013: 番頭と手代が動いているあいだ、会話の場に様子を出す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

番頭や手代が考えている間や道具を呼んでいる間、Slack からは止まっているのか動いているのか分からなかった。

- 手代は、ツールの進み具合を `task_update` のチャンクとしてスレッドに流すつもりで作っていた。しかし Chat SDK は、受け取ったメッセージから宛先（`recipient_user_id` / `recipient_team_id`）を拾ってネイティブの流し方（`chat.startStream` など）を選ぶ。banto は `bot.thread(id)` で作ったスレッドに流しているため宛先が無く、投稿と編集で済ませる流し方に落ちていた。その流し方では文章以外のチャンクが捨てられるので、ツールの進み具合は一度も出ていなかった
- 番頭は道具（`post` / `reply`）でしか書かないので、考えている間は #main に何も出ない
- Slack の Web API にはレート制限がある。`chat.appendStream` は Tier 4（毎分 100 回ほど）、`chat.update` は Tier 3（毎分 50 回ほど）。手代は最大 3 人同時に動き、1 人でもツールを何十回も呼ぶ

参考にしたのは、Slack の流し方でタスクパネルを出している別の bot。経過を 1 つのタスクにまとめて `appendStream` の回数を抑え、動き始めた時点ですぐにタスクを立てていた。

## Decision

### 手代: スレッドの返信に、経過のカードを流す

- Slack の adapter の `stream` を直接呼び、主人のユーザー ID と、起動時に `auth.test` で得たワークスペース ID を宛先として渡す。ワークスペース ID が分からないときと、adapter がネイティブの流し方を使えないと返したときは、これまでどおり `Thread.post` で流す
- タスクは `timeline` 表示にし、**文章と文章のあいだを 1 枚のカードにまとめる**。カードの見出しはいまの様子（「考え中…」「Bash を実行中」）、details には呼んだツールを 1 行ずつ積む。文章が届いたらカードを「道具を N 回使いました」の完了の形にしてから文章を流し、次に動き始めたら新しいカードを立てる
- 「考え中」は、動き始めたときと、呼んだツールの結果がすべてそろったときに出す。推論（thinking）の中身は出さない
- **間引き**: カードの更新は前の更新から 2 秒あけ、そのあいだに届いた同じカードへの更新は 1 回に畳む（見出しと状態は最後のもの、行はつなげる）。文章は Slack の SDK が溜めてから送るので待たせない。返信を閉じるときは待たずに送りきる
- 1 枚のカードに積む行は 30 行まで。超えたら省いたことを 1 行で伝える。経過と本文は 1 メッセージの枠を分け合っており、経過で使い切ると本文が送れなくなるため

### 番頭: #main に plan ブロックの 1 通を出し、終わったら消す

- 番頭に入力を渡したら、#main のトップレベルに Block Kit の `plan` ブロックで 1 通出す。見出しはいまの様子（「番頭: 考え中…」「番頭: 手代に依頼 を実行中」）、タスクはこの番で使った道具（直近 20 件）
- 書き換えは 3 秒あけ、そのあいだの変化は最新の 1 回にまとめる
- 番が終わったら（`result`、セッションが状態の知らせを出すなら `session_state_changed` の `idle`）投稿を消す。消せなかったときは「終わりました」の完了の形に書き換え、考え中のまま残さない
- スレッドには出さない。番頭はトップレベルにも返事をするので、スレッドに出すと主人の投稿ごとにスレッドができ、通知も飛ぶため
- Chat SDK の投稿はカードとテキストに限られ、`plan` ブロックを送れないので、Slack の Web API（`chat.postMessage` / `chat.update` / `chat.delete`）を adapter（`src/adapters/slack/status-message.ts`）から直接呼ぶ

### Slack の scope

追加しない。`chat.startStream` / `chat.appendStream` / `chat.stopStream` / `chat.postMessage` / `chat.update` / `chat.delete` は、どれも既存の `chat:write` で足りる。`plan` と `task_card` のブロックも、メッセージに置くだけなら scope は要らない。

## Alternatives Considered

- **番頭の様子を、主人の投稿への ⏳ リアクションで示す**: 静かで API の回数も少ないが、`reactions:write` の scope を足すことになり、何をしているかまでは見えない。主人が plan ブロックで見たいと決めた
- **番頭の様子を、主人の投稿のスレッドにカードとして流す**: scope は要らないが、番頭がトップレベルに返事をしたときにスレッドが余計にでき、通知も飛ぶ
- **`assistant.threads.setStatus`（「考え中…」の表示）**: Slack の AI アプリの機能を有効にし、`assistant:write` の scope が要る。チャンネルのスレッドでどこまで使えるかも確かめきれなかった
- **ツールごとにカードを立てる**: Slack の adapter はカードの更新ごとに `appendStream` を 1 回呼ぶので、id が多いと畳めず、レート制限に届きやすい。1 メッセージに置けるブロックの数にも上限がある
- **Slack の `chatStream` を自分で呼び、複数のチャンクを 1 回の `appendStream` にまとめる**: 回数はさらに減らせるが、10 分で流しが切れたときに新しいメッセージへ続ける処理を自前で持つことになる。Chat SDK の adapter に任せる

## Consequences

### Positive

- 手代のスレッドで、考え中か、どの道具を使っているかが分かる
- 番頭が動いている間、#main に様子が出て、終わると消える
- scope を足さないので、主人がアプリの設定を変えなくてよい

### Negative

- 手代の経過は、ワークスペース ID が分からないと出ない（起動時の `auth.test` が失敗したとき）
- 番頭の様子は #main のトップレベルに出るので、主人がスレッドの中で番頭と話しているときは、スレッドの中には様子が出ない
- 番頭の投稿を消すと、#main に一瞬だけ投稿が現れて消える

### Neutral

- `plan` ブロックで tasks を空にしたときの描き方が決まっていないので、道具をまだ使っていないときは、いまの様子を 1 つのタスクとして出す

## References

- [Plan block](https://docs.slack.dev/reference/block-kit/blocks/plan-block)
- [chat.appendStream](https://docs.slack.dev/reference/methods/chat.appendStream)
- [chat.startStream](https://docs.slack.dev/reference/methods/chat.startStream/)
- [ADR-0004](0004-agent-sdk-and-chat-sdk-for-worker.md)、[ADR-0008](0008-single-slack-app.md)
