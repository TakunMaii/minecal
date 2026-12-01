#!/usr/bin/env bash
#
# Run npm with caches redirected inside the repository.
#
# The ambient environment may point `npm_config_cache` and `CARGO_HOME` at
# locations outside this project (for example a read-only or sandboxed home
# directory), which makes installs and Rust builds fail for reasons that have
# nothing to do with the code. This wrapper pins both to paths inside the repo so
# every command behaves the same everywhere.
#
# Usage:  ./scripts/npmw.sh install
#         ./scripts/npmw.sh run test

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

export npm_config_cache="$ROOT/.npm-cache"
export CARGO_HOME="${CARGO_HOME_IN_REPO:-$ROOT/.cargo-home}"

mkdir -p "$npm_config_cache"
exec npm "$@"
