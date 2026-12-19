# ADR-0035: 担当は PR を出す前に自己レビューを回さず、チーフも依頼文で頼まない

- **Status**: Accepted
- **Date**: 2026-12-20
- **Deciders**: 作者

## Context

ADR-0026 から、チーフが頼んだ担当の PR は、banto が webapp-review にかけ、直すべき指摘を担当に直させてからチーフに渡している。review が付かない PR と、レビューを終えられなかった PR（outcome="failed"）は、チーフが webapp-review にかける（ADR-0025）。

それなのにチーフは、担当への依頼文に「security と SRE の専門レビュワーの Agent を同期で動かして自己レビューし、Medium 以上が無くなるまで直す」と書き足していた。担当は、webapp-review と同じ観点のレビューを手元でもう一度回すことになり、仕事が大きく遅くなっていた。

主人の方針は「webapp-review を行っているなら自己レビューはいらない」「同じ間違いが発生しないように改善する」。

守りたいこと:

- **不変条件 1**: チーフは、delegate と continue の依頼文に、担当の自己レビュー（専門レビュワーの Agent や webapp-review を回させること）を書かない
- **不変条件 2**: 担当は、PR を作る前にも、レビューの指摘を直す run でも、専門レビュワーの Agent や webapp-review を自分で回さない。テストと typecheck を通したら PR を出す（直しなら push する）

## Decision

チーフと担当の両方の役割の文に、自己レビューをしないことと、その理由（同じ観点が二重になり遅くなる）を書く。

- チーフの役割の文（`src/main/instructions.ts`）: delegate と continue の依頼文に自己レビューを書かない。依頼はテストと typecheck を通して PR を出すところまで。レビューの指摘を直させる continue でも同じで、直ったかどうかは banto のレビューか、チーフがかける webapp-review で確かめる
- 担当の役割の文（`src/worker/instructions.ts`）: PR を出す前に専門レビュワーの Agent や webapp-review を回さない。チーフの依頼文に自己レビューが書いてあっても回さず、そのことを最後の報告に一言添える。レビューの指摘を直す run でも同じ。主人が `<owner-message>` で頼んだときだけは、そのとおりにする

両方に書くのは、片方だけだと漏れるため。チーフの文だけなら、古いセッションの文脈や言い回しの揺れで依頼文に混ざったときに担当が回してしまう。担当の文だけなら、チーフは無駄な依頼を書き続け、担当がそのたびに断ることになる。

変えないもの:

- banto の自動レビューの仕組み（`src/worker/review.ts`、`src/worker/review-agent.ts`）
- チーフが自分で webapp-review をかける場面（outcome="failed" のときと、review が付かない PR のとき）
- 担当が自分の差分を読み返して確かめること。止めるのは、専門レビュワーを並べて回すことだけ

### 選ばなかった案

- **依頼文から自己レビューの言い回しを機械的に取り除く**: 言い回しが揺れるので取りこぼす。主人の依頼を写した文まで削るおそれもある。役割の文で判断を伝えるほうが確か
- **担当のセッションで専門レビュワーの Agent を使えなくする**: 主人が担当のスレッドで頼んだときに使えなくなる。読み返しのための軽い Agent の使い方まで止めかねない

## Consequences

### Positive

- 担当の仕事が、レビューを二重に回す分だけ早く終わる
- PR のレビューの担い手が、banto の自動レビューとチーフの webapp-review に揃う

### Negative

- 役割の文に頼るので、モデルが従わないときは自己レビューが回りうる。テストで確かめられるのは文が入っていることまで
- 主人が直接始めたスレッドの PR は、チーフが webapp-review をかけるまでレビューされない（これまでも同じ）

### Neutral

- チーフと担当の役割の文が少し長くなる

## References

- [ADR-0025: 手代の PR は、主人に見せる前とマージする前に必ず webapp-review を通す](0025-webapp-review-before-showing-pr.md)
- [ADR-0026: 番頭が頼んだ手代の PR は、banto が webapp-review にかけ、直させてから番頭に渡す](0026-review-worker-pr-in-harness.md)
- [ADR-0028: 番頭が、自分の頼んだ手代のスレッドを continue で続けさせる](0028-main-continues-delegated-worker.md)
