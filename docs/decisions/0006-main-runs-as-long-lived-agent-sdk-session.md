# ADR-0006: 番頭も Agent SDK で、1 つの長いセッションとして動かす

- **Status**: Accepted（`permissionMode` の決定は [ADR-0010](0010-auto-permission-mode.md) で置き換え）
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

ADR-0002 で、番頭は Claude Code の Channels で常駐セッションに出来事を押し込む形にした。Phase 2 の設計に入る前に Channels の今の仕様を調べ直すと、常駐させるうえで次の問題があった。

- 自作の channel は Anthropic の許可リストに載らないため、`--dangerously-load-development-channels` で起動する必要がある。このフラグは**起動のたびに対話の確認ダイアログ**を出し、`-p` や Agent SDK から渡すと黙って無視される。落ちたら systemd が立ち上げ直す、ができず、再起動のたびに主人が端末で確認する必要がある
- 対話モードの `claude` なので、端末（tmux など）の中で動かす必要がある
- 止まっている間に届いた出来事の扱い、resume したときの channel のつなぎ直し、compaction のあとの `instructions` の扱いは、ドキュメントに書かれていない。research preview なので、構文やプロトコルも変わりうる

一方、ADR-0002 が Agent SDK を退けた理由（API key が前提になる）は、ADR-0004 で成り立たないと分かり、手代はすでに Agent SDK でサブスクリプションの枠で動いている。Agent SDK には、1 つのセッションを開いたまま、あとから user メッセージを押し込み続ける形（streaming input: `query()` の `prompt` に AsyncIterable を渡す）がある。長くなれば自動で compaction され、プロセスが落ちても `resume` で同じ会話に戻れる。

## Decision

- **番頭は Agent SDK の streaming input で、1 つの長いセッションとして動かす**。会話の場の出来事は、送り手を確かめたうえで user メッセージとしてこのセッションに押し込む
- 番頭のセッション ID を状態として保存し、プロセスが起動するたびに `resume` で同じ会話に戻る。これが「流れを全部知っている」連続性の土台になる
- 番頭の確認の要る操作も、手代と同じく `canUseTool` で受け、主人が会話の場のボタンを押したときだけ進める
- 番頭も手代も、主人の user の設定（`~/.claude` の CLAUDE.md、plugin、MCP など）とプロジェクトの設定を読む（`settingSources: ["user", "project"]`）。主人は user の側にもハーネスを整えており、番頭と手代にもそれを使って働いてほしいため。`permissionMode` は `default` を明示し、user の設定の `defaultMode` で承認が自動にならないようにする
- 番頭は #main で最後に受け取った投稿の位置を保存する。起動したら、それより後の主人の投稿を時刻順にまとめて渡し、止まっていた間の出来事も取りこぼさない
- 番頭は、出力をそのまま流すのではなく、banto が渡す道具（スレッドへの返信と、トップレベルへの投稿）で #main に書く。どこに書くかを番頭が選べ、Phase 4 で自分から話しかけるときもそのまま使える
- 番頭と手代は同じ Bun のプロセスに置けるようにし、systemd の常駐を 1 つにまとめられる形を目指す。ただし、番頭と手代のやりとりを会話の場に残す（主人が見て割り込める）という ADR-0002 の方針は変えない

ADR-0002 のうち、番頭を Channels で動かす部分だけをこの ADR で置き換える。番頭と手代で bot を分けること、やりとりを会話の場に残すことは引き続き有効。

## Alternatives Considered

- **Channels のまま、tmux の中で常駐させる**: 自動での再起動ができず、主人がいない間に落ちたら番頭が止まったままになる。charter の「自発性」（いない間も前に進める）を満たせない
- **自作の channel を公式の許可リストに載せる / 組織の `allowedChannelPlugins` に足す**: 前者は banto の側で決められない。後者は Team / Enterprise の managed settings の仕組みで、個人のプランでは使えない
- **`claude --bg`（バックグラウンドのセッション）に Channels を組み合わせる**: 起動の手間は減るが、開発用フラグの確認ダイアログは避けられない
- **手代と同じく、出来事のたびに `resume` で 1 往復ずつ動かす**: 動くが、往復ごとにプロセスの起動とセッションの読み込みがかかる。番頭は出来事を絶えず受け取るので、開いたままのほうが速く、途中の出来事もキューに積める

## Consequences

### Positive

- systemd の `Restart=always` で落ちても立ち上がり、`resume` で続きから動く。端末が要らない
- 承認、途中経過、会話の場との接続を、手代のために作った部品（`ApprovalBook`、`ProgressTracker`、Chat SDK の adapter）で使い回せる
- research preview の仕様変更に振り回されない

### Negative

- 番頭が動いている間、主人が端末から同じセッションに直接入ることはできない。話しかけるのは会話の場から。端末で見たいときは、止めてから `claude --resume` で開く
- 出来事を順に押し込む、セッションが落ちたら立ち上げ直す、といった Channels が持っていた部分を banto 側で書く

### Neutral

- 番頭の作業ディレクトリ、番頭用の Slack app の形は、Phase 2 の実装で決める
- user の設定には主人の hook、許可ルール（`permissions.allow`）、MCP サーバーが含まれる。許可ルールに当たる操作は、対話で使うときと同じく承認を求めずに進む。承認の入口は `canUseTool`（Slack のボタン）で、`PermissionRequest` の hook は通らないことを実機で確かめた

## References

- [ADR-0002: 番頭は Channels、手代はスレッドごとのセッションにする](0002-main-and-worker-architecture.md)
- [ADR-0004: 手代の実行を Agent SDK、会話の場を Chat SDK にする](0004-agent-sdk-and-chat-sdk-for-worker.md)
- [Claude Code: Channels](https://code.claude.com/docs/en/channels)
- [Agent SDK: Streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)
- [Agent SDK: Sessions](https://code.claude.com/docs/en/agent-sdk/sessions)
