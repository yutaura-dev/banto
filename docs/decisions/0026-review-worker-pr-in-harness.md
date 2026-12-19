# ADR-0026: 番頭が頼んだ手代の PR は、banto が webapp-review にかけ、直させてから番頭に渡す

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

主人の方針は「PR を主人に見せる前に、webapp-review（`yutaura-toolkit:webapp-review`）を必ず通す」。[ADR-0025](0025-webapp-review-before-showing-pr.md)（PR #36）は、これを番頭の役割の文に書いて決まりにした。しかし役割の文は番頭が守らなければ素通りし、実際に抜けたことがある。主人は、決まった手順は役割の文ではなくハーネス（banto のコード）で強制したいと決め、直してはもう一度レビューする繰り返しも自動にすると決めた。

## Decision

### いつレビューの段に進むか

- 起点が番頭の依頼（`delegate`）の run が成功で終わったとき、番頭に worker-report を渡す前に、レビューの段に進む。主人が #worker で直接動かした run（起点 `owner`）は、主人が自分で見ているので進まない
- PR は、手代の worktree の今のブランチを banto の git で読み、そのブランチを `gh pr view <ブランチ> --repo <org>/<repo>` で引いて見つける。gh に手代の worktree で git を動かさせないため。今のブランチに紐づく開いた PR があれば、それをこの run が作ったか更新した PR とみなす。番頭の依頼はいつも新しい worktree とブランチ（`banto/<セッション ID>`）で始まるので、そのブランチの PR はこの仕事のものと言える
  - PR が無い（`no pull requests found`）か、開いていない run のうち、作業ブランチを origin に push していないものは、PR を作らない仕事（調べものなど）とみなし、レビューの段を飛ばして今までどおりの worker-report を渡す
  - 作業ブランチを push したのに開いた PR が無い run は、`failed`（理由のコード `no-pr`）で番頭に渡し、必ず相談にする。PR を作り損ねたか別の場所に作った作業を、レビューを通さずに番頭が完了と受け取らないため。push したかを確かめられなければ `pr-lookup-failed` にする
  - `gh` そのものが失敗したとき（ネットワークなど）は、PR の有無が分からないので、レビューを終えられなかったこと（`failed`）を worker-report に付ける
- 取り違えないよう、次をすべて確かめる。1 つでも合わなければレビューせず、`failed` で番頭に渡す
  - PR の base のリポジトリが、依頼の target（`<org>/<repo>`）と一致する。target は run の記録（worker-runs.json）に残し、立ち上がり直したあとも確かめられるようにする
  - PR の head が fork にない
  - PR の `headRefOid` が、worktree の HEAD と一致する
- `gh` と `git` の呼び出しには期限を付ける。banto が呼ぶ git は、期限を渡さなければ、origin と話すもの（fetch・ls-remote・clone・push）は 5 分、ローカルだけで済むものは 30 秒で打ち切る。手代の worktree の add と remove は 10 分にする（node_modules の多い worktree の片付けが 30 秒を超え、途中で切れると半端な状態が残るため）
  - 期限が来たら、git を親とするプロセスグループごと止める。親の git だけを止めると、通信の子のプロセスが残るため。子が自分でも抜けるよう、HTTP の低速の打ち切りと ssh の接続・生存確認の期限も渡す（主人が ssh のコマンドを決めていれば、それを使う）
- GitHub の障害中は、PR を探せず `pr-lookup-failed` になるので、主人への相談が増える
- 手代には、PR のブランチをローカルのブランチと同じ名前で push するよう、役割の文で伝える。banto はローカルのブランチの名前で PR を探すため
- 報告の文の URL は使わない。手代は関係する別の PR（参考にした PR、先にマージした PR）の URL も書くので、どれがこの仕事の PR か決められない

### レビュー役

