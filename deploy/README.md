# 常駐と自己デプロイ（ADR-0009）

banto の本体は systemd のユーザー unit `banto.service` で、`~/.local/state/banto/current`（リリースへのリンク）から動く。
デプロイは監督役 `banto-deploy <sha>`（`banto-deploy@<sha>.service`）が行う。

1. 検査: origin から sha を取り出し、`bun install --frozen-lockfile`、`bun run typecheck`、`bun test`
2. 入れ替え: `current` を替えて `banto.service` を再起動
3. 確認: 本体が `ready.json` を書き、30 秒落ちずに動くか
4. だめなら前のリリースに戻す。結果は #main に投稿する
5. 結果を `~/.local/state/banto/deploy-result.json` に残す。本体はそれを読んで消し、番頭に `<deploy-report>` として渡す。番頭は主人の声かけを待たずに続きを始める（[ADR-0012](../docs/decisions/0012-main-keeps-going.md)）

進み具合は #main の 1 通を書き換えて伝える。検査と起動確認のあいだは、そのスレッドの 1 通を 5 秒おきに書き換えてログの末尾を見せ、終わったら最終の末尾にする。スレッドに出すログは、トークンらしい文字列と env の秘匿値を伏せる。

## 最初に入れる

```sh
deploy/install.sh                  # 監督役・unit・bun を入れる。監督役を変えたときも実行する
$EDITOR ~/.config/banto/env        # .env と .env.local の値、BANTO_SLACK_BOT_TOKEN / BANTO_SLACK_APP_TOKEN（chmod 600）
systemctl --user start banto-deploy@$(git ls-remote https://github.com/yutaura-dev/banto.git refs/heads/main | cut -f1).service
systemctl --user enable banto.service
```

以後のデプロイは #main で番頭に頼む（主人のボタンで承認する）。ログは `journalctl --user -u banto -u 'banto-deploy@*'`。
