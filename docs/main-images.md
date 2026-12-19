# 番頭が画像で見せるための道具

番頭は、作業ディレクトリ（`$XDG_STATE_HOME/banto/main`）の下の `images/` に図を書き、`mcp__banto__post_image` で #main に上げる（[ADR-0023](decisions/0023-main-posts-images.md)）。
描く道具は banto には入っておらず、ホストに入れる。無い道具は、番頭が入れようとせず、何が要るかを主人に伝える。

## 作るものと道具

| 作るもの | 道具 | NixOS に足す行の例 |
|----------|------|-------------------|
| グラフ（折れ線・棒・散布図など） | python3 の matplotlib | `(pkgs.python3.withPackages (ps: [ ps.matplotlib ]))` |
| 図（流れ・関係・構成） | graphviz（`dot`） | `pkgs.graphviz` |
| 図（mermaid の記法） | mermaid-cli（`mmdc`） | `pkgs.mermaid-cli` |
| 凝った表・組み合わせた図 | HTML を書き、`chromium --headless --screenshot` で撮る | `pkgs.chromium` |
| 日本語の文字（どの道具でも） | 日本語のフォント | `pkgs.noto-fonts-cjk-sans` |

- 行は `environment.systemPackages`（または banto を動かすユーザーの `home.packages`）に足す。フォントは `fonts.packages` に足す
- 日本語のフォントが無いと、グラフや図の日本語が豆腐（□）になる。matplotlib では `rcParams["font.family"]` に入れたフォントの名前（`Noto Sans CJK JP` など）を指定する
- mmdc は中でヘッドレスの Chromium を使う。sandbox の中で動かすときは、Chromium の `--no-sandbox` を設定（puppeteer の設定ファイル）で渡す必要がありうる

## 上げられるもの

- png / jpg / gif / webp で、10 MB まで。拡張子と中身の形式が合っていること
- SVG は Slack で画像として見えないので、PNG に書き出してから上げる（`rsvg-convert` やヘッドレスのブラウザ）
- 置き場の外のファイルと、symlink を通るパスは上げない

## 片付け

置き場のファイルは、最後に書き換えてから 7 日で banto が消す。Slack に上げた画像は Slack に残る。残したい図は、手代に頼んでリポジトリに入れる。
