# banto の Slack app を用意する

番頭（main）と手代（worker）で 1 つの app を使い、#main と #worker の両方に入れる（[ADR-0008](decisions/0008-single-slack-app.md)）。
app の定義は `slack-apps/banto/`（Slack CLI のプロジェクト）にあり、manifest は `manifest.json`。

## 手元で動かす（slack run）

Slack CLI が開発用の app を作ってワークスペースに入れ、トークンを環境変数で渡して起動する。トークンを手でコピーしなくてよい。

1. `slack auth list` でワークスペースにログイン済みか確かめる（無ければ `slack login`）
2. 手代用のチャンネルを作り、`.env.local` に次を書く（公開リポジトリには置かない）
   - `BANTO_OWNER_SLACK_USER_ID` — 自分のユーザー ID（`slack auth list` の User ID）
   - `BANTO_MAIN_SLACK_CHANNEL_ID` — 番頭用チャンネル（#main）の ID
   - `BANTO_WORKER_SLACK_CHANNEL_ID` — 手代用チャンネルの ID
   - `BANTO_WORKER_REPOS_ROOT` — 手代が動くリポジトリの置き場所（この下の `<org>/<repo>` を投稿の先頭で指定する）
   - `BANTO_WORKER_ALLOWED_ORGS` — 手代を任せてよい org（カンマ区切り）。他人が push できる org は入れない
3. `cd slack-apps/banto && slack run`
4. 番頭用と手代用のチャンネルに bot（`banto (local)`）を招待する

## 常駐させる

`slack app install -E deployed` で本番用の app を作ってインストールする。
常駐プロセスには長く使えるトークンが要るので、app 設定の画面から次を取って `.env.local`（または常駐先の env ファイル）に書く。

- **Basic Information → App-Level Tokens** で `connections:write` のトークンを作る → `BANTO_SLACK_APP_TOKEN`
- **OAuth & Permissions** の Bot User OAuth Token → `BANTO_SLACK_BOT_TOKEN`

`groups:history` / `message.groups` はチャンネルを private にする場合のため。`chat:write.customize` は、1 つの bot のまま投稿ごとに「番頭」「手代」と名前を変えて見分けられるようにするため。

番頭と手代が動いているあいだの様子（手代のスレッドのカード、#main の plan ブロック）は、`chat.startStream` / `chat.appendStream` / `chat.stopStream` / `chat.postMessage` / `chat.update` / `chat.delete` で出し、どれも `chat:write` で足りる。様子のために足す scope は無い（[ADR-0013](decisions/0013-show-progress-while-working.md)）。
