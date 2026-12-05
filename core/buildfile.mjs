// QNX SDP 8.0 mkifs buildfile parser, static auditor and boot-order graph.
//
// Grammar follows the QNX 8.0 mkifs reference: "[attributes] file_specification",
// boolean attributes (+x / -x), value attributes (x=value), inline files
// "target = {" ... "}", comments introduced by "#" after whitespace, and the
// [virtual=cpu,bootfile] boot block that holds startup-* and procnto-smp-instr.
// The [+script] inline file is the startup script with waitfor, display_msg,
// reopen and procmgr_symlink built-ins.
//
// QNX 8.0 facts the rules rely on (QNX SDP 8.0 documentation):
//   - procnto-smp-instr is the only kernel shipped ("We ship only instrumented versions").
//   - io-pkt was replaced by io-sock; devnp-* drivers become devs-* drivers.
//   - io-sock needs /etc/protocols; running without it generates errors.
//   - On AArch64, io-sock FDT support needs startup "-u reg" or "-u arg".
//   - procnto -n (lazy stacks) is ignored; superlocking -m options must not be used.
//   - +raw keeps debug information; shared objects can't be shared with +raw.

const DRIVER_RE = /^(devc-|devb-|devf-|devs-|devu-|dev-|io-|i2c-|spi-|pci-server|devnp-)/;
const SLOG_EMITTERS_RE = /^(devc-|devb-|devf-|devs-|dev-|io-sock|io-pkt|io-usb|i2c-|spi-|pci-server|tracelogger|canbus|can-)/;
const ARCHES = ['aarch64le', 'x86_64', 'armle-v7', 'x86', 'ppcbe', 'mipsle', 'shle'];
const ARCH_ALIASES = { aarch64le: ['aarch64le', 'aarch64'], x86_64: ['x86_64'], 'armle-v7': ['armle-v7'], x86: ['/x86/'] };

