// Public entry point shared by the CLI, the MCP server and the browser studio.
export * from './trace-defs.mjs';
export { encodeKev, decodeKev, parseKevHeader, isKev, formatEvent, makeHeader, splitHeader, stringToWords, wordsToString, KevFormatError } from './kev.mjs';
export { analyzeTrace, buildModel, detectPriorityInversions, dispatchLatency, interruptProfile, ipcProfile, loopProfile, cpuUtilization, timelineData, percentile, distribution } from './analyzer.mjs';
export { parseBuildfile, auditBuildfile, bootGraph, scriptCommands, RULES } from './buildfile.mjs';
export { parsePidin, parseSlog2, correlateSnapshot, waitForGraph, findDeadlocks, inversionSuspects, severityTimeline } from './snapshot.mjs';
export { runDoctor, alignClocks, healthScore } from './doctor.mjs';
export const VERSION = '1.0.0';