- 同じスレッドで、手代とは別の Agent SDK のセッション（新しいセッション ID）を立てる。手代のセッションを使わない理由は、作った本人の文脈に引きずられず、PR だけを見て判断させるため
- レビュー役の作業ディレクトリは、手代の worktree ではなく、PR の head の SHA を `git worktree add --detach` で切り出した使い捨ての checkout にする。手代の worktree には、コミットしていないファイルや `.worktreeinclude` で写したファイルがあり、PR の外のものをレビュー役に読ませうるため
  - 置き場所は banto の state の下（`<state>/reviews/`）。手代の sandbox から読めない場所にし、レビュー役に渡すものを手代に書き換えさせない
  - 切り出す元は、手代の worktree でも、その元の checkout（主人の作業場所）でもなく、banto 専用の bare clone（`<state>/review-mirrors/<org>/<repo>.git`）にする。手代の sandbox はどちらの `.git` にも書けるので、GitHub の PR と違う中身をレビュー役に読ませうるため。bare clone は手代の sandbox の読み書きの外に置く
  - レビューのたびに、bare clone に GitHub から PR の head（`refs/pull/<番号>/head`）を取り、取った head が `headRefOid` と一致することを確かめてから切り出す。一致しなければ `checkout-failed` にする。origin の URL は、確かめた PR の owner と name から組み立て、毎回設定し直す。元の checkout からは何も読まない
  - bare clone は、一時の場所で作って設定まで済ませてから置く。作り直すのは、git が「作られていない」と答えたとき（config が無い・repository でない・origin が無い）だけにする。期限切れ・中断・起動の失敗では作り直さずに投げる。壊れていない mirror を消すと、長い最初の取得をやり直し、同じ mirror から作った走っているレビューの checkout も壊すため。古い mirror はいったん脇へ rename してから消し、途中で止まっても半分消えた mirror を残さない。途中で止まっても、次のレビューで自分で直るようにするため
  - 最初の取得が期限切れで落ちたか、5 分を超えてから落ちた repo は、30 分のあいだ取り直さずに理由を添えてすぐ失敗させる。同じ mirror に並んだ別のレビューを、届かない repo の長い期限で止めないため。数秒で落ちた失敗（DNS の一時的な失敗や GitHub の 5xx）は覚えず、次のレビューで取り直す。覚えると、すぐ取り直せば通る repo のレビューが、banto を立ち上げ直すまで止まるため
  - まだ何も取れていない bare clone の最初の取得だけ、期限を 30 分にし、HTTP で何も流れないまま待つ時間を 60 秒から 300 秒に延ばす。大きなリポジトリでは GitHub が pack を用意するあいだ何も流れないため。大きなリポジトリでは数分で終わらず、切れるたびに最初からやり直すため。止められた取得の残骸は、次の取得の前に消す。ただし 1 時間より新しい残骸は消さない。鎖は banto のプロセスの中でしか並ばないので、外で走る git がいま書いている pack を消しうるため。同じ bare clone に触る取得は並べずに走らせる
  - bare clone は、取り直しを減らすために残す。使い捨ての checkout の置き場所（`<state>/reviews/`）とは分ける。起動のたびに `reviews/` の中身はすべて消すため
  - レビューが終わったら（失敗でも）消し、git の worktree の登録も片付ける。作る途中で失敗したときも、ロックを外して登録を消してから失敗にする。banto が途中で止まって残ったものは、次の起動で、run の再開より先に一覧だけ取り、起動を終えた（ready を書いた）あとで 1 件ずつ片付け、1 件の失敗でほかを止めない。片付けを起動の中で待たない理由は、git が止まると監督役が ready を待つ期限を超えるおそれがあるため。一覧を先に取る理由は、再開したレビューが作った置き場所を巻き込まないため
- PR の差分と情報は、banto が TypeScript の側で取る。タイトルと本文と base は `gh pr view` で、差分と変えたファイルの一覧と CLAUDE.md は、banto 専用の bare clone に base を取ってから、merge-base から head までの `git diff`（一覧は `--name-status -z --find-renames`）で取る。名前を変えたファイルは元の名前と新しい名前の両方を、バイナリや mode だけの変更、引用の要る名前も拾う。外部の diff と textconv は動かさない。取ったものは読むだけのファイルとして置き、そのパスを prompt で渡す。専門レビュワーにもパスで渡せる
  - 差分かファイルの一覧を取れなかったときは、レビュー役を起こさずに `failed` にする。差分を読めないまま「問題なし」と返されるのを防ぐため
