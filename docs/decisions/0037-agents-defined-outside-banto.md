# ADR-0037: agent を一人ずつ定義で雇える形にし、基盤と agent の定義を分ける

- **Status**: Proposed
- **Date**: 2026-12-20
- **Deciders**: 作者

この ADR は下書き。目指す形と基盤が守る線に加え、主人と決めたこと（定義の置き場所・定義を変える道・agent 同士の関係・話せるチャンネル・定義の形の叩き台）を「決まったこと」に書く。決めきれていないことは「未決のこと」に選択肢と得失を並べる。未決のことが決まったら、この ADR を更新するか、段ごとに ADR を切る。

## Context

### 今の形

- **Slack app は banto の一つだけ**。チーフも担当も同じ app で投稿し、`chat:write.customize` で投稿ごとに名前とアイコンを差し替えて見分けている（ADR-0008、ADR-0014、ADR-0029）
- **役は二つに決め打ち**。チーフは #main で主人と話し（`MainSession`、`MainInbox`）、担当は #worker でチーフか主人から仕事を受ける（`WorkerRouter`）。チャンネルは env の `BANTO_MAIN_SLACK_CHANNEL_ID` と `BANTO_WORKER_SLACK_CHANNEL_ID` の二つで、どちらの役がどちらに出るかはコードが決めている（`src/app.ts`）
- **役の関係も決め打ち**。チーフだけが `delegate`・`continue`・`answer` の道具を持ち、担当の完了・承認待ち・相談は、チーフが頼んだ担当のものだけがチーフに届く（`src/main/worker-reports.ts`。ADR-0007、ADR-0028）
- **役割の文・権限・道具は、役ごとにコードに埋め込まれている**
  - 役割の文: `src/main/instructions.ts`（`MAIN_INSTRUCTIONS`）、`src/worker/instructions.ts`（`WORKER_INSTRUCTIONS`）
  - 道具: チーフの MCP の道具と `allowedTools` は `src/app.ts` に並ぶ。担当は `mcp__banto__env_keys` だけで、背景の仕事の道具を外す（`src/worker/agent.ts` の `BACKGROUND_TOOLS`）
  - 権限: ファイルの届く範囲は `src/worker/file-access.ts`、Bash の sandbox は `src/worker/bash-sandbox.ts` が役ごとに組み立てる
  - コードの外にあるのは、人格ファイル（`<state>/agents/*.md`。ADR-0029）と、秘匿値でない設定のファイル（`<state>/settings/banto.env`。ADR-0033）だけ
- **担当は依頼ごとに新しい worktree を切る**。依頼の先頭の `[<org>/<repo>]` から元の checkout を決め、スレッドごとに `<state>/worktrees/<org>/<repo>/<セッション ID>` を作る（ADR-0005、`src/worker/workspace.ts`）。すでにある worktree を指して作業させる道は無い

### 変えたい理由

主人の言葉をもとにまとめる。

- **agent を足すたびにコードを変えることになる**。開発の担当とは別の役（調べもの、家のこと、運用の見張りなど）を置きたくても、役・チャンネル・道具・関係がコードにあるので、足すたびに banto の PR とデプロイが要る。主人は「社員を一人雇う」感覚で、定義を書くだけで agent を足したい
- **関係を banto が決めてしまっている**。チーフが担当に頼む上下の形しか作れない。担当どうしが頼み合う形や、担当がさらに別の担当に任せる形は、今のコードでは書けない
- **一つの app では agent ごとに分けられないものがある**。Slack 上では、どの投稿も同じ bot のもので、名前とアイコンを差し替えているだけ。agent ごとに入れるチャンネルや持てる scope を、Slack の側で絞れない。ADR-0008 の Negative に書いたとおり、bot ID でも見分けられない
- **既存の worktree で続けたいことがある**。主人が手元で途中まで進めたブランチや、何日もかけて同じ場所で進める作業を、担当に引き継がせる形が無い
- **基盤の変更と、役の振る舞いの変更が同じ PR に混ざる**。役割の文の一行を直すのも、承認の仕組みを直すのも、同じ banto の PR とデプロイになる。自己進化させるとき、守りの仕組みそのものが同じ流れで書き換わる。ゆくゆくは banto を安定させ、進化させるのは agent の定義だけにしたい

## Decision

### 目指す形

- **基盤と agent の定義を二層に分ける**
  - 基盤（banto のコードと仕組み）は、agent を動かす場所・会話の場とのつなぎ・承認・受け渡し・守りの線を持つ
  - agent の定義は、一人ひとりの agent が誰で、どこで話し、何をし、誰と組むかを持つ
  - 定義は banto の外に置く。論理的に（基盤のコードが特定の agent を知らない）も、物理的に（別の置き場所で、別の変更の流れで変わる）も分ける
