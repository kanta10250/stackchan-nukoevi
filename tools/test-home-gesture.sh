#!/bin/sh
set -eu

repo_root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/yonaro-home-test.XXXXXX")
trap 'rm -rf "$build_dir"' EXIT HUP INT TERM

"${CXX:-c++}" -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -I"$repo_root/firmware/main/apps/common/home_indicator" \
    "$repo_root/firmware/tests/home_indicator/bottom_swipe_test.cpp" \
    -o "$build_dir/home_gesture_test"
"$build_dir/home_gesture_test"
