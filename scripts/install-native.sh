#!/usr/bin/env bash

set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
for program in ags sass install sed realpath mktemp base64 mv; do
  command -v "$program" >/dev/null 2>&1 || {
    printf 'Missing required build command: %s\n' "$program" >&2
    exit 1
  }
done

prefix=$(realpath -m -- "${PREFIX:-$HOME/.local}")
bindir=$(realpath -m -- "${BINDIR:-$prefix/bin}")
libexecdir=$(realpath -m -- "${LIBEXECDIR:-$prefix/libexec}")
datadir=$(realpath -m -- "${DATADIR:-$prefix/share}")
name=ags2-shell
appdatadir="$datadir/$name"
main_bin="$bindir/$name"
wallpaper_bin="$libexecdir/$name-wallpaper"

if [[ "$prefix$bindir$libexecdir$datadir" =~ [[:cntrl:]] ]]; then
  printf 'Install paths containing control characters are not supported.\n' >&2
  exit 1
fi

cd "$root"
bash ./style/compile/build.sh

stage=$(mktemp -d "${TMPDIR:-/tmp}/$name-bundle.XXXXXXXX")
css=
cleanup() {
  if [[ -n $css ]]; then rm -f -- "$css"; fi
  rm -f -- "$stage"/{main,wallpaper}{,.js}
  rmdir -- "$stage"
}
trap cleanup EXIT
ags bundle shell/wallpaper.tsx "$stage/wallpaper" -g 4
js_string() {
  local escaped
  escaped=$(printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
  printf '"%s"' "$escaped"
}
ags bundle shell/main.tsx "$stage/main" -g 4 \
  -d "WALLPAPER_BIN=$(js_string "$wallpaper_bin")" \
  -d "STYLE_DIR=$(js_string "$appdatadir")"

command_pattern='^LD_PRELOAD="([[:alnum:]_./+-]+)" ([[:alnum:]_./+-]+/gjs) -m [$]file [$]@$'
for kind in main wallpaper; do
  launcher=$stage/$kind
  mapfile -t lines < <(sed '5d' "$launcher")
  if [[ ${#lines[@]} != 7 || ${lines[0]} != '#!'*/bash || ${lines[3]} != *' <<EOF | '*" --decode > \$file" || ${lines[4]} != EOF || ! ${lines[6]} =~ $command_pattern ]]; then
    printf 'Unexpected AGS launcher format for %s\n' "$kind" >&2
    exit 1
  fi
  preload=${BASH_REMATCH[1]}
  gjs=${BASH_REMATCH[2]}
  sed -n '5p' "$launcher" | base64 --decode >"$launcher.js"
  if [[ ! -s $launcher.js ]]; then
    printf 'Empty AGS module for %s\n' "$kind" >&2
    exit 1
  fi
  {
    printf '%s\n' "${lines[0]}"
    printf '%s\n' "export GLIBC_TUNABLES=\"glibc.malloc.mmap_threshold=131072:glibc.malloc.trim_threshold=131072\${GLIBC_TUNABLES:+:\$GLIBC_TUNABLES}\""
    printf 'LD_PRELOAD=%q exec %q -m %q "$@"\n' "$preload" "$gjs" "$appdatadir/$kind.js"
  } >"$launcher"
done

install -d "$appdatadir/style/compile"
css=$(mktemp "$appdatadir/style/compile/.main.XXXXXXXX")
install -m644 style/compile/main.css "$css"
install -m644 "$stage/main.js" "$stage/wallpaper.js" "$appdatadir/"
install -Dm755 "$stage/wallpaper" "$wallpaper_bin"
install -Dm755 "$stage/main" "$main_bin"
mv -f -- "$css" "$appdatadir/style/compile/main.css"

printf 'Installed %s to %s\n' "$name" "$main_bin"