- **banto の Slack app は、基盤そのものを管理する app にする**。主人の承認のカード、デプロイと NixOS の switch の知らせ、設定や定義の変更の知らせ、壊れた定義の知らせなど、どの agent のものでもない投稿だけを出す
- **agent 一人に Slack app を一つ持たせる**。例:「王翦_チーフ」「開発担当_蒙恬」。agent を足すのは、定義を一つ書き、app を一つ作ってトークンを置くことにする
- **agent ごとに定義で決めること**
  - 名前・アイコン・人格の文（今の人格ファイル）
  - 役割の文（基盤の決まりの文の後ろに足す、仕事の回し方）
  - 話せるチャンネル（基盤が許した一覧から選ぶ）
  - 使える skill
  - できること・できないこと（基盤の道具のうちどれを持つか、Claude Code の道具のうちどれを外すか、どのリポジトリで作業してよいか）
  - ほかの agent との関係（誰に頼めるか、相談を誰に返すか）
- **agent 同士の関係を banto が決め打ちしない**。頼み合う関係でも、上下の関係でも、定義で決める。基盤は受け渡しの仕組みと、関係が広がりすぎないための上限（守りの線）だけを持つ
- **すでにある作業を続けさせる道を作る**。今のスレッドごとの worktree は既定として残す（形は未決 1）
- **自己進化の対象**: 今は banto 自身と agent の定義の両方を進化させる。banto が安定したら、進化させるのは agent の定義だけにする（段 8）

### 基盤が守る線

agent の定義に何を書いても越えられない上限を、基盤のコードに残す。定義に、ここに挙げたものを変える欄は置かない。定義の読み込みで、線を越えようとする欄（`permissionMode`、承認者、env の鍵を名指しする欄、トークンの置き場所を名指しする欄など）は読まずに断り、主人に知らせる。

今のコードのどこにある守りが、どの線になるかを仕分けた。

