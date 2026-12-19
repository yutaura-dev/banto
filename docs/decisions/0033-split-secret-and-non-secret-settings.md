# ADR-0033: 秘匿値でない設定を別のファイルに分け、チーフが主人の承認を得て変えられるようにする

- **Status**: Accepted
- **Date**: 2026-12-20
- **Deciders**: 作者

## Context

banto の設定は、すべて unit が読む 1 つの env ファイル（`~/.config/banto/env`）にあった。Slack のトークンのような秘匿値と、`BANTO_WORKER_BASH_SANDBOX_READ_PATHS` や `BANTO_WORKER_BASH_SANDBOX_DOMAINS` のような秘匿値でない設定が混ざっている。チーフは秘匿値を守るためにこの置き場を読めず、書けもしない（ADR-0021、ADR-0028）。そのため、担当の Bash に `~/.aws` を読ませる、`*.amazonaws.com` に届かせる、といった 1 行を足すだけでも、毎回主人の手が要った。

主人は次のように決めた。

- 秘匿値とそうでないものは明確に分ける
- banto 自身の拡張は、banto 自身ができるようにしてほしい
- ただし、その場合は必ず主人の承認が要る

守りたいこと:

1. 秘匿値は、今までどおりチーフにも担当にも読めず、書けない。置き場所も分ける
2. 秘匿値でない設定は別のファイルに置き、チーフは読める
3. チーフも担当も、そのファイルを直接は書けない。直接書けると、主人の承認を通らずに権限を広げられるため
4. 変える道は banto の道具だけで、毎回、主人のカードで差分を見せて承認を得る。承認した中身と書く中身が同じことを保証する。断られた・期限が切れた・再起動した、のときは何も書かない
5. その道具では秘匿値を扱えない
6. 反映のしかたが主人に分かる
7. 移行で、今の env ファイルの設定が黙って効かなくならない

## Decision

### 置き場所

- 秘匿値と、動かすコードや信頼の範囲を決める設定: これまでどおり `~/.config/banto/env`（unit の `EnvironmentFile`）
- 秘匿値でない設定（設定のファイル）: `<state>/settings/banto.env`（既定は `~/.local/state/banto/settings/banto.env`）。banto が起動のときに自分で読む。形は `KEY=value` の行と、空行・`#` の行だけ

秘匿値の置き場（`~/.config/banto`）の下に置かなかった理由: そこは Read の権限ルールでも Bash の sandbox の `denyRead` でも丸ごと隠しているので、その中の 1 ファイルだけを読めるようにすると、隠す側のルールが崩れやすいため。

### 設定のファイルに書ける鍵（許可リスト。`src/settings.ts` の `SETTING_KEYS`）

| 鍵 | 値の形 |
|----|--------|
| `BANTO_WORKER_MAX_CONCURRENCY` | 1 から 10 の整数 |
| `BANTO_WORKER_WORKTREE_IDLE_DAYS` | 365 までの正の数 |
| `BANTO_WORKER_REVIEW` | `on` / `off` |
| `BANTO_MAIN_BASH_SANDBOX_DOMAINS`、`BANTO_WORKER_BASH_SANDBOX_DOMAINS` | 小文字のホスト名か、2 段以上の名前に付けた `*.` のカンマ区切り。ポートと IP アドレスは書けない |
| `BANTO_WORKER_BASH_SANDBOX_READ_PATHS` | 正規化した絶対パスのカンマ区切り。ホームそのものとその上、env ファイルの置き場（XDG と unit の `%h` の両方）、`~/.claude` と `~/.claude.json`、banto の状態ディレクトリと unit の根に重なる場所は書けない |

許可リストの外の鍵は、秘匿値でなくても書けない。トークンと Slack の ID は秘匿値か公開できない値。`BANTO_WORKER_ALLOWED_ORGS` は担当が信頼の確認なしに読む `.claude/` の出どころを決め、`BANTO_DEPLOY_REPO`・`BANTO_NIXOS_REPO`・`BANTO_CLAUDE_EXECUTABLE` は動かすコードの出どころを決め、`BANTO_STATE_DIR`・`BANTO_WORKER_REPOS_ROOT` は守っている置き場所そのものを動かし、`BANTO_BASH_SANDBOX` は sandbox を丸ごと外せる。どれもカード 1 枚で変えるには影響が大きいので、主人が env ファイルで変える。

設定のファイルに許可リストの外の鍵や形の違う値があれば、banto は起動をやめ、行番号と鍵の名前をログに出す（値は出さない）。黙って飛ばすと、主人が書いた設定が効かないまま動き続けるため。

### どちらが勝つか

同じ鍵が env ファイルと設定のファイルの両方にあるときは、**設定のファイルが勝つ**（`applySettings`。`test/settings.test.ts`）。起動のときに、env と違う値で上書きしている鍵をログに出す。

env を勝たせなかった理由: bun はリリースの `.env` の既定値（`BANTO_WORKER_MAX_CONCURRENCY=3` など）を env に入れるので、env を勝たせると、設定のファイルに書いた値がリポジトリの既定値に負けて効かなくなるため。主人が承認した変更が効かない、という形の「黙って効かない」を避ける。

