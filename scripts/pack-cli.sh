#!/bin/sh
# The `anypath` command as one file npm installs from anywhere: cli/, with the
# library at a commit GitHub has, as `file:..` means nothing outside this repository.
#
#   sh scripts/pack-cli.sh <commit> [folder]    # writes <folder>/anypath.tgz
set -e

commit=$1
to=$(cd "${2:-.}" && pwd)
from=$(cd "$(dirname "$0")/../cli" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir "$work/cli"
cp -R "$from/index.ts" "$from/lib" "$from/README.md" "$from/package.json" "$work/cli"
cp "$from/../LICENSE" "$work/cli"
cd "$work/cli"
npm pkg set "dependencies.anypath=https://codeload.github.com/Drache93/anypath/tar.gz/$commit"
mv "$(npm pack --silent)" "$to/anypath.tgz"
