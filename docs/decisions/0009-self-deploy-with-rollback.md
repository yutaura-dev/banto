# ADR-0009: banto は監督役を通して自分をデプロイし、壊れたら前のリリースに戻す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

banto の開発そのものを、Slack から番頭と手代に任せたい（#worker に `[yutaura-dev/banto] …` と投稿して直させる）。そのためには、次の問題を片づける必要がある。

- 手代が直して main に push しても、動いている banto には反映されない
- 壊れた変更を入れると banto が止まり、Slack から直せなくなる
- 入れ替えのときに、動いている手代や番頭の作業が途中で切れる
- 今は開発者のセッションの `slack run` に乗って動いており、常駐していない

新旧 2 つを同時に動かす blue-green は向かない。Slack の Socket Mode はつながっている接続にイベントを振り分けるので、どちらに投稿が届くか決まらない。番頭の長いセッションも 2 つのプロセスで同時には開けない。

## Decision

- **本体と監督役を分ける**。本体（`src/app.ts`）は `<state>/releases/<sha>` に置いたリリースから、systemd の unit（`Restart=always`）で動かす。監督役（`deploy/banto-deploy`）は本体と別に固定して置き、めったに変えない。Slack から直すのは本体だけにする
- **デプロイの手順**（監督役）:
  1. origin から指定の sha を取り出し、`bun install --frozen-lockfile`、型検査、`bun test` を通す。通らなければ入れ替えない
  2. `current` のリンクを新しいリリースに替え、本体を再起動する
  3. 本体が「つながって番頭が始まった」ことを示す ready ファイルを書くまで待つ。決めた時間内に書かれない、または起動直後に落ち続けるなら、前のリリースに戻して再起動する
  4. 結果を #main に投稿する
- **本体は穏やかに止まる**。SIGTERM を受けたら新しい仕事を断り、動いている手代を一定時間待つ。主人の承認を待っている手代は取り消し（ADR-0027 で承認は待たない形になり、カードは再起動をまたいで残るようになった）、「再起動のため中断しました。返信すると続きから動きます」と書く。セッションは保存されているので、続きは resume できる
- **デプロイは主人のボタンで決める**。番頭の `deploy` の道具は承認なしに通さず、主人がカードで許可したときだけ監督役を起こす。banto が自分のコードを入れ替えて動き続ける輪に、必ず人の判断を挟むため（charter の「承認は人だけ」と同じ考え）
- 最初は systemd のユーザー unit で動かし、M4 で NixOS module に移す

## Alternatives Considered

- **新旧を同時に動かす blue-green**: Context のとおり、Socket Mode と番頭のセッションの性質に合わない
- **origin/main が進んだら自動でデプロイする**: 主人の知らないうちに banto の振る舞いが変わる。手代の push は承認済みでも、「いつ入れ替えるか」は主人が決めたい
- **nixos-rebuild でデプロイする**: sudo（本人確認）が要り、Slack から完結しない。監督役と実行環境だけを NixOS が持ち、本体のコードは監督役が入れ替える形にする

## Consequences

### Positive

- 手代が直した banto を、Slack のボタンでデプロイできる。壊れていても前のリリースに戻り、Slack から直し続けられる
- 入れ替えで作業が黙って消えない

### Negative

- 監督役そのものが壊れると、Slack からは直せない。監督役は小さく保ち、変更は主人が手元で入れる。最後の逃げ道は SSH と Claude Code の Remote Control（監督役の変更の入れ方は [ADR-0017](0017-replace-supervisor-on-owner-approval.md) で、デプロイのカードで主人が承認する形に改めた）
- リリースごとに依存を入れるので、ディスクを使う。古いリリースの片づけが要る

### Neutral

- 再起動のたびに番頭は resume し、止まっていた間の投稿を取り戻す（ADR-0006）

## References

- [ADR-0006: 番頭も Agent SDK で、1 つの長いセッションとして動かす](0006-main-runs-as-long-lived-agent-sdk-session.md)
- [ADR-0008: Slack app は番頭と手代で 1 つにする](0008-single-slack-app.md)
- [ADR-0017: 監督役の入れ替えも、deploy の道具が主人のカードの承認を受けて行う](0017-replace-supervisor-on-owner-approval.md)
