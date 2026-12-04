#!/usr/bin/env bash
# Fails if a tracked file looks like it holds a credential. A cheap guard; never commit secrets in the first place.
set -euo pipefail
patterns=(
  'postgres(ql)?://[^ :/"]+:[^ @/"]+@'      # connection string with a password
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '\bhr_[A-Za-z0-9_-]{40,}\b'               # our own API tokens
  '\bsk-ant-[A-Za-z0-9_-]{20,}'
  '\bgh[pousr]_[A-Za-z0-9]{30,}'
  '\bAKIA[0-9A-Z]{16}\b'
)
found=0
for p in "${patterns[@]}"; do
  if git grep -nIE -e "$p" -- . ':!scripts/check-secrets.sh' ':!package-lock.json'; then found=1; fi
done
if [ "$found" -ne 0 ]; then echo "Possible secret committed (above). Remove it and rotate it."; exit 1; fi
echo "No secrets found."
