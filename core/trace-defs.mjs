// QNX Neutrino kernel trace constants.
//
// Sources (verified 2026-12-05):
//   - QNX SDP 8.0 SAT User's Guide, "Simple and combine events, event buffer slots,
//     and the traceevent_t structure" (traceevent_t = header + data[3], 16 bytes;
//     data[0] holds the timestamp LSBs).
//   - QNX SDP 8.0 C Library Reference, "_NTO_TRACE_GET*(), _NTO_TRACE_SET*()"
//     (internal class/event mapping, PROCESS events use (rightmost bit + 1) << 6,
//     KERCALLEXIT adds _TRACE_MAX_KER_CALL_NUM, KERCALLINT adds 2x).
//   - QNX SDP 8.0 Utilities Reference, tracelogger (-w wide mode, -A attributes).
//   - Published QNX source for sys/trace.h, sys/states.h, sys/kercalls.h,
//     services/tracelogger/kevfile.c and lib/traceparser/traceparser.c
//     (github.com/vocho/openqnx), which define the bit layout and file header.

/** Header word masks (sys/trace.h). */
export const STRUCT_SHIFT = 30;
export const STRUCT_S = 0;   // simple event          (_TRACE_STRUCT_S)
export const STRUCT_CB = 1;  // combine begin         (_TRACE_STRUCT_CB)
export const STRUCT_CC = 2;  // combine continuation  (_TRACE_STRUCT_CC)
export const STRUCT_CE = 3;  // combine end           (_TRACE_STRUCT_CE)
export const CPU_SHIFT = 24; // _NTO_TRACE_GETCPU(h) = (h & 0x3f000000) >> 24
export const CPU_MASK = 0x3f;
export const CLASS_SHIFT = 10; // _NTO_TRACE_GETEVENT_C(h) = h & (0x1f << 10)
export const CLASS_MASK = 0x1f;
export const EVENT_MASK = 0x3ff; // _NTO_TRACE_GETEVENT(h) = h & 0x3ff

/** Internal classes (the C-class values, before the << 10 shift). */
export const CLASS = Object.freeze({
  EMPTY: 0,     // _TRACE_EMPTY_C
  CONTROL: 1,   // _TRACE_CONTROL_C
  KER_CALL: 2,  // _TRACE_KER_CALL_C
  INT: 3,       // _TRACE_INT_C
  PR_TH: 4,     // _TRACE_PR_TH_C
  SYSTEM: 5,    // _TRACE_SYSTEM_C
  USER: 6,      // _TRACE_USER_C
  COMM: 7,      // _TRACE_COMM_C
});
export const CLASS_NAMES = Object.freeze(['EMPTY', 'CONTROL', 'KER_CALL', 'INT', 'PR_TH', 'SYSTEM', 'USER', 'COMM']);

/** Control class events. */
export const CONTROL = Object.freeze({ TIME: 1, BUFFER: 2 });

/** Interrupt pseudo-events (_TRACE_INT_ENTRY etc.). */
export const INT = Object.freeze({ ENTRY: 1, EXIT: 2, HANDLER_ENTRY: 3, HANDLER_EXIT: 4 });
export const INT_NAMES = Object.freeze({ 1: 'INT_ENTR', 2: 'INT_EXIT', 3: 'INT_HANDLER_ENTR', 4: 'INT_HANDLER_EXIT' });

/** Thread states, enum _THREAD_STATE in <sys/states.h>. */
export const STATE = Object.freeze({
  DEAD: 0, RUNNING: 1, READY: 2, STOPPED: 3, SEND: 4, RECEIVE: 5, REPLY: 6,
  STACK: 7, WAITTHREAD: 8, WAITPAGE: 9, SIGSUSPEND: 10, SIGWAITINFO: 11,
  NANOSLEEP: 12, MUTEX: 13, CONDVAR: 14, JOIN: 15, INTR: 16, SEM: 17,
  WAITCTX: 18, NET_SEND: 19, NET_REPLY: 20,
});
export const STATE_MAX = 24; // "This cannot be changed."
export const STATE_NAMES = Object.freeze([
  'DEAD', 'RUNNING', 'READY', 'STOPPED', 'SEND', 'RECEIVE', 'REPLY', 'STACK',
  'WAITTHREAD', 'WAITPAGE', 'SIGSUSPEND', 'SIGWAITINFO', 'NANOSLEEP', 'MUTEX',
  'CONDVAR', 'JOIN', 'INTR', 'SEM', 'WAITCTX', 'NET_SEND', 'NET_REPLY',
]);

/** PR_TH class internal event codes. */
export const PR_TH = Object.freeze({
  THREAD_CREATE: STATE_MAX,          // _TRACE_THREAD_CREATE  (24)
  THREAD_DESTROY: STATE_MAX + 1,     // _TRACE_THREAD_DESTROY (25)
  MAX_TH_STATE_NUM: STATE_MAX + 2,   // _TRACE_MAX_TH_STATE_NUM (26), VTHREAD offset
  PROC_CREATE: 1 << 6,               // _TRACE_PR_TH_CREATE_P
  PROC_DESTROY: 2 << 6,              // _TRACE_PR_TH_DESTROY_P
  PROC_CREATE_NAME: 3 << 6,          // _TRACE_PR_TH_CREATE_P_NAME
  PROC_DESTROY_NAME: 4 << 6,         // _TRACE_PR_TH_DESTROY_P_NAME
  THREAD_NAME: 5 << 6,               // _TRACE_PR_TH_NAME_T
});

