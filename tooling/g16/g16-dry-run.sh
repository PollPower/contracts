#!/usr/bin/env bash
# G16 devnet dry run through the real tools (first run 2026-12-01). On a
# fresh devnet (stack.mjs compose, tunnel open), from the repo root:
#   bash tooling/g16/g16-dry-run.sh <work dir, Windows path, outside the repo>            # A, B, C up to the advance
#   bash tooling/g16/g16-dry-run.sh <work dir> --resume                                   # R, rest of C, D
# The work dir receives the dry run's throwaway keys, records and logs.
#   A  ceremony dry run (preprod-ceremony.mjs --devnet-dry-run)
#   B  G16 params + throwaway keys; council keys file from the dry secrets
#   C  G16 in G16_SETUP order: g16-step / council-approve (prepare, 2 dry ring
#      signatures, 2 submits, execute)
#   R  resume check after the advance lands
#   D  dry settle
set -euo pipefail
REPO=$(cd "$(dirname "$0")/../.." && pwd)
D=${1:?usage: g16-dry-run.sh <work dir> [--resume]}
shift
export MIDNIGHT_NETWORK_ID=undeployed MIDNIGHT_NODE_URL=http://127.0.0.1:19944 MIDNIGHT_INDEXER_URL=http://127.0.0.1:18088/api/v4/graphql MIDNIGHT_PROOF_SERVER_URL=http://127.0.0.1:16300
cd "$REPO"
INPUTS="$D\\inputs.json"; SECRETS="$D\\inputs.secrets.json"; REC="$D\\inputs.record.json"
PARAMS="$D\\g16\\g16-params.json"; KEYS="$D\\g16\\g16-dry-keys.json"; CK="$D\\council-keys.json"
say() { echo "### $(date +%T) $*"; }
step() { say "g16-step $1"; node tooling/g16/g16-step.mjs "$1" --devnet-dry-run --inputs "$INPUTS" --g16 "$PARAMS" "${@:2}"; }
# An array, so a work dir with spaces stays one argument per path.
COMMON=(--devnet-dry-run --record "$REC" --inputs "$INPUTS" --g16 "$PARAMS" --council-keys "$CK")
council() {   # council <action> <label> [prepare args...] -- [execute args...]
  local action=$1 label=$2; shift 2
  local pre=() exe=() seen=0
  for a in "$@"; do if [ "$a" = "--" ]; then seen=1; elif [ $seen = 0 ]; then pre+=("$a"); else exe+=("$a"); fi; done
  local P="$D\\pending-$label.json"
  say "council $action ($label): prepare"
  node tooling/council/council-approve.mjs prepare --action "$action" --out "$P" "${COMMON[@]}" "${pre[@]}"
  for s in 0 1; do
    node tooling/council/dry-ring-sign.mjs --secrets "$SECRETS" --slot $s --pending "$P" --out "$D\\result-$label-$s.json"
    say "council $action ($label): submit slot $s"
    node tooling/council/council-approve.mjs submit --pending "$P" --result "$D\\result-$label-$s.json" --slot $s "${COMMON[@]}"
  done
  say "council $action ($label): execute"
  node tooling/council/council-approve.mjs execute --pending "$P" "${COMMON[@]}" "${exe[@]}"
}

if [ "${1:-}" != "--resume" ]; then
  mkdir -p "$D"
  say "A ceremony dry run"
  node tooling/deploy/preprod-ceremony.mjs --devnet-dry-run --make-inputs "$INPUTS"
  for s in council tariff ebt sd2-node ld; do
    say "ceremony step $s"
    node tooling/deploy/preprod-ceremony.mjs --devnet-dry-run --step $s --inputs "$INPUTS"
  done

  say "B G16 params, throwaway keys, council keys file"
  node tooling/g16/g16-step.mjs --devnet-dry-run --make-dry-params "$D\\g16" --inputs "$INPUTS"
  node tooling/council/dry-ring-sign.mjs --secrets "$SECRETS" --council-keys-out "$CK"
  step status

  say "C G16 up to the advance"
  step bootstrap
  council tr-charter charter
  council tr-schedule schedule -- --dry-keys "$KEYS"
  council tr-lane lane0 --lane 0
  council tr-advance advance
  say "STOP after the advance (simulated end of session)"
  exit 0
fi

say "R resume: re-read the chain"
step status
for a in "tr-charter" "tr-schedule" "tr-lane --lane 0" "tr-advance"; do
  set +e
  out=$(node tooling/council/council-approve.mjs prepare --action $a --out "$D\\resume-$(echo $a | tr -c 'a-z0-9' '_').json" "${COMMON[@]}" 2>&1); rc=$?
  set -e
  echo "$out" | tail -2
  if [ $rc = 0 ] || ! echo "$out" | grep -q REFUSED; then echo "RESUME CHECK FAILED: prepare $a was not refused"; exit 1; fi
  say "resume: prepare $a refused (already done)"
done
for l in charter schedule lane0 advance; do
  node tooling/council/council-action-check.mjs --pending "$D\\pending-$l.json" --record "$REC" --council-keys "$CK" --inputs "$INPUTS" --g16 "$PARAMS" --expect executed
done

say "C G16 after the advance"
step retune --dry-keys "$KEYS"
step ebt-mirror
step k5-swap --dry-keys "$KEYS"
step status

say "D dry settle"
node tooling/g16/g16-dry-settle.mjs --devnet-dry-run --inputs "$INPUTS" --g16 "$PARAMS" --dry-keys "$KEYS"
say "ALL DONE"
