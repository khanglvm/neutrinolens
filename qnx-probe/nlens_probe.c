/*
 * nlens_probe.c - QNX Neutrino 8.0 target-side instrumentation companion for NeutrinoLens
 *
 * Emits paired TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, ...) and slog2f() sync markers
 * so NeutrinoLens can align wall-clock slog2 logs to ClockCycles()-based .kev traces
 * to sub-millisecond accuracy, and demonstrates real-time control-loop deadline tracking
 * with priority-inheriting mutexes (PTHREAD_PRIO_INHERIT).
 *
 * Build with QNX SDP 8.0:
 *   qcc -Vgcc_ntoaarch64le -O2 -Wall -Wextra -o nlens_probe nlens_probe.c -lslog2
 */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/neutrino.h>
#include <sys/slog2.h>
#include <sys/trace.h>
#include <time.h>
#include <unistd.h>

/* NeutrinoLens user-event codes (matches core/trace-defs.mjs NLENS_EV) */
#define NLENS_EV_LOOP_BEGIN 100u /* d0 = loop_id, d1 = budget_us */
#define NLENS_EV_LOOP_END   101u /* d0 = loop_id, d1 = iteration */
#define NLENS_EV_SYNC       102u /* d0 = sync_seq, d1 = 0 */
#define NLENS_EV_MUTEX_ACQ  103u /* d0 = mutex_id, d1 = protocol (0 none, 1 inherit, 2 protect) */
#define NLENS_EV_MUTEX_REL  104u /* d0 = mutex_id, d1 = 0 */

static slog2_buffer_t g_slog_buf = NULL;
static pthread_mutex_t g_shared_lock;

static int init_slog2(void) {
    slog2_buffer_set_config_t cfg;
    memset(&cfg, 0, sizeof(cfg));
    cfg.buffer_set_name = "nlens_probe";
    cfg.num_buffers = 1;
    cfg.verbosity_level = SLOG2_INFO;
    cfg.buffer_config[0].buffer_name = "telemetry";
    cfg.buffer_config[0].num_pages = 4;
    return slog2_register(&cfg, &g_slog_buf, 0);
}

static void emit_sync_marker(uint32_t seq) {
    /* Pair a kernel trace user event with an slog2 entry at the same instant. */
    TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, NLENS_EV_SYNC, seq, 0u);
    if (g_slog_buf != NULL) {
        slog2f(g_slog_buf, 0, SLOG2_INFO, "NLENS_SYNC seq=%u", seq);
    }
}

static void busy_work_us(uint32_t usec) {
    struct timespec start, now;
    clock_gettime(CLOCK_MONOTONIC, &start);
    const int64_t target_ns = (int64_t)usec * 1000LL;
    for (;;) {
        clock_gettime(CLOCK_MONOTONIC, &now);
        int64_t elapsed = (now.tv_sec - start.tv_sec) * 1000000000LL + (now.tv_nsec - start.tv_nsec);
        if (elapsed >= target_ns) break;
    }
}

int main(int argc, char **argv) {
    uint32_t iterations = 200;
    uint32_t period_us = 1000;
    uint32_t budget_us = 400;
    uint32_t loop_id = 1;

    if (argc > 1) iterations = (uint32_t)strtoul(argv[1], NULL, 10);
    if (argc > 2) period_us = (uint32_t)strtoul(argv[2], NULL, 10);
    if (argc > 3) budget_us = (uint32_t)strtoul(argv[3], NULL, 10);

    pthread_setname_np(pthread_self(), "nlens_ctrl");

    if (init_slog2() != 0) {
        fprintf(stderr, "nlens_probe: slog2_register failed (%s)\n", strerror(errno));
    }

    pthread_mutexattr_t mattr;
    pthread_mutexattr_init(&mattr);
    pthread_mutexattr_setprotocol(&mattr, PTHREAD_PRIO_INHERIT);
    pthread_mutex_init(&g_shared_lock, &mattr);
    pthread_mutexattr_destroy(&mattr);

    struct timespec next_wake;
    clock_gettime(CLOCK_MONOTONIC, &next_wake);

    emit_sync_marker(1u);

    for (uint32_t iter = 1; iter <= iterations; ++iter) {
        if (iter == iterations / 2u) emit_sync_marker(2u);

        TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, NLENS_EV_LOOP_BEGIN, loop_id, budget_us);

        pthread_mutex_lock(&g_shared_lock);
        TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, NLENS_EV_MUTEX_ACQ, 1u, 1u);
        busy_work_us(80u);
        TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, NLENS_EV_MUTEX_REL, 1u, 0u);
        pthread_mutex_unlock(&g_shared_lock);

        TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, NLENS_EV_LOOP_END, loop_id, iter);

        next_wake.tv_nsec += (long)period_us * 1000L;
        while (next_wake.tv_nsec >= 1000000000L) {
            next_wake.tv_sec += 1;
            next_wake.tv_nsec -= 1000000000L;
        }
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next_wake, NULL);
    }

    emit_sync_marker(3u);

    pthread_mutex_destroy(&g_shared_lock);
    return 0;
}
