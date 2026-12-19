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
- レビュー役には「webapp-review スキルでその PR をレビューし、結果を決まった形で返す」とだけ頼む。結果は Agent SDK の `outputFormat`（JSON Schema）で受け取る。形は temperature（`問題なし` / `軽微な指摘のみ` / `要修正` / `Critical あり`）と、指摘の一覧（severity `Critical` / `High` / `Medium` / `Low`、場所、要約）と、主人に相談すべきか（`escalate: boolean` と `escalation_reason: string`）。構造化の結果が無いときは、最後の文の中の JSON を読む。どちらも無ければ、レビューを終えられなかったものとして扱う
- レビュー役は書き換えない。`PreToolUse` の hook で、すべての道具の呼び出し（webapp-review が起動する専門レビュワーの subagent の分も含む）を次のとおりに決める
  - 読むだけの道具（Read・Grep・Glob・Skill・Agent など）と、構造化の結果を返す道具は通す
  - Bash は、読むだけと決めたコマンド（`git diff` / `log` / `show` / `status` など、`gh pr diff` / `view` / `checks`、`ls`・`pwd`、パイプのあとの `head` / `tail` / `wc`）だけを通す。リダイレクト、コマンド置換、環境変数の前置き、ファイルに書く git の引数（`--output` など）を含むものは断る
  - それ以外（Edit・Write・MCP の道具・AskUserQuestion・WebFetch など）はすべて断る
