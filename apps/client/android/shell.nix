# NixOS development shell for android/build.sh. Pass `--arg c-toxcore PATH` to use a local checkout.
{
  c-toxcore ? builtins.fetchGit {
    url = "https://github.com/iphydf/c-toxcore";
    ref = "refs/heads/api-0.3";
    submodules = true;
  },
}:
let
  android = import ((c-toxcore.outPath or c-toxcore) + "/other/android") { };
  inherit (android) pkgs;
in
# SDK and tool versions required by NitroUI.
android.shell {
  platformVersions = [ "36" ];
  buildToolsVersions = [ "35.0.0" "36.0.0" ];
  cmakeVersions = [ "3.22.1" ];
  packages = with pkgs; [
    gradle bun nodejs zip
  ];
}
