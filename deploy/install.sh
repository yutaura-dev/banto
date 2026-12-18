#!/usr/bin/env bash
# 監督役と systemd のユーザー unit を入れる。監督役を変えたときだけ、主人が手元で実行する（ADR-0009）。
# M4 で NixOS module に置き換える。
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
state="${XDG_STATE_HOME:-$HOME/.local/state}/banto"
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

mkdir -p "$state/supervisor" "$state/tools" "$units"
install -m 0755 "$root/deploy/banto-deploy" "$state/supervisor/banto-deploy"
install -m 0644 "$root/deploy/systemd/banto.service" "$root/deploy/systemd/banto-deploy@.service" "$units/"

# bun は devShell にしか無いので、その store path に GC root を張って、常駐から使い続けられるようにする
bun_bin="$(cd "$root" && direnv exec . sh -c 'command -v bun')"
nix-store --add-root "$state/tools/bun" --realise "$(dirname "$(dirname "$(readlink -f "$bun_bin")")")" >/dev/null

systemctl --user daemon-reload
echo "installed. 秘匿値を ${XDG_CONFIG_HOME:-$HOME/.config}/banto/env に書いてから、banto-deploy <sha> で最初のリリースを入れる"
