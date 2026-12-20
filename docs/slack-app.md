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

## agent の定義のチャンネル名を引き当てる

banto は、agent の定義（`agents/<id>/agent.md`）の `channels` に書いたチャンネル名を、`conversations.list` で ID に引き当て、権限を広げるカードに名前と ID の両方を出す（[ADR-0037](decisions/0037-agents-defined-outside-banto.md) の段 2）。これには `channels:read`（public のチャンネル）と `groups:read`（private のチャンネル）の scope が要る。manifest には入っているが、入れてある app に無い場合は、主人が scope を足して app を再インストールする。

scope が無いあいだも banto は落ちない。チャンネルの欄だけを引き当てられなかったとして断り、#main に `missing_scope` と知らせて、ほかの欄は進める。scope を足して banto を立ち上げ直すと、チャンネルの欄を尋ねるカードが出る。

## チーフと担当の名前とアイコン

チーフ（番頭）と担当（手代）の投稿の名前とアイコンは、banto の状態ディレクトリ（既定は `~/.local/state/banto`）の `agents/chief.md` と `agents/developer.md`（人格ファイル）の `display_name` と `icon_emoji` で決まる。ファイルが無いか壊れているときは、リポジトリの agent の定義（`agents/chief/agent.md`・`agents/developer/agent.md`。[ADR-0037](decisions/0037-agents-defined-outside-banto.md)）の既定（王翦 / `:banto-ousen:`、蒙恬 / `:banto-moten:`）で出る。監督役（デプロイ）の投稿は app の名前（`banto`）のまま出る（[ADR-0014](decisions/0014-separate-names-for-main-and-worker.md)、[ADR-0029](decisions/0029-persona-files-and-new-role-names.md)）。
アイコンに使うカスタム絵文字は、Slack に登録しておく。env の `BANTO_*_SLACK_USERNAME` / `BANTO_*_SLACK_ICON_EMOJI` は読まなくなった。

名前とアイコンを変えるには `chat:write.customize` の scope が要る。manifest には入っているが、入れてある app に無い場合（app 設定の **OAuth & Permissions → Bot Token Scopes** に無い場合）は、主人が scope を足して app を再インストールする。再インストールで Bot User OAuth Token が変わったら、`BANTO_SLACK_BOT_TOKEN` も書き換える。

scope が無いあいだも投稿は失敗しない。名前を付けて断られたら（`missing_scope`）、名前を外して送り直し、以後は app の名前のまま出す。ログに `chat:write.customize is not granted` と 1 度出る。scope を足したあとは banto を再起動すると名前が付く。

番頭と手代が動いているあいだの様子（手代のスレッドのカード、#main の plan ブロック）は、`chat.startStream` / `chat.appendStream` / `chat.stopStream` / `chat.postMessage` / `chat.update` / `chat.delete` で出し、どれも `chat:write` で足りる。様子のために足す scope は無い（[ADR-0013](decisions/0013-show-progress-while-working.md)）。

手代の承認のカードを出したら、`chat.getPermalink` でそのカードのリンクを得て、番頭への `<worker-approval-pending>` の知らせに `url` として付ける。`chat.getPermalink` に要る scope は無い。リンクを得られなかったときは `url` を付けずに知らせ、承認の流れは止めない。

## 番頭の画像の投稿（files:write）

番頭が図やグラフを #main に上げる `mcp__banto__post_image` には、`files:write` の scope が要る（[ADR-0023](decisions/0023-main-posts-images.md)）。manifest には入っているが、入れてある app に無い場合は、主人が次の手順で足す。

1. app 設定の **OAuth & Permissions → Bot Token Scopes** に `files:write` を足す（または `slack-apps/banto/` で manifest を反映する）
2. 同じ画面の **Reinstall to Workspace** で入れ直す
3. Bot User OAuth Token が変わったら、`BANTO_SLACK_BOT_TOKEN` を書き換えて banto を再起動する

scope が無いあいだも banto は落ちない。道具が「app に files:write の権限が無い」と返し、番頭はそのことを主人に伝えて、文で返す。

上げた画像の投稿は、「番頭」の名前とアイコンでなく app の名前（`banto`）で出る。`files.completeUploadExternal` は名前とアイコンを受け付けないため。