- リポジトリの CLAUDE.md は、ファイルとして読まず、head の git の中身として取る。普通のファイル（mode 100644 / 100755）で、上限（64 KiB）以下のときだけ写しを渡す。symlink などはリンク先の文字列も渡さない。レビューの対象のデータとして渡し、レビュー役への指示としては扱わせない
- レビュー役には「webapp-review スキルでその PR をレビューし、結果を決まった形で返す」とだけ頼む。結果は Agent SDK の `outputFormat`（JSON Schema）で受け取る。形は指摘の一覧（severity `Critical` / `High` / `Medium` / `Low`、場所、要約）と、主人に相談すべきか（`escalate: boolean` と `escalation_reason: string`）。構造化の結果が無いときは、最後の文の中の JSON を読む。どちらも無ければ、レビューを終えられなかったものとして扱う
- レビュー役が webapp-review スキルを呼ばずに終わったら、結果があっても `failed` にする
- レビュー役に許す道具は、Read・Grep・Glob・Skill（webapp-review だけ）・Agent（専門レビュワー）と、構造化の結果を返す道具だけ。**Bash は持たせない**
  - Agent（と古い名前の Task）は、`subagent_type` が専門レビュワー（yutaura-toolkit の `*-reviewer`。一覧は定数 `SPECIALIST_REVIEWERS` にしてテストで固定する）のときだけ通す。入力は `description`・`prompt`・`subagent_type` だけを受け付け、ほかが付いていたら断る。`isolation`・`run_in_background`・`model` のように、期限・結果の確かめ・主人の決めたモデルの外で動かせる入力が、道具の版が上がるたびに増えうるので、断るものを並べるのではなく許すものを並べる
  - `PreToolUse` の hook で、すべての道具の呼び出し（専門レビュワーの subagent の分も含む）を道具の名前で決める。許す道具には決定を返さずに素通りさせ、断るときだけ deny を返す。許すときに allow を返すと、設定の deny ルール（`.env*.local` を読ませない、など）と読む範囲の制限より先に通してしまうため
  - Bash と書き換える道具は `disallowedTools` にも入れ、道具の一覧から外す
  - コマンドの文字列を見て Bash を許す仕組みは持たない。文字列の判定は抜けられるので、要る情報は banto の側で取って渡す
- `settingSources` は空（`[]`）にし、ファイルの設定を一つも読ませない。SDK はこれを `--setting-sources` の空の指定として渡し、主人の `~/.claude/settings.json`（hook と、入れてある plugin の一覧）も、PR のブランチの `.claude` の設定と CLAUDE.md も読まない。主人の hook（PermissionRequest・Stop・SessionStart など）がレビュー役のセッションで動くと、主人への知らせや PR の見張りなど、読むだけの役に要らない操作が動くため
- webapp-review と専門レビュワーは、SDK の `plugins` で明示して渡す。（読む元は [ADR-0030](0030-reviewer-plugin-from-main.md) で、主人の入れた版から claude-marketplace の main の先頭に変えた）主人の入れた yutaura-toolkit（`~/.claude/plugins/installed_plugins.json` で場所を引く）から、webapp-review の SKILL.md と専門レビュワーの agent だけを、レビュー 1 回分の置き場所に写した plugin を作り、`skipMcpDiscovery` を付けて渡す（`--plugin-dir-no-mcp`）。plugin.json は写さずに作る。元の plugin には hook もあり、そのまま渡すとレビュー役の中で動くため。skill は `skills` で webapp-review だけにする。見つからなければ `failed` にする
  - 専門レビュワーのうち `security-reviewer` と `sre-reviewer` を写せなければ、`failed`（`plugin-missing`）にする。banto の変更の多くは信頼の境界と運用に関わるため。ほかを写せなかったときは、その名前をログに出して続ける
- レビュー役の環境変数は、手代と同じく banto と Slack の値と API の認証情報を外したうえで、設定・plugin・API の行き先を足したり変えたりできる Claude Code の変数（`CLAUDE_CONFIG_DIR`・`CLAUDE_CODE_PLUGIN_DIRS`・`CLAUDE_CODE_EXPERIMENTAL_*` など）も名指しで外す
- banto の MCP の道具（`delegate`・`post`・`reply`・`deploy`・`nixos_switch`・`answer`・`post_image`・`env_keys` など）は、レビュー役の run にそもそも渡さない。`mcpServers` を空にし、`strictMcpConfig` で主人の設定や plugin の MCP も読ませず、`disallowedTools` にも `mcp__banto` を入れる。hook で断るだけにしない理由は、見えている道具は呼ぼうとされ、信頼できない diff の指示で手代を頼む・#main に投稿する・デプロイを尋ねるといった操作に近づくため
- 権限のモードは `default` にし、`canUseTool` は常に断る。hook で通したもの以外は、主人のカードにも番頭の相談にも行かない。レビュー役が主人に尋ねる操作は、そもそも出ない
- ファイルの届く範囲（ADR-0019 と同じ仕組み）は、レビュー 1 回分の置き場所（checkout・banto が取ったもの・plugin）の中だけにする。主人の作業場所や `~/.claude` は読ませない。Bash を持たせないので、Bash の sandbox（ADR-0021）は渡さない
- レビュー役の 1 回の run には期限（30 分）を付ける。超えたら止めて `failed`（期限切れ）にする
- banto を止めるとき（shutdown）は、走っているレビュー役に止める合図を送り、すぐ止める。合図がレビューを始める前に来ていたときも、取りこぼさずに止める。PR を探しているあいだに来たら、レビューを始めない。止めたレビューの結果は使わず、そのレビューの前の進み具合を記録に残し、立ち上がり直したあとにレビューからやり直す

