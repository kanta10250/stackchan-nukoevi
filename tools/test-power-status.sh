#!/bin/sh
set -eu

repo_root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/yonaro-power-test.XXXXXX")
trap 'rm -rf "$build_dir"' EXIT HUP INT TERM

"${CXX:-c++}" -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -I"$repo_root/firmware/main/hal/board" \
    "$repo_root/firmware/tests/power_status/battery_status_test.cpp" \
    -o "$build_dir/battery_status_test"
"$build_dir/battery_status_test"
