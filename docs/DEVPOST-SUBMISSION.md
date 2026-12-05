# NeutrinoLens: QNX Global Hackathon Devpost submission

## Form fields

- Project title: `NeutrinoLens`
- Tagline (<= 100 chars): `Browser studio, CLI, and MCP server for QNX 8.0 .kev traces, mkifs buildfiles, and snapshots`
- Live demo URL: `https://khanglvm.github.io/neutrinolens/web/`
- GitHub repository: `https://github.com/khanglvm/neutrinolens`
- Codelab / tutorial link: `https://github.com/khanglvm/neutrinolens/blob/main/docs/CODELAB.md` (published article: `https://dev.to/l_vminhkhang_9dd96560/qnx-80-debugging-codelab-catching-binary-kev-priority-inversions-io-pkt-migrations-and-pidin-2ch6`)
- Demo video local file (upload to YouTube as Unlisted or Public): `/Volumes/Bulk/neutrinolens-demo/neutrinolens-demo-1080p.mp4` (2 min 16 sec, 1920x1080, narrated)
- Gallery screenshots:
  - `docs/screenshots/ecu-overview.png`
  - `docs/screenshots/ecu-timeline.png`
  - `docs/screenshots/pump-deadlock.png`
- Target prize categories:
  - Best of Developer Tooling & Host Tools
  - Best Codelab / Tutorial
  - Best use of QNX-specific Technologies
- Built with: `qnx-neutrino-8.0`, `c`, `javascript`, `nodejs`, `html5-canvas`, `mcp`, `tracelogger`, `mkifs`, `slog2`

## Inspiration

Debugging a missed deadline on a QNX Neutrino 8.0 target usually means juggling four separate files from four tools: a binary `tracelogger` `.kev` capture, an `mkifs` `.build` file, a `pidin` thread dump, and `slog2info` logs. Momentics System Profiler handles `.kev` timelines on a workstation, yet CI pipelines, code reviews, quick cross-platform triage, and AI coding agents have no lightweight way to read `.kev` files, audit QNX 8.0 `mkifs` migrations, and correlate `pidin` deadlocks with `slog2` errors in one pass.

I built NeutrinoLens so embedded teams can drop a QNX 8.0 diagnostic bundle into a static browser page, run the same engine in CI, or attach it to an AI assistant over MCP with zero npm dependencies.

## What it does

NeutrinoLens runs one shared ES module core across four surfaces:

1. Browser Studio (`web/index.html`, hosted on GitHub Pages): loads binary `.kev` traces, `.build` files, `pidin` dumps, and `slog2` logs locally in the browser. It renders a zoomable multi-CPU Gantt canvas with crimson priority-inversion overlays and ISR tick marks, wake-to-run dispatch latency percentiles, `MsgSend`/`MsgReply` round-trip tables, per-CPU utilization bars, a live QNX 8.0 `.build` editor with boot graph, and a `pidin`/`slog2` deadlock correlator.
2. CLI (`cli/neutrinolens.mjs`): offers `trace`, `audit`, `snapshot`, and `doctor` subcommands with plain-text or `--json` output and CI-friendly exit codes (`0` healthy, `1` warnings/errors, `2` critical).
3. MCP Server (`mcp/server.mjs`): exposes five tools (`analyze_kev_trace`, `audit_qnx_buildfile`, `correlate_qnx_snapshot`, `list_sample_scenarios`, `diagnose_qnx_bundle`) over stdio JSON-RPC 2.0 so coding agents can inspect real QNX 8.0 target artifacts directly.
4. On-Target QNX 8.0 Probe (`qnx-probe/`): provides `nlens_probe.c` using `<sys/neutrino.h>`, `<sys/trace.h>`, and `<sys/slog2.h>`, a QNX 8.0 `Makefile`, a one-command target capture script (`nlens-capture.sh`), and a Raspberry Pi 4 QNX 8.0 buildfile (`qnx8-rpi4-nlens.build`) that passes the auditor with zero findings.

Three full QNX 8.0 diagnostic fixtures ship inside `fixtures/` so judges can test immediately without hardware:

