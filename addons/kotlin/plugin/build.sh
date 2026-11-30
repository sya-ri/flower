#!/bin/sh
# Build the Kotlin compiler plugin that records FLOWer evidence.
#
# The plugin uses the compiler's IR API, which changes between Kotlin releases. Build it with the
# same Kotlin version as the project being analyzed; mise.toml pins the version used here.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
compiler=$(dirname -- "$(dirname -- "$(command -v kotlinc)")")/lib/kotlin-compiler.jar
out="$here/build"
rm -rf "$out"
mkdir -p "$out/classes"
kotlinc "$here"/src/*.kt -cp "$compiler" -jvm-target 17 -nowarn -d "$out/classes"
jar cf "$out/flower-kotlin-plugin.jar" -C "$out/classes" . -C "$here/resources" .
rm -rf "$out/classes"
echo "$out/flower-kotlin-plugin.jar"