### 直させる繰り返し

- temperature はレビュー役に申告させず、指摘の最大の severity から banto のコードで決める（Critical → `Critical あり`、High か Medium → `要修正`、Low だけ → `軽微な指摘のみ`、無し → `問題なし`）。信頼できない diff を読んだ役が「問題なし」と書くだけで、直しと相談を飛ばせないようにするため
- Critical・High・Medium の指摘があれば、その指摘（場所と要約）を、元の手代のセッションに resume で返す。依頼文では「直して同じ PR に push し、直さない指摘があれば理由を書く」と頼む。この run の起点は `delegate` のままで、承認は主人のカード、相談は番頭に行く
  - 指摘 1 件の文には長さの上限を付け、改行とゼロ幅文字・Bidi の制御文字を消す。場所は「ファイル:行」の形で、PR の diff にあるファイルを指すものだけを受け付け、それ以外は場所を読めなかったことにする
  - 依頼に入れる指摘は 20 件（`MAX_FIX_FINDINGS`）まで、文の合計は上限（`MAX_FIX_FINDINGS_CHARS`）までにし、超えた分は件数だけ伝える。レビュー役の文で手代の文脈を埋めさせないため
  - 直しで触ってよいのは、その PR の diff にあるファイルだけと、依頼文にファイルを挙げて書く
- 直したら、もう一度レビューの段に進む。手代に返して直させるのは 2 回まで（`MAX_FIX_ROUNDS`）。レビューは最大 3 回になる。3 回目でも直すべき指摘が残れば、繰り返しをやめ、残った指摘を付けて番頭に渡す
- 直す run が失敗したとき、レビュー役が失敗したときも、繰り返しをやめ、そのことを付けて番頭に渡す
- スレッドには、レビューを始めること、結果の temperature、手代に返して直させることを一行ずつ残す。主人はスレッドで流れを見られる
- 各回と段の終わりに、構造化したログ（スレッド、PR、何回目か、結果、かかった時間、断った道具）を journald に出す。失敗のときは、決まった理由のコード（`checkout-failed`・`materials-failed`・`plugin-missing`・`timeout`・`aborted`・`skill-not-used`・`not-structured`・`reviewer-error`・`api-key`・`no-target`・`pr-lookup-failed`・`pr-mismatch`・`pr-missing`・`no-pr`・`fix-failed`・`restore-failed`・`stage-timeout`・`resume-limit`）も出す。作業場所を戻せずに続けられなかった経路と、再開の上限で段を終えた経路も、同じ段の終わりのログを通す。段の終わりのかかった時間は、記録に残した段に入った時刻から測る
- レビューの段全体にも期限（90 分、`REVIEW_STAGE_TIMEOUT_MS`）を付ける。段に入った時刻を記録に残し、再起動をまたいでも同じ時刻から測る。期限は、次のレビューや直しを始める前と、走っているレビューに効く。過ぎたら続きを止め、`failed`（`stage-timeout`）で番頭に渡す。直しの run は途中で止めない（手代の承認や相談の途中で切ると、操作が中途半端に残るため）
- `BANTO_WORKER_REVIEW=off` で、レビューの段を通らないようにできる（既定は `on`）。レビューの段が壊れたときに、env だけで番頭のレビューに戻すため

### 番頭に渡す形

- レビューの段を通った run の worker-report には、`<review>` を必ず付ける。PR が無い run には付けない

```
<worker-report thread_id="…" status="done">
手代の最初の報告
<review pr="…" head="…" temperature="…" rounds="…" fixes="…" outcome="passed|unresolved|failed" escalate="true|false">
相談する理由: …
- [High] src/a.ts:10 要約
</review>
</worker-report>
```

- `failed` のときは、`reason` に決まった理由のコード（`no-pr` など）を載せる。番頭が、何で止まったかを文を読まずに分けられるようにするため
- `head` はレビューした PR の head の SHA。`failed` では載せない（失敗した回の PR は、まだレビューしていない新しい head を指していることがあるため）。`rounds` はレビューの回数、`fixes` は手代に直させた回数。`outcome` は、`passed`（直すべき指摘が無い）、`unresolved`（上限まで直させても残った）、`failed`（レビューか直す run を終えられなかった。理由を本文に書く）
- 指摘と失敗の理由は、信頼できない入力として改行を消し、長さを切り詰めてエスケープする
- 番頭の役割の文は、`passed` と `unresolved` の PR にレビューを自分で頼み直さないことを伝える。`failed` のときと、`<review>` が付いていないのに PR があるときだけ、番頭が自分で webapp-review をかける

