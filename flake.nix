{
  description = "OmAgents development environment";

  inputs = {
    nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";
  };

  outputs = { nixpkgs, ... }:
    let
      system = builtins.currentSystem;
      pkgs = nixpkgs.legacyPackages.${system};

      # Keep the release-gate runtime pinned to the exact version used by CI.
      nodejs_24_22_3 = pkgs.stdenv.mkDerivation rec {
        pname = "nodejs";
        version = "24.22.3";

        src = pkgs.fetchurl {
          url = "https://nodejs.org/dist/v${version}/node-v${version}-linux-x64.tar.xz";
          sha256 = "4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb";
        };

        nativeBuildInputs = [ pkgs.autoPatchelfHook ];
        buildInputs = [ pkgs.stdenv.cc.cc.lib ];
        dontConfigure = true;
        dontBuild = true;
        dontStrip = true;

        unpackPhase = ''
          tar -xJf $src
        '';

        installPhase = ''
          mkdir -p $out
          cp -r node-v${version}-linux-*/{bin,lib,share} $out/
        '';

        meta = with pkgs.lib; {
          description = "Node.js ${version} (prebuilt upstream binary)";
          mainProgram = "node";
          platforms = platforms.linux;
        };
      };
    in {
      devShells.${system}.default = pkgs.mkShell {
        packages = [ nodejs_24_22_3 ];
      };
    };
}
