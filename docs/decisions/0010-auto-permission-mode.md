# ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

ADR-0004 と ADR-0006 では、番頭と手代の `permissionMode` を `default` に固定した。分類器が主人に尋ねずに承認するのを避けるためだった。

動かしてみると、ファイルを読む、`git log` を見るといった読むだけの操作まで、すべて #main のカードになった。主人は承認に追われ、どれが本当に判断の要る操作なのかも見分けにくくなった。`.claude/settings.json` に許可の規則を足す手も試したが、規則に書いた形の操作にしか効かず、作業のたびに足りない規則が出てくる。

主人は普段、Claude Code を auto モードで使っており、その判断の線引きに慣れている。Agent SDK の `auto` は、分類器が決めきれない呼び出しだけを `canUseTool` に回す。

## Decision

- **番頭も手代も `permissionMode: "auto"` を明示する**。分類器が通してよいと判断した操作はそのまま進み、決めきれない操作だけを #main（手代はそのスレッド）のカードで主人に尋ねる。省かずに明示するのは、user の設定の `defaultMode` が変わったときに、banto の承認の仕方まで黙って変わらないようにするため
- **デプロイは、道具（`mcp__banto__deploy`）の中で毎回主人に尋ねる**。sha を確かめたあと、主人がカードで許可したときだけ監督役を起こす。SDK の承認には任せないので、`deploy` は `allowedTools` に入れる（SDK の側でも尋ねると、カードが 2 枚出るため）
- 分類器が操作を断ったときは、主人にカードは出ない。番頭は、何を断られたかを #main で主人に伝える

## Alternatives Considered

- **`default` のまま、`.claude/settings.json` の許可の規則を増やす**: 規則に書いた形の操作にしか効かない。読むだけの操作の形は多く、足りない規則が作業のたびに出てくる
- **デプロイは `setMcpPermissionModeOverride("banto", "default")` で SDK に尋ねさせる**: streaming input のときしか使えず、query を作ったあとに呼ぶので、最初の道具の呼び出しに間に合う保証がない。手代の query は streaming input でもない。道具の中で尋ねるほうが、承認の設定がどう変わっても人の判断が必ず挟まる

## Consequences

### Positive

- 主人に届くカードが、判断の要る操作だけになる
- デプロイの承認は、SDK の承認の設定から独立する

### Negative

- 分類器が通した操作は、主人の目に触れずに実行される。主人が普段の auto モードで受け入れている線引きと同じだが、#worker から頼まれた手代の作業にも同じ線引きが効く
- 分類器が断った操作は、番頭が伝えない限り主人には見えない

### Neutral

- 承認できるのは主人だけ、という charter の決まりは変わらない。カードを押せるのはこれまでどおり主人だけ

## References

- [ADR-0004: 手代の実行を Agent SDK、会話の場を Chat SDK にする](0004-agent-sdk-and-chat-sdk-for-worker.md)
- [ADR-0006: 番頭も Agent SDK で、1 つの長いセッションとして動かす](0006-main-runs-as-long-lived-agent-sdk-session.md)
- [ADR-0009: banto は監督役を通して自分をデプロイし、壊れたら前のリリースに戻す](0009-self-deploy-with-rollback.md)
