# Documentation

このディレクトリには banto の設計文書を、**更新頻度（Stability）に応じて分離して** 配置している。

## 読む順序

1. **[charter.md](charter.md) 🪨** — まずこれを読む。存在意義・スコープ・撤退条件
2. **[plan.md](plan.md) 🌀** — 次にこれ。現在のフェーズと今後のマイルストーン
3. **[architecture.md](architecture.md) 🌊** — 実装に踏み込む人はこれ。技術スタックと設計判断
4. **[decisions/](decisions/)** — 過去の重要決定の経緯を追いたいときはここ（一覧は architecture.md の「主要な設計判断」）

手順書として [slack-app.md](slack-app.md)（Slack app の用意）と [../deploy/README.md](../deploy/README.md)（常駐と自己デプロイ）がある。

実験の記録として [main-answer-mark-experiment.md](main-answer-mark-experiment.md)（番頭の答えの印が auto モードの分類器に効くか）がある。

## Stability の見方

| Stability | 意味 | 変更時の重み |
|-----------|------|--------------|
| 🪨 stable | プロジェクトのアイデンティティ。原則として変えない | 重い（ADR 必須） |
| 🌀 evolving | 計画・ロードマップ。フェーズ進行で更新される | 中（明示的な更新タイミング） |
| 🌊 living | 実装・運用の現状。日々書き換えられる | 軽い（自由に更新） |

## 文書の更新ルール

- **🪨 stable** な文書を変更する場合は、必ず `decisions/` に ADR を切る
- **🌀 evolving** な文書はフェーズ完了時または計画見直し時に更新する
- **🌊 living** な文書は実装に追従して自由に更新する
- すべての文書冒頭に **最終更新日** と **直近の変更 ADR** を記載する
