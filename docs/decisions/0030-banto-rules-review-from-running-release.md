# ADR-0030: banto 自身の PR は、動いているリリースにある banto の決まりの skill でもレビューする

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

[ADR-0026](0026-review-worker-pr-in-harness.md) で、チーフが頼んだ担当の PR は、banto が webapp-review（主人の入れた yutaura-toolkit の plugin から写したもの）にかけてからチーフに渡すようにした。webapp-review は汎用のレビューで、banto だけの決まりは見ない。たとえば次のようなことである。

- 主人・チーフ・担当を取り違えない。チーフや担当の文が、主人の指示や承認として扱われる経路を作らない
- 人格の文（[ADR-0029](0029-persona-files-and-new-role-names.md)）とその自動レビューを通じて、役割の決まりごとや権限を緩めない
- 担当が書ける場所から、チーフや banto の設定・hook・レビューの道具を変えられない
- 公開リポジトリに、主人のほかのリポジトリ名・秘密・トークン・チャンネル ID・直していない弱点の中身を入れない
- 承認・デプロイ・NixOS の switch のように主人の確認が要る操作を、確認なしで通さない

banto 自身の PR は、チーフがレビューを見てマージしてよい（主人の方針）。だからこそ、banto の決まりもハーネスで確かめたい。

主人が決めたこと:

- banto 自身のレビューに要る道具は、banto のリポジトリに置く
- 汎用の webapp-review と専門レビュワーは、これまでどおり主人が入れた plugin から使う。banto に丸ごと写さない
- banto のリポジトリに置くのは、banto だけの決まりの部分だけにする

決まりの skill をリポジトリに置くと、それを変える PR が、自分の変えた決まりで自分をレビューできてしまう。担当は PR の checkout と自分の worktree を書けるので、そこから読むと、決まりを担当が差し替えられる。

## Decision

### 置き場所

- banto の決まりは skill として `review-skills/banto-review/SKILL.md` に置く。中身は banto の CLAUDE.md・ADR・チーフの役割の文から拾った、banto 固有の決まりだけにする。呼び名は ADR-0029 の主人・チーフ・担当を使い、コードのコメントと ADR-0028 までの文書の「番頭」「手代」を読み替えられるよう注記する。webapp-review が見る一般の観点（OWASP、エラー処理、性能など）は繰り返さない
- `.claude/skills/` に置かない理由: このリポジトリで動くチーフや担当のセッションが、project の skill として読み込むため。レビュー役以外には要らない
- `review-skills/` と `src/worker/banto-review.ts` を、機微なパスの一覧（`SENSITIVE_PATH_PATTERNS`）に入れる。これらを変える PR は、レビュー役の判断に関係なく主人への相談になる

### どの版を使うか

- 使うのは、動いているリリース（デプロイ済みの main）の中の版だけにする。banto は起動のときに、自分が動かしているリリースの根（`src/` の一つ上。監督役が `releases/<sha>` に `git archive` で展開し、unit はそこを `current` 経由で動かす）から skill を読み、中身をメモリに持ち続ける
  - レビューのたびに `current` から読み直さない理由: デプロイで `current` が次のリリースへ付け替わってから banto が再起動するまでのあいだに、まだ動いていない版の決まりを読みうるため
  - リリースの置き場所は、担当の sandbox からもファイルの道具からも書けない（ADR-0019・ADR-0021）
- レビュー役には、読んだ中身だけを持つ plugin（名前 `banto`、skill `banto:banto-review`）を、レビュー 1 回分の置き場所に作って渡す。PR の checkout、担当の worktree、主人の作業場所、ほかのブランチからは読まない。この道具そのものを直す PR も、いま動いている版でレビューされる

### 対象

- PR の URL が `https://github.com/yutaura-dev/banto/pull/<番号>` の形（owner と repo の大文字小文字は問わない）のときだけかける。部分一致にしない理由は、クエリや別のパスに banto の URL を埋めた PR を取り違えないため
- ほかのリポジトリの PR は、今までどおり webapp-review だけでレビューする。banto の決まりの skill は渡さず、レビュー役が呼ぼうとしても hook で断る

