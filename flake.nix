{
  description = "banto: 流れを全部わかっている相棒";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs =
    { nixpkgs, flake-utils, ... }:
    flake-utils.lib.eachDefaultSystem (
      system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
      in
      {
        devShells.default = pkgs.mkShell {
          # グローバルインストール（brew / npm i -g）に頼らない理由:
          # 版が flake.lock で固定され、手元と worktree で同じものが入る。
          packages = [
            pkgs.bun
          ];
        };
      }
    );
}
