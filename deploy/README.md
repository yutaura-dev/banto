# 常駐と自己デプロイ（ADR-0009）

banto の本体は systemd のユーザー unit `banto.service` で、`~/.local/state/banto/current`（リリースへのリンク）から動く。
デプロイは監督役 `banto-deploy <sha>`（`banto-deploy@<sha>.service`）が行う。

1. 検査: origin から sha を取り出し、`bun install --frozen-lockfile`、`bun run typecheck`、`bun test`
2. 入れ替え: `current` を替えて `banto.service` を再起動
3. 確認: 本体が `ready.json` を書き、30 秒落ちずに動くか
4. だめなら前のリリースに戻す。結果は #main に投稿する
5. 結果を `~/.local/state/banto/deploy-result.json` に残す。本体はそれを読んで消し、番頭に `<deploy-report>` として渡す。番頭は主人の声かけを待たずに続きを始める（[ADR-0012](../docs/decisions/0012-main-keeps-going.md)）

進み具合は #main の 1 通を書き換えて伝える。その 1 通は Block Kit の plan ブロックで、段階（検査・入れ替え・起動確認・前のリリースに戻す）をタスクとして並べ、状態（進行中・完了・失敗）を書き換え、見出しで結果を示す（番頭の様子と同じ見せ方。[ADR-0013](../docs/decisions/0013-show-progress-while-working.md)）。text も通知とブロックを出せない画面のために送る。Slack がブロックを受け付けなければ text だけに切り替える。scope は `chat:write` のままでよい。検査と起動確認のあいだは、そのスレッドの 1 通を 5 秒おきに書き換えてログの末尾を見せ、終わったら最終の末尾にする。スレッドに出すログは、トークンらしい文字列と env の秘匿値を伏せる。

## 最初に入れる

```sh
deploy/install.sh                  # 監督役・unit・bun を入れる。入れ替える前のものは .prev に残す
$EDITOR ~/.config/banto/env        # .env と .env.local の値、BANTO_SLACK_BOT_TOKEN / BANTO_SLACK_APP_TOKEN（chmod 600）
systemctl --user start banto-deploy@$(git ls-remote https://github.com/yutaura-dev/banto.git refs/heads/main | cut -f1).service
systemctl --user enable banto.service
```

以後のデプロイは #main で番頭に頼む（主人のボタンで承認する）。

## Bash の sandbox を有効にする

番頭と手代の Bash を Claude Code の sandbox（bubblewrap）で動かすには、ホストに bubblewrap と socat を入れてから、env で有効にする（[ADR-0021](../docs/decisions/0021-bash-sandbox-per-session.md)）。既定は off で、入れる前に有効にすると起動をやめて理由をログに出す。

主人の NixOS 設定（別リポジトリ）に足すもの:

```nix
{ pkgs, ... }:
{
  # banto.service の PATH（/run/current-system/sw/bin）から見えるようにする
  environment.systemPackages = [ pkgs.bubblewrap pkgs.socat ];
  # user namespace を止めていないこと。既定で true なので、false にしていなければ書かなくてよい
  security.allowUserNamespaces = true;
}
```

`nixos-rebuild switch` のあと:

```sh
echo 'BANTO_BASH_SANDBOX=on' >> ~/.config/banto/env
systemctl --user restart banto.service
journalctl --user -u banto -n 20     # 「Bash の sandbox に要るコマンドが PATH にありません」が出ていないか
```

足りないホストがあれば `BANTO_MAIN_BASH_SANDBOX_DOMAINS` / `BANTO_WORKER_BASH_SANDBOX_DOMAINS` に、手代に読ませたい場所があれば `BANTO_WORKER_BASH_SANDBOX_READ_PATHS` に足す（`.env` の説明を参照）。これらは秘匿値でない設定なので、sandbox が on なら、#main でチーフに頼めばカードの承認で設定のファイルに書ける（次の節）。止めるときは `BANTO_BASH_SANDBOX=off` にして再起動する。

## 秘匿値でない設定（設定のファイル）

設定は 2 つのファイルに分かれている（[ADR-0033](../docs/decisions/0033-split-secret-and-non-secret-settings.md)）。

| ファイル | 中身 | チーフ |
|----------|------|--------|
| `~/.config/banto/env` | 秘匿値と公開できない値（トークン・ID）、動かすコードや信頼の範囲を決める設定（`BANTO_DEPLOY_REPO`、`BANTO_WORKER_ALLOWED_ORGS`、`BANTO_BASH_SANDBOX` など）。unit が読む | 読めない・書けない |
| `~/.local/state/banto/settings/banto.env`（`BANTO_STATE_DIR` を変えたらその下の `settings/banto.env`） | 秘匿値でない設定。許可リストの鍵だけ（`BANTO_WORKER_MAX_CONCURRENCY`、`BANTO_WORKER_WORKTREE_IDLE_DAYS`、`BANTO_WORKER_REVIEW`、`BANTO_MAIN_BASH_SANDBOX_DOMAINS`、`BANTO_WORKER_BASH_SANDBOX_DOMAINS`、`BANTO_WORKER_BASH_SANDBOX_READ_PATHS`）。banto が起動のときに読む | 読める。書くのは `change_settings` の道具だけで、毎回主人のカードで尋ねる |

