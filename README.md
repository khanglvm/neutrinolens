# NeutrinoLens

**Zero-setup QNX 8.0 host diagnostic suite: binary `.kev` kernel trace profiler, `mkifs` `.build` auditor, `pidin`/`slog2` snapshot correlator, target C probe, and MCP server.**

**[Live Interactive QNX 8.0 Studio (Runs 100% in Browser)](https://khanglvm.github.io/neutrinolens/web/)** · **[Hands-On QNX 8.0 Debugging Codelab](docs/CODELAB.md)** · **[Demo Walkthrough](docs/DEMO.md)**

---

## Why NeutrinoLens Exists

Diagnosing real-time regressions on QNX Neutrino 8.0 usually means jumping across four disconnected places: Momentics System Profiler for `.kev` kernel traces, manual inspection of `mkifs` `.build` files during QNX 7.1-to-8.0 migrations, `pidin` thread dumps, and `slog2info` logs with a separate wall clock.

NeutrinoLens brings all four artifacts into one shared, zero-dependency JavaScript core that runs identically from:

- **Command line (`cli/neutrinolens.mjs`)** for CI gates and terminal debugging (`exit 0` on clean targets, `exit 1` on findings)
- **Live Browser Studio (`web/index.html`)** with a zoomable microsecond Canvas Gantt timeline, live `.build` editor, and drag-and-drop file loading with zero server upload
- **MCP Server (`mcp/server.mjs`)** over stdio JSON-RPC 2.0 so coding agents can inspect real `.kev` traces, `.build` files, and `pidin`/`slog2` dumps directly
- **QNX 8.0 Target Companion (`qnx-probe/`)** using `<sys/neutrino.h>`, `<sys/trace.h>`, and `<sys/slog2.h>` to pair `TraceEvent()` user events with `slog2f()` sync markers

## Architecture

```
QNX 8.0 Target (aarch64le / x86_64)                 Host (macOS / Linux / Browser)
┌────────────────────────────────────┐              ┌─────────────────────────────────────────┐
│ nlens_probe.c (qcc -lslog2)        │              │ core/ (zero-dependency ES modules)      │
│  ├─ TraceEvent(INSERTSUSEREVENT)   │  trace.kev   │  ├─ kev.mjs        (binary .kev codec)  │
│  └─ slog2f("NLENS_SYNC seq=...")   ├─────────────>│  ├─ analyzer.mjs   (PI / ISR / IPC)     │
│ nlens-capture.sh                   │  image.build │  ├─ buildfile.mjs  (16 QNX 8.0 rules)   │
│  ├─ tracelogger -w -S 16M          │  pidin.txt   │  ├─ snapshot.mjs   (deadlock + slog2)   │
│  ├─ pidin -F / pidin mem           │  slog2.txt   │  └─ doctor.mjs     (clock sync + score) │
│  └─ slog2info                      │              └──────┬───────────────┬──────────────┬───┘
└────────────────────────────────────┘                     │               │              │
                                                    cli/neutrinolens   web/index.html  mcp/server
                                                     (CI & terminal)   (Gantt studio)  (AI agents)
```

## Evidence of QNX 8.0 Use

| Area | Files & Implementation Details |
| --- | --- |
| **QNX Neutrino binary `.kev` format** | `core/trace-defs.mjs`, `core/kev.mjs` — parses and encodes the exact `sys/trace.h` `TRACE_HEADER_BEGIN::` ASCII header, `SYSPAGE_LEN`, 16-byte `traceevent_t` simple/combine packets, `_NTO_TRACE_GET*` bitfields, and 32-bit `ClockCycles()` rollover reconstruction via `CONTROL TIME`. |
| **QNX priority inheritance & IPC profiling** | `core/analyzer.mjs` — walks `THSEND`/`THREPLY`/`THMUTEX` blocking spans, resolves IPC servers via `REPLY_MESSAGE`, detects priority inversions caused by `_NTO_CHF_FIXED_PRIORITY` or `PTHREAD_PRIO_NONE`, profiles interrupt-to-IST latency, and flags `NLENS` control-loop deadline overruns. |
| **QNX 8.0 `mkifs` `.build` static auditor** | `core/buildfile.mjs` — 16 QNX 8.0 rules catching `io-pkt` / `devnp-*` / `lsm-*` leftovers that must migrate to `io-sock`, non-instrumented `procnto-smp` paired with `tracelogger`, missing `waitfor /dev/...` boot races, unbounded `tracelogger` into `/dev/shmem` (`SIGDOOM` risk), missing `ldqnx-64.so.2`, architecture path mismatches (`x86_64` vs `aarch64le`), setuid/world-writable permissions, and `+raw` unstripped binaries. |
| **QNX `pidin` + `slog2info` correlation** | `core/snapshot.mjs`, `core/doctor.mjs` — parses `pidin` wait states (`REPLY`, `MUTEX`, `SEND`, `RECEIVE`, `CONDVAR`), detects wait-for deadlock cycles (`NL-S001`), spots priority-inversion suspects (`NL-S002`), and aligns `slog2` wall-clock timestamps to `.kev` trace microseconds via `NLENS_SYNC` markers. |
| **QNX 8.0 target C probe & IFS reference** | `qnx-probe/nlens_probe.c`, `qnx-probe/Makefile` (`qcc -Vgcc_ntoaarch64le -lslog2`), `qnx-probe/nlens-capture.sh`, and `qnx-probe/qnx8-rpi4-nlens.build` (passes all 16 audit rules with zero findings). |

## Quick Start (Zero Dependencies, Node 24+)

```bash
# Run all 36 unit, fixture, CLI, and MCP tests
node --test test/*.test.mjs

# Diagnose all four artifacts in the autonomous braking ECU bundle
node cli/neutrinolens.mjs doctor fixtures/ecu-braking-inversion

# Audit a QNX 8.0 mkifs buildfile
node cli/neutrinolens.mjs audit fixtures/ecu-braking-inversion/image.build
node cli/neutrinolens.mjs audit qnx-probe/qnx8-rpi4-nlens.build

# Inspect the healthy 1 kHz robotics baseline (exits 0, score 100/100)
node cli/neutrinolens.mjs doctor fixtures/robotics-1khz-clean
```

### Live Browser Studio

Open `https://khanglvm.github.io/neutrinolens/web/` (or serve locally with `python3 -m http.server 8080` and open `http://localhost:8080/web/`). Switch between the three bundled QNX 8.0 scenarios or drop your own `.kev`, `.build`, `pidin.txt`, and `slog2.txt` files straight onto the page.

### MCP Server Configuration

Connect NeutrinoLens to any MCP-compatible coding assistant (Claude Code, Codex, Cursor, Antigravity):

```json
{
  "mcpServers": {
    "neutrinolens": {
      "command": "node",
      "args": ["/path/to/neutrinolens/mcp/server.mjs"]
    }
  }
}
```

Exposed read-only tools: `analyze_kev_trace`, `audit_qnx_buildfile`, `correlate_qnx_snapshot`, `diagnose_qnx_bundle`, `list_sample_scenarios`.

## Bundled QNX 8.0 Scenarios

1. **`ecu-braking-inversion`** (`aarch64le`, 4 CPUs): A 4.2 ms priority inversion blocks `brake_loop` (priority 50) behind `canbus-mgr` (priority 21) while `diag_logger` (priority 30) holds CPU, plus `PTHREAD_PRIO_NONE` mutex inversions and legacy `io-pkt` / `procnto-smp` buildfile hazards.
2. **`infusion-pump-isr`** (`aarch64le`, 2 CPUs): A UART interrupt storm starves `dose_loop` past its dispatch budget, accompanied by a two-thread `REPLY`/`MUTEX` wait-for deadlock cycle in `pidin` and correlated `slog2` buffer-overrun alerts.
3. **`robotics-1khz-clean`** (`x86_64`, 4 CPUs): Clean QNX 8.0 reference running `procnto-smp-instr` and `io-sock`, crossing a 32-bit `ClockCycles()` rollover cleanly with 100/100 health score.

## License

MIT — see [LICENSE](LICENSE).
