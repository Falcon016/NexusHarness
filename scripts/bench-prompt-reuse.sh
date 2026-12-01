#!/usr/bin/env bash
# Compare prompt reuse in three versions of NexusHarness on the same task, model and settings:
#   pre-39  before reasoning was sent back (340a3f1)
#   pr-39   reasoning sent back to every local server (ec3fcb2, main after #39)
#   fix     this checkout
#
#   scripts/bench-prompt-reuse.sh --model llamacpp/qwen3.8-27b      your server (see `nexus models` for names)
#   scripts/bench-prompt-reuse.sh --emulate test/fixtures/templates/Qwen3.5-4B.jinja    no model needed
#
# Each version gets a fresh folder and session. Use --slot for a dedicated slot on multi-slot servers. Options go to
# scripts/bench-prompt-reuse.ts. The older versions are checked out in a temporary folder and removed after.
set -euo pipefail
root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
tmp=$(mktemp -d)
cleanup() {
  for v in pre-39 pr-39; do git -C "$root" worktree remove --force "$tmp/$v" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT

git -C "$root" worktree add -q --detach "$tmp/pre-39" 340a3f1
git -C "$root" worktree add -q --detach "$tmp/pr-39" ec3fcb2
for v in pre-39 pr-39; do ln -s "$root/node_modules" "$tmp/$v/node_modules"; done

tsx="$root/node_modules/.bin/tsx"
for v in pre-39 pr-39 fix; do
  dir="$tmp/$v"
  [ "$v" = fix ] && dir="$root"
  echo "=== $v"
  "$tsx" "$root/scripts/bench-prompt-reuse.ts" --harness "$dir" --label "$v" --json "$tmp/$v.json" "$@"
done
echo
echo "=== all three"
"$tsx" "$root/scripts/bench-prompt-reuse.ts" --compare "$@" "$tmp/pre-39.json" "$tmp/pr-39.json" "$tmp/fix.json"
