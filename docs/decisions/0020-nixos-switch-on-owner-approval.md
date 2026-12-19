# ADR-0020: 主人のカードの承認を受けて、番頭が NixOS の switch を始める

- **Status**: Accepted
- **Date**: 2026-12-19
- **Deciders**: 作者

## Context

banto が動くホストは NixOS で、その設定は主人の public な GitHub リポジトリにある。設定の PR を手代が作り、マージされたあと、主人が SSH で入って `nixos-rebuild switch` を実行している。banto のデプロイ（ADR-0009、ADR-0010）と同じく、主人が Slack のカードで承認したときだけ、番頭から switch を始めたい。

ただし switch には root が要る。banto は主人のユーザー unit として動き、sudo を通せない（`NoNewPrivileges` は入れていないが、sudo の本人確認は手元の Touch ID などで、常駐からは通らない）。

## Decision

- **root の system unit `nixos-switch@<sha>.service` を、ホストの側（主人の NixOS 設定）に用意する**。unit は、GitHub の main に入っている sha だけを取り出して `nixos-rebuild switch` する。polkit で、主人のユーザーにはこの unit の start だけを許す。unit そのものは NixOS 設定のリポジトリで作り、banto には書かない
- **番頭の道具 `mcp__banto__nixos_switch({ sha })` を足す**。`deploy`（`src/main/deploy.ts`）と同じ形で、次の順に進む
  1. sha が 40 桁の 16 進数かを確かめる
  2. `git ls-remote <BANTO_NIXOS_REPO> refs/heads/main` の先頭と一致するかを確かめる。違えば、主人に尋ねずに断る
  3. 道具の中で、#main のカードで主人に尋ねる。SDK の承認の側（`allowedTools`）には入れ、カードを 2 枚出さない
  4. 許されたら `systemctl start --no-block nixos-switch@<sha>.service` を実行する
- **`BANTO_NIXOS_REPO` が無ければ道具を出さない**。リポジトリの名前は banto に書かず、`.env.local` で渡す
- **終わりを見張り、`<nixos-switch-report sha="…" outcome="succeeded|failed|timed-out" />` を番頭のセッションに押し込む**
  - 5 秒おきに `systemctl show -p ActiveState -p Result -p InvocationID` を見る。始める前の InvocationID と違う起動が `inactive` か `failed` になったら終わりとする。前の起動と見分けないと、同じ sha の unit が前に失敗していたとき、始めた直後に前の `failed` を今回の結果と取り違えるため
  - 動いているのを見た起動の InvocationID が消えたら、成功として扱う。成功した oneshot の unit は systemd が片付けて記録が消えるが、失敗した unit は `reset-failed` するまで残るため
  - 3 時間たっても終わらなければ `timed-out` を渡して見張りをやめる。`succeeded|failed` の 2 つでは「分からない」を表せず、番頭が待ち続けるため
  - 見張りの途中は state のディレクトリの `nixos-switch-pending.json` に残し、banto が立ち上がり直したら続きを見張る。switch が banto のユーザー unit を入れ替えることもあるため
  - 失敗したら、その起動の journal の末尾（40 行）を、監督役（`deploy/banto-deploy` の `redact`）と同じ伏せ方で秘匿値を伏せ、#main のスレッドに出す。番頭には結果だけを渡す。ログは長く、番頭のセッションに入れると文脈を圧迫するため

## Alternatives Considered

- **sudoers で `nixos-rebuild switch` を NOPASSWD にする**: 主人のユーザーで動く banto（と、その手代）が、flake を書き換えたものや任意の flake を指して switch すれば root を取れる。`--flake` の引数や作業中の checkout を制限しきれない。unit なら、何を switch するか（GitHub の main に入ったコミット）を root の側で決められ、ユーザーに渡すのは「start する」ことだけになる
- **任意の sha（main 以外のブランチや、作業中の checkout）を switch できるようにする**: main に入るのは主人がマージを決めた（か主人の方針で番頭がマージした）ものだけで、そこに限れば、手代が押したブランチをそのまま root で動かす道ができない。古いコミットへの巻き戻しの道にもしないため、banto の側でも先頭だけに限る。unit の側でも main に入っているかを確かめるので、banto が騙されても main に無いものは入らない
- **D-Bus の PropertiesChanged を購読して終わりを知る**: 数秒の遅れは switch には問題にならず、D-Bus の依存を足すほどではない
- **journal の末尾を番頭に渡す**: 番頭が原因を読めるが、ログは長く、外から来た信頼できない文でもある。主人が読む場（#main のスレッド）に出し、番頭には結果だけを渡す

## Consequences

### Positive

- 設定の PR のマージから switch まで、主人はカードのボタン 1 つで済む
- 承認は毎回主人のカードを通るので、承認の設定や分類器がどう変わっても人の判断が挟まる（ADR-0010 と同じ）

### Negative

- ホストの側の unit と polkit の規則に頼る。それが無いホストでは、道具を出しても start が断られる（理由は番頭に返る）
- journal を読むには、主人のユーザーがシステムの journal を読める必要がある。読めなければ、#main には「読めませんでした」と出る
- 成功した unit が片付けられる前に一度も動いているのを見られないと（banto が長く止まっていたなど）、記録が消えたことと始まっていないことを見分けられず、`timed-out` になる

### Neutral

- 伏せ方を `deploy/banto-deploy`（bash）と `src/main/redact.ts`（TS）の 2 か所に持つ。片方を変えたら、もう片方もそろえる

## References

- [ADR-0009: banto は監督役を通して自分をデプロイし、壊れたら前のリリースに戻す](0009-self-deploy-with-rollback.md)
- [ADR-0010: 番頭と手代の承認を auto モードにし、デプロイだけは道具の中で主人に尋ねる](0010-auto-permission-mode.md)
- [ADR-0012: 番頭は止まらずに次へ進み、デプロイが終わったら自分から動き出す](0012-main-keeps-going.md)
