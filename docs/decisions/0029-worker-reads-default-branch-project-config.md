# ADR-0029: 手代のセッションが読むプロジェクト設定を、banto が取った既定のブランチの版に限る

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

手代は Agent SDK の `settingSources: ["user", "project"]` で動き、作業するリポジトリのプロジェクト設定（`.claude/` の settings・hooks・skills など、`.mcp.json`、`CLAUDE.md`）を読み込む。主人は「担当にはレポジトリのハーネスを使ってもらう必要があるので、`.claude` 等は確実に読み込めるようにする」と決めている。設定を読まなくする直しは取れない。

一方で、hook と MCP のサーバーは Bash の sandbox（ADR-0021）の外で動く。手代のセッションが読む設定の中身は、作業場所のファイルから来る。作業場所は手代自身が書け、作業場所を切り直すとき（片付けた worktree の作り直し、base を指定した始まり）の元になる checkout の `.git`（refs・index・objects）も、手代の sandbox から書ける（ADR-0021、ADR-0026）。そのため、手代が書けるものが、次に起動する手代のセッションの設定として読まれうる。

## Decision

### 守ること（不変条件）

1. 手代は、これまでどおり作業するリポジトリのプロジェクト設定を読み込んで動く
2. 読まれる中身は、banto が sandbox の外で取得した、そのリポジトリの GitHub 上の既定のブランチの版と同じでなければならない。手代が書けるもの（作業場所のファイル、checkout の `.git` の refs・`refs/remotes/origin/*`・index・objects）を、比べる元にしない
3. 作業場所の版が既定のブランチの版と違えば、手代のセッションを起動しない
4. 手代のセッションを起動するすべての経路で 1〜3 が成り立つ

### 比べる元

- banto 専用の bare clone（`<state>/config-mirrors/<org>/<repo>.git`）に、`https://github.com/<org>/<repo>.git` から `HEAD`（既定のブランチの先頭）を取り、そのコミットの木を比べる元にする。置き場所は手代の sandbox から書けない state の下で、ADR-0026 のレビュー役の bare clone と同じ考え方
- URL は依頼の org と repo から組み立て、主人の checkout の remote から読まない。既定のブランチの名前も、checkout の `refs/remotes/origin/HEAD` から引かない
- 取得は `--depth=1 --filter=blob:none` にする。比べるのは木に書かれた blob の SHA だけで、履歴も中身も要らないため。起動のたびに取り直すので、既定のブランチの設定が変われば、次の起動から新しい版と比べる
- 同じ bare clone への取得は、プロセスの中で並べずに走らせる

### 比べるもの

- リポジトリの根の `.mcp.json`、どの深さでも `CLAUDE.md` と `CLAUDE.local.md`、どの深さでも `.claude/` の下のすべて
  - `.claude/` をまるごと比べるのは、Claude Code が読むもの（hooks・skills・agents・commands・rules など）が版で増えていくため
  - 根の `.claude/settings.local.json` は比べない。手代のセッションは local を読まないため
  - `.claude` の外の `node_modules` と `.` で始まるディレクトリの下は比べない。依存や道具の中身で、セッションを始めるときに読まれる設定ではないため
- 比べるのは、パス・種類（ファイルか symlink か）・実行の権限・中身（git の blob の SHA）。作業場所にだけあるもの、既定のブランチにだけあるものも違いとして扱う
- 設定のパスが symlink なら、作業場所の中の行き先も比べる（`CLAUDE.md` から `AGENTS.md` への symlink など）。作業場所の外か作業場所そのものを指す symlink は、既定のブランチの版では中身を保証できないので、違いとして扱う
- 作業場所のファイルは、git を通さずに banto のプロセスで読んで SHA を計算する

### 違ったとき：起動を止めて知らせる（案 a）

違うパスを挙げ、「設定の変更を既定のブランチに入れる（PR をマージする）か、作業場所の設定を既定のブランチの版に戻してから、もう一度送ってほしい」とスレッドに出し、番頭にも失敗として渡す。既定のブランチを取れず確かめられなかったときも、同じく起動しない。

手代が依頼で `.claude` を直している正当な仕事は、作業場所もブランチもそのまま残る。コミットを書き換えず、作業ツリーの変更も消さない。設定の変更は、主人が PR をマージして既定のブランチに入った時点で、そのスレッドを続けられるようになる。

### 確かめる場所

`createAgentRunner`（`src/worker/agent.ts`）の中で、Agent SDK の `query` を呼ぶ前に確かめる。手代のセッションを起動する経路はすべてここを通るので、経路を足しても確かめ漏れが出ない。