### banto が呼ぶ git を固める

- 手代の Bash の sandbox は、commit や fetch のために元の checkout の `.git` に書ける。banto のプロセス（sandbox の外）が同じ `.git` で git を呼ぶと、手代の書いた設定や hook が sandbox の外で動きうる。そこで、banto のプロセスで動く git（worktree の作成・削除・fetch、PR を探すとき、差分を取るとき、デプロイの先頭を確かめるときを含むすべて）を、共通の入口（`src/git.ts`）に通す
- 入口では次を必ず付ける
  - hook・fsmonitor・属性のファイル・LFS の filter を無効にする設定と、システムの設定と属性を読まない環境変数
  - 属性を読む木を空のツリーにする（`GIT_ATTR_SOURCE`）。PR の `.gitattributes` が名指す filter を、checkout や status で動かさないため。`core.attributesFile` を空にするだけでは、木の `.gitattributes` と `.git/info/attributes` が残る
  - 設定にある filter をすべて拾い、コマンドを空にする上書き。filter の名前は自由に名指せるので、LFS のように名前を決め打ちしても足りないため
  - リポジトリの場所を、git に探させずに環境変数で名指す（`GIT_DIR`・`GIT_COMMON_DIR`・`GIT_WORK_TREE`）。手代の worktree の `.git` のファイルや、`.git` の中に置いたファイルで、別の `.git` の設定へ向けさせないため。手代の worktree は、元の checkout とスレッドの ID から場所を決める
- submodule の扱いも固める。banto の git は submodule の中に入らない。入口で、作業ツリーと比べるサブコマンド（`status`・`diff`・`diff-files`・`diff-index`）に必ず `--ignore-submodules=dirty` を付け、submodule の中に入る指定が渡されたら投げる。設定（`diff.ignoreSubmodules=dirty`）は既定値にすぎず、作業ツリーの `.gitmodules` の指定で上書きされうるが、コマンドラインの指定は上書きされない。`submodule.recurse=false`・`fetch.recurseSubmodules=false`・`status.submoduleSummary=false` も付ける。gitlink の追加や付け替えは見えたままなので、手代のコミットは見落とさない。submodule の中の変更は見ないので、submodule の中だけを変えた worktree は片付ける側に倒れうるが、git が submodule のある worktree の削除を断るので消えない
- 手代の Bash の sandbox では、元の checkout の `.git` のうち `config`・`hooks`・`info` を書けなくする。番頭の Bash の sandbox でも、書ける checkout の `.git` に同じものを付ける。入口で固めるのと二重にする。commit や fetch で書く objects と refs は書けるまま
  - submodule の gitdir（`modules/` の下）は名指さない。Linux の sandbox は書き込みのルールの glob を読み飛ばすので 1 つずつ名指すしかなく、設定を作ったあとに手代が足した submodule には効かないうえ、数を増やすと sandbox が立ち上がらなくなるおそれが増えるため。submodule の守りは、banto の git が submodule の中に入らないことにまとめる
- リポジトリを要らない git（デプロイの先頭を確かめる `ls-remote`）は、どのリポジトリの中でもない決まった場所（`/`）で呼ぶ。banto の作業ディレクトリから上へリポジトリを探させないため
- 固めた結果、banto が作る worktree では LFS のファイルが実体ではなくポインタのまま置かれ、`.gitattributes` の改行の変換もされない。worktree を片付けるかの判定では、変更があるように見えて片付けずに残る側に倒れうる（消してはいけないものを消す側には倒れない）

### 主人に相談するか（escalate）

主人の方針は「webapp-review の結果をいちいち伝えなくていい。判断に困るときや、設計の根幹に関わるときだけ相談して。それ以外は番頭が判断して」。これを番頭の記憶ではなく仕組みで守るため、相談すべきかを `<review>` の `escalate` で番頭に渡す。

- レビュー役は、次のどれかに当たるとき `escalate: true` にし、主人に何を判断してほしいかを `escalation_reason` に書く。当たらなければ `false` と空の理由
  - 設計の根幹に関わる指摘（モジュールの境界、データの持ち方、信頼の境界を作り直すかなど）
  - 方針の判断が要る指摘（何を作るか・どこまでやるか、トレードオフのどちらを取るか）
  - Critical か High の指摘を直さずに残すことになりそうな場合