/** Communication class (event codes equal the external _NTO_TRACE_COMM_* values). */
export const COMM = Object.freeze({
  SMSG: 0, SPULSE: 1, RMSG: 2, RPULSE: 3, SPULSE_EXE: 4, SPULSE_DIS: 5,
  SPULSE_DEA: 6, SPULSE_UN: 7, SPULSE_QUN: 8, SIGNAL: 9, REPLY: 10, ERROR: 11,
});
export const COMM_NAMES = Object.freeze({
  0: 'SND_MESSAGE', 1: 'SND_PULSE', 2: 'REC_MESSAGE', 3: 'REC_PULSE', 4: 'SND_PULSE_EXE',
  5: 'SND_PULSE_DIS', 6: 'SND_PULSE_DEA', 7: 'SND_PULSE_UN', 8: 'SND_PULSE_QUN',
  9: 'SIGNAL', 10: 'REPLY_MESSAGE', 11: 'MSG_ERROR',
});

/** System class events (_NTO_TRACE_SYS_*). */
export const SYSTEM_NAMES = Object.freeze({
  1: 'RESERVED', 2: 'PATHMGR', 3: 'APS_NAME', 4: 'APS_BUDGETS', 5: 'APS_BNKR', 6: 'MMAP',
  7: 'MUNMAP', 8: 'MAPNAME', 9: 'ADDRESS', 10: 'FUNC_ENTER', 11: 'FUNC_EXIT', 12: 'SLOG',
});

/** Kernel calls: internal event = call number (+128 exit, +256 interrupted). */
export const MAX_KER_CALL_NUM = 128; // _TRACE_MAX_KER_CALL_NUM
// Kernel call numbers follow the published <sys/kercalls.h> enum. Analysis in
// NeutrinoLens never depends on these numbers; it uses thread-state and COMM events.
export const KER = Object.freeze({
  TRACE_EVENT: 1, MSG_CURRENT: 10, MSG_SENDV: 11, MSG_SENDVNC: 12, MSG_ERROR: 13,
  MSG_RECEIVEV: 14, MSG_REPLYV: 15, MSG_READV: 16, MSG_WRITEV: 17, MSG_INFO: 19,
  MSG_SEND_PULSE: 20, MSG_DELIVER_EVENT: 21, MSG_RECEIVEPULSEV: 24, SIGNAL_KILL: 26,
  CHANNEL_CREATE: 35, CHANNEL_DESTROY: 36, CONNECT_ATTACH: 39, CONNECT_DETACH: 40,
  THREAD_CREATE: 46, THREAD_DESTROY: 47, THREAD_CTL: 52, INTERRUPT_ATTACH: 55,
  INTERRUPT_DETACH: 57, INTERRUPT_WAIT: 58, INTERRUPT_MASK: 59, INTERRUPT_UNMASK: 60,
  CLOCK_TIME: 65, CLOCK_PERIOD: 67, TIMER_CREATE: 70, TIMER_SETTIME: 72,
  TIMER_TIMEOUT: 75, SYNC_MUTEX_LOCK: 80, SYNC_MUTEX_UNLOCK: 81, SYNC_CONDVAR_WAIT: 82,
  SYNC_CONDVAR_SIGNAL: 83, SYNC_SEM_POST: 84, SYNC_SEM_WAIT: 85, SCHED_GET: 88,
  SCHED_SET: 89, SCHED_YIELD: 90,
});
export const KER_NAMES = Object.freeze(Object.fromEntries(Object.entries(KER).map(([k, v]) => [v, k])));

/** User events: _NTO_TRACE_USERFIRST .. _NTO_TRACE_USERLAST. */
export const USER_FIRST = 0;
export const USER_LAST = 0x3ff;

/**
 * NeutrinoLens probe user-event codes (inserted with
 * TraceEvent(_NTO_TRACE_INSERTSUSEREVENT, code, d0, d1) by qnx-probe/nlens_probe.c).
 * These are application-chosen codes inside the documented user range.
 */
export const NLENS_EV = Object.freeze({
  LOOP_BEGIN: 100, // d0 = loop id, d1 = budget in microseconds
  LOOP_END: 101,   // d0 = loop id, d1 = iteration sequence
  SYNC: 102,       // d0 = sync sequence (matches an slog2 "NLENS_SYNC seq=" line), d1 = 0
  MUTEX_ACQ: 103,  // d0 = mutex id, d1 = protocol (0 none, 1 inherit, 2 protect)
  MUTEX_REL: 104,  // d0 = mutex id
});

/** Header keywords in tracelogger order (_TRACE_HEADER_KEYWORDS in sys/trace.h). */
export const HEADER_PREFIX = 'TRACE_';
export const HEADER_POSTFIX = '::';
export const HEADER_KEYWORDS = Object.freeze([
  'HEADER_BEGIN', 'FILE_NAME', 'DATE', 'VER_MAJOR', 'VER_MINOR', 'LITTLE_ENDIAN',
  'BIG_ENDIAN', 'MIDDLE_ENDIAN', 'ENCODING', 'BOOT_DATE', 'CYCLES_PER_SEC', 'CPU_NUM',
  'SYSNAME', 'NODENAME', 'SYS_RELEASE', 'SYS_VERSION', 'MACHINE', 'SYSPAGE_LEN', 'HEADER_END',
]);

/** Scheduling policy numbers (SCHED_FIFO = 1, SCHED_RR = 2, SCHED_OTHER = 3, SCHED_SPORADIC = 4). */
export const POLICY_LETTER = Object.freeze({ 1: 'f', 2: 'r', 3: 'o', 4: 's' });

/** Thread states that mean "blocked waiting for another thread". */
export const BLOCKING_STATES = new Set(['SEND', 'REPLY', 'MUTEX', 'CONDVAR', 'SEM', 'JOIN']);
