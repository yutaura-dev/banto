#!/usr/bin/env bash
# 監督役と systemd のユーザー unit と bun を入れる。最初に入れるときと bun を替えるときに、主人が手元で実行する（ADR-0009）。
# 以後の監督役の入れ替えは、番頭の deploy の道具が主人のカードの承認を受けて行う（ADR-0017、src/main/supervisor.ts）。
# 入れる先と権限を変えるときは、src/main/supervisor.ts と src/worker/config.ts もそろえる。
# M4 で NixOS module に置き換える。
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
state="${XDG_STATE_HOME:-$HOME/.local/state}/banto"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$state/supervisor" "$state/tools" "$units"
# 入れ替える前のものを .prev に残す。番頭の deploy の道具と同じく、手で戻せるようにするため
install_keeping_prev() {
  local mode="$1" source="$2" target="$3"
  if [[ -f "$target" ]] && ! cmp -s "$source" "$target"; then cp -p "$target" "$target.prev"; fi
  install -m "$mode" "$source" "$target"
}

install_keeping_prev 0755 "$root/deploy/banto-deploy" "$state/supervisor/banto-deploy"
for unit_file in "$root"/deploy/systemd/*; do
  install_keeping_prev 0644 "$unit_file" "$units/$(basename "$unit_file")"
done

# bun は devShell にしか無いので、その store path に GC root を張って、常駐から使い続けられるようにする
bun_bin="$(cd "$root" && direnv exec . sh -c 'command -v bun')"
nix-store --add-root "$state/tools/bun" --realise "$(dirname "$(dirname "$(readlink -f "$bun_bin")")")" >/dev/null

systemctl --user daemon-reload
echo "installed. 秘匿値を ${XDG_CONFIG_HOME:-$HOME/.config}/banto/env に書いてから、banto-deploy <sha> で最初のリリースを入れる"
