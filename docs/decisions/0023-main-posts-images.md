# ADR-0023: 番頭が作業ディレクトリの下の images/ に図を書き、Slack に画像として上げられるようにする

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 主人

## Context

主人は、番頭に「いい感じに可視化して」と頼んだとき、グラフや図、表を画像で受け取りたい。今の番頭は文と Block Kit（ADR-0022）でしか返せず、数の比べや流れ、関係を見せにくい。

番頭は「何も書き換えない役」と決めてある（ADR-0019）。画像を作るにはどこかにファイルを書く必要がある。また番頭は手代の報告など外から届く文も読むので、誘導されて秘密のファイルを「画像」として Slack に上げる経路を作ってはいけない。

## Decision

- 番頭が書いてよい場所を、作業ディレクトリの下の `images/`（画像の置き場）に限る。役割の文で、置き場のほかは書き換えないと伝える。作るための一時のファイル（HTML、データ、スクリプト）も置き場に置く
- 番頭に `mcp__banto__post_image` の道具を足す。置き場の中の png / jpg / gif / webp（10 MB まで）だけを、#main のトップレベルか #main のスレッドに上げる。Slack の `files.getUploadURLExternal` → 中身の POST → `files.completeUploadExternal` で上げ、app には `files:write` の scope を足す
- 上げる前に次を確かめ、合わなければ断って理由を道具の結果に返す
  - パスが置き場の外を指していないこと
  - パスが symlink を通っていないこと（途中のディレクトリも含む）。行き先が置き場の中でも断る。確かめたあとに行き先を差し替えられると外を読むため。最後の名前は `O_NOFOLLOW` で開く
  - 中身の先頭の数バイトが画像の形式で、拡張子と合っていること
- SVG は断り、PNG に書き出すよう促す。Slack は SVG をプレビューせずファイルとして出すので、主人がスマホで見られないため
- 番頭の権限設定（`mainPermissionSettings`）には、置き場への `Edit(...)` の allow を付けない。allow のルールはパスの名前で当たるので、置き場の中に symlink を置かれると、その先（置き場の外）への書き込みまで主人に尋ねずに通しうるため。置き場への書き込みは、ほかの操作と同じく auto の分類器が審査する
- Bash の sandbox（ADR-0021）では、番頭の書き込み先に置き場を名指しで入れる。置き場は作業ディレクトリの下なので既定でも書けるが、番頭の作業ディレクトリの扱いが変わっても書けるようにするため
- 置き場のファイルは、最後に書き換えてから 7 日を過ぎたら banto が消す。起動したときと 1 時間ごとに、worktree の片付けと一緒に回す。symlink はたどらず、置き場そのものや下のディレクトリが symlink なら中へ入らない。置き場の外のファイルを消さないため
- 上げた画像の投稿は app の名前で出る。`files.completeUploadExternal` は username / icon_emoji を受け付けないため

## Alternatives Considered

- **置き場に Edit の allow を付けて、書くたびのカードを無くす**: 上に書いたとおり、symlink を通じて置き場の外への書き込みまで尋ねずに通しうる。分類器が決めきれないときだけカードが出るので、手間は小さい
- **WebClient の `filesUploadV2` を使う**: 返り値が入れ子で、`missing_scope` をどの段で断られたかが分かりにくく、中身の送り先を差し替えてテストできない
- **上げたあと `chat.postMessage` の image ブロック（`slack_file`）で番頭の名前で出し直す**: 上げた直後はファイルの処理が終わっておらず `invalid_blocks` で断られることがあり、待ち方が文書に無い
- **Chat SDK の投稿のファイル添付を使う**: alt_text を渡せず、文と画像が別々の投稿になる
- **画像を手代に作らせる**: 可視化のたびに worktree と手代を立てるのは重く、番頭がすでに持っている文脈（会話・手代の報告）を渡し直すことになる

## Consequences

### Positive

- 主人は、可視化を頼んだ結果をスマホの Slack でそのまま見られる
- 番頭の書き込みは置き場だけで、上げられるのは置き場の中の画像だけなので、秘密のファイルを上げる経路にならない

### Negative

- 画像の投稿は「番頭」の名前とアイコンでなく、app の名前で出る
- app に `files:write` を足して入れ直す手間が主人にかかる。足すまでは、道具が権限の無いことを返し、番頭は文で伝える
- グラフや図を描く道具（matplotlib、graphviz、mmdc、日本語のフォント）はホストに入れる必要がある（[docs/main-images.md](../main-images.md)）

### Neutral

- 置き場の画像は 7 日で消えるが、Slack に上げた画像は Slack に残る。残したい図は手代に頼んでリポジトリに入れる

## References

- [ADR-0019: 手代のファイルの届く範囲を Claude Code の権限設定で絞り、.env*.local の値を見せない](0019-limit-file-access-with-claude-code-permissions.md)
- [ADR-0021: Bash を Claude Code の sandbox（bubblewrap）で動かし、番頭と手代に別々の設定を渡す](0021-bash-sandbox-per-session.md)
- [ADR-0022: 番頭の post / reply に Block Kit のブロックを添えられるようにし、断られたら文で送り直す](0022-main-posts-with-block-kit-layout.md)
- `src/main/images.ts`、`src/main/post-image.ts`、`src/adapters/slack/file-upload.ts`、`src/worker/file-access.ts`
