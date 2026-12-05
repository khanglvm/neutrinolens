#!/bin/sh
# nlens-capture.sh - Run on a QNX 8.0 target to capture a complete NeutrinoLens bundle
# Produces: trace.kev, pidin.txt, pidin-mem.txt, slog2.txt
# Requires procnto-smp-instr for tracelogger wide-mode capture.

set -eu
OUT_DIR="${1:-/tmp/nlens-bundle}"
DURATION_S="${2:-3}"
MAX_SIZE="${3:-16M}"

mkdir -p "$OUT_DIR"

echo "Capturing QNX 8.0 diagnostic bundle into $OUT_DIR (${DURATION_S}s, cap ${MAX_SIZE})..."

# Wide-mode trace (-w) records thread priorities; -S bounds /dev/shmem usage safely.
tracelogger -w -s "$DURATION_S" -S "$MAX_SIZE" -f "$OUT_DIR/trace.kev" &
TL_PID=$!

# Optionally trigger the probe if installed to emit NLENS_SYNC markers
if command -v nlens_probe >/dev/null 2>&1; then
    nlens_probe 200 1000 400 &
fi

# Capture mid-run thread wait states and memory layout
sleep 1
pidin -F "%a %b %N %h %p %J %B" > "$OUT_DIR/pidin.txt"
pidin mem > "$OUT_DIR/pidin-mem.txt"

wait "$TL_PID" || true
slog2info -w0 > "$OUT_DIR/slog2.txt" 2>/dev/null || slog2info > "$OUT_DIR/slog2.txt"

echo "Bundle ready: $OUT_DIR"
echo "Copy to your host and run: node cli/neutrinolens.mjs doctor $OUT_DIR"
