#!/bin/bash
# One audit by Ripper, recorded like the other runs. The report lands in <out>/report.json, the log in <out>/err.log.
# ripper.sh <ripper checkout> <repo> <out> <model> <effort> <cap in dollars> <port> [settings.json] [scope...]
# Environment: LLM_URL and LLM_KEY. What settings.json holds goes over the settings below, so it can seat other models.
set -u
RIPPER=$(realpath "$1") REPO=$2 OUT=$(realpath -m "$3") MODEL=$4 EFFORT=$5 CAP=$6 PORT=$7 MORE=${8:-}
shift $(($# < 8 ? $# : 8))
HERE=$(dirname "$(realpath "$0")")
if [[ -e "$OUT/start" ]]; then echo "already there: $OUT"; exit 1; fi
mkdir -p "$OUT"/{tap,config/ripper,state}
cp -a "$REPO" "$OUT/repo"
git -C "$RIPPER" rev-parse HEAD > "$OUT/ripper-commit"
MORE=$MORE MODEL=$MODEL EFFORT=$EFFORT CAP=$CAP PORT=$PORT bun -e '
const { MORE, MODEL, EFFORT, CAP, PORT } = process.env
const settings = {
  model: `router/${MODEL}`, effort: EFFORT, tokens: 200_000_000, spend: Number(CAP), parallel: 12,
  providers: { router: { api: "openai", url: `http://127.0.0.1:${PORT}/v1` } },
  prices: {
    "router/opencode-go/muse-ember-1.1": { input: 0.07, cached: 0.002, output: 0.35 },
    "router/opencode-go/deepseek-v4.1-flash": { input: 0.12, cached: 0.0024, output: 0.48 },
  },
  ...(MORE ? await Bun.file(MORE).json() : {}),
}
console.log(JSON.stringify(settings, null, 2))' > "$OUT/config/ripper/config.json"
# Ripper stops by itself at the cap. The tap allows a little more, so that a stop is Ripper's own and leaves a report.
bun "$HERE/tap.ts" "$OUT/tap" "$PORT" asked - "$(bun -e "console.log($CAP * 1.2)")" > "$OUT/tap.log" 2>&1 & TAP=$!
unset LLM_KEY
sleep 1
date +%s > "$OUT/start"
(cd "$OUT/repo" && XDG_CONFIG_HOME="$OUT/config" XDG_STATE_HOME="$OUT/state" RIPPER_VERBOSE=1 \
  bun "$RIPPER/src/cli.ts" audit "$@" --json > "$OUT/report.json" 2> "$OUT/err.log")
echo $? > "$OUT/exit"
date +%s > "$OUT/end"
sleep 1
kill $TAP
