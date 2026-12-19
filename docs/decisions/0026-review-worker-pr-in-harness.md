# ADR-0026: 番頭が頼んだ手代の PR は、banto が webapp-review にかけ、直させてから番頭に渡す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

主人の方針は「PR を主人に見せる前に、webapp-review（`yutaura-toolkit:webapp-review`）を必ず通す」。[ADR-0025](0025-webapp-review-before-showing-pr.md)（PR #36）は、これを番頭の役割の文に書いて決まりにした。しかし役割の文は番頭が守らなければ素通りし、実際に抜けたことがある。主人は、決まった手順は役割の文ではなくハーネス（banto のコード）で強制したいと決め、直してはもう一度レビューする繰り返しも自動にすると決めた。

## Decision

### いつレビューの段に進むか

- 起点が番頭の依頼（`delegate`）の run が成功で終わったとき、番頭に worker-report を渡す前に、レビューの段に進む。主人が #worker で直接動かした run（起点 `owner`）は、主人が自分で見ているので進まない
- PR は、手代の worktree で `gh pr view --json number,url,state` を走らせて見つける。今のブランチに紐づく開いた PR があれば、それをこの run が作ったか更新した PR とみなす。番頭の依頼はいつも新しい worktree とブランチ（`banto/<セッション ID>`）で始まるので、そのブランチの PR はこの仕事のものと言える
  - PR が無い（`no pull requests found`）か、開いていない run は、レビューの段を飛ばし、今までどおりの worker-report を渡す
  - `gh` そのものが失敗したとき（ネットワークなど）は、PR の有無が分からないので、レビューを終えられなかったことを worker-report に付ける
- 報告の文の URL は使わない。手代は関係する別の PR（参考にした PR、先にマージした PR）の URL も書くので、どれがこの仕事の PR か決められない

### レビュー役

- 同じスレッドで、手代とは別の Agent SDK のセッション（新しいセッション ID、作業ディレクトリは手代の worktree）を立てる。手代のセッションを使わない理由は、作った本人の文脈に引きずられず、PR だけを見て判断させるため
- レビュー役には「webapp-review スキルでその PR をレビューし、結果を決まった形で返す」とだけ頼む。結果は Agent SDK の `outputFormat`（JSON Schema）で受け取る。形は temperature（`問題なし` / `軽微な指摘のみ` / `要修正` / `Critical あり`）と、指摘の一覧（severity `Critical` / `High` / `Medium` / `Low`、場所、要約）。構造化の結果が無いときは、最後の文の中の JSON を読む。どちらも無ければ、レビューを終えられなかったものとして扱う
- レビュー役は書き換えない。`PreToolUse` の hook で、すべての道具の呼び出し（webapp-review が起動する専門レビュワーの subagent の分も含む）を次のとおりに決める
  - 読むだけの道具（Read・Grep・Glob・Skill・Agent など）と、構造化の結果を返す道具は通す
  - Bash は、読むだけと決めたコマンド（`git diff` / `log` / `show` / `status` など、`gh pr diff` / `view` / `checks`、`ls`・`pwd`、パイプのあとの `head` / `tail` / `wc`）だけを通す。リダイレクト、コマンド置換、環境変数の前置き、ファイルに書く git の引数（`--output` など）を含むものは断る
  - それ以外（Edit・Write・MCP の道具・AskUserQuestion・WebFetch など）はすべて断る
- 権限のモードは `default` にし、`canUseTool` は常に断る。hook で通したもの以外は、主人のカードにも番頭の相談にも行かない。レビュー役が主人に尋ねる操作は、そもそも出ない
- ファイルの届く範囲（ADR-0019）と Bash の sandbox（ADR-0021）は、手代と同じものを渡す

### 直させる繰り返し

- temperature が `要修正` か `Critical あり` なら、指摘（Critical・High・Medium と、その場所と要約）を、元の手代のセッションに resume で返す。依頼文では「直して同じ PR に push し、直さない指摘があれば理由を書く」と頼む。この run の起点は `delegate` のままで、承認は主人のカード、相談は番頭に行く
- 直したら、もう一度レビューの段に進む。手代に返して直させるのは 2 回まで（`MAX_FIX_ROUNDS`）。レビューは最大 3 回になる。3 回目でも直すべき指摘が残れば、繰り返しをやめ、残った指摘を付けて番頭に渡す
- 直す run が失敗したとき、レビュー役が失敗したときも、繰り返しをやめ、そのことを付けて番頭に渡す
- スレッドには、レビューを始めること、結果の temperature、手代に返して直させることを一行ずつ残す。主人はスレッドで流れを見られる