- 同じ鍵が両方にあるときは、**設定のファイルが勝つ**。起動のときに、env と違う値で上書きした鍵を `settings file overrides env` としてログに出す
- 設定のファイルに許可リストの外の鍵（トークンなど）や形の違う値があるとき、その設定では起動できないときは、banto は起動を止めずに、ファイルを `banto.env.rejected` に退避し、`change_settings` が書く前に残した `banto.env.prev` に戻す（無ければ設定のファイル無しで動く）。ログ（`settings file rejected at startup`）に行番号と鍵の名前を出し（値は出さない）、チーフと banto が #main で伝える。前の中身に戻したときは、値の戻った鍵の名前も伝え、読ませる場所・つなげる先が戻ったときは確かめるよう書き添える。秘匿値を書いてしまったときは、`.rejected` から env ファイルへ移して `.rejected` を消す
- **`BANTO_BASH_SANDBOX=off` のときは、設定のファイルを使わない**。banto は設定のファイルを読まずに env ファイルと既定の値だけで動き、`change_settings` は断る。設定のファイルがあれば、`settings file ignored because BANTO_BASH_SANDBOX is off` をログに出し、#main にも起動のたびに知らせる。sandbox が off だとチーフの Bash が設定のファイルを直接書けて、主人の承認を通らない変更を見分けられないため。値を効かせるには env ファイルに移すか、sandbox を on にする
- `change_settings` は、承認を得て書いた中身を `banto.env.approved` にも残す。起動のときに設定のファイルがこれと違えば（主人が手で書いたときも含む）、値の違う鍵の名前を `settings file edited outside change_settings` としてログに出し、#main にも知らせる。届いたら今の中身を承認の記録にするので、同じ書き換えは一度だけ知らせる
- 退避の知らせは `banto.env.recovery.json` に残る。banto が #main に直接も投稿し、届いたら消える（届かなければ次の起動でもう一度出す）。env ファイルだけで起動できないとき（必須の鍵が無いなど）は、設定のファイルには触らず、これまでどおり起動を止める
- 担当に読ませる場所（`BANTO_WORKER_BASH_SANDBOX_READ_PATHS`）は、ホームの下で、途中も含めて symlink でない、実在の場所だけが効く（`~/.bun` と主人の作業場所に重なる場所は書けない）。設定のファイルの場所で合わないものは担当が動くたびに外し、`worker read path skipped` をログに出して #main にも知らせる。env ファイルの場所は、今までどおりそのまま読ませる（ディスクの上の確かめは、設定のファイルに移すときに道具が当てる）
- チーフの `change_settings` が書くと、banto は立ち上がり直す（デプロイのときと同じ停止と再開）。立ち上がるとチーフに `<settings-applied>` が届き、チーフが #main で伝える

### 移行

移さなくても、今の env ファイルの値はそのまま効く。設定のファイルは最初は無く、そのあいだ何も変わらない。`BANTO_BASH_SANDBOX=off` のままなら、移さないでおく（移した値は効かなくなる）。

チーフに頼んで変えたい鍵が env ファイルにあるときは、どちらかにする。

- そのままチーフに頼む: カードには env ファイルの値が「いまの値」として出る。`add` / `remove` は、その値をもとに足し引きした並びを設定のファイルに書く。以後は設定のファイルの値が効く。env ファイルの行は効かなくなるので、混乱しないよう、あとで手で消す
- 先に手で移す（主人の手が要る。`BANTO_STATE_DIR` を変えているときは、下のパスもその下の `settings/banto.env` に読み替える）:

```sh
mkdir -p ~/.local/state/banto/settings
# env ファイルから、許可リストの鍵の行だけを設定のファイルへ移す（トークンや ID の行は移さない）
$EDITOR ~/.config/banto/env ~/.local/state/banto/settings/banto.env
systemctl --user restart banto.service
journalctl --user -u banto -n 20     # 起動をやめていないか、上書きした鍵のログ
```

## agent の定義の記録（ADR-0037 段 2）

主人がカードで許した agent の定義の権限の欄は、state の直下の 2 つのファイルに残る（`BANTO_STATE_DIR` を変えたらその下）。どちらもチーフと担当は書けない。

ここには運用の手順だけを書く。なぜこう動くか（効く値の三段の形、印を先に書く理由、読めない記録からの戻り方、保留した run の扱い）は [ADR-0037](../docs/decisions/0037-agents-defined-outside-banto.md) の「段 2 で決めたこと」にある。

