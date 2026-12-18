# banto

自分の流れを全部わかっている相棒が 1 人いて、自分がいない間も仕事を前に進め、手を分けて任せ、大事なところだけ自分に相談してくれる。

## なぜこれが必要か

Claude Code はターミナルや iPhone から十分に動かせる。けれど、こちらが話しかけたときにしか進まず、セッションごとに文脈が切れ、並行して走らせた仕事の取りまとめは自分の頭でやるしかない。

banto は、店の主人に代わって商いを切り盛りし、手代や丁稚を動かし、大事なことだけ主人に伺いを立てる「番頭」を置くためのもの。主人（自分）は番頭とだけ話せばよい。詳しくは [docs/charter.md](docs/charter.md)。

## 今の形

最初の interface は Slack、頭脳と手足は Claude Code。どちらも手段で、本質ではない。

- **#main**: 自分と番頭（流れを全部知っている常駐セッション）が話す場。スレッドで返すと、どの発言への返事かが伝わる
- **#worker**: 番頭が仕事を投げる場。1 スレッド = 1 セッションで、互いに独立して並行に動く。自分が割り込んでもよい

構成の詳細は [docs/architecture.md](docs/architecture.md)、進め方は [docs/plan.md](docs/plan.md)。

## クイックスタート（開発）

```sh
direnv allow          # nix devShell と .env / .env.local を有効化（初回のみ）
$EDITOR .env.local    # 秘匿値と自分の環境の値を記入（キーは .env を参照）
bun install
bun test
(cd slack-apps/banto && slack run)  # 手元で起動（詳しくは docs/slack-app.md）
```

## ドキュメント

- [docs/charter.md](docs/charter.md) — 存在意義・スコープ・撤退条件 🪨
- [docs/plan.md](docs/plan.md) — フェーズ・マイルストーン 🌀
- [docs/architecture.md](docs/architecture.md) — 技術スタック・設計判断 🌊
- [docs/decisions/](docs/decisions/) — Architecture Decision Records（一覧は architecture.md の「主要な設計判断」）
- [docs/slack-app.md](docs/slack-app.md) — Slack app の用意
- [deploy/README.md](deploy/README.md) — 常駐と自己デプロイの手順

## 貢献

個人のための道具として作っている。公開はしているが、他の人の環境で動かすことは想定しておらず、外部からの PR は基本的に受け付けない。

## ライセンス

TBD（次回更新時に決定）