- banto のコードも、レビュー役の判断に関係なく相談に回す。レビュー役は自分が何回目のレビューかを知らず、差分の中身や大きさは形から確かめられるので、レビュー役の判断だけに任せない
  - 上限の 2 回まで直させても直すべき指摘が残ったとき（`outcome="unresolved"`）と、Critical か High の指摘が残っているとき
  - PR が機微なパスを変えたとき。主人の方針で、webapp-review を信頼し、仕組みそのものを変える PR だけ相談する。webapp-review は主人がメンテしている skill で、それなりに信頼してよいため、banto のコードの PR はレビューが通れば番頭の判断でマージする。機微なパスは、banto の仕組みそのものを変えるものを列挙する
    - レビューの段と相談を決めるもの（router、review*、pull-request、run-journal、config、app、worker-reports）
    - 無害化とエスケープ（question、prompt）
    - 信頼と承認（accept、approval、target、workspace、file-access、env、env-keys、手代と番頭のセッションの設定、名前に sandbox・permission・guard・hook・approval を含む src のファイル）
    - 役割の文（番頭と手代の instructions）
    - デプロイと監督役（deploy*、supervisor、nixos-switch*、redact、process-guard、`deploy/**`）
    - 依存とビルド（package.json、bun.lock、bunfig.toml、flake.*、tsconfig.json、renovate.json）
    - リポジトリの設定（`slack-apps/**`、どの階層でも `.` で始まる名前と CLAUDE.md・AGENTS.md。`.claude/**`・`.github/**`・`.worktreeinclude` もここに入る）
    - 一覧は定数（`SENSITIVE_PATH_PATTERNS`・`SENSITIVE_SEGMENT_PATTERNS`）にしてテストで固定する。変えたファイルは、名前を変えたものは元の名前と新しい名前の両方で判定する
  - 機微なパスへの指摘を手代に直させたとき
  - 差分の行数が上限（`MAX_REVIEW_DIFF_LINES`）を超えるとき
  - これらの理由は「相談する理由:」の行に載せる
- `<review>` の `escalate` は、レビュー役の判断と banto の判断のどちらかが当たれば `true`。理由は「相談する理由:」の行に 1 つずつ、指摘と同じく改行を消してエスケープして載せる
- `outcome="failed"` のときは、`escalate` を必ず `true` にする。レビューを終えられなかった PR を、番頭の判断だけでマージまで進めさせないため。番頭は自分で webapp-review をかけ、その結果を添えて主人に相談する
  - 差分を取れたあとに失敗したときは、そこまでに見つけた理由（機微なパス・大きな差分）も `<review>` に載せる
- 番頭の役割の文は、`escalate="false"` なら番頭が自分で判断して進め（banto 自身のリポジトリならマージまで）、レビューの結果を主人に逐一伝えないこと、`escalate="true"` のときだけ #main で主人に相談し、主人の答えを待ってから直す・マージするなどを進めることを伝える
- run-journal に残す結果（ADR-0018）では、相談の理由を `escalation` に持つ。この欄の無い古い記録は、相談なしとして読む

### ADR-0025 の決まりとの関係

ADR-0025 は、番頭が自分で webapp-review をかける前提で決まりを書いた。この ADR で banto がレビューするようになったので、番頭の役割の文の「PR のレビュー」の節を 1 つにまとめ直す。ADR-0025 の決まりは次のとおり引き継ぐ。

- webapp-review を必ず通すこと、番頭だけのレビューで代えないこと: banto のレビュー（`passed` / `unresolved`）で満たす。番頭は頼み直さない
- 主人に相談する範囲（判断に迷うとき・設計の根幹に関わるとき）: `escalate` で番頭に渡す。`escalate="false"` でも、番頭が主人の判断が要ると気づいたものは相談する
- Critical や High を直さずに残すときは主人に相談し、主人が「残してよい」と答えるまでマージしない: banto のコードが、Critical か High が残っていれば `escalate="true"` にする。番頭は主人の答えを待つ
- 直さずに残した指摘を、PR のコメント・コミット・PR の本文に書かない: 番頭の決まりとして残す。この ADR ではレビュー役の指摘が手代に返されるので、手代の役割の文と、直しを頼む文（`fixPrompt`）にも同じ決まりを入れる（ADR-0025 の追記）
- マージは `gh pr merge --match-head-commit <レビューした SHA>` で行う: banto は、worktree の HEAD と一致することを確かめた head の SHA でレビューし、差分を取るときにも head が動いていないことを確かめる。その SHA を `<review>` の `head` に載せ、番頭はそれをマージに使う

### 再起動したとき