| 線 | 今の守りの場所 | 一般化した形 |
|----|----------------|--------------|
| 承認は主人だけが出す | `ApprovalBook` に承認できる人を主人の ID だけで固定（`src/worker/approval.ts`、`src/app.ts`）。チーフの答えに印を付け、主人の承認に見えないようにする（`src/worker/question.ts` の `MAIN_ANSWER_MARK`） | 承認できる人は env の主人だけ。定義に承認者の欄を置かない。どの agent の答え・依頼にも「主人の承認ではない」印を基盤が付ける |
| 会話の場から受け付ける送り手は主人だけ | `acceptsMessage`（`src/worker/accept.ts`）と `MainInbox` の `trustedAuthorIds` | agent が何人になっても、会話の場から指示として受けるのは主人の投稿だけ。agent どうしの受け渡しは、会話の場を通さず基盤の中で行い、会話の場には記録として残す（ADR-0007 の一般化） |
| 主人の文と、ほかの agent の文と、基盤の知らせを見分けて届ける | ターンを出どころごとに囲む（`src/worker/turn.ts`、`src/worker/agent.ts` の `workerPrompt`）。チーフの依頼と続きの依頼に印を付ける（`MAIN_DELEGATE_MARK`、`MAIN_CONTINUE_MARK`）。囲みの中の記号をエスケープする（ADR-0031） | 囲みを「主人」「agent（送り手の名前は基盤が付ける）」「基盤の知らせ」の三種にし、どの agent にも同じ形で届ける。送り手の名前を、送る側の agent が名乗れないようにする |
| 秘匿値を読ませない | 担当の env から `BANTO_`・`SLACK_` と API の鍵を外す（`src/worker/env.ts`）。`.env*.local` の Read・Edit の deny（`SECRET_ENV_FILE_DENY_RULES`）と、sandbox の denyRead（`src/worker/bash-sandbox.ts`）。チーフは env ファイルの置き場所を読めない（`mainPermissionSettings`）。`env_keys` は値を返さない（`src/worker/env-keys.ts`） | どの agent にも、自分の app のトークンを含めて秘匿値を見せない。定義には秘匿値を書かず、参照（鍵の名前）だけを書く |
| agent は自分の app でしか話せない | 今は app が一つで、トークンは env の `BANTO_SLACK_BOT_TOKEN` / `BANTO_SLACK_APP_TOKEN` の 1 組（ADR-0008）。チーフも担当もトークンを読めない（`src/worker/env.ts`、`mainPermissionSettings`） | 基盤は、agent のトークンを定義に書かれた鍵やパスからではなく、agent の `id` から決まった名前（例: `BANTO_AGENT_<ID>_SLACK_BOT_TOKEN`、または `<トークンの置き場所>/<id>/`）で読む。定義にトークンの鍵やパスを書く欄は置かない。管理用の banto の app のトークンと、ほかの agent の `id` のトークンは、どの agent にも結ばない。`id` は基盤が決めた形（小文字の英数字とハイフン）に限り、管理用の app の名前と同じ `id`、すでにほかの定義が使っている `id` は断る。定義の `id` を変えることは、新しい agent を雇うことと同じに扱い、主人のカードを通す（決まったこと「定義を変える道」） |
| 話せるチャンネルは基盤が許した一覧から選ぶ | チャンネルは env の `BANTO_MAIN_SLACK_CHANNEL_ID` と `BANTO_WORKER_SLACK_CHANNEL_ID` の二つで、どの役がどちらに出るかはコードが決める（`src/app.ts`） | 主人が env ファイルに置いたチャンネルの一覧（名前と ID の組）から、定義が名前で選ぶ。定義に ID や env の鍵の名前を書かせない。管理用の app のチャンネルは選べない（決まったこと「話せるチャンネル」） |
| 主人のカードを通らずに権限を広げない | `change_settings` は許可リストの鍵だけを、毎回カードで差分を見せてから書く（`src/main/settings-tool.ts`、`src/settings.ts` の `SETTING_KEYS`）。`BANTO_WORKER_ALLOWED_ORGS`・`BANTO_DEPLOY_REPO`・`BANTO_BASH_SANDBOX` は env ファイルだけ（ADR-0033） | 定義の変更のうち権限を広げるもの（道具・チャンネル・作業してよいリポジトリ・頼める相手・相談の返し先・skill の追加と中身の変更・同時に動く数の上限）は、主人のカードを通らないと効かない（決まったこと「定義を変える道」）。PR のマージそのものは承認とみなさない。信頼の範囲を決める鍵は、今までどおり env ファイルにだけ置く |
| 書ける範囲の上限 | 担当の書き込みは自分の worktree だけ（`workerPermissionSettings`、`workerSandboxSettings`）。チーフは state・監督役・env・unit・主人の checkout に書けない（`stateWriteDenyRules`、`mainSandboxSettings`） | どの agent も、自分の作業場所と、定義で許した置き場所（画像・人格など）のほかには書けない。基盤の state・監督役・env ファイル・unit・定義の置き場所は、基盤の道具（承認を通る道）でしか書けない |
| auto モードと分類器 | `permissionMode: "auto"` を明示（`src/main/session.ts`、`src/worker/agent.ts`。ADR-0010） | 定義から permission mode を変えられない。`bypassPermissions` などに広げる欄を置かない |
| デプロイ・switch・設定の変更は、道具の中で毎回主人に尋ねる | `src/main/deploy.ts`、`src/main/nixos-switch.ts`、`src/main/settings-tool.ts` | 定義でこれらの道具を持たせるかは決められるが、持たせても毎回のカードは外せない |
| 任せてよいリポジトリ | `BANTO_WORKER_ALLOWED_ORGS` と、依頼の先頭の `[org/repo]` の検査（`src/worker/target.ts`） | 定義で agent ごとにさらに絞れるが、env の許可リストより広げられない。作業場所を指すときも、主人の作業場所の下で、許可した org のものだけ |
| サブスクリプションの枠で動く | 動き始めの `apiKeySource` を確かめ、ログイン以外なら止める（`src/worker/agent.ts`） | どの agent にも同じ検査をかける |
| 人格と定義の文で決まりを崩させない | 人格の文を役割の文の後ろに囲んで足し、エスケープする（`withPersona`）。チーフが書き換えた人格は自動レビューを通ったものだけを使い、#main に知らせる（`src/persona.ts`、`src/persona-review.ts`。ADR-0029） | 役割の文は「基盤の決まりの文 → 定義の役割の文 → 人格の文」の順に重ね、基盤の文が優先すると書く。定義が変わったら、効く前に主人に見える場所へ知らせる |
| run の形 | 背景の仕事を使わせない（ADR-0027）、止めるときは 1 分以内に中断する（ADR-0032）、同時に動く数の上限（`BANTO_WORKER_MAX_CONCURRENCY`） | どの agent の run にも基盤がかける。上限は agent ごとに絞れるが、全体の上限は基盤が持つ |
| PR のレビュー役の隔離 | レビュー役は設定を読まず、決めた道具だけで、使い捨ての checkout の中だけを読む（`src/worker/review-agent.ts`。ADR-0026） | レビュー役は agent の定義の外に置き、基盤が動かす |

### agent の定義に移るもの

