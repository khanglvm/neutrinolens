# QNX 8.0 Debugging Codelab with NeutrinoLens

This hands-on tutorial walks through capturing and diagnosing three classic QNX Neutrino 8.0 failures: an IPC priority inversion, a QNX 7.1-to-8.0 `io-pkt` buildfile migration bug, and a `pidin` wait-for deadlock correlated with `slog2info` logs.

No QNX target hardware is required to complete sections 1 through 4 (everything runs against real binary `.kev` fixtures on macOS or Linux). Section 5 shows how to cross-compile and run the companion probe on a QNX 8.0 Raspberry Pi 4 or QEMU target.

---

## Prerequisites

- Node.js 20+ (no `npm install` needed; zero external packages)
- Optional for Section 5: QNX SDP 8.0 (`source ~/qnx800/qnxsdp-env.sh`)

Verify your checkout:

```bash
node --test test/*.test.mjs
```

All 36 tests should pass in under 300 ms.

---

## Step 1: Catch an IPC Priority Inversion in a Binary `.kev` Trace

QNX Neutrino boosts a server thread's priority to match the calling client during `MsgSend()` unless the server creates its channel with `_NTO_CHF_FIXED_PRIORITY`. Similarly, QNX `pthread_mutex_t` defaults to `PTHREAD_PRIO_INHERIT` unless explicitly downgraded to `PTHREAD_PRIO_NONE`.

Run NeutrinoLens on the braking ECU binary trace:

```bash
node cli/neutrinolens.mjs trace fixtures/ecu-braking-inversion/trace.kev
```

Look closely at the top `NL-T001` finding:

- **High-priority waiter:** `brake_ctrl/2 brake_loop` (priority 50) entered `SEND/REPLY` waiting on `canbus-mgr/1`.
- **Low-priority holder:** `canbus-mgr/1` stayed at priority 21 instead of inheriting 50.
- **Medium-priority preemptor:** `diag_logger/1` (priority 30) preempted `canbus-mgr/1`, stalling `brake_loop` for `4198.84 µs` and blowing the control loop's deadline (`NL-T005`).

**How to fix it in QNX C code:**

```c
/* Before: suppresses QNX IPC priority inheritance */
int chid = ChannelCreate(_NTO_CHF_FIXED_PRIORITY);

/* After: server thread inherits the highest waiting client's priority */
int chid = ChannelCreate(0);
```

For mutexes (`NL-T001` with `blockedState: MUTEX`), restore `PTHREAD_PRIO_INHERIT`:

```c
pthread_mutexattr_t attr;
pthread_mutexattr_init(&attr);
pthread_mutexattr_setprotocol(&attr, PTHREAD_PRIO_INHERIT);
pthread_mutex_init(&state_lock, &attr);
```

---

## Step 2: Audit a QNX 8.0 `mkifs` `.build` File Live

QNX SDP 8.0 replaced the legacy `io-pkt` networking stack (`devnp-*`, `lsm-*`, `npm-*`) with `io-sock` (`devs-*`, `mods-*`). It also requires `procnto-smp-instr` whenever `tracelogger` is present, and bounding `tracelogger -S` prevents `/dev/shmem` exhaustion (`SIGDOOM`).

Run the static auditor on the broken ECU buildfile:

```bash
node cli/neutrinolens.mjs audit fixtures/ecu-braking-inversion/image.build
```

Notice it reports line-exact findings (`NL-B001`, `NL-B002`, `NL-B004`, `NL-B006`, `NL-B007`, `NL-B008`, `NL-B009`, `NL-B010`, `NL-B012`, `NL-B016`).

Now compare against the clean QNX 8.0 reference buildfile:

```bash
node cli/neutrinolens.mjs audit qnx-probe/qnx8-rpi4-nlens.build
```

Result: `0 errors, 0 warnings, 0 notes`.

Try fixing the ECU buildfile interactively in the Browser Studio (`web/index.html` -> **QNX 8.0 Buildfile Auditor** tab): change `procnto-smp` to `procnto-smp-instr` and replace `io-pkt-v6-hc` with `io-sock` and watch the rules clear live.

---

## Step 3: Correlate `pidin` Deadlocks with `slog2info` Logs

When a system stalls without a kernel trace running, `pidin` and `slog2info` are often the only artifacts captured. Run:

```bash
node cli/neutrinolens.mjs snapshot \
  fixtures/infusion-pump-isr/pidin.txt \
  fixtures/infusion-pump-isr/slog2.txt
```

NeutrinoLens parses the `Blocked` column of `pidin`, builds a directed thread wait-for graph, and surfaces the exact cycle (`NL-S001`) alongside the `slog2` error burst that occurred during the UART interrupt storm.

---

## Step 4: Run Full Cross-Artifact Diagnosis (`doctor`) and Clock Alignment

Run `doctor` on a full bundle directory:

```bash
node cli/neutrinolens.mjs doctor fixtures/ecu-braking-inversion
```

`doctor` performs two cross-artifact checks that no single-file tool can catch:

1. **Clock alignment (`NLENS_SYNC`):** Matches `TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, 102, seq, 0)` timestamps in `trace.kev` against `slog2f(..., "NLENS_SYNC seq=<n>")` lines in `slog2.txt` (spread `0.002 ms`).
2. **Kernel/trace mismatch (`NL-D002`):** Flags that `trace.kev` requires `procnto-smp-instr`, while the accompanying `image.build` boots non-instrumented `procnto-smp`.

---

## Step 5: Capture from a Real QNX 8.0 Target

With QNX SDP 8.0 sourced on your build host:

```bash
cd qnx-probe
make ARCH=aarch64le
```

Copy `nlens_probe_aarch64le` and `nlens-capture.sh` to your QNX 8.0 target (e.g. Raspberry Pi 4 or QEMU `x86_64`), then run on the target:

```sh
sh ./nlens-capture.sh /tmp/bundle 3 16M
```

Copy `/tmp/bundle` back to your host and open it in the CLI (`node cli/neutrinolens.mjs doctor /tmp/bundle`) or drag all four files onto `https://khanglvm.github.io/neutrinolens/web/`.
