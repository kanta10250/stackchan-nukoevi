#!/bin/sh
set -eu

repo_root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/yonaro-relay-test.XXXXXX")
trap 'rm -rf "$build_dir"' EXIT HUP INT TERM

"${CXX:-c++}" -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -I"$repo_root/firmware/main" \
    "$repo_root/firmware/tests/relay_endpoint/test_relay_endpoint.cpp" \
    -o "$build_dir/relay_endpoint_test"
"$build_dir/relay_endpoint_test"