| 今の場所 | 定義のどこに移るか |
|----------|--------------------|
| 人格ファイル（`<state>/agents/chief.md`、`developer.md`。既定はリポジトリの `agents/`） | 名前・アイコン・人格の文。形はそのまま定義に取り込む |
| `MAIN_INSTRUCTIONS` のうち、仕事の回し方（「返事のしかた」「仕事の回しかた」「画像で見せる」「PR のレビュー」「PR のマージ」「止まらずに次へ進む」） | チーフの定義の役割の文。マージしてよいリポジトリなどの方針もここ |
| `WORKER_INSTRUCTIONS` のうち、仕事の回し方（PR を出す前に自己レビューを回さない、PR のブランチの名前など） | 担当の定義の役割の文 |
| `MAIN_INSTRUCTIONS`・`WORKER_INSTRUCTIONS` のうち、文の出どころ・承認・人格の優先・背景の実行・秘匿値・守ること | 基盤に残す。どの agent にも先頭に付ける「基盤の決まりの文」にする |
| チャンネルの ID（`BANTO_MAIN_SLACK_CHANNEL_ID`、`BANTO_WORKER_SLACK_CHANNEL_ID`） | 主人が env ファイルに置くチャンネルの一覧（名前と ID の組）と、定義の `channels.listen`・`channels.post`（一覧の名前で選ぶ） |
| チーフの `allowedTools` と道具の並び（`src/app.ts`） | agent ごとの「持つ基盤の道具」。ただし deploy・nixos_switch・change_settings の毎回のカードは基盤に残る |
| `delegate`・`continue`・`answer` と、チーフが頼んだ担当の知らせだけをチーフに渡す決まり（`DelegatedWorkers`） | 定義の `delegates_to`・`questions_to`（決まったこと「agent 同士の関係」） |
| 依頼の先頭の `[org/repo]` で作業場所を決める形 | 定義の `repos` と、作業場所の決め方（未決 1） |
| `BANTO_WORKER_REVIEW`（頼んだ担当の PR をレビューの段にかけるか） | 頼む側の定義か、関係ごとの設定に移す候補。レビュー役そのものは基盤に残す |
| skill（今は主人の user の設定とプロジェクトの設定をそのまま読む） | 定義の `skills` |

### この ADR が変えないもの

- charter の「主人以外が主人の代わりに承認すること」はやらない、を守る。agent が何人になっても、承認は主人のカードだけ
- charter は変えない。定義の置き場所は別のリポジトリに決まり、主人の Nix の構成の役目（マシン固有の値だけを持つ）は変わらないので、charter の ADR は要らない

### 決まったこと

主人と決めたことを、ここにまとめる。

#### 定義の置き場所: 別のリポジトリ

- agent の定義は、定義だけを置く private のリポジトリに置く。banto は、基盤が持つ clone から読む（どのリポジトリかは env ファイルで主人が決める）
- 自己進化で定義を変えるときは、agent が定義のリポジトリに PR を出し、マージされたら、banto が取り込んで読み直す。権限を広げる変更は、効かせる前に主人のカードで尋ねる（次の「定義を変える道」）。banto のデプロイも再起動も要らない形にする
- 戻すときは git で戻す。banto は「最後に読めた定義」を持ち、壊れた定義・線を越える定義を読んだら、前の定義のまま動いて主人に知らせる
- banto と定義のリポジトリの版を合わせるため、定義に形の版（`schema`）を持たせる
- 主人の Nix の構成に置く案は採らなかった（Alternatives Considered）

#### 定義を変える道: 権限を広げる欄が変わるときだけ、主人のカードを必須にする

- 定義の変更を、基盤が欄ごとに前と比べ、**権限を広げる変更**があれば、効かせる前に主人のカードで差分を見せて尋ねる。許されたときだけ効かせ、断られたら前の定義のまま動く
- 権限を広げる変更（下の叩き台の「線」の列で「広げるときカード」の欄）:
  - 基盤の道具を足す、外していた Claude Code の道具を戻す
  - 話せるチャンネルを足す
  - 作業してよいリポジトリを足す
  - 頼める相手を足す、相談の返し先を変える
  - skill を足す、または定義のリポジトリに置いた skill の中身を変える（skill は手順と道具の使い方を決めるので、中身の変更も振る舞いと届く範囲を広げうる）
  - 同時に動く数の上限を上げる
  - 新しい agent を足す、`id` を変える
