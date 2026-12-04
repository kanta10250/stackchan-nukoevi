#!/bin/sh
set -eu

repo_root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/yonaro-control-test.XXXXXX")
trap 'rm -rf "$build_dir"' EXIT HUP INT TERM

"${CXX:-c++}" -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -I"$repo_root/firmware/main/apps/app_nukoevi" \
    "$repo_root/firmware/tests/development_control/lifecycle_test.cpp" \
    -o "$build_dir/development_control_test"
"$build_dir/development_control_test"