| 経路 | 入口 | 作業場所 | 確かめ |
|------|------|----------|--------|
| 主人の投稿で始める | `WorkerRouter.handle` → `start` | `prepare`（既定のブランチか、`@<branch>` の base から切る） | 起動の前に照合 |
| 番頭の依頼で始める | `WorkerRouter.delegate` → `start` | `prepare` | 起動の前に照合 |
| 主人の返信で続ける | `WorkerRouter.handle` → `resume` | `restore`（片付けていれば `banto/<id>` から作り直す） | 起動の前に照合 |
| 再起動のあとに再開する | `WorkerRouter.recover` → `resume` | `restore` | 起動の前に照合 |
| 再起動のあとにレビューの段から再開する | `WorkerRouter.recover` → `continueReview` → 直しの run | `restore` | 直しの run を起動する前に照合 |
| レビューの指摘を直させる | `reviewStage` の直しの run | そのままの作業場所 | 起動の前に照合 |

レビュー役（ADR-0026）はファイルの設定を一つも読まず、作業場所も使わないので、この照合の対象ではない。

### 手代の sandbox から書ける refs は絞らない

手代の sandbox は、元の checkout の `.git` のうち設定・hook・info を除いて書ける（ADR-0021、ADR-0026）。このうち refs を、自分のスレッドのブランチだけに絞ることはしない。

- git は ref を書き換えるとき、同じディレクトリに lock のファイルを作って置き換えるので、1 つのブランチだけを書けるようにしても、そのディレクトリの下（ほかのスレッドの `banto/*` を含む）は書けてしまう。ref をまとめた `packed-refs` も 1 つのファイルで全ブランチを持つ
- 手代の普段の `git fetch` と `git push` は `refs/remotes/origin/*` を書く。ここを書けなくすると、手代の作業が止まる
- Linux の sandbox は、書き込みのルールの glob を読まない（ADR-0021）
- この ADR で、refs・index・objects を、手代の読む設定の比べる元から外した。refs を書き換えられても、照合の結果は変わらない

## Alternatives Considered

- **違う部分を既定のブランチの版に揃えてから起動する（案 b）**: Agent SDK は作業場所のファイルを読むので、揃えるには作業場所のファイルを書き換えるしかない。手代の変更を退けて既定の版を置くと、そのまま手代がコミットすれば手代の変更が消え、退けた変更を起動のあとに戻すと、Claude Code が設定のファイルの変更を拾い直して読みうる。banto が途中で落ちれば、どちらの版が残るかも決まらない。作業を壊さないことと、読まれる中身を確かに揃えることを、両方は満たせない
- **プロジェクト設定を読ませず、既定のブランチの版を SDK の引数（`settings`・`mcpServers`・`plugins`・`systemPrompt`）で渡す**: hook の指すスクリプトは作業場所のパスのまま動き、skill は plugin の名前に変わるなど、リポジトリのハーネスとして読まれる形と変わる。Claude Code が読むものが増えるたびに追いかける必要があり、主人の「確実に読み込める」を満たせない
- **主人の checkout の `refs/remotes/origin/<既定のブランチ>` と比べる**: 手代の sandbox から書けるので、比べる元にならない
- **既定のブランチの過去のどこかの版と同じなら通す**: 既定のブランチが進んだあとも古い設定のスレッドを続けられるが、既定のブランチから外した設定（危ないので消した hook など）を戻せてしまう

## Consequences

### Positive

- 手代のセッションが読むプロジェクト設定は、主人がマージして既定のブランチに入れたものだけになる。手代が書けるものは、次の手代の設定として読まれない
- 比べる元が手代の書ける場所に無いので、checkout の `.git` の書き込みの範囲に頼らずに済む

### Negative

- 手代が依頼で `.claude` などを直したスレッドは、その PR がマージされるまで続けられない。レビューの指摘を直させる段でも同じで、直しは失敗として番頭に渡る
- スレッドを始めたあとに既定のブランチで設定が変わると、そのスレッドは既定のブランチを取り込むまで続けられない
- `[<org>/<repo>@<branch>]` で、設定が既定のブランチと違うブランチを base に指定すると、手代は動かない
- 手代を起動するたびに GitHub へ 1 回取りに行く。GitHub に届かないあいだは手代を起動できない

### Neutral

- 1 つの run の途中で手代が作業場所の設定を書き換えることは、この ADR の範囲の外。その run の中の書き込みは、Claude Code の権限の確かめと sandbox（ADR-0010、ADR-0021）に任せる

## References

- [ADR-0005](0005-worker-runs-in-per-thread-worktree.md)、[ADR-0021](0021-bash-sandbox-per-session.md)、[ADR-0026](0026-review-worker-pr-in-harness.md)
- `src/worker/project-config.ts`、`src/worker/agent.ts`