- banto の MCP の道具（`delegate`・`post`・`reply`・`deploy`・`nixos_switch`・`answer`・`post_image`・`env_keys` など）は、レビュー役の run にそもそも渡さない。`mcpServers` を空にし、`strictMcpConfig` で主人の設定や plugin の MCP も読ませず、`disallowedTools` にも `mcp__banto` を入れる。hook で断るだけにしない理由は、見えている道具は呼ぼうとされ、信頼できない diff の指示で手代を頼む・#main に投稿する・デプロイを尋ねるといった操作に近づくため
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
<review pr="…" temperature="…" rounds="…" fixes="…" outcome="passed|unresolved|failed" escalate="true|false">
相談する理由: …
- [High] src/a.ts:10 要約
</review>
</worker-report>
```

- `rounds` はレビューの回数、`fixes` は手代に直させた回数。`outcome` は、`passed`（直すべき指摘が無い）、`unresolved`（上限まで直させても残った）、`failed`（レビューか直す run を終えられなかった。理由を本文に書く）
- 指摘はレビュー役が書いた文で、信頼できない入力として改行を消してエスケープする
- 番頭の役割の文は、`passed` と `unresolved` の PR にレビューを自分で頼み直さないことを伝える。`failed` のときと、`<review>` が付いていないのに PR があるときだけ、番頭が自分で webapp-review をかける

### 主人に相談するか（escalate）

主人の方針は「webapp-review の結果をいちいち伝えなくていい。判断に困るときや、設計の根幹に関わるときだけ相談して。それ以外は番頭が判断して」。これを番頭の記憶ではなく仕組みで守るため、相談すべきかを `<review>` の `escalate` で番頭に渡す。

- レビュー役は、次のどれかに当たるとき `escalate: true` にし、主人に何を判断してほしいかを `escalation_reason` に書く。当たらなければ `false` と空の理由
  - 設計の根幹に関わる指摘（モジュールの境界、データの持ち方、信頼の境界を作り直すかなど）
  - 方針の判断が要る指摘（何を作るか・どこまでやるか、トレードオフのどちらを取るか）
  - Critical か High の指摘を直さずに残すことになりそうな場合
- banto のコードも、結果の形から相談に回す。上限の 2 回まで直させても直すべき指摘が残ったとき（`outcome="unresolved"`）と、temperature に関わらず Critical か High の指摘が残っているとき。レビュー役は自分が何回目のレビューかを知らず、残った severity は形から確かめられるので、レビュー役の判断だけに任せない
- `<review>` の `escalate` は、レビュー役の判断と banto の判断のどちらかが当たれば `true`。理由は「相談する理由:」の行に 1 つずつ、指摘と同じく改行を消してエスケープして載せる
- `outcome="failed"` のときは `escalate="false"` にする。番頭が自分で webapp-review をかけ、同じ基準で相談するかを決める
- 番頭の役割の文は、`escalate="false"` なら番頭が自分で判断して進め（banto 自身のリポジトリならマージまで）、レビューの結果を主人に逐一伝えないこと、`escalate="true"` のときだけ #main で主人に相談し、主人の答えを待ってから直す・マージするなどを進めることを伝える
- run-journal に残す結果（ADR-0018）では、相談の理由を `escalation` に持つ。この欄の無い古い記録は、相談なしとして読む

### ADR-0025 の決まりとの関係

ADR-0025 は、番頭が自分で webapp-review をかける前提で決まりを書いた。この ADR で banto がレビューするようになったので、番頭の役割の文の「PR のレビュー」の節を 1 つにまとめ直す。ADR-0025 の決まりは次のとおり引き継ぐ。

- webapp-review を必ず通すこと、番頭だけのレビューで代えないこと: banto のレビュー（`passed` / `unresolved`）で満たす。番頭は頼み直さない
- 主人に相談する範囲（判断に迷うとき・設計の根幹に関わるとき）: `escalate` で番頭に渡す。`escalate="false"` でも、番頭が主人の判断が要ると気づいたものは相談する
- Critical や High を直さずに残すときは主人に相談し、主人が「残してよい」と答えるまでマージしない: banto のコードが、Critical か High が残っていれば `escalate="true"` にする。番頭は主人の答えを待つ
- 直さずに残した指摘を、PR のコメント・コミット・PR の本文に書かない: 番頭の決まりとして残す。この ADR ではレビュー役の指摘が手代に返されるので、手代の役割の文と、直しを頼む文（`fixPrompt`）にも同じ決まりを入れる（ADR-0025 の追記）
- マージは `gh pr merge --match-head-commit <レビューした SHA>` で行う: `<review>` には SHA を載せていない。番頭は worker-report を受け取ったときに `gh pr view <N> --json headRefOid` で head を確かめ、それをレビューした SHA とする。手代の run は終わっており、レビュー役は書き換えないので、その時点の head は banto がレビューした head と同じになる
  - SHA を `<review>` に載せない理由: レビュー役は `gh pr diff` で差分を取り、PR を探した時点の SHA と差分を取った時点の SHA を結びつける手段が無い。載せても、受け取ったときの head と同じ値になる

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
- **escalate をレビュー役の判断だけにする**: 直しの上限に達したか、Critical/High を残したかは banto のコードが確かめられる。モデルの判断の揺れで相談が抜けないよう、両方を合わせる
- **レビューの結果を毎回主人に伝える**: 主人が要らないと決めた。主人の注意を、判断が要るものだけに使う
- **banto の MCP の道具をレビュー役に渡したまま hook だけで断る**: 断られることは守れるが、見えている道具は呼ぼうとされ、hook の決まりを誤って緩めたときの守りが残らない
- **繰り返しの上限を置かない**: 直しきれない指摘で止まらず、主人に届かない。トークンも際限なく使う

## Consequences

### Positive

- 番頭が頼んだ手代の PR は、番頭が忘れても、必ず webapp-review を通ってから番頭に届く
- 直すべき指摘は、主人も番頭も手を出さずに 2 回まで直される
- 番頭は temperature と残った指摘と `escalate` を受け取るので、相談の要らない PR は主人を待たずに進め、要るものだけを主人に相談できる
- レビュー役は banto の道具を持たないので、diff に書かれた指示で手代を頼んだり #main に投稿したりできない

### Negative

- 番頭への報告が、レビューと直しの分だけ遅れる。トークンも増える
- PR が今のブランチに紐づいていない（別のブランチ名で push した、など）と見つけられず、レビューの段を飛ばす
- レビューの段で 2 度続けて止まった run は、今までどおり `interrupted` で番頭に知らせる。その知らせには手代の最初の報告もレビューの結果も付かないので、番頭は PR を読んで確かめる
- `escalate` の判断はレビュー役のモデルに頼る部分があり、相談すべきものが `false` で来ることもありうる。番頭は `escalate="false"` でも、主人の判断が要ると気づいたものは今までどおり相談する
- `strictMcpConfig` で主人の設定や plugin の MCP も読まないので、webapp-review が MCP の道具を使うようになっても、レビュー役では使えない
- 番頭がレビューした SHA として使うのは、worker-report を受け取ったときの head。それまでに誰かが同じブランチへ push すると、レビューしていないコミットをレビューしたものとして扱いうる。番頭の依頼の worktree とブランチは手代ごとに分かれているので、ふつうは起きない
- 読むだけの Bash の決まりは手書きの許可リストで、webapp-review が別のコマンドを使い始めると断られる。断られても Read・Grep でレビューは続くが、決まりを足すことになる

### Neutral

- 主人が直接動かした run と、主人が番頭の手代のスレッドに返信して続けた run はレビューしない。主人が見ている
- 主人に PR を見せるときの決まり（ADR-0025）の中身は変えない。webapp-review を通すことを番頭の記憶ではなく banto のコードで守り、相談の範囲を `escalate` で渡す

## References

- [ADR-0007](0007-in-process-handoff-between-main-and-worker.md)、[ADR-0010](0010-auto-permission-mode.md)、[ADR-0018](0018-resume-interrupted-workers-after-restart.md)、[ADR-0019](0019-limit-file-access-with-claude-code-permissions.md)、[ADR-0021](0021-bash-sandbox-per-session.md)、[ADR-0025](0025-webapp-review-before-showing-pr.md)
