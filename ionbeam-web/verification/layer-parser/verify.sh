#!/bin/sh
# Checks the proofs, then compares the model with the TypeScript parser.
# Needs Lean 4.24.0 (`lean` on PATH), Node 22 and `npm install` in ionbeam-web/frontend.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
lean LayerParser.lean -o "$out/LayerParser.olean"
LEAN_PATH="$out" lean Proofs.lean
LEAN_PATH="$out" lean Counterexamples.lean
echo "Lean proofs and counterexamples: OK"
node --test conformance.test.mjs counterexamples.test.mjs