| ファイル | 中身 |
|----------|------|
| `agent-definitions-applied.json` | 最後に効いた定義（欄ごとの値と出どころ）、拒んだ中身と知らせた中身の hash |
| `agent-definitions-written.json` | 一度でも記録を書いた印。記録より先に書く |

- 印があるのに記録が無いとき、記録の形が誤っているときは、壊れた扱いにする。記録の無い欄は最低限の値（チーフは話す・答えるだけ、担当は道具もリポジトリも無し）と定義の狭いほうで動き、再開を待つ担当の run は保留する。壊れた記録は `agent-definitions-applied.json.corrupt-<時刻>` に写し（新しいものから 3 つ残す）、カードで許されたら記録し直す。直すまで、24 時間ごとに #main に知らせる（知らせた時刻は `$XDG_RUNTIME_DIR/banto/` に置き、置けないときは立ち上がるたびに知らせる）。記録し直したあとも、まだ許していない欄は最低限の値のまま動く（段 1 の値には戻らない）
- 読めないとき（権限など、ファイルが無い以外の失敗）は、記録を上書きせず、最低限の値で動き、カードも出さない。banto は書かずに読み直し続け（間隔は倍々、上限 5 分）、読めるようになったら自分で立ち上げ直す。印も記録も無くなったときと、30 分以内にまた立ち上げ直しが要るとき（読めたり読めなかったりしている）は、立ち上げ直さずに #main に知らせる
  - 確かめること: `journalctl --user -u banto.service` の `agent definitions record` の行と、2 つのファイルの権限（`ls -l`。banto を動かすユーザーが読めるか）
- 新しい版の記録（ロールバックしたあと）は、読み取り専用で読む。形の読めない欄は最低限の値と定義の狭いほうで動き、写しを `.corrupt-<時刻>` に残す
  - 確かめること: ロールバックの途中か、前の版に戻したままか（新しい版に戻せば、そのまま読める）
- **state を手で初期化して、最初からやり直すときは、印と記録を 2 つとも消す**。記録だけを消すと、印が残って壊れた扱いになり、最低限の値で動く。次の順で行う（`BANTO_STATE_DIR` を変えていたら、パスをその下に読み替える）

1. デプロイが動いていないことを確かめる。次が何も出さなければよい

   ```sh
   systemctl --user list-units --state=active,activating,deactivating --no-legend --plain 'banto-deploy@*'
   ```

2. 保留している担当の run を確かめる（`~/.local/state/banto/worker-runs.json` の `"held": true` の行）。初期化すると、段 1 の値（担当の repos は `*`）で再開される
3. banto を止める

   ```sh
   systemctl --user stop banto.service
   ```

4. 印と記録を消す。壊れた記録の写し（`.corrupt-*`）は消さずに、別の場所へ移す

   ```sh
   rm ~/.local/state/banto/agent-definitions-applied.json ~/.local/state/banto/agent-definitions-written.json
   mkdir -p ~/banto-corrupt-records
   find ~/.local/state/banto -maxdepth 1 -name 'agent-definitions-applied.json.corrupt-*' -exec mv -t ~/banto-corrupt-records/ {} +
   ```

5. banto を始める

   ```sh
   systemctl --user start banto.service
   ```

立ち上がると、本当の初回として、段 1 の値と定義の狭いほうで動き、すべての欄を尋ねるカードが #main に出る。

## 監督役の入れ替え

監督役（`deploy/banto-deploy` と `deploy/systemd/` の unit）は、デプロイのときに番頭の `deploy` の道具が入れ替える（[ADR-0017](../docs/decisions/0017-replace-supervisor-on-owner-approval.md)）。

1. 入っている監督役と unit を、デプロイする sha の中身（`source.git` から取り出したもの）と比べる
2. 違えば、デプロイのカードに「監督役も入れ替えます」と変わるファイルを書く。主人が許したときだけ、変わったファイルを入れ替えて `systemctl --user daemon-reload` し、それから `banto-deploy@<sha>` を始める
3. 入れ替えに失敗したら、デプロイは始めない

入れ替える前のファイルは `<ファイル>.prev` に 1 世代だけ残る。新しい監督役がおかしいときは、手で戻す。

```sh
mv ~/.local/state/banto/supervisor/banto-deploy.prev ~/.local/state/banto/supervisor/banto-deploy
mv ~/.config/systemd/user/banto.service.prev ~/.config/systemd/user/banto.service   # unit も戻すとき
systemctl --user daemon-reload
```

bun（`~/.local/state/banto/tools/bun`）は道具では入れ替えない。`flake.nix` の bun を替えたときは、主人が `deploy/install.sh` を実行する。ログは `journalctl --user -u banto -u 'banto-deploy@*'`。