- `ecu-braking-inversion` (score `0/100`): 9,369 kernel events over 249.9 ms on a 4-CPU `aarch64le` QNX 8.0 target. Catches a 4.2 ms priority inversion where `brake_ctrl` blocks on a fixed-priority `canbus-mgr` channel (`_NTO_CHF_FIXED_PRIORITY`), plus `PTHREAD_PRIO_NONE` mutex inversions, legacy `io-pkt` buildfile usage, and non-instrumented `procnto-smp`.
- `infusion-pump-isr`: uncovers UART interrupt storms starving `dose_loop` and correlates `pidin` REPLY/MUTEX waits with `slog2` overrun bursts to flag the circular wait-for deadlock between `pump_ctrl` and `alarm_mgr`.
- `robotics-1khz-clean` (score `100/100`): healthy QNX 8.0 baseline running `procnto-smp-instr` and `io-sock`, crossing a 32-bit `ClockCycles()` rollover cleanly with zero findings.

## How I built it

Every parser and analyzer is written from scratch in plain JavaScript ES modules (`core/`) with zero runtime dependencies so the exact same code runs in Node.js and the browser without a bundler.

- Binary `.kev` codec (`core/kev.mjs` and `core/trace-defs.mjs`): parses `tracelogger` ASCII headers, skips `SYSPAGE_LEN` bytes, unpacks 16-byte simple and combine records using `_NTO_TRACE_GET*` bitfields from `<sys/trace.h>`, handles little-endian and big-endian targets, and rebuilds 64-bit timestamps across 32-bit `ClockCycles()` rollovers via `CONTROL TIME` events or wrap detection.
- Trace analyzer (`core/analyzer.mjs`): walks state transitions to measure exact priority-inversion windows, identifies the blocking holder from `REPLY_MESSAGE` or the CPU that readied the waiter, separates wake-to-run from preemption latency, maps interrupt vectors to IST threads, detects ISR storms, and checks `NLENS` loop budgets.
- QNX 8.0 buildfile auditor (`core/buildfile.mjs`): parses `[virtual=...]` headers, `[+script]` boot commands, and file entries against 16 QNX 8.0 rules, including `io-pkt` to `io-sock` migration, `procnto-smp-instr` verification, `waitfor` ordering races, root setuid binaries, `+raw` entries, and duplicate paths.
- Snapshot and doctor correlator (`core/snapshot.mjs` and `core/doctor.mjs`): parses `pidin` thread tables and `slog2info` output, runs cycle detection over thread/process wait-for edges, aligns `slog2` epoch timestamps to `.kev` `ClockCycles()` using `NLENS_SYNC` markers (0.002 ms spread on the ECU fixture), and rolls all four sources into a 0 to 100 report.

The full suite is verified by 36 automated tests (`node --test test/*.test.mjs`, running in ~208 ms).

## Challenges I ran into

Reconstructing accurate 64-bit timestamps across 32-bit `ClockCycles()` rollovers without corrupting combine records took careful verification against both `CONTROL TIME` markers and silent rollovers. On the snapshot side, `pidin` reports only the server PID (not TID) for `SEND` and `REPLY` blocked states, so the cycle detector distinguishes exact thread-level mutex edges from inferred server-thread edges and labels probable cycles explicitly instead of overstating certainty. Finally, correlating `slog2` wall-clock logs with monotonic `ClockCycles()` traces required defining the `NLENS_SYNC` probe marker format in `nlens_probe.c` so host and target share an exact time anchor.

## Accomplishments that I am proud of

NeutrinoLens decodes real QNX 8.0 binary `.kev` files directly in a static HTML page with no server, no WASM blob, and zero npm packages. Pairing the binary trace engine with a 16-rule QNX 8.0 `mkifs` migration auditor, a `pidin`/`slog2` deadlock correlator, an on-target C probe, an MCP server, and a step-by-step hands-on codelab (`docs/CODELAB.md`) turns a multi-tool QNX triage session into one reproducible command.

## What I learned

Building a real `.kev` decoder and QNX 8.0 migration auditor forced deep precision on QNX internals: how `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` disables priority inheritance across `MsgSend`/`MsgReply`, why QNX 8.0 replaced `io-pkt` with `io-sock`, how `procnto-smp-instr` gates kernel instrumentation, and how small boot script omissions (`waitfor /dev/can0`) turn into intermittent field failures.

## What is next for NeutrinoLens

Next steps include adding direct live-target streaming over SSH/qconn into the browser studio via a local bridge, expanding `mkifs` rules for QNX 8.0 security policies (`secpol`), and adding flame-graph breakdowns for resource manager `MsgReceive` handlers.