移行で効かなくなるものは無い。設定のファイルは最初は無く、そのあいだは env ファイルの値がそのまま効く。設定のファイルに鍵が書かれるのは、主人がカードで承認したとき（カードには、env ファイルから効いていた値を「いまの値」として見せる）か、主人が手で書いたときだけ。

### 読む道と書く道

- チーフ: 設定のファイルを読める。ファイルの道具の Edit / Write は権限ルールで止める（`<state>/settings/**`。`src/worker/file-access.ts`）。Bash は sandbox の中では書ける場所にこの置き場を入れていないので書けない
- 担当: これまでどおり、state の下は読めも書けもしない
- 道具 `mcp__banto__settings`: 許可リストの鍵ごとに、いま効いている値と出どころを返す。許可リストの外の鍵（秘匿値）は返さない
- 道具 `mcp__banto__change_settings`: 鍵ごとに `set` / `add` / `remove` / `unset` を受ける（`src/main/settings-tool.ts`）

`change_settings` の流れ:

1. 鍵が許可リストにあるか、値の形が合うかを確かめる。合わなければ、カードを出さずに断る。断る理由に値は写さない
2. 書く中身（ファイル全体の文字列）をここで決める。変えたあとの env で banto が立ち上がれるかを、起動と同じ `loadWorkerConfig` で確かめる
3. デプロイの途中（`banto-deploy@*.service` が動いている）なら断る。監督役が起動を見張っているあいだに立ち上げ直すと、確かめと巻き戻しを乱すため
4. 主人に #main のカードで尋ねる。カードにはファイルの差分（`-` と `+` の行）と、鍵ごとの効く値の前後（出どころ付き）と、承認すると立ち上げ直すことを書く。カードに収まらない長さなら、末尾を隠したまま承認させないよう、尋ねずに断る
5. 許されなかった（拒否・期限切れ・再起動による取り消し）ときは、何も書かない
6. 許されたら、カードの元にしたファイルの中身と今の中身を比べ、違えば書かない。同じなら、2 で決めた中身だけを一時ファイルに書いて rename する
7. 立ち上がり直したあとに知らせるための記録（`<state>/settings-applied.json`）を書き、`systemctl --user restart --no-block banto.service` を頼む

承認を待つあいだは、次の `change_settings` を受けない。先に出したカードの差分が古くなるため。

### 反映のしかた

書いたら banto を立ち上げ直す。止めるのは systemd の SIGTERM で、デプロイのときと同じ停止（担当を待ち、承認待ちを取り消す）と、立ち上がったあとの再開（ADR-0018）に乗る。立ち上がると、記録を読んで消し、チーフに `<settings-applied keys="…" />` を渡す。チーフはそれを受けて主人に伝える。立ち上げ直しを頼めなかったときは、書いたことと、次に立ち上がったときに効くことを道具の結果で返す。

## Alternatives Considered

- **unit に 2 つ目の `EnvironmentFile` を足す**: systemd が後のファイルを勝たせるので仕組みは簡単だが、どちらが勝つかがテストで示せず、bun の `.env` との関係も分かりにくい。許可リストの外の鍵を設定のファイルから効かせない、という守りも置けない
- **チーフに設定のファイルを直接書かせ、書いたことを主人に知らせる**: 人格ファイル（ADR-0029）と同じ形。人格は口調だけに効くが、設定は担当の Bash が読める場所と届くホストを広げ、権限そのものを変える。書いたあとに知らせるのでは承認にならない（charter: 人以外が人の代わりに承認しない）
- **SDK の承認（`canUseTool`）に任せる**: チーフは auto で動くので、分類器が主人に尋ねずに通しうる。deploy と同じく、道具の中で毎回尋ねる
- **env を勝たせる**: 「どちらが勝つか」の節に書いたとおり、リポジトリの `.env` の既定値に負けて、承認した変更が効かなくなる

## Consequences

### Positive

- 秘匿値でない設定を、主人の手で env ファイルを開かずに、カード 1 枚で変えられる
- カードに差分と効く値の前後がそのまま出て、承認したものと書いたものが同じになる
- 秘匿値の置き場と守り（Read の拒否、sandbox の `denyRead`）は変わらない

### Negative

- 書くたびに banto が立ち上がり直し、動いている担当といっしょにチーフのセッションも一度止まる
- Bash の sandbox を使っていない（`BANTO_BASH_SANDBOX=off`）ときは、チーフの Bash からの書き込みを OS のレベルでは止められない。役割の文と auto の分類器に頼る。前からある、state の直下の JSON などと同じ制約
- 許可リストの鍵を増やすには、コードの変更（とデプロイ）が要る

### Neutral

- 担当の Bash に読ませる場所の方針は、banto 自身の秘匿値・資格情報・状態だけを守る。`~/.aws` のようなほかの資格情報の置き場は、主人がカードで見て決める
- 権限のルールや役割の文をチーフが変えられるようにする話は、この ADR の範囲の外

## References

- [ADR-0009](0009-self-deploy-with-rollback.md)、[ADR-0010](0010-auto-permission-mode.md)、[ADR-0018](0018-resume-interrupted-workers-after-restart.md)、[ADR-0021](0021-bash-sandbox-per-session.md)、[ADR-0028](0028-main-continues-delegated-worker.md)、[ADR-0029](0029-persona-files-and-new-role-names.md)
- `src/settings.ts`、`src/main/settings-tool.ts`、`src/worker/file-access.ts`
