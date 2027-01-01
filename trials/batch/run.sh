#!/bin/bash
# One opencode run without network that can reach nothing but the tap. Findings land in <out>/box/FINDINGS.md.
# run.sh <repo> <prompt.md> <out> <model> <effort> <cap in dollars> <minutes>
# Environment: LLM_URL, LLM_KEY, and OCLI, a directory with @opencode/cli 2.7.0 in its node_modules.
set -u
REPO=$1 PROMPT=$2 OUT=$(realpath -m "$3") MODEL=$4 EFFORT=$5 CAP=$6 MINUTES=$7
HERE=$(dirname "$(realpath "$0")") BUN=$(dirname "$(realpath "$(command -v bun)")") NAME=${MODEL##*/}
NODE=$(dirname "$(dirname "$(realpath "$(command -v node)")")")
source "$HERE/tap.sh"
if [[ -e "$OUT/start" ]]; then echo "already there: $OUT"; exit 1; fi
# The sandbox can write to the box and to its own /tmp. What is written from outside stays out of its reach.
BOX=$OUT/box
mkdir -p "$OUT"/{tap,in,tmp} "$BOX/home/.config/opencode"
cp "$PROMPT" "$OUT/in/prompt.md"
cp -a "$REPO" "$BOX/repo"
cat > "$BOX/home/.config/opencode/opencode.json" <<J
{"model":"router/$NAME","autoupdate":false,"share":"disabled","experimental":{"todo":true,"subagent_depth":2},
"permissions":[{"action":"websearch","resource":"*","effect":"deny"},{"action":"question","resource":"*","effect":"deny"}],
"providers":{"router":{"package":"@opencode/ai/providers/openai-compatible",
"settings":{"baseURL":"http://127.0.0.1:4010/v1","apiKey":"none"},
"models":{"$NAME":{"name":"$NAME","limit":{"context":1000000,"output":64000}}}}}}
J
start_tap "$OUT/in/s" "$MODEL" "$EFFORT" "$CAP"
date +%s > "$OUT/start"
timeout "${MINUTES}m" bwrap --unshare-all --die-with-parent --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/sbin /sbin \
  --ro-bind /etc /etc --proc /proc --dev /dev --ro-bind "$BUN" /opt/bun --ro-bind "$NODE" /opt/node --ro-bind "$OCLI" /opt/ocli \
  --bind "$BOX" /work --bind "$OUT/tmp" /tmp --ro-bind "$OUT/in" /run-in --bind "$OUT/in" /tap --ro-bind "$HERE/inner.ts" /inner.ts \
  --setenv PATH /opt/bun:/opt/node/bin:/usr/local/bin:/usr/bin:/bin --setenv HOME /work/home --setenv TMPDIR /tmp --setenv TERM dumb \
  --setenv OPENCODE_DISABLE_AUTOUPDATE 1 --setenv OPENCODE_DISABLE_MODELS_FETCH 1 --chdir /work/repo \
  bun /inner.ts > "$OUT/out.jsonl" 2> "$OUT/err.log" &
finish $!
date +%s > "$OUT/end"