- それ以外の変更（名前・アイコン・人格の文・役割の文・権限を狭める変更）は、カードを要らないものとする。人格の文と役割の文は、ADR-0029 の人格のレビューを広げた自動レビューを通ったものだけを効かせる
- どの変更も、効く前に banto の app で主人に知らせる。誘導されて書き換わっても、主人が気づけるようにするため（ADR-0029 と同じ考え）
- PR のマージそのものを承認とはみなさない。誰がマージしたか（主人か agent か）に関係なく、権限を広げる変更は主人のカードを通る
- 残ること: 役割の文の変更で振る舞いを大きく変えることは、カードでは止めない。自動レビューと知らせで抑える

#### agent 同士の関係: 定義に三つの欄を持たせる

- **頼める相手**（`delegates_to`）: 仕事を頼める agent の `id` の並び。上下の形も、頼み合う形も書ける。頼み合いが循環しうるので、基盤が頼みの深さと回数に上限を持つ
- **相談の返し先**（`questions_to`）: AskUserQuestion の相談を誰に返すか。`requester`（頼んだ相手。主人が直接頼んだ仕事なら主人）、`owner`（いつも主人）、ほかの agent の `id` から選ぶ。agent が答えたときは、今の `MAIN_ANSWER_MARK` と同じ「主人の承認ではない」印を、答えた agent の名前入りで付ける。答えられない相談と、主人の判断が要る相談を主人まで上げる道は、基盤が必ず残す
- **承認は常に主人のカード**: 定義に欄を置かない（基盤が守る線）
- 完了の知らせは頼んだ相手に返す。主人が直接頼んだ仕事は、今と同じく誰にも回さない
- 受け渡しは基盤の中で行い、会話の場には記録として残す（ADR-0007 の一般化）。会話の場で agent の bot が書いた投稿は、どの agent にも指示として渡さない

#### 話せるチャンネル: 基盤が許した一覧から選ぶ

- 主人が env ファイルに、チャンネルの一覧を「名前と ID の組」で置く（例: `main`、`worker`。ID は公開できない値なので env ファイルに置く）
- 定義は、その一覧の**名前**から、受け付けるチャンネル（`channels.listen`）と投稿するチャンネル（`channels.post`）を選ぶ。一覧に無い名前は断る。定義に ID も、env の鍵の名前も書かない
- 一覧にチャンネルを足せるのは、env ファイルを書く主人だけ。定義でチャンネルを足すのは権限を広げる変更なので、主人のカードを通る
- banto の管理用の app が出るチャンネル（承認のカード、基盤の知らせ）は、agent の定義から選べない

#### 定義の形の叩き台

形は、agent ごとのディレクトリに frontmatter つきの markdown を置く（`<id>/agent.md`。本文が人格の文、役割の文は `<id>/instructions.md`）。今の人格ファイルと Claude Code の agents の形に近く、主人も agent も読み書きしやすいため。主人が削り足しできるよう、欄ごとに説明と、基盤の線に当たるかを並べる。

| 欄 | 説明 | 基盤の線 |
|----|------|----------|
| `schema` | 定義の形の版。banto が読める版でなければ断る | 当たらない |
| `id` | agent を指す名前。ディレクトリ名と同じ。小文字の英数字とハイフン。トークンの名前もここから決まる | 当たる。変えるのは新しく雇うのと同じで、主人のカード |
| `display_name` | Slack に出す名前（今の人格ファイルと同じ上限） | 当たらない |
| `icon_emoji` | アイコンの絵文字（`:emoji_name:`） | 当たらない |
| 本文 | 人格の文。口調と人柄だけ（ADR-0029） | 当たらない。自動レビューを通す |
| `instructions.md` | 役割の文。基盤の決まりの文の後ろに足す、仕事の回し方 | 当たらない。自動レビューを通す。基盤の決まりの文が優先する |
| `channels.listen` | 主人の投稿を受け付けるチャンネル。基盤の一覧の名前 | 広げるときカード |
| `channels.post` | 投稿してよいチャンネル。基盤の一覧の名前 | 広げるときカード |
| `tools.banto` | 持つ基盤の道具（`delegate`・`post_image`・`deploy` など） | 広げるときカード。`deploy`・`nixos_switch`・`change_settings` は持たせても毎回カード |
| `tools.disallow` | 外す Claude Code の道具。背景の仕事の道具は基盤がいつも外す | 戻すときカード |
| `skills` | 使える skill の名前 | 足す・中身を変えるときカード |
| `repos` | 作業してよいリポジトリ（`org/repo`、`org/*`）。env の許可リストより広げられない | 広げるときカード |
| `delegates_to` | 頼める agent の `id` | 広げるときカード |
| `questions_to` | 相談の返し先（`requester` / `owner` / agent の `id`） | 変えるときカード |
| `max_concurrency` | この agent が同時に動く数の上限。基盤の全体の上限を超えない | 上げるときカード |
| （置かない）承認者・`permissionMode`・トークン・env の鍵・チャンネルの ID | 書いてあれば読まずに断り、主人に知らせる | 線そのもの |