### 形: 同じレビュー役に 2 つ目の skill を渡す

- webapp-review のあとに 2 つ目のレビュー役を走らせる形ではなく、同じレビュー役に webapp-review と banto の決まりの skill の両方を渡し、両方を呼ばせる
  - 理由: 指摘が 1 つの結果（`outputFormat` の JSON）にまとまり、temperature・直させる回数・相談の決め方（ADR-0026）にそのまま乗る。レビュー役のセッションが 1 つで済み、レビューの段の期限（90 分）に収まる。2 つ目のレビュー役にすると、結果の突き合わせ、片方だけ失敗したときの扱い、期限の配分が増える
- prompt で、banto の決まりで見つけた指摘も同じ一覧に、同じ形（severity、ファイル:行、要約）で入れ、要約の頭に「[banto の決まり]」と付けるよう頼む。指摘の扱い（直させるのは Critical・High・Medium、PR の diff の外を指す場所は読めなくする、など）は webapp-review の指摘と同じ

### 失敗の扱い

- 起動のときに skill を読めなかった（無い・空）ら、banto の PR のレビューはレビュー役を起こさずに `failed`（理由のコード `banto-rules-missing`）にする。webapp-review だけで通さない。起動そのものは止めない。ほかの PR のレビューとチーフ・担当は動かし続けるため
- レビュー役の最初のメッセージ（system/init）の、読み込んだ skill の一覧に `banto:banto-review` が無ければ、すぐ止めて `failed`（`banto-rules-missing`）にする。banto が作った plugin を Claude Code が読み込めなかったときに、webapp-review だけの見立てで進めないため
- レビュー役が banto の決まりの skill を呼ばずに終わったら、webapp-review を呼んでいても `failed`（`skill-not-used`）にする。呼んだかは PreToolUse ではなく PostToolUse で数える。PostToolUse は呼び出しが成功したときだけ来るので、読み込めていない skill を呼んで入力の検査で失敗した呼び出しを、呼んだものと数えないため
- webapp-review も同じ確かめ方にそろえる。最初のメッセージの一覧に `yutaura-toolkit:webapp-review` が無ければすぐ止めて `failed`（`plugin-missing`）にし、呼んだかは PostToolUse で数える。写した plugin が読み込まれなかったときにも、同じ取り違えが起きるため
- 同梱の Claude Code が 2 つ目の plugin を読み込み、skill の中身がモデルへの要求に届くことは、偽の Messages API につないだ統合テスト（`test/worker/banto-review-plugin.sdk.test.ts`）で確かめる。外の API を使わないので、デプロイの検査でも回る
- 期限切れ・中断・結果を読めないときは、今までどおり `failed` にする。`failed` は必ず主人への相談になる（ADR-0026）

## Consequences

- banto 自身の PR に、banto 固有の決まりの指摘が `<review>` に入るようになる。直すべき指摘は担当に返して直させる
- 決まりを変える PR は、マージしてデプロイされるまで、前の版の決まりでレビューされる。決まりを足した PR で、その決まりの効き目を確かめるのは、デプロイのあとになる
- skill を変える PR は機微なパスに当たるので、必ず主人への相談になる
- レビュー役が 2 つの skill を読むので、banto の PR のレビューは少し長くなる

## Alternatives Considered

- **webapp-review のあとに 2 つ目のレビュー役を走らせる**: 決まりのレビューを独立させられるが、上の理由で見送った。1 つのレビュー役で決まりの skill が読まれないことが続くようなら、こちらに移す
- **banto の決まりを主人の yutaura-toolkit に入れる**: 主人の方針（banto 自身の道具は banto のリポジトリに置く）に合わない。plugin の版と banto のリリースがずれる
- **PR の checkout にある skill を使う**: 変える PR が自分の決まりでレビューでき、担当が差し替えられるので採らない
- **レビューのたびに `current` から読む**: デプロイの入れ替えの途中で、まだ動いていない版を読みうるので採らない