/** Known resource managers and the paths they register. */
function providedPaths(cmd, args) {
  const out = [];
  const opt = (flag) => {
    const i = args.findIndex((a) => a === flag || a.startsWith(flag));
    if (i < 0) return undefined;
    const a = args[i];
    return a.length > flag.length ? a.slice(flag.length) : args[i + 1];
  };
  if (cmd === 'slogger2') out.push('/dev/slog2');
  else if (cmd === 'pipe') out.push('/dev/pipe');
  else if (cmd === 'mqueue') out.push('/dev/mqueue');
  else if (cmd === 'random') out.push('/dev/random', '/dev/urandom');
  else if (cmd === 'pci-server') out.push('/dev/pci');
  else if (cmd.startsWith('devc-ser')) out.push(`/dev/ser${opt('-u') ?? '1'}`);
  else if (cmd.startsWith('devc-pty')) out.push('/dev/ttyp0');
  else if (cmd.startsWith('devb-')) {
    const m = args.join(' ').match(/disk\s+name=(\w+)/) ?? args.join(' ').match(/(?:^|\s)name=(\w+)\s*$/);
    out.push(`/dev/${m ? m[1] : 'hd'}0`);
  } else if (cmd.startsWith('spi-')) out.push('/dev/io-spi');
  else if (cmd.startsWith('i2c-')) out.push(`/dev/i2c${(opt('--u') ?? opt('-u') ?? '0').replace(/\D/g, '') || '0'}`);
  else if (cmd === 'io-sock' || cmd.startsWith('io-pkt')) out.push('/dev/socket');
  else if (cmd === 'io-usb-otg') out.push('/dev/usb/io-usb-otg');
  else if (cmd === 'devf-ram') {
    const m = args.join(' ').match(/-i\s*(\d+),(\d+)/);
    out.push(`/dev/fs${m ? m[1] : '0'}p${m ? m[2] : '0'}`);
  }
  // Resource managers that name their own mount point on the command line.
  if (/^(dev-|devs?-|io-|.*mgr$|.*-server$|.*resmgr.*)/.test(cmd) || out.length === 0) {
    const takesPath = /^(dev-|.*mgr$|.*resmgr.*|.*-server$)/.test(cmd);
    if (takesPath) for (const a of args) if (/^\/dev\//.test(a) && !out.includes(a)) out.push(a);
  }
  return out;
}

function tokenize(line) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { q = !q; continue; }
    if (!q && /\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

function stripComment(line) {
  // "#" starts a comment at line start or after whitespace (QNX: a space is required before it).
  const m = line.match(/(^|\s)#/);
  return m ? line.slice(0, m.index + m[1].length) : line;
}

function parseAttrBlock(text) {
  const attrs = {};
  for (const tok of tokenize(text)) {
    const cond = tok.startsWith('?');
    const t = cond ? tok.slice(1) : tok;
    if (t.startsWith('+') || t.startsWith('-')) attrs[t.slice(1)] = t[0] === '+';
    else if (t.includes('=')) { const i = t.indexOf('='); attrs[t.slice(0, i)] = t.slice(i + 1); }
    else if (t) attrs[t] = true;
  }
  return attrs;
}

/** Read leading [..] blocks from a line. */
function takeAttrs(line) {
  const blocks = [];
  let rest = line.trimStart();
  while (rest.startsWith('[')) {
    let depth = 0;
    let end = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '\\') { i++; continue; }
      if (rest[i] === '[') depth++;
      if (rest[i] === ']') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) break;
    blocks.push(rest.slice(1, end));
    rest = rest.slice(end + 1).trimStart();
  }
  return { blocks, rest };
}

/**
 * Parse a mkifs buildfile.
 * @param {string} text
 */
export function parseBuildfile(text) {
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  const entries = [];
  const errors = [];
  const sticky = {};
  let i = 0;
  while (i < raw.length) {
    const lineNo = i + 1;
    let line = raw[i];
    // backslash-newline continuation outside inline files
    while (/\\$/.test(line) && i + 1 < raw.length) { line = line.slice(0, -1) + raw[++i]; }
    i++;
    const code = stripComment(line).trim();
    if (!code) continue;
    const { blocks, rest } = takeAttrs(code);
    const attrs = Object.assign({}, ...blocks.map(parseAttrBlock));
    if (!rest) { Object.assign(sticky, attrs); continue; }
    const effective = { ...sticky, ...attrs };
    // inline file?
    const inl = rest.match(/^("?)([^=]*?)\1\s*=\s*\{\s*$/);
    if (inl) {
      const body = [];
      let closed = false;
      while (i < raw.length) {
        const l = raw[i];
        i++;
        if (/^\s*\}\s*$/.test(l)) { closed = true; break; }
        body.push({ text: l.replace(/\\(.)/g, '$1'), line: i });
      }
      if (!closed) errors.push({ line: lineNo, message: `inline file ${inl[2] || '(unnamed)'} is missing its closing brace` });
      entries.push({ kind: 'inline', target: inl[2].trim(), host: null, attrs: effective, line: lineNo, endLine: i, body });
      continue;
    }
    const eq = rest.match(/^("?)(.+?)\1\s*=\s*(.+)$/);
    if (eq) {
      entries.push({ kind: effective.type === 'link' ? 'link' : effective.type === 'dir' ? 'dir' : 'file', target: eq[2].trim(), host: eq[3].trim(), attrs: effective, line: lineNo });
      continue;
    }
    for (const tok of tokenize(rest)) {
      entries.push({ kind: effective.type === 'link' ? 'link' : effective.type === 'dir' ? 'dir' : 'file', target: tok, host: tok, attrs: effective, line: lineNo });
    }
  }

  const bootEntry = entries.find((e) => e.kind === 'inline' && e.attrs.virtual);
  let virtual = null;
  if (bootEntry) {
    const [spec, ...filters] = String(bootEntry.attrs.virtual).split(/\s+/);
    const parts = spec.split(',');
    virtual = parts.length > 1 ? { cpu: parts[0], bootfile: parts[1], filters } : { cpu: null, bootfile: parts[0], filters };
  }
  const bootCommands = bootEntry ? scriptCommands(bootEntry.body) : [];
  const startup = bootCommands.find((c) => c.cmd.startsWith('startup-')) ?? null;
  const kernel = bootCommands.find((c) => c.cmd.startsWith('procnto')) ?? null;
  const scriptEntry = entries.find((e) => e.kind === 'inline' && e.attrs.script);
  const script = scriptEntry ? scriptCommands(scriptEntry.body) : [];
  return { lines: raw, entries, errors, virtual, bootEntry, startup, kernel, scriptEntry, script };
}

/** Commands of a script inline file (or the boot block). */
export function scriptCommands(body) {
  const cmds = [];
  for (const { text, line } of body) {
    const code = stripComment(text).trim();
    if (!code) continue;
    const { blocks, rest } = takeAttrs(code);
    const mods = Object.assign({}, ...blocks.map(parseAttrBlock));
    let toks = tokenize(rest);
    const env = {};
    while (toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) {
      const t = toks.shift();
      env[t.slice(0, t.indexOf('='))] = t.slice(t.indexOf('=') + 1);
    }
    if (!toks.length) { cmds.push({ line, cmd: '', args: [], env, mods, envOnly: true, text: code }); continue; }
    let background = false;
    if (toks[toks.length - 1] === '&') { background = true; toks = toks.slice(0, -1); }
    else if (toks[toks.length - 1]?.endsWith('&')) { background = true; toks[toks.length - 1] = toks[toks.length - 1].slice(0, -1); }
    const full = toks[0];
    const cmd = full.split('/').pop();
    cmds.push({ line, cmd, path: full, args: toks.slice(1), env, mods, background, text: code });
  }
  return cmds;
}

function stageOf(cmd) {
  if (!cmd) return 'env';
  if (cmd.startsWith('startup-')) return 'startup';
  if (cmd.startsWith('procnto')) return 'kernel';
  if (['display_msg', 'waitfor', 'reopen', 'procmgr_symlink'].includes(cmd)) return 'builtin';
  if (['slogger2', 'pipe', 'dumper', 'mqueue', 'random', 'devc-null', 'wdtkick', 'rtc'].includes(cmd)) return 'core';
  if (cmd === 'pci-server' || cmd.startsWith('i2c-') || cmd.startsWith('spi-') || cmd.startsWith('io-usb')) return 'bus';
  if (/^(devc-|devb-|devf-|dev-|devs-)/.test(cmd)) return 'driver';
  if (/^(io-sock|io-pkt|dhcpcd|sshd|if_up|ifconfig|inetd|qconn)/.test(cmd)) return 'network';
  if (cmd === 'tracelogger') return 'trace';
  if (['ksh', 'sh', 'esh', 'login'].includes(cmd)) return 'shell';
  return 'app';
}

/** Boot dependency graph from the startup script. */
export function bootGraph(model) {
  const nodes = [];
  const edges = [];
  const providers = new Map();
  const waits = [];
  for (const c of model.script) {
    if (c.envOnly) continue;
    if (c.cmd === 'waitfor' || c.cmd === 'reopen') { if (c.args[0]) waits.push({ path: c.args[0], line: c.line, timeout: c.args[1], via: c.cmd }); }
    const devRefs = c.args.filter((a) => a.startsWith('/dev/'));
    const provides = c.cmd === 'waitfor' || c.cmd === 'reopen' || c.cmd === 'display_msg' ? [] : providedPaths(c.cmd, c.args);
    // reopen suspends the script until stat() on the device succeeds, so it guards itself.
    const requires = c.cmd === 'waitfor' || c.cmd === 'reopen' ? [] : devRefs.filter((p) => !provides.includes(p));
    const node = { id: `n${nodes.length}`, line: c.line, cmd: c.cmd, text: c.text, stage: stageOf(c.cmd), provides, requires, background: !!c.background };
    nodes.push(node);
    for (const p of provides) if (!providers.has(p)) providers.set(p, node);
    for (const p of requires) {
      const prov = providers.get(p) ?? [...providers.entries()].find(([k]) => p.startsWith(`${k}/`))?.[1];
      if (!prov || prov === node) continue;
      const guard = waits.find((w) => w.line > prov.line && w.line < c.line && (w.path === p || p.startsWith(`${w.path}/`) || w.path === prov.provides.find((x) => p.startsWith(x))));
      edges.push({ from: prov.id, to: node.id, path: p, guarded: !!guard, waitLine: guard?.line ?? null });
    }
  }
  return { nodes: nodes.filter((n) => n.stage !== 'builtin' || n.cmd === 'waitfor' || n.cmd === 'reopen'), edges, waits };
}

function finding(rule, severity, line, message, fix) {
  return { rule, severity, line, message, fix };
}

const isSetuid = (perms) => {
  if (!perms) return false;
  const p = String(perms);
  if (/[ug]\+s|\+s/.test(p)) return true;
  if (/^0?[2-7]\d{3}$/.test(p)) return (parseInt(p, 8) & 0o6000) !== 0;
  return false;
};
const worldWritable = (perms) => {
  const p = String(perms ?? '');
  if (/^0?[0-7]{3,4}$/.test(p)) return (parseInt(p, 8) & 0o002) !== 0;
  return /o\+w|a\+w/.test(p);
};

/** Rule catalogue. Every rule is static and line-addressed. */
export const RULES = [
  {
    id: 'NL-B001', severity: 'error', title: 'io-pkt networking stack in a QNX 8.0 image',
    check(m) {
      const out = [];
      for (const c of m.script) if (/^io-pkt/.test(c.cmd)) out.push(finding(this.id, this.severity, c.line, `${c.cmd} is started, but QNX SDP 8.0 replaced io-pkt with io-sock (the High-Performance Networking Stack).`, `Start io-sock with devs-* drivers, e.g. "io-sock -m phy -m fdt -d genet", and add io-sock, libsocket.so and /etc/protocols to the image.`));
      for (const e of m.entries) if (/(^|\/)io-pkt[^/]*$/.test(e.target)) out.push(finding(this.id, this.severity, e.line, `${e.target} is an io-pkt binary; it is not part of QNX SDP 8.0.`, 'Replace it with /sbin/io-sock.'));
      return out;
    },
  },
  {
    id: 'NL-B002', severity: 'error', title: 'io-pkt era driver or module (devnp-*, lsm-*, npm-*)',
    check(m) {
      const out = [];
      const re = /(^|\/)(devnp-[^/]*\.so|lsm-[^/]*\.so|npm-[^/]*\.so)$/;
      for (const e of m.entries) if (re.test(e.target)) out.push(finding(this.id, this.severity, e.line, `${e.target.split('/').pop()} belongs to the io-pkt (or older io-net) stack and has no QNX 8.0 build.`, 'Use the io-sock equivalent: devs-*.so drivers and mods-*.so modules (for example devnp-genet.so becomes devs-genet.so).'));
      for (const c of m.script) for (const a of c.args) if (/devnp-|lsm-|npm-/.test(a)) out.push(finding(this.id, this.severity, c.line, `"${a}" loads an io-pkt era module.`, 'Pass io-sock driver names with -d (e.g. -d genet) instead.'));
      return out;
    },
  },
  {
    id: 'NL-B003', severity: 'error', title: 'Kernel other than procnto-smp-instr',
    check(m) {
      if (!m.kernel) return [finding(this.id, 'error', m.bootEntry?.line ?? 1, 'No procnto kernel found in the [virtual=...] boot block.', 'Add procnto-smp-instr as the last line of the boot block.')];
      if (m.kernel.cmd === 'procnto-smp-instr') return [];
      return [finding(this.id, this.severity, m.kernel.line, `The boot block starts ${m.kernel.cmd}. QNX SDP 8.0 ships only procnto-smp-instr, so this image won't build against an 8.0 target tree (it was likely copied from a 7.x BSP).`, 'Replace it with procnto-smp-instr; it runs on single- and multicore systems and is instrumented for the System Analysis Toolkit.')];
    },
  },
  {
    id: 'NL-B004', severity: 'error', title: 'Kernel tracing requested on a non-instrumented kernel',
    check(m) {
      const tl = m.script.find((c) => c.cmd === 'tracelogger') ?? null;
      const inImage = m.entries.find((e) => /(^|\/)tracelogger$/.test(e.target));
      if (!tl && !inImage) return [];
      if (m.kernel && m.kernel.cmd.endsWith('-instr')) return [];
      return [finding(this.id, this.severity, (tl ?? inImage).line, 'tracelogger is in the image, but the kernel is not procnto-smp-instr. tracelogger needs the instrumented kernel to receive events, so the .kev capture will fail.', 'Use procnto-smp-instr (the only QNX 8.0 kernel).')];
    },
  },
  {
    id: 'NL-B005', severity: 'error', title: 'Boot race: device used before its resource manager registers',
    check(m) {
      const g = bootGraph(m);
      const byId = new Map(g.nodes.map((n) => [n.id, n]));
      return g.edges.filter((e) => !e.guarded).map((e) => {
        const from = byId.get(e.from);
        const to = byId.get(e.to);
        return finding(this.id, this.severity, to.line, `"${to.cmd}" opens ${e.path}, which ${from.cmd} (line ${from.line}) registers, but there is no "waitfor ${e.path}" between them. Resource managers register their paths asynchronously, so ${to.cmd} can start first and fail with ENOENT.`, `Insert "waitfor ${e.path}" after line ${from.line}.`);
      });
    },
  },
  {
    id: 'NL-B006', severity: 'warning', title: 'Setuid binary in the image',
    check(m) {
      const stock = /(^|\/)(ping6?|traceroute6?|login|su|passwd|newgrp)$/;
      return m.entries.filter((e) => isSetuid(e.attrs.perms) && e.kind === 'file').map((e) => finding(this.id, stock.test(e.target) || (e.attrs.uid ?? '0') !== '0' ? 'info' : 'warning', e.line, `${e.target} is setuid (perms=${e.attrs.perms}${e.attrs.uid !== undefined ? `, uid=${e.attrs.uid}` : ''}).${stock.test(e.target) ? ' This is the stock setting for this utility; drop it if the product does not need it.' : ' A setuid-root program on a safety image widens the attack surface.'}`, 'Drop the setuid bit and grant only the abilities the program needs with procmgr_ability() or a security policy (secpolgenerate / secpolcompile).'));
    },
  },
  {
    id: 'NL-B007', severity: 'warning', title: 'World-writable file',
    check(m) {
      return m.entries.filter((e) => worldWritable(e.attrs.perms)).map((e) => finding(this.id, this.severity, e.line, `${e.target} is world-writable (perms=${e.attrs.perms}).`, 'Use 0644 for data and 0755 for programs; give write access to a dedicated group instead.'));
    },
  },
  {
    id: 'NL-B008', severity: 'warning', title: 'Drivers start before slogger2',
    check(m) {
      const out = [];
      const idx = m.script.findIndex((c) => c.cmd === 'slogger2');
      const emitters = m.script.filter((c) => SLOG_EMITTERS_RE.test(c.cmd));
      if (idx < 0) {
        if (emitters.length) out.push(finding(this.id, this.severity, emitters[0].line, `slogger2 is never started, but ${emitters.map((c) => c.cmd).slice(0, 4).join(', ')} log through slog2. Their messages go nowhere and slog2info has nothing to show.`, 'Start slogger2 near the top of the [+script] block, before any driver.'));
        return out;
      }
      const sl = m.script[idx];
      for (const c of m.script.slice(0, idx)) if (SLOG_EMITTERS_RE.test(c.cmd)) out.push(finding(this.id, this.severity, c.line, `${c.cmd} starts before slogger2 (line ${sl.line}); its early slog2 messages are lost.`, `Move slogger2 above line ${c.line}.`));
      return out;
    },
  },
  {
    id: 'NL-B009', severity: 'warning', title: 'Duplicate target path',
    check(m) {
      const seen = new Map();
      const out = [];
      for (const e of m.entries) {
        if (e.kind === 'inline' && (e.attrs.virtual || e.attrs.script)) continue;
        const t = e.target.replace(/^\/proc\/boot\//, '');
        if (seen.has(t)) out.push(finding(this.id, this.severity, e.line, `${e.target} is already defined on line ${seen.get(t).line}; mkifs keeps one of them depending on +dupignore, so the image may not contain the file you tested.`, 'Delete one entry, or mark the intended override with [+dupignore].'));
        else seen.set(t, e);
      }
      return out;
    },
  },
  {
    id: 'NL-B010', severity: 'warning', title: 'Unstripped binary (+raw) inflates the IFS',
    check(m) {
      return m.entries.filter((e) => e.attrs.raw === true && e.kind === 'file').map((e) => {
        const so = /\.so(\.\d+)*$/.test(e.target);
        return finding(this.id, so ? 'error' : this.severity, e.line, so ? `${e.target} is a shared object marked +raw. mkifs treats it as a data file, keeps its debug information, and the library can't be shared between processes.` : `${e.target} is marked +raw, so mkifs keeps its debugging information and the image grows.`, 'Remove +raw for release images; keep symbols on the host and load them in the debugger, or use keepsection= for the few sections you need.');
      });
    },
  },
  {
    id: 'NL-B011', severity: 'error', title: 'Missing C runtime or dynamic loader',
    check(m) {
      const has = (re) => m.entries.some((e) => re.test(e.target));
      const out = [];
      const dynamic = m.entries.some((e) => e.kind === 'file' && !/\.so/.test(e.target) && /\/(s?bin|usr\/s?bin|usr\/libexec)\//.test(e.target));
      if (!dynamic) return out;
      if (!has(/(^|\/)libc\.so(\.\d+)?$/)) out.push(finding(this.id, this.severity, 1, 'The image has dynamically linked programs but no libc.so; every one of them fails to start.', 'Add "/lib/libc.so=libc.so" to the image.'));
      const is64 = ['aarch64le', 'x86_64'].includes(m.virtual?.cpu ?? 'aarch64le');
      if (is64 && !has(/ldqnx-64\.so\.2$/)) out.push(finding(this.id, this.severity, 1, 'No ldqnx-64.so.2 (the 64-bit dynamic loader) in the image.', 'Add "ldqnx-64.so.2=ldqnx-64.so.2" and "procmgr_symlink ../../proc/boot/ldqnx-64.so.2 /usr/lib/ldqnx-64.so.2" in the startup script.'));
      return out;
    },
  },
  {
    id: 'NL-B012', severity: 'error', title: 'Host path for a different CPU architecture',
    check(m) {
      const cpu = m.virtual?.cpu;
      if (!cpu) return [];
      const others = ARCHES.filter((a) => a !== cpu && !(cpu === 'aarch64le' && a === 'x86'));
      const out = [];
      const scan = (text, line) => {
        for (const a of others) {
          const pats = ARCH_ALIASES[a] ?? [a];
          if (pats.some((p) => (p.startsWith('/') ? text.includes(p) : new RegExp(`(^|[/${'$'}{}:=])${p.replace(/[-]/g, '\\-')}(/|$)`).test(text)))) {
            out.push(finding(this.id, this.severity, line, `"${text}" points at the ${a} tree, but the image is built for ${cpu} ([virtual=${cpu},...]).`, `Use the ${cpu} directory (for example \${QNX_TARGET}/${cpu}/lib).`));
            return;
          }
        }
      };
      for (const e of m.entries) {
        if (e.attrs.search) scan(String(e.attrs.search), e.line);
        if (e.host && e.kind !== 'inline') scan(e.host, e.line);
      }
      const dedup = new Map(out.map((f) => [`${f.line}`, f]));
      return [...dedup.values()];
    },
  },
  {
    id: 'NL-B013', severity: 'warning', title: 'io-sock without /etc/protocols',
    check(m) {
      const sock = m.script.find((c) => c.cmd === 'io-sock');
      if (!sock) return [];
      if (m.entries.some((e) => e.target === '/etc/protocols')) return [];
      return [finding(this.id, this.severity, sock.line, 'io-sock starts, but /etc/protocols is not in the image. Unlike io-pkt, io-sock generates errors without it, and the io-pkt copy of the file is not compatible.', 'Add "/etc/protocols=${QNX_TARGET}/etc/protocols" (the io-sock version).')];
    },
  },
  {
    id: 'NL-B014', severity: 'warning', title: 'io-sock FDT module without startup -u',
    check(m) {
      const sock = m.script.find((c) => c.cmd === 'io-sock' && c.args.some((a, i) => (a === '-m' && /fdt/.test(c.args[i + 1] ?? '')) || /^-mfdt|^-m\s*phy_fdt/.test(a)));
      if (!sock || m.virtual?.cpu !== 'aarch64le' || !m.startup) return [];
      const ok = m.startup.args.some((a, i) => (a === '-u' && /^(reg|arg)$/.test(m.startup.args[i + 1] ?? '')) || /^-u(reg|arg)$/.test(a));
      return ok ? [] : [finding(this.id, this.severity, m.startup.line, `io-sock loads FDT modules (line ${sock.line}), but ${m.startup.cmd} has no "-u reg" or "-u arg". In QNX 8.0 io-sock no longer accepts dtb=; the device tree must come from the system page asinfo section.`, `Add "-u reg" to the ${m.startup.cmd} line.`)];
    },
  },
  {
    id: 'NL-B015', severity: 'info', title: 'procnto option with no effect in QNX 8.0',
    check(m) {
      if (!m.kernel) return [];
      const out = [];
      for (const a of m.kernel.args) {
        if (a === '-n') out.push(finding(this.id, this.severity, m.kernel.line, 'procnto -n is ignored in QNX 8.0: on-demand lazy stack allocation is disabled.', 'Remove -n.'));
        if (/^-m[~]?[lL]?$/.test(a) || /^-m[~]?[a-z]*l/.test(a)) out.push(finding(this.id, 'warning', m.kernel.line, `procnto ${a}: the QNX 8.0 kernel is superlocked by default; the superlocking -m options must not be used.`, `Remove ${a}.`));
      }
      return out;
    },
  },
  {
    id: 'NL-B016', severity: 'warning', title: 'Unbounded tracelogger capture into RAM',
    check(m) {
      const tl = m.script.find((c) => c.cmd === 'tracelogger');
      if (!tl) return [];
      const a = tl.args.join(' ');
      const continuous = /(^|\s)-c(\s|$)|-n\s*0\b|-n0\b/.test(a);
      const toShmem = !/-f/.test(a) || /-f\s*\/dev\/shmem|-f\/dev\/shmem|-f\s*\/tmp|-f\/tmp/.test(a) || /-M/.test(a);
      const bounded = /-S/.test(a) || /-s\s*\d|-s\d/.test(a) || /-r(\s|$)/.test(a);
      if (continuous && toShmem && !bounded) return [finding(this.id, this.severity, tl.line, 'tracelogger runs in continuous mode into /dev/shmem (RAM) with no -S size cap, so a long run exhausts memory; procnto then answers allocation failures with SIGDOOM.', 'Bound the capture: "-s 10" (seconds), "-S 32M", or ring mode "-r" with TraceEvent(_NTO_TRACE_STOP) on the trigger.')];
      return [];
    },
  },
  {
    id: 'NL-B017', severity: 'error', title: 'Missing boot block or startup program',
    check(m) {
      if (!m.bootEntry) return [finding(this.id, this.severity, 1, 'No [virtual=cpu,bootfile] boot block; mkifs cannot make a bootable image.', 'Add a boot block such as "[virtual=aarch64le,raw] boot = { startup-<board> ... procnto-smp-instr }".')];
      if (!m.startup) return [finding(this.id, this.severity, m.bootEntry.line, 'The boot block has no startup-* program.', 'Name the board startup program first in the boot block.')];
      return [];
    },
  },
  {
    id: 'NL-B018', severity: 'info', title: 'waitfor without a timeout on a safety-critical path',
    check(m) {
      return m.script.filter((c) => c.cmd === 'waitfor' && c.args.length === 1 && /\/dev\/(can|brake|motor|pump|ser)/.test(c.args[0])).map((c) => finding(this.id, this.severity, c.line, `"waitfor ${c.args[0]}" uses the default timeout; if the driver dies the boot continues silently after it expires.`, `State the timeout explicitly ("waitfor ${c.args[0]} 5") and check the device in the application.`));
    },
  },
  {
    id: 'NL-B019', severity: 'info', title: 'Boot messages written to /dev/text before reopen',
    check(m) {
      const ro = m.script.findIndex((c) => c.cmd === 'reopen');
      const before = m.script.slice(0, ro < 0 ? m.script.length : ro).filter((c) => c.cmd === 'display_msg');
      if (before.length < 3) return [];
      return [finding(this.id, this.severity, before[0].line, `${before.length} display_msg lines run before the first reopen, so they go to /dev/text. The kernel disables interrupts while it writes /dev/text to the debug serial port, which adds interrupt latency during boot.`, ro < 0 ? 'Add "reopen /dev/ser1" (or your console) right after the serial driver starts.' : `Move "reopen" (line ${m.script[ro].line}) up, right after the console driver starts.`)];
    },
  },
];

/**
 * Audit a buildfile.
 * @param {string} text
 * @returns {{model: object, findings: object[], graph: object, summary: object}}
 */
export function auditBuildfile(text) {
  const model = parseBuildfile(text);
  const findings = [];
  for (const e of model.errors) findings.push(finding('NL-B000', 'error', e.line, e.message, 'Fix the buildfile syntax.'));
  for (const r of RULES) {
    for (const f of r.check(model)) findings.push({ ...f, title: r.title });
  }
  const rank = { critical: 0, error: 1, warning: 2, info: 3 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.line - b.line);
  const graph = bootGraph(model);
  const summary = {
    arch: model.virtual?.cpu ?? null,
    kernel: model.kernel?.cmd ?? null,
    startup: model.startup?.cmd ?? null,
    files: model.entries.filter((e) => e.kind !== 'inline' || (!e.attrs.virtual && !e.attrs.script)).length,
    scriptCommands: model.script.filter((c) => !c.envOnly).length,
    errors: findings.filter((f) => f.severity === 'error' || f.severity === 'critical').length,
    warnings: findings.filter((f) => f.severity === 'warning').length,
    infos: findings.filter((f) => f.severity === 'info').length,
    networking: model.script.some((c) => c.cmd === 'io-sock') ? 'io-sock' : model.script.some((c) => /^io-pkt/.test(c.cmd)) ? 'io-pkt' : 'none',
  };
  return {
    model: { virtual: model.virtual, kernel: model.kernel, startup: model.startup, script: model.script, entries: model.entries.map(({ body, ...e }) => e) },
    findings,
    graph,
    summary,
  };
}