例として、今の二人を書く。

`chief/agent.md`:

```markdown
---
schema: 1
id: chief
display_name: 王翦
icon_emoji: ":banto-ousen:"
channels:
  listen: [main]
  post: [main, worker]
tools:
  banto: [reply, post, post_image, delegate, continue, answer, settings, change_settings, deploy, nixos_switch]
skills: [webapp-review]
repos: []
delegates_to: [developer]
questions_to: owner
max_concurrency: 1
---
（人格の文。今の agents/chief.md の本文）
```

`developer/agent.md`:

```markdown
---
schema: 1
id: developer
display_name: 蒙恬
icon_emoji: ":banto-moten:"
channels:
  listen: [worker]
  post: [worker]
tools:
  banto: [env_keys]
skills: []
repos: ["*"]          # env の許可リストのまま
delegates_to: []
questions_to: requester
max_concurrency: 3
---
（人格の文。今の agents/developer.md の本文）
```

`chief/instructions.md` には今の `MAIN_INSTRUCTIONS` の仕事の回し方を、`developer/instructions.md` には今の `WORKER_INSTRUCTIONS` の仕事の回し方を移す（「agent の定義に移るもの」）。

## 未決のこと

### 1. 特定の作業場所で作業させる形

既定は今のまま、仕事（スレッド）ごとに新しい worktree を切る（ADR-0005）。そのうえで、すでにある作業を続けさせる形を二つ書き分ける。主人の答えを待っている。

- **a. 既存のブランチや PR から、新しい worktree を切って続ける**
  - 依頼（か定義の既定）で「このブランチ / この PR で」と指すと、基盤が `origin` を fetch し、そのブランチから仕事用の worktree を切る。片付けたあとに返信が来たとき、ブランチから作り直す今の形（ADR-0015）と同じ流れになる
  - 得: 今の守りがそのまま効く。worktree は banto の state の下にあり、担当が書けるのはその中だけ。git は worktree の `.git` ファイルを信じず、基盤が名指す（`src/git.ts`、`src/worker/workspace.ts` の `worktreeRepo`）。並べて動かせる
  - 失: 主人の手元の、push していない変更や、コミットしていない変更は引き継げない。主人が先に push する必要がある。同じブランチを二つの仕事が同時に使わないよう、基盤が押さえる必要がある
- **b. 主人の checkout をそのまま使う**
  - 依頼で主人の作業場所の checkout（`<reposRoot>/<org>/<repo>`）を指すと、agent はその場で作業する
  - 得: 主人の手元の、コミットしていない変更ごと続けられる。worktree を切る手間が無い
  - 失: 今の守りと食い違う。選ぶなら、次の守りを変える必要がある
    - **主人の checkout の `.git` と `.claude` への書き込みを断っている**。チーフのファイルの道具は、`<reposRoot>/*/*/.git/**`・`.claude/**`・`.mcp.json`・`.envrc` に書けない（`src/worker/file-access.ts` の `stateWriteDenyRules`）。担当の Bash の sandbox は、checkout の `.git` のうち設定・hook・info への書き込みを断っている（`src/worker/bash-sandbox.ts` の `gitMetadataDenyWrite`）。理由は、そこが banto のプロセスや、主人が開く Claude Code・direnv のシェルで、sandbox の外から読まれて動くため。checkout の中で作業させれば、agent が書く場所とこれらが同じ木の中に入り、作業ディレクトリに書ける範囲から一つずつ外す形になる
    - **worktree の `.git` ファイルを信じていない**。banto の git は、作業の場所の `.git` ファイルから git に探させず、基盤が `GIT_DIR` などで名指す（`src/git.ts` の `GitRepo`、`src/worker/workspace.ts` の `worktreeRepo`）。checkout は `.git` がディレクトリで、主人も同じ場所で git を使う。agent がそこで書いたものを、主人の手元の git や Claude Code がそのまま読む
    - 担当の書き込みを「自分の worktree の中だけ」にしている線（`workerPermissionSettings`、`workerSandboxSettings`）を、主人の checkout まで広げることになる。主人の手元の作業と agent の作業が同じ場所で混ざる
  - 選ぶなら、checkout ごとに主人のカードで許す、`.git`・`.claude`・`.mcp.json`・`.envrc` の書き込みは今までどおり断る、主人が手元で開いているあいだは使わない、などの上限を、基盤が守る線に足す必要がある

### 2. 各 app のトークンの置き場所

どちらの案でも、トークンは agent の `id` から基盤が決めた名前で読み、定義には値も参照も書かない（基盤が守る線「agent は自分の app でしか話せない」）。定義が任意の鍵やパスを指せると、定義を書き換えるだけで、管理用の app（承認のカードを出す app）やほかの agent の名前で投稿できてしまうため。

