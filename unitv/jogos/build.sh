#!/usr/bin/env bash
# Builds "Jogos UniTV": Lemuroid as it was released, plus the changes in patches/.
# Usage: build.sh FOLDER, where FOLDER does not exist yet and gets the sources.
# Needs Java 17 and the Android SDK. See README.md for the variables that number
# and sign the APK.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
sources="${1:?which folder should the sources go to?}"

# Lemuroid 1.17.0. The commit, unlike the tag, cannot come to mean something else.
lemuroid=4266d3736b833f2fc75e0be9235a042bec53ae0a

fetch() { # FOLDER REPOSITORY COMMIT
  git init -q "$1"
  git -C "$1" fetch -q --depth 1 --filter=blob:none "https://github.com/Swordfish90/$2" "$3"
  git -C "$1" -c advice.detachedHead=false checkout -q FETCH_HEAD
}

fetch "$sources" Lemuroid "$lemuroid"
git -C "$sources" apply "$here"/patches/*.patch

# The build refers to the repository of the emulator cores, but the cores
# themselves, gigabytes of them, are downloaded by the app when it needs them.
cores="$(git -C "$sources" rev-parse FETCH_HEAD:lemuroid-cores)"
git init -q "$sources/lemuroid-cores"
git -C "$sources/lemuroid-cores" config remote.origin.url https://github.com/Swordfish90/LemuroidCores
git -C "$sources/lemuroid-cores" config remote.origin.promisor true
git -C "$sources/lemuroid-cores" sparse-checkout set --no-cone '/bundled-cores/*' '!*.so'
git -C "$sources/lemuroid-cores" fetch -q --depth 1 --filter=blob:none origin "$cores"
git -C "$sources/lemuroid-cores" -c advice.detachedHead=false checkout -q FETCH_HEAD

cd "$sources"
UNITV_JOGOS_VERSION="$(cat "$here/version")"
export UNITV_JOGOS_VERSION
./gradlew --no-daemon :lemuroid-app:assembleFreeDynamicRelease