### 番頭に渡す形

- レビューの段を通った run の worker-report には、`<review>` を必ず付ける。PR が無い run には付けない

```
<worker-report thread_id="…" status="done">
手代の最初の報告
<review pr="…" temperature="…" rounds="…" fixes="…" outcome="passed|unresolved|failed">
- [High] src/a.ts:10 要約
</review>
</worker-report>
```

- `rounds` はレビューの回数、`fixes` は手代に直させた回数。`outcome` は、`passed`（直すべき指摘が無い）、`unresolved`（上限まで直させても残った）、`failed`（レビューか直す run を終えられなかった。理由を本文に書く）
- 指摘はレビュー役が書いた文で、信頼できない入力として改行を消してエスケープする
- 番頭の役割の文は、この `<review>` を主人に PR を伝えるときに添えること、レビューを自分で頼み直さないことを伝える。`failed` のときだけ、番頭が自分で webapp-review をかけてから主人に見せる

### 再起動したとき

- worker-runs.json の記録（ADR-0018）に、レビューの段の進み具合 `review` を足す。手代の最初の報告、済んだレビューの回数、直させている途中か、直前の結果を残し、段が進むたびに書き直す
- 立ち上がり直したとき、`review` のある記録は、手代の作業ではなくレビューの段の続きから再開する
  - 直させている途中で止まったなら、手代のセッションに今までと同じ「止まったので状態を確かめて続けて」を渡して続けさせ、そのあとレビューに進む
  - それ以外なら、レビュー役を新しく立ててレビューし直す（レビュー役のセッションは続けない。読むだけなので、やり直しても失うものが無い）
- 自動の再開の上限（1 回）は、レビューの段でも同じ記録で数える

## Alternatives Considered

- **報告の文から PR の URL を読む**: 別の PR の URL を拾いうる。手代が URL を書き忘れると抜ける
- **番頭がレビューを頼む（役割の文、ADR-0025）**: 番頭が忘れると素通りする。主人がハーネスで強制すると決めた
- **手代自身に webapp-review をかけさせる**: 書き換える権限を持ったまま自分の PR を評価するので、指摘を直したことにして甘く出せる。結果の形も揃わない
- **レビュー役を `auto` モードにする**: 分類器が決めきれない操作が主人のカードになる。読むだけの役に主人の判断は要らない
- **Bash をレビュー役から外す**: webapp-review は `gh pr diff` や `git diff` で差分を取るので、使えないとレビューにならない
- **繰り返しの上限を置かない**: 直しきれない指摘で止まらず、主人に届かない。トークンも際限なく使う

## Consequences

### Positive

- 番頭が頼んだ手代の PR は、番頭が忘れても、必ず webapp-review を通ってから番頭に届く
- 直すべき指摘は、主人も番頭も手を出さずに 2 回まで直される
- 番頭は temperature と残った指摘を受け取るので、主人に PR を伝えるときにそのまま添えられる

### Negative

- 番頭への報告が、レビューと直しの分だけ遅れる。トークンも増える
- PR が今のブランチに紐づいていない（別のブランチ名で push した、など）と見つけられず、レビューの段を飛ばす
- レビューの段で 2 度続けて止まった run は、今までどおり `interrupted` で番頭に知らせる。その知らせには手代の最初の報告もレビューの結果も付かないので、番頭は PR を読んで確かめる
- 読むだけの Bash の決まりは手書きの許可リストで、webapp-review が別のコマンドを使い始めると断られる。断られても Read・Grep でレビューは続くが、決まりを足すことになる

### Neutral

- 主人が直接動かした run と、主人が番頭の手代のスレッドに返信して続けた run はレビューしない。主人が見ている
- 主人に PR を見せるときの決まり（ADR-0025）そのものは変えない。それを番頭の記憶ではなく banto のコードで守る

## References

- [ADR-0007](0007-in-process-handoff-between-main-and-worker.md)、[ADR-0010](0010-auto-permission-mode.md)、[ADR-0018](0018-resume-interrupted-workers-after-restart.md)、[ADR-0019](0019-limit-file-access-with-claude-code-permissions.md)、[ADR-0021](0021-bash-sandbox-per-session.md)、[ADR-0025](0025-webapp-review-before-showing-pr.md)