- **i. 今の env ファイル（`~/.config/banto/env`）に、agent ごとの鍵で置く**: 鍵の名前は `id` から基盤が決める（`BANTO_AGENT_<ID>_SLACK_BOT_TOKEN` など）。今の仕組みのまま足せる。agent が増えると env ファイルが長くなる
- **ii. agent ごとのトークンのファイルを、banto だけが読める場所に置く**: ファイルの場所は `id` から基盤が決める（`<置き場所>/<id>/` など）。主人の Nix の構成の秘匿値の仕組みで置くこともできる。agent ごとに入れ替えやすい。置き場所を、どの agent の sandbox からも読めないようにする必要がある

## 移る順番の案

壊さずに一段ずつ進める。どの段も、前の段に戻せる形で入れる。

1. **定義の読み込みを作る**: 今のチーフと担当を、定義の形（決まったことの叩き台を主人が削り足ししたもの）で書き直し、banto がそれを読んで役割の文・道具・人格を組み立てる。置き場所はまだリポジトリの中（今の `agents/` を広げる）。役割の文は「基盤の決まりの文」と「定義の役割の文」に分ける
   - 動くもの: 振る舞いは変わらない。今と同じ役割の文と道具が組み上がることをテストで確かめる
2. **基盤が守る線を、定義の検査にする**: 定義を読むときに、線を越える欄を断り、権限を広げる欄の差分を数え、主人のカードを通るまで効かせないようにする（決まったこと「定義を変える道」）。チャンネルの一覧も env ファイルから読む形にする
   - 動くもの: 振る舞いは変わらない。壊れた定義・線を越える定義を、最後に読めた定義のまま動いて #main に知らせる
3. **定義の置き場所を banto の外へ移す**: 別のリポジトリから読み、取り込んで読み直す道を作る
   - 動くもの: 定義の変更が、banto のデプロイなしで効くようになる。チーフと担当の顔ぶれはまだ同じ
4. **作業場所を指せるようにする**: 未決 1 で決めた形を入れる。段 1 のあとならいつでもよい
   - 動くもの: 既定は今と同じ。依頼か定義で、既存の worktree やブランチを指せる
5. **関係を定義から読む**: `delegate`・`continue`・`answer` と、知らせの行き先を、定義の `delegates_to`・`questions_to` に従わせる。ターンの囲みと印を、送り手の名前入りに一般化する（ADR-0031 の一般化）
   - 動くもの: 顔ぶれと関係は今と同じ（チーフ → 開発担当）。定義を書き換えれば関係を変えられる
6. **Slack app を分ける**: banto の app を管理用にし、チーフと担当にそれぞれ app を持たせる。基盤は agent ごとに会話の場とつなぐ。ADR-0008 を置き換える ADR を切る
   - 動くもの: Slack 上で、チーフと担当が別の bot として見える。承認のカードと基盤の知らせは banto の app から出る。トークンの組が agent の数だけ増える
7. **三人目の agent を足す**: 定義と app を足すだけで、コードを変えずに雇えることを確かめる
   - 動くもの: 新しい agent が、定義で決めたチャンネルと関係で動く
8. **banto を安定させる**: 自己進化の対象を agent の定義だけにする。チーフが banto の PR をマージしてよいという今の方針（CLAUDE.md、ADR-0025）を見直し、banto の変更は主人が決める形に戻すかを決める
   - 動くもの: 日々の進化は定義のリポジトリで起き、banto のデプロイはまれになる

段 6 は段 5 より先にもできるが、関係がコードに残ったまま app だけを分けると、どの app の投稿をどの役として扱うかをまたコードに書くことになるので、後に置く。

## Alternatives Considered