- worker-runs.json の記録（ADR-0018）に、レビューの段の進み具合 `review` を足す。手代の最初の報告、済んだレビューの回数、直させている途中か、直前の結果を残し、段が進むたびに書き直す
- 立ち上がり直したとき、`review` のある記録は、手代の作業ではなくレビューの段の続きから再開する
  - 直させている途中で止まったなら、手代のセッションに今までと同じ「止まったので状態を確かめて続けて」に直しの依頼（指摘の一覧）を付けて渡して続けさせ、そのあとレビューに進む。直しの依頼を渡す前に止まっていても、手代が指摘を知らないまま直しを終えないようにするため
  - それ以外なら、レビュー役を新しく立ててレビューし直す（レビュー役のセッションは続けない。読むだけなので、やり直しても失うものが無い）
- 自動の再開の上限（1 回）は、レビューの段でも同じ記録で数える
  - 上限に達したとき、記録に手代の報告があれば `interrupted` にしない。手代の作業は終わっているので、手代の報告と `outcome="failed"`（`reason="resume-limit"`）を番頭に渡す。失敗の文は、直させている途中で止まったなら「直しの途中で止まった」、それ以外なら「レビューの途中で止まった」と分ける
- banto を止めている最中は、新しいレビューや直しを始めない。進み具合を記録に残し、立ち上がり直したあとに続きから再開する
- worker-runs.json は、本人だけが読み書きできる（0600）ようにする。手代の報告とレビューの指摘が入るため

### 時間・枠・トークンの目安

- 最悪の時間: 段全体の期限は 90 分。期限は新しいレビューや直しを始める前に見るので、期限の直前に始めた直しの run の分だけ延びうる。再起動をまたいでも、段に入った時刻から測るので延びない（止まっていた時間も期限に数える）
- 枠の占有: レビューの段は、手代の run と同じスレッドのキューの中で動く。段のあいだ、同時に動ける手代の数（`BANTO_WORKER_MAX_CONCURRENCY`）の枠を 1 つ使い続ける。レビュー役と専門レビュワーは、別の枠を使わない
- トークンの目安（見積もり）: レビュー 1 回で、レビュー役と専門レビュワー 2〜6 体がそれぞれ差分と周りのファイルを読む。数百行の差分で数十万トークン、最悪（レビュー 3 回と直し 2 回、差分が上限近く）で 100 万トークン前後になりうる。上限を超える差分は主人に相談に回る

## Alternatives Considered

- **報告の文から PR の URL を読む**: 別の PR の URL を拾いうる。手代が URL を書き忘れると抜ける
- **番頭がレビューを頼む（役割の文、ADR-0025）**: 番頭が忘れると素通りする。主人がハーネスで強制すると決めた
- **手代自身に webapp-review をかけさせる**: 書き換える権限を持ったまま自分の PR を評価するので、指摘を直したことにして甘く出せる。結果の形も揃わない
- **レビュー役を `auto` モードにする**: 分類器が決めきれない操作が主人のカードになる。読むだけの役に主人の判断は要らない
- **読むだけのコマンドに限って Bash を許す**: コマンドの文字列で読むだけかを決める判定は、抜けられる形が残る。差分と PR の情報は banto の側で取って渡せば足りるので、仕組みとして持たない
- **レビュー役に temperature を申告させる**: 指摘と食い違う申告（Critical があるのに「問題なし」など）で、直しと相談を飛ばせてしまう
- **`settingSources` に project を入れて CLAUDE.md を読ませる**: PR のブランチが持ち込んだ hooks や agents までレビュー役の中で動く
- **`settingSources` を `user` にして主人の plugin を読ませる**: 主人の hook と、入れてあるすべての plugin がレビュー役の中で動く
- **主人の yutaura-toolkit をそのまま `plugins` で渡す**: 同じ plugin の hook が動く。写して要るものだけを渡す
- **CLAUDE.md を worktree のファイルとして読む**: worktree のファイルは PR の head の中身と同じとは限らず、PR の外のものを写しとして渡しうる
- **レビュー役の作業ディレクトリを手代の worktree のままにする**: コミットしていないファイルなど、PR の外のものを読ませうる
- **機微でないパス（docs/・test/・トップの *.md）を列挙して、それ以外をすべて機微とする**: 足し忘れは無くなるが、コードを変える PR がほとんど主人への相談になる。主人の方針（webapp-review を信頼し、仕組みそのものを変える PR だけ相談する）と合わないので、機微なものを列挙する形にした
- **escalate をレビュー役の判断だけにする**: 直しの上限に達したか、Critical/High を残したかは banto のコードが確かめられる。モデルの判断の揺れで相談が抜けないよう、両方を合わせる
- **レビューの結果を毎回主人に伝える**: 主人が要らないと決めた。主人の注意を、判断が要るものだけに使う
- **banto の git の設定を `-c` で決め打ちするだけにする**: filter の名前と、リポジトリの場所の探し方は手代が決めうるので、決め打ちでは漏れる。設定から filter を拾って空にし、場所は環境変数で名指す
- **レビューの材料と checkout を、主人の作業場所の checkout から取る**: 手代の sandbox がその `.git` に書けるので、GitHub の PR と違う中身を読ませうる。banto 専用の bare clone に GitHub から取り、head の SHA を確かめる
- **sandbox の書き込みのルールに `modules/*/config` の glob を書く**: Linux の sandbox は書き込みの glob を読み飛ばすので効かない
- **checkout を `--no-checkout` のあと `read-tree` と `checkout-index` で作る**: `checkout-index` も属性と filter を読むので、それだけでは足りない。属性を読む木を空にし、filter を空にする方が、checkout 以外（status など）にも同じように効く
- **PR が無ければ、push したかに関係なく段を飛ばす**: PR を作り損ねた作業が、レビューも相談も通らずに番頭に完了として渡る
- **banto の MCP の道具をレビュー役に渡したまま hook だけで断る**: 断られることは守れるが、見えている道具は呼ぼうとされ、hook の決まりを誤って緩めたときの守りが残らない
- **繰り返しの上限を置かない**: 直しきれない指摘で止まらず、主人に届かない。トークンも際限なく使う

