# Sourced by run.sh and ripper.sh, which set OUT and HERE.

# start_tap <socket or port> <model> <effort> <cap>: comes back once this tap listens, and not when an old one does.
# It reads a recording first, which can take a while.
start_tap() {
  bun "$HERE/tap.ts" "$OUT/tap" "$@" > "$OUT/tap.log" 2>&1 & TAP=$!
  trap 'kill "$TAP" 2>/dev/null' EXIT
  unset LLM_KEY
  for _ in $(seq 600); do
    if grep -qx ready "$OUT/tap.log"; then return; fi
    if ! kill -0 "$TAP" 2>/dev/null; then break; fi
    sleep 0.1
  done
  echo "The tap did not start, see $OUT/tap.log" >&2
  exit 1
}

# finish <process>: waits for the run and hands signals on to it, so that a stop ends the run too and it can still report.
finish() {
  RUN=$1
  trap 'kill "$RUN" 2>/dev/null' INT TERM HUP
  local code
  while true; do
    wait "$RUN"
    code=$?
    if ! kill -0 "$RUN" 2>/dev/null; then break; fi
  done
  echo "$code" > "$OUT/exit"
  sleep 1
}