- **役をコードに足していく（今の形のまま三つ目の役を作る）**: 足すたびに banto の PR とデプロイが要り、基盤の変更と役の変更が混ざったまま残る。自己進化で守りの仕組みまで同じ流れで書き換わる
- **agent ごとに banto のプロセスを分ける**: agent ごとの権限をプロセスの単位で分けられる。一方で、承認・受け渡し・同時に動く数の上限・止め方を、プロセスをまたいで揃える仕組みが要る。agent どうしの受け渡しも、プロセスの中で済まなくなる（ADR-0007）。まず一つの基盤のプロセスで多くの agent を動かし、分ける理由が出たら見直す
- **Claude Code の agents の定義（`tools`・`model`・`permissionMode` などの欄）をそのまま効かせる**: 形は揃うが、定義から permission mode や道具を広げられることになり、基盤が守る線を定義の側に預けることになる。読む欄は基盤が決め、線に当たる欄は読まない（ADR-0029 と同じ考え）
- **定義を主人の Nix の構成に置く**: 秘匿値の仕組みや世代での戻しは使える。一方で、反映のたびにホスト全体の switch が走って遅く、ホストのほかの変更と一緒に戻る。agent にホストの構成全体のリポジトリを触らせることになり、定義の置き場所だけに書ける形を別に作る必要がある。主人の Nix の構成は「マシン固有の値だけを持つ」という charter の境界も越える。定義のリポジトリを Nix の構成から flake の input として取り込む形も、反映が input の更新と switch の二段になるので採らなかった
- **定義の変更をすべて、主人のカードで反映する**: 権限を広げない口調や人格の変更にも主人の手が要る。カードは approve しかできず、権限に関係ない差分まで毎回見せると、権限を広げる差分が埋もれる（ADR-0029 で人格の承認をカードにしなかった理由と同じ）
- **依頼をチャンネルに置き、受けられる agent が拾う**: 足した agent がすぐ仕事を拾えるが、誰が受けたかが読みにくく、二人が拾う重なりを防ぐ必要がある。チャンネルの投稿を直接拾わせると、主人以外の投稿を指示として受ける経路になる。基盤の待ち行列の記録をチャンネルに写すだけにすれば線は保てるが、`delegates_to` との違いは宛先を決めずに置けることだけになる
- **一つの app のまま、名前の差し替えで agent を増やす**: app を増やす手間は無いが、agent ごとにチャンネルや scope を Slack の側で絞れず、投稿者も見分けられない（ADR-0008 の Negative）

## Consequences

### Positive

- 定義を書くだけで agent を足せる。関係も定義で変えられる
- 基盤の守りの線が一か所にまとまり、定義の変更と基盤の変更を分けて扱える
- 自己進化の流れで変わるのが定義だけになれば、守りの仕組みそのものが日々の変更で書き換わらない

### Negative

- Slack app とトークンの組が agent の数だけ増え、作る手間と管理の手間が増える
- 定義の形・検査・反映の道を新しく作る必要があり、移るまでの段が長い
- 定義と基盤の版の組み合わせを合わせる必要が出る
- 関係を自由にすると、頼み合いの循環や、知らせが誰に届くかの読みにくさが出る。基盤の上限と、会話の場に残す記録で抑える

### Neutral

- 人格ファイル（ADR-0029）と秘匿値でない設定のファイル（ADR-0033）は、定義と基盤の設定に分かれて吸収される
- 段 6 で ADR-0008 を、段 5 で ADR-0007 と ADR-0028 の一部を置き換える ADR を切る

## References

- [charter](../charter.md)
- [ADR-0005: 手代はスレッドごとに、指定したリポジトリの worktree で動く](0005-worker-runs-in-per-thread-worktree.md)
- [ADR-0007: 番頭と手代の受け渡しはプロセスの中で行い、会話の場には記録として残す](0007-in-process-handoff-between-main-and-worker.md)
- [ADR-0008: Slack app は番頭と手代で 1 つにする](0008-single-slack-app.md)
- [ADR-0009: banto は監督役を通して自分をデプロイし、壊れたら前のリリースに戻す](0009-self-deploy-with-rollback.md)
- [ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる](0010-auto-permission-mode.md)
- [ADR-0019: 手代のファイルの届く範囲を Claude Code の権限設定で絞り、.env*.local の値を見せない](0019-limit-file-access-with-claude-code-permissions.md)
- [ADR-0020: 主人のカードの承認を受けて、番頭が NixOS の switch を始める](0020-nixos-switch-on-owner-approval.md)
- [ADR-0021: Bash を Claude Code の sandbox（bubblewrap）で動かし、番頭と手代に別々の設定を渡す](0021-bash-sandbox-per-session.md)
- [ADR-0026: 番頭が頼んだ手代の PR は、banto が webapp-review にかけ、直させてから番頭に渡す](0026-review-worker-pr-in-harness.md)
- [ADR-0028: 番頭が、自分の頼んだ手代のスレッドを continue で続けさせる](0028-main-continues-delegated-worker.md)
- [ADR-0029: 役の呼び名をチーフ・担当に変え、人格を状態ディレクトリのファイルで差し替える](0029-persona-files-and-new-role-names.md)
- [ADR-0031: 担当に渡すターンを、主人・チーフ・banto の知らせで構造から分ける](0031-separate-turn-sources-for-worker.md)
- [ADR-0033: 秘匿値でない設定を別のファイルに分け、チーフが主人の承認を得て変えられるようにする](0033-split-secret-and-non-secret-settings.md)