## Consequences

### Positive

- 番頭が頼んだ手代の PR は、番頭が忘れても、必ず webapp-review を通ってから番頭に届く
- 直すべき指摘は、主人も番頭も手を出さずに 2 回まで直される
- 番頭は temperature と残った指摘と `escalate` を受け取るので、相談の要らない PR は主人を待たずに進め、要るものだけを主人に相談できる
- レビュー役は banto の道具も Bash も持たないので、diff に書かれた指示で手代を頼んだり #main に投稿したり、コマンドを動かしたりできない
- 機微なパスに触れる PR や大きな PR は、レビュー役の判断に関係なく主人に届く

### Negative

- 番頭への報告が、レビューと直しの分だけ遅れる。トークンも増える
- PR が今のブランチに紐づいていない（別のブランチ名で push した、など）と見つけられず、レビューの段を飛ばすか、push していれば `no-pr` で相談になる。手代の役割の文で同じ名前で push するよう伝えて減らす
- GitHub の障害中は、`pr-lookup-failed` による相談が増え、レビューの材料も取れずに `checkout-failed` になりうる
- banto 専用の bare clone の分だけ、state の下のディスクを使う
- レビューの段で 2 度続けて止まった run は、`outcome="failed"` で番頭に渡るので、番頭が自分で webapp-review をかける
- `escalate` の判断はレビュー役のモデルに頼る部分があり、相談すべきものが `false` で来ることもありうる。番頭は `escalate="false"` でも、主人の判断が要ると気づいたものは今までどおり相談する
- `strictMcpConfig` で主人の設定や plugin の MCP も読まないので、webapp-review が MCP の道具を使うようになっても、レビュー役では使えない
- webapp-review が Bash で差分を取ろうとすると断られる。差分は banto が置いたファイルから読むよう、prompt とレビュー役の役割の文で伝える
- 機微なパスを列挙するので、足し忘れたパスは素通りになり、webapp-review と番頭の判断だけでマージまで進む。名前の語（sandbox・permission など）とドットファイルの規則で漏れを減らし、仕組みに関わるファイルを足したら一覧とテストも合わせて直す
- レビュー役の webapp-review は、主人が入れた yutaura-toolkit の版に従う。yutaura-toolkit が入っていない、または webapp-review の場所が変わると `failed` になる
- 段全体の期限は、走っている直しの run を止めない
- 期限（30 分）を超える大きなレビューは `failed` になり、番頭が自分でレビューする

### Neutral

- 主人が直接動かした run と、主人が番頭の手代のスレッドに返信して続けた run はレビューしない。主人が見ている
- 主人に PR を見せるときの決まり（ADR-0025）の中身は変えない。webapp-review を通すことを番頭の記憶ではなく banto のコードで守り、相談の範囲を `escalate` で渡す

## References

- [ADR-0007](0007-in-process-handoff-between-main-and-worker.md)、[ADR-0010](0010-auto-permission-mode.md)、[ADR-0018](0018-resume-interrupted-workers-after-restart.md)、[ADR-0019](0019-limit-file-access-with-claude-code-permissions.md)、[ADR-0021](0021-bash-sandbox-per-session.md)、[ADR-0025](0025-webapp-review-before-showing-pr.md)
