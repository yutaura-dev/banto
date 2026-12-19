# ADR-0030: banto のレビュー役は、webapp-review を claude-marketplace の main の先頭からだけ読む

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

[ADR-0026](0026-review-worker-pr-in-harness.md) で、banto は番頭が頼んだ手代の PR を webapp-review にかける。レビュー役に渡す webapp-review の SKILL.md と専門レビュワーの agent は、主人の Claude Code に入っている yutaura-toolkit（`~/.claude/plugins/installed_plugins.json` で場所を引く）から写していた。

この作りには 2 つの弱さがあった。

- 主人の入れた版は、主人が plugin を更新するまで古いまま残る。webapp-review を直す PR をマージしても、banto のレビューはしばらく古い手順で動く
- webapp-review は claude-marketplace のリポジトリにある。claude-marketplace の PR をレビューするとき、レビューの手順の元と、レビューされるものが同じ場所に並ぶ。いまは PR の checkout の `plugins/` を手順として読む経路は無い（`settingSources: []` で checkout の `.claude` を読まず、plugin は state の下に写したものだけを渡す）が、どの版を使ったかは記録に残らず、確かめようがなかった

主人の決めたこと: 「レビューは常に main のもので review し、レビュー自体の修正も main の review で保護するように」。

## Decision

### webapp-review は main の先頭からだけ読む

- レビューのたびに、webapp-review を持つリポジトリ（`BANTO_REVIEWER_PLUGIN_REPO`、`owner/name`。`.env` に置く）の `refs/heads/main` を、banto 専用の bare clone に取る。その commit の `plugins/yutaura-toolkit/skills/webapp-review/SKILL.md` と `plugins/yutaura-toolkit/agents/<専門レビュワー>.md` だけを、`git ls-tree` と `git cat-file` で読む
  - 読まないもの: レビュー対象の PR の checkout、手代の作業場所、手代が書ける場所、ほかのブランチ（PR の head の `refs/pull/*` を含む）、主人の `~/.claude/plugins`
  - ふつうのファイル（mode 100644・100755）だけを読む。symlink は読まない
- bare clone は `<state>/review-mirrors/.reviewer-plugin/<owner>/<name>.git` に置く。PR の mirror の作り（一時の場所で作ってから置く、最初の取得の長い期限、同じ mirror の操作を鎖で並べる）をそのまま使う
  - `review-mirrors` の下に置く理由: 手代の sandbox から読み書きできず、番頭のファイルの道具の書き込みも `review-mirrors/**` の規則で断られるため
  - `.` で始まる名前にする理由: GitHub の owner は `.` で始まらないので、レビューする PR の mirror（`<owner>/<repo>.git`）と場所が重ならないため。claude-marketplace の PR をレビューするときも、PR の mirror と webapp-review の mirror は別のものになる
  - 取ったあとの読み出しも、同じ mirror の鎖の中で行う。読むあいだに別の sync が mirror を作り直さないようにするため
- main を取れなければ（ネットワーク、GitHub の障害、設定が無い、main に SKILL.md が無い）、レビューを `failed`（理由のコード `plugin-fetch-failed`）にする。前に取った版でも主人の入れた版でも続けない。古い手順で通った結果を、main の手順で通ったものとして番頭に渡さないため。`failed` は ADR-0026 のとおり必ず相談になる
- 必須の専門レビュワー（`security-reviewer`・`sre-reviewer`）が main に無ければ、今までどおり `plugin-missing` にする

### 渡し方

- 読んだ中身で、レビュー 1 回分の置き場所（`<state>/reviews/review-*/plugin`）に plugin を作る。plugin.json は main から写さず banto が作る（hook や MCP を名指させないため。ADR-0026 と同じ）
- plugin のファイルは 0400、ディレクトリは 0500 にする。置き場所を消すときは、ディレクトリを書けるように戻してから消す
- plugin は PR の checkout（レビュー役の cwd）の外に置き、SDK の `plugins` で明示して渡す。`settingSources: []` は変えない
- レビュー役への注意に、checkout の中の SKILL.md や agents の定義はレビューする内容で、レビューの手順ではないと書く

### どの版を使ったかを残す

- レビュー役の 1 回の結果に、使った commit（`pluginCommit`）を載せる。取ったあとに失敗した回にも載せる
- レビューの段の進み具合（`worker-runs.json`）にも残し、番頭への `<review>` に `webapp_review_commit="<sha>"` として載せる。commit の形（16 進 40 桁か 64 桁）のときだけ載せる

### banto 自身のレビューの仕組みを変える PR

- レビューの段（`src/worker/router.ts`）、レビュー役の設定と道具の決まり（`src/worker/review-agent.ts`、`src/worker/reviewer-guard.ts`）、相談の決め方（`src/worker/review.ts`）は、動いている banto のプロセス、つまりデプロイ済みの main のコードで動く。PR の checkout はレビュー役の cwd として読まれるだけで、そのコードは実行も import もされない。この性質をテストで固める（PR の checkout に、道具の決まりを緩めるコードと `.claude/settings.json` を置いても、Bash は断られ、`settingSources` は空のまま）
- これらのパスを変える PR は、ADR-0026 の機微なパスとして必ず主人に相談になる。マージしたあともデプロイまでは古い仕組みでレビューが続く

## Consequences

- webapp-review を直す PR がマージされると、次のレビューから banto はその版で動く。主人が plugin を更新するのを待たない
- claude-marketplace の PR（webapp-review 自身を直す PR）も、main にある今の webapp-review でレビューされる。PR の側の直しは、マージされるまでレビューの手順にならない
- レビューのたびに GitHub へ main を取りに行く。GitHub に届かないあいだは、PR の mirror も取れないので、どちらにしてもレビューは `failed` になる。増える失敗は無い
- 主人の Claude Code に入っている yutaura-toolkit の版と、banto のレビューの版はずれうる。どちらの版でレビューしたかは `webapp_review_commit` で分かる
- `BANTO_REVIEWER_PLUGIN_REPO` は `.env` にあり、リリース（`git archive`）に入り、bun が作業ディレクトリから読む。主人の env ファイル（`~/.config/banto/env`）に書き足さなくても効く。形が違う値のときと、レビューが on なのに値が無いか空のときは、起動をやめる
- 取ったあとに失敗した回は、その回の commit だけを載せる。取る前に失敗した回は、前の回の commit を載せない。各回のログ（journald の `worker review` の round）にも使った commit を出す
- レビューの置き場所の plugin は読むだけにしてあるので、この変更より前の版にロールバックすると、前の版は起動時の片付けで消せないことがある。そのときは `<state>/reviews` を `chmod -R u+w` してから消す
