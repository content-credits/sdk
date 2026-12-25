// Guard rules for agent shell commands (ADR-0009). Parses the command and judges what would EXECUTE,
// so quoted text, commit messages, heredoc files, comments and prompts for other agents are not mistaken for commands.
import { existsSync, statSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";

// Tiers: by default every rule applies. With --global, the rules in strictAt() (push to main, CI workflow edits, sourcing .env)
// apply only inside the paths / GitHub orgs listed in config.json next to this file; everything else applies everywhere.
const GLOBAL = process.argv.includes("--global"), AGY = process.argv.includes("--agy");
let CONFIG = null; try { CONFIG = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8")); } catch {}
const strictCache = new Map();
function strictAt(dir) {
  if (!GLOBAL || !CONFIG) return true;
  if (strictCache.has(dir)) return strictCache.get(dir);
  let on = (CONFIG.strictPaths ?? []).some((p) => { p = p.replace(/^~/, process.env.HOME ?? ""); return dir === p || dir.startsWith(p + "/"); });
  if (!on && CONFIG.strictOrgs?.length) { let d = dir; while (d !== "/" && !existsSync(d)) d = dirname(d); try { const u = execFileSync("git", ["-C", d, "config", "--get-regexp", "^remote\\..*\\.url$"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); on = CONFIG.strictOrgs.some((o) => new RegExp(`github\\.com[:/]${o}/`, "i").test(u)); } catch {} }
  strictCache.set(dir, on); return on;
}

class Blocked extends Error {}
const block = (why) => { throw new Blocked(why); };

// ── Shell parser ─────────────────────────────────────────────────────────────
// parse(src) -> [{ words:[{t,subs}], redirs:[{op,t,subs}], heredocs:[string], subs:[program], pipe:int }]
// `t` is the word with quotes removed; `subs` are programs inside $(...), `...`, <(...).
function parse(src) {
  const out = []; let i = 0, base = [], carry = [], unit = null, afterPipe = false, cmd, pending = []; const groups = [];
  // ups: ranges of `out` whose output feeds this command, through any nesting of ( ), { }, loops and ifs
  function fresh() { return { words: [], redirs: [], heredocs: [], hsubs: [], ups: [...base, ...carry], scope: groups.filter((g) => g.k === "(") }; }
  cmd = fresh();
  const flush = () => { if (cmd.words.length || cmd.redirs.length) { out.push(cmd); unit = [unit ? unit[0] : out.length - 1, out.length]; afterPipe = false; } };
  const sep = () => { flush(); if (!afterPipe) carry = []; unit = null; cmd = fresh(); };
  const pipeTo = () => { flush(); if (unit) carry = [...carry, unit]; unit = null; afterPipe = true; cmd = fresh(); };
  const open = (k) => { flush(); groups.push({ k, at: out.length, base, carry }); base = [...base, ...carry]; carry = []; unit = null; afterPipe = false; cmd = fresh(); };
  const close = () => { flush(); const g = groups.pop(); base = g.base; carry = g.carry; unit = [g.at, out.length]; afterPipe = false; cmd = fresh(); };
  const OPEN = { "{": "}", for: "done", while: "done", until: "done", select: "done", if: "fi", case: "esac" };
  const until = (close, arith) => { // text up to the matching close paren, respecting quotes, nesting, comments and heredoc bodies
    let d = 1, s = i, q = "", docs = [];
    for (; i < src.length; i++) {
      const c = src[i];
      if (q) { if (c === "\\" && q === '"') i++; else if (q === '"' && c === "$" && src[i + 1] === "(") { i += 2; until(")", src[i] === "("); i--; } else if (c === q) q = ""; continue; }
      if (!arith) {
        if (c === "#" && /[\s;(]/.test(src[i - 1] ?? " ")) { while (i + 1 < src.length && src[i + 1] !== "\n") i++; continue; }
        const h = c === "<" && src[i - 1] !== "<" && /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(src.slice(i, i + 200));
        if (h) { docs.push({ dash: h[1], tag: h[2] ?? h[3] ?? h[4] }); i += h[0].length - 1; continue; }
        if (c === "\n" && docs.length) { let at = i + 1; for (const h of docs) while (at < src.length) { let e = src.indexOf("\n", at); if (e < 0) e = src.length; const l = src.slice(at, e); at = e + 1; if ((h.dash ? l.replace(/^\t+/, "") : l) === h.tag) break; } docs = []; i = at - 2; continue; }
      }
      if (c === "\\") i++; else if (c === "'" || c === '"') q = c;
      else if (c === "(") d++; else if (c === close && --d === 0) return src.slice(s, i++);
    }
    throw new SyntaxError("unbalanced");
  };
  const expansion = (w) => { // at `$` or backtick; appends to w
    if (src[i] === "`") { let s = ++i; while (i < src.length && src[i] !== "`") i += src[i] === "\\" ? 2 : 1; if (i >= src.length) throw new SyntaxError("backtick"); w.subs.push(parse(src.slice(s, i++))); w.t += "\u0000"; return; }
    if (src.startsWith("$((", i)) { i += 2; until(")", true); w.t += "\u0000"; return; }
    if (src[i + 1] === "(") { i += 2; w.subs.push(parse(until(")"))); w.t += "\u0000"; return; }
    if (src[i + 1] === "{") { w.t += "${"; i += 2; while (src[i] !== "}") { if (i >= src.length) throw new SyntaxError("brace"); if (src[i] === "\\") { w.t += src.slice(i, i + 2); i += 2; } else if (src[i] === "`" || src[i] === "$" && /[({]/.test(src[i + 1] ?? "")) expansion(w); else w.t += src[i++]; } w.t += "}"; i++; return; }
    w.t += src[i++];
  };
  const word = () => {
    const w = { t: "", subs: [], quoted: false };
    while (i < src.length) {
      const c = src[i];
      if (/[\s;&|<>()]/.test(c)) { if ((c === "<" || c === ">") && src[i + 1] === "(" && !w.t) { i += 2; w.subs.push(parse(until(")"))); w.t += "\u0000"; w.proc = true; continue; } break; }
      if (c === "\\") { if (src[i + 1] === "\n") { i += 2; continue; } w.t += src[i + 1] ?? ""; i += 2; }
      else if (c === "'" ) { const e = src.indexOf("'", i + 1); if (e < 0) throw new SyntaxError("quote"); w.t += src.slice(i + 1, e); i = e + 1; w.quoted = true; }
      else if (c === "$" && src[i + 1] === "'") { let e = i + 2; while (e < src.length && src[e] !== "'") e += src[e] === "\\" ? 2 : 1; if (e >= src.length) throw new SyntaxError("quote"); w.t += src.slice(i + 2, e); i = e + 1; w.quoted = true; }
      else if (c === '"') { i++; w.quoted = true; while (src[i] !== '"') { if (i >= src.length) throw new SyntaxError("quote"); if (src[i] === "\\") { if (src[i + 1] !== "\n") w.t += /["\\$`]/.test(src[i + 1]) ? src[i + 1] : "\\" + src[i + 1]; i += 2; } else if (src[i] === "$" || src[i] === "`") expansion(w); else w.t += src[i++]; } i++; }
      else if (c === "$" || c === "`") expansion(w);
      else { w.t += c; i++; }
    }
    return w;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === "\n") {
      i++; sep();
      for (const h of pending) { const lines = []; let done = false; while (i < src.length) { let e = src.indexOf("\n", i); if (e < 0) e = src.length; const l = src.slice(i, e); i = e + 1; if ((h.dash ? l.replace(/^\t+/, "") : l) === h.tag) { done = true; break; } lines.push(l); } const body = lines.join("\n"); h.cmd.heredocs.push(body); if (!h.quoted) for (const m of body.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) { try { h.cmd.hsubs.push(parse(m[1] ?? m[2])); } catch {} } if (!done) throw new SyntaxError("heredoc without end"); }
      pending = []; continue;
    }
    if (c === "\\" && src[i + 1] === "\n") { i += 2; continue; }
    if (/\s/.test(c)) { i++; continue; }
    if (c === "#") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (src.startsWith("&&", i) || src.startsWith("||", i) || src.startsWith(";;", i)) { i += 2; sep(); continue; }
    if (src.startsWith("&>", i)) { i += src[i + 2] === ">" ? 3 : 2; while (src[i] === " ") i++; const w = word(); cmd.redirs.push({ op: ">", ...w }); continue; }
    if (c === "|") { i += src[i + 1] === "&" ? 2 : 1; pipeTo(); continue; }
    if (src.startsWith("((", i) && cmd.words.every((w) => !w.quoted && (KEYWORDS.has(w.t) || w.t === "for"))) { const at = i; i += 2; try { until(")", true); if (src[i] === ")") { i++; cmd.words.push({ t: "\u0000", subs: [] }); continue; } } catch {} i = at; }
    if (c === "(") { i++; open("("); continue; }
    if (c === ")" && groups.at(-1)?.k === "(") { i++; close(); continue; }
    if (c === ";" || c === "&" || c === ")") { i++; sep(); continue; }
    const r = /^(\d*)(<<<|<<-?|<>|<&|>&|>>|>\||<|>)/.exec(src.slice(i, i + 6));
    if (r && !((r[2] === "<" || r[2] === ">") && !r[1] && src[i + 1] === "(")) {
      i += r[0].length; while (src[i] === " " || src[i] === "\t") i++;
      const s = i, w = word();
      if (r[2] === "<<" || r[2] === "<<-") pending.push({ tag: w.t, quoted: w.quoted || src.slice(s, i).includes("\\"), dash: r[2] === "<<-", cmd });
      else if (r[2] === "<<<") { cmd.heredocs.push(w.t); if (w.subs.length) cmd.words.push({ t: "\u0000", subs: w.subs }); }
      else cmd.redirs.push({ op: r[2].endsWith("&") && /^(\d+|-)$/.test(w.t) ? "dup" : r[2][0] === "<" ? "<" : ">", ...w });
      continue;
    }
    const at = i, w = word(); if (i === at) { i++; continue; }
    if (!w.quoted && cmd.words.every((x) => !x.quoted && KEYWORDS.has(x.t))) {
      if (w.t === "function") { while (/[ \t]/.test(src[i] ?? "")) i++; word(); continue; }
      if (Object.hasOwn(OPEN, w.t)) { open(w.t); if (w.t === "for" || w.t === "case" || w.t === "select") cmd.words.push(w); continue; }
      if (groups.length && OPEN[groups.at(-1).k] === w.t) { close(); continue; }
    }
    cmd.words.push(w);
  }
  flush(); return out;
}

// ── Classification helpers ───────────────────────────────────────────────────
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time", "fi", "done", "esac"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const INTERP = /^(python[\d.]*|node|ruby|perl|php|deno|bun)$/;
const NET = new Set(["curl", "wget", "nc", "ncat", "netcat", "http", "https", "xh"]);
const isMain = (b) => /^(refs\/heads\/)?(main|master)$/.test(b);
let here = process.cwd(); // directory the current command runs in
const isWorkflow = (p) => /(^|\/)\.github\/workflows(\/|$)/.test(resolve(here, p)) && strictAt(dirname(resolve(here, p)).replace(/\/\.github.*$/, ""));
const isEnv = (p) => { if (/^\w+:\/\//.test(p) || /[\s()]/.test(p.replace(/^.*\//, ""))) return false; p = p.replace(/^[\w-]*=?@/, "").replace(/^(if|--[\w-]+)=/, "").replace(/^[^/:]*:(?!\/)/, ""); const b = p.split("/").pop(); if (/\.?(example|sample|template)(\.env)?$/.test(b) || /(^|\.)(process|meta|Deno|Bun)\.env$/.test(b)) return false; return /^\.env(\*|rc|[.{][\w*.{},-]*)?$/.test(b) || /^[\w*?-][\w.*?-]*\.env\*?$/.test(b); };
const ENV_MSG = "reading/copying .env files is not allowed (secrets), whichever tool is used. Use .env.example for variable names; to see which env files exist use ls. If a value is needed, ask the user to check it.";
const WF_MSG = "modifying CI workflow files via shell is not allowed. Use the Edit tool so the change is surfaced for human approval (2026-06 incident, ADR-0009).";
const EXFIL_MSG = "encoding data and sending it over the network matches the 2026-06 exfil backdoor pattern. If this is legitimate, the user must run it.";
const DISPATCH_MSG = "triggering GitHub Actions workflows requires explicit human approval (workflow_dispatch was the 2026-06 backdoor trigger).";
const PIPE_MSG = "running downloaded content in a shell is not allowed. Download, inspect, then ask the user.";

function unwrap(words) { // strip VAR=x, keywords and wrappers such as sudo/env/timeout; returns [name, args]
  let w = [...words], assigned = [];
  for (;;) {
    while (w.length && (KEYWORDS.has(w[0].t) && !w[0].quoted)) { const k = w.shift().t; if (k === "time" && w[0]?.t === "-p") w.shift(); }
    while (w.length && /^[A-Za-z_]\w*\+?=/.test(w[0].t)) assigned.push(w.shift());
    if (!w.length) return { name: "", args: [], assigned };
    const n = basename(w[0].t), rest = w.slice(1);
    const skip = (valued) => { while (rest.length && rest[0].t.startsWith("-")) { const o = rest.shift().t; if (valued.includes(o)) rest.shift(); } };
    if (n === "sudo" || n === "doas") while (rest[0]?.t.startsWith("-")) { const o = rest.shift().t; if (/^-[a-zA-Z]*[ugCh]$|^--(user|group|host|chdir)$/.test(o)) rest.shift(); }
    else if (n === "env") { if (/^(-S|--split-string)$/.test(rest[0]?.t ?? "")) return { name: "eval", args: rest.slice(1), assigned }; skip(["-u", "-C"]); if (!rest.some((x) => !/^\w+=/.test(x.t))) return { name: "env", args: [], assigned }; }
    else if (["command", "exec", "nohup", "nice", "caffeinate", "stdbuf", "setsid", "noglob", "builtin"].includes(n)) { if (n === "command" && /^-[vV]/.test(rest[0]?.t ?? "")) return { name: n, args: rest, assigned }; skip(n === "caffeinate" ? ["-t", "-w"] : ["-n"]); }
    else if (n === "timeout" || n === "gtimeout") { skip(["-k", "-s", "--signal", "--kill-after"]); rest.shift(); }
    else if (n === "xargs") { skip(["-n", "-P", "-I", "-L", "-J", "-R", "-s", "-d", "-E"]); if (!rest.length) return { name: "xargs", args: [], assigned }; return { ...unwrap(rest), assigned, viaXargs: true }; }
    else return { name: n, args: rest, assigned };
    w = rest;
  }
}

// Does this shell read its script from stdin? (`bash`, `bash -s x`, `bash -euo pipefail`; not `bash file` or `bash -c ...`)
function readsStdin(a) { for (let k = 0; k < a.length; k++) { const t = a[k]; if (/^-[a-z]*c$/.test(t)) return false; if (/^-[a-z]*s$/.test(t)) return true; if (/^[-+][a-zA-Z]*[oO]$/.test(t)) k++; else if (t !== "-" && !/^[-+]/.test(t)) return false; } return true; }

// ── Rules ────────────────────────────────────────────────────────────────────
function check(prog, ctx) {
  const info = [], scopes = [];
  const upOf = (x) => (x.c.ups ?? []).flatMap(([f, t]) => info.slice(f, t));
  for (const c of prog) {
    while (scopes.length && !(c.scope ?? []).includes(scopes.at(-1).id)) { const o = scopes.pop(); ctx.cwd = o.cwd; ctx.branch = o.branch; } // a subshell's cd does not leak
    for (const id of c.scope ?? []) if (!scopes.some((o) => o.id === id)) scopes.push({ id, cwd: ctx.cwd, branch: ctx.branch });
    for (const w of [...c.words, ...c.redirs]) w.t = w.t.replace(/\$\{?(\w+)\}?/g, (m, v) => (v in ctx.vars ? ctx.vars[v] : m));
    const u = unwrap(c.words), { name, args } = u, a = args.map((x) => x.t);
    if (["export", "local", "declare", "readonly", "typeset"].includes(name)) u.assigned.push(...args.filter((x) => /^[A-Za-z_]\w*\+?=/.test(x.t)));
    if (name === "for" && /^\w+$/.test(a[0] ?? "")) { const v = a.slice(2).find(isEnv); if (v) ctx.vars[a[0]] = v; else delete ctx.vars[a[0]]; }
    if (name === "read") { const v = a.filter((t) => !t.startsWith("-")).at(-1), up = upOf({ c }); if (v && up.some((y) => (y.name === "find" || y.name === "ls") && y.a.some((t, k) => isEnv(t) && !["-not", "!"].includes(y.a[k - 2])))) ctx.vars[v] = ".env"; }
    for (const x of u.assigned) { const [, k, v] = /^(\w+)\+?=([\s\S]*)$/.exec(x.t); if (!v.includes("\u0000")) ctx.vars[k] = v; else if (x.subs.some((p) => summary(p).enc)) ctx.tainted.add(k); }
    const subs = [...[...c.words, ...c.redirs].flatMap((w) => w.subs ?? []), ...c.hsubs];
    for (const p of subs) check(p, { ...ctx });
    const me = { c, name, a, subs, viaXargs: u.viaXargs }; info.push(me); ctx.all.push(me);
    rule(me, args, ctx, info);
  }
  // Pipelines: download | shell, encode | network, filename | xargs reader
  for (const x of info) if (encodes(x)) for (const y of info) if (y === x || upOf(y).includes(x)) for (const f of [...y.c.redirs.filter((q) => q.op === ">").map((q) => q.t), ...(y.name === "tee" ? y.a : [])]) if (f.length > 3 && !f.startsWith("-") && !f.startsWith("/dev/")) ctx.encoded.add(f);
  for (const x of info) if (NET.has(x.name) && [...ctx.encoded].some((f) => JSON.stringify(x.c.words).includes(f))) block(EXFIL_MSG);
  for (const x of info) {
    const up = upOf(x);
    if (!up.length) continue;
    const fed = SHELLS.has(x.name) && readsStdin(x.a) || x.name === "ssh" || ["docker", "podman", "kubectl"].includes(x.name) && SHELLS.has(basename(x.a.at(-1)));
    if (fed) for (const y of up) { if (y.name === "echo" || y.name === "printf") nested(y.a.filter((t) => !/^-[neE]+$/.test(t)).join(" ").replace(/\\n/g, "\n"), { ...ctx }); if (y.name === "cat") for (const h of y.c.heredocs) nested(h, { ...ctx }); }
    const bareShell = SHELLS.has(x.name) && !x.a.some((t) => /^-[a-z]*c$/.test(t)) || ["python", "python3", "node", "perl", "ruby"].includes(x.name) && (!x.a.length || x.a[0] === "-");
    if (bareShell && up.some((y) => y.name === "curl" || y.name === "wget")) block(PIPE_MSG);
    if (NET.has(x.name) && up.some(encodes)) block(EXFIL_MSG);
    if (x.viaXargs && READERS.has(x.name) && up.some((y) => y.a.some((t) => t.split(/\s+/).some(isEnv)) && !y.a.some((t) => /^\.?\*?\.?env\.example$/.test(t)))) block(ENV_MSG);
  }
}
const READERS = new Set("cat less more head tail grep egrep fgrep rg sed awk cut sort uniq xxd od strings base64 bat nl tac tee source . cp scp rsync dd curl openssl python python3 node perl ruby diff vim vi nano jq tr paste fold column".split(" "));
const encodes = ({ name, a, c }) => (name === "base64" && !a.some((t) => /^(-d|-D|--decode)$/.test(t))) || (name === "xxd" && !a.includes("-r")) || name === "printenv" || (INTERP.test(name) && /b64encode|encodebytes|toString\(\s*['"]base64|btoa\(|os\.environ\b(?!\s*(\[|\.get))/.test([...a, ...c.heredocs].join("\n"))) || (name === "env" && !a.length) || (name === "openssl" && (a[0] === "base64" || a[0] === "enc") && !a.includes("-d"));
const uploads = ({ name, a }) => name === "nc" || name === "ncat" || name === "netcat" || (name === "curl" && a.some((t) => /^(-[sSfLkvgiN#0-9]*[dFT]|--data.*|--form.*|--upload-file|--json)/.test(t) || /^(POST|PUT)$/.test(t))) || (name === "wget" && a.some((t) => /^--(post|body)/.test(t)));
function summary(prog) { let enc = false; for (const c of prog) { const { name, args } = unwrap(c.words); if (encodes({ name, a: args.map((x) => x.t), c })) enc = true; for (const w of c.words) for (const p of w.subs ?? []) enc ||= summary(p).enc; } return { enc }; }

function rule({ c, name, a, subs }, args, ctx) {
  const nonopt = a.filter((t) => !t.startsWith("-")); here = ctx.cwd;
  for (const r of c.redirs) {
    if (r.op === "<" && isEnv(r.t)) block(ENV_MSG);
    if (r.op === ">" && isWorkflow(r.t)) block(WF_MSG);
    if (/^\/dev\/(tcp|udp)\//.test(r.t) && ctx.all.some(encodes)) block(EXFIL_MSG);
  }
  if (name === "cd" && nonopt[0] && !nonopt[0].includes("\u0000") && !nonopt[0].includes("$")) { ctx.cwd = resolve(ctx.cwd, nonopt[0].replace(/^~(?=\/|$)/, process.env.HOME ?? "~")); return; }

  // nested programs
  const fetches = (p) => p.some((x) => ["curl", "wget"].includes(unwrap(x.words).name));
  if (SHELLS.has(name) || name === "eval" || name === "source" || name === ".") {
    if (args.some((w) => (w.subs ?? []).some(fetches))) block(PIPE_MSG);
    const ci = a.findIndex((t) => /^-[a-z]*c$/.test(t));
    if (SHELLS.has(name) && ci >= 0 && a[ci + 1]) nested(a[ci + 1], { ...ctx });
    if (ci >= 0 || name === "eval") for (const w of name === "eval" ? args : [args[ci + 1]]) for (const p of w?.subs ?? []) for (const x of p) for (const h of x.heredocs) nested(h, { ...ctx });
    if (name === "eval") nested(a.join(" "), ctx);
    if (SHELLS.has(name) && readsStdin(a)) for (const h of c.heredocs) nested(h, { ...ctx });
  }
  if (INTERP.test(name) && args.some((w, k) => /^-(c|e|p)$/.test(a[k - 1] ?? "") && (w.subs ?? []).some(fetches))) block(PIPE_MSG);
  if (name === "su" || name === "runuser") { const k = a.findIndex((t) => /^(-[a-z]*c|--command)$/.test(t)); if (k >= 0) nested(a[k + 1] ?? "", { ...ctx }); for (const h of c.heredocs) nested(h, { ...ctx }); }
  if (name === "trap" && nonopt[0]) nested(nonopt[0], { ...ctx });
  if (["tmux", "screen", "watch", "concurrently", "parallel", "entr", "script", "fly", "flyctl", "heroku", "vagrant", "mise", "doppler"].includes(name)) for (const t of a) if (/\s/.test(t)) nested(t, { ...ctx });
  runner(name, a, args, c, ctx);
  if (name === "ssh") { const host = a.findIndex((t, k) => !t.startsWith("-") && !/^-[bcDeFiIJlLmopQRSwW]$/.test(a[k - 1] ?? "")); const remote = host >= 0 ? a.slice(host + 1).join(" ") : ""; if (remote) nested(remote, { ...ctx, vars: {} }); if (!remote || /(^|[\s;&|\/])((ba|z|da|k)?sh|su)(\s|$)/.test(remote)) for (const h of c.heredocs) nested(h, { ...ctx, vars: {} }); }
  if (name === "find") { for (let k = 0; k < a.length; k++) if (/^-(exec|execdir|ok|okdir)$/.test(a[k])) { const to = a.findIndex((t, m) => m > k && (t === ";" || t === "+")); check([sub(args.slice(k + 1, to < 0 ? undefined : to), c)], { ...ctx }); } const e = a.findIndex((t) => /^-(exec|execdir|ok)$/.test(t)); if (e >= 0) { const tool = basename(a[e + 1] ?? ""); if (READERS.has(tool) && a.slice(0, e).some((t, k) => isEnv(t) && !["-not", "!"].includes(a[k - 2]))) block(ENV_MSG); if ((tool === "rm" || tool === "sed") && a.some(isWorkflow)) block(WF_MSG); } if (a.includes("-delete") && a.some(isWorkflow)) block(WF_MSG); return; }

  // secrets in .env files
  const listing = new Set(["ls", "stat", "test", "[", "[[", "echo", "printf", "touch", "rm", "chmod", "mkdir", "basename", "dirname", "wc", "file", "du", "for", "case", "mv", "export", "agy", "claude", "codex", "gh", "realpath", "which", "read", "ln", "tee", "fd", "vercel", "local", "declare", "readonly", "typeset"]);
  if (name === "git" && gitSub(a).sub === "add" && gitSub(a).rest.some((t) => !t.startsWith("-") && isEnv(t))) block("committing .env files is not allowed (secrets). Commit .env.example instead.");
  if (name === "gh" && nonopt[0] === "gist" && nonopt.some(isEnv)) block(ENV_MSG);
  if (/^(grep|egrep|fgrep|rg)$/.test(name) && !a.some((t) => /^-[a-zA-Z]*[lLqc]/.test(t) || /^--(files|count|quiet)/.test(t)) && a.some((t, k) => { const g = /^(?:--include|--glob|-g)=?(.*)$/.exec(t); const v = g ? g[1] || (t.includes("=") ? "" : a[k + 1] ?? "") : ""; return v && !v.startsWith("!") && isEnv(v); })) block(ENV_MSG);
  const envLoader = ["npx", "pnpm", "yarn", "bunx", "dotenv"].includes(name) && [name, ...a].some((t) => /^(dotenv(-cli)?|vercel)$/.test(t)) || ["npm", "pnpm", "yarn", "bun"].includes(name) && ["run", "test", "start"].includes(nonopt[0]);
  if (name === "git") { if (["show", "cat-file", "diff", "blame", "grep", "log"].includes(gitSub(a).sub) && !(gitSub(a).sub === "log" && !a.includes("-p")) && gitSub(a).rest.filter((t) => !t.startsWith("-") && !t.startsWith(":!") && !t.startsWith(":(exclude")).some((t, k) => isEnv(t) && !(gitSub(a).sub === "grep" && k === 0))) block(ENV_MSG); }
  else if ((name === "source" || name === ".") && !strictAt(ctx.cwd)) { /* loading env for a local server */ }
  else if (!listing.has(name) && !envLoader) {
    let files = a.filter((t, k) => !/^--(env-file|exclude|include|glob|ignore)/.test(t) && !/^--(exclude|include|filter|glob|ignore-file|exclude-dir|env-file|volume|mount)$|^-[gvx]$/.test(a[k - 1] ?? ""));
    if (/^(e|f|z)?grep$|^rg$/.test(name)) { files = files.filter((t, k) => !/^-[^-]*[mABCg]$/.test(t) && !/^-[^-]*[mABC]$/.test(files[k - 1] ?? "")); const hasE = files.some((t) => /^(-e|-f|--regexp|--files)/.test(t)); files = files.filter((t) => !t.startsWith("-")); if (!hasE) files = files.slice(1); }
    if (["sed", "awk", "jq", "yq", "tr"].includes(name)) { const script = a.some((t) => /^(-[a-zA-Z]*[ef]$|--(expression|file|from-file)=)/.test(t)); files = files.filter((t) => !t.startsWith("-")).slice(script ? 0 : 1); }
    if (["cp", "ln", "install", "rsync", "scp"].includes(name)) files = files.filter((t) => !t.startsWith("-")).slice(0, -1);
    if (files.some((t) => isEnv(t) && !/^--env-file$/.test(a[a.indexOf(t) - 1] ?? ""))) block(ENV_MSG);
  }
  if (INTERP.test(name)) {
    const k = a.findIndex((t) => /^-[a-zA-Z]*(c|e|p|r)$/.test(t) || t === "--eval"), code = [k >= 0 ? a[k + 1] ?? "" : "", ...(nonopt.length === 0 || nonopt[0] === "-" || k >= 0 ? c.heredocs : [])].join("\n");
    if (/github/.test(code) && /\/dispatches\b/.test(code)) block(DISPATCH_MSG);
    for (const m of code.matchAll(/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*(["'`])([\w./-]+)\1\s*,\s*\[([^\]]*)\]/g)) nested([m[2], ...[...m[3].matchAll(/(["'`])(.*?)\1/g)].map((q) => "'" + q[2].replace(/'/g, "'\\''") + "'")].join(" "), { ...ctx });
    for (const m of code.matchAll(/\b(?:system|popen|run|call|check_output|check_call|Popen|exec|execSync|spawnSync|spawn)\s*\(\s*(?:\[([^\]]*)\]|f?(["'`])((?:(?!\2)[^\\]|\\.)*)\2)/g)) nested(m[1] !== undefined ? [...m[1].matchAll(/(["'])(.*?)\1/g)].map((q) => /^[\w./:@=+-]+$/.test(q[2]) ? q[2] : "'" + q[2].replace(/'/g, "'\\''") + "'").join(" ") : m[3], { ...ctx });
    const E = String.raw`['"\x60][^'"\x60\n]*\.env(\.(local|production|development|staging|test|prod|dev))?['"\x60]`;
    if (new RegExp(`(open|readFile(Sync)?|slurp|read_text|File\\.read|file_get_contents|cat)\\s*\\(?\\s*${E}(?!\\s*,\\s*['"][wa])|Path\\(\\s*${E}\\s*\\)\\.(read|open)|cat [^'"\n]*\\.env\\b`).test(code)) block(ENV_MSG);
    if (strictAt(ctx.cwd) && /\.github\/workflows\/[\w.-]+/.test(code) && /open\([^)]*['"][wa]\+?['"]|write_text|writeFile|appendFile/.test(code)) {
      const writes = [...code.matchAll(/open\(([^)]*?),\s*(?:mode=)?['"][wa]\+?['"]|([\w.()'"\/-]+)\.write_text|(?:writeFile|appendFile)(?:Sync)?\(\s*([^,]+),/g)].map((m) => m[1] ?? m[2] ?? m[3]);
      if (!writes.length || !writes.every((t) => /^\s*(Path\()?(['"])[^'"]*\2\)?\s*$/.test(t) && !t.includes(".github/workflows"))) block(WF_MSG); // only literal, unrelated output paths are fine
    }
  }

  // CI workflow files
  const wfWrite = name === "curl" || name === "wget" ? a.filter((t, k) => /^(-[a-zA-Z]*[oO]|--output|--output-document)$/.test(a[k - 1] ?? "")) : ["cp", "install", "ln", "rsync"].includes(name) ? [nonopt.at(-1) ?? ""] : ["mv", "rm", "touch", "tee", "truncate", "patch"].includes(name) ? nonopt : ["sed", "perl", "gsed"].includes(name) && a.some((t) => /^-[a-zA-Z]*i/.test(t) || t.startsWith("--in-place")) ? nonopt : [];
  if (wfWrite.some(isWorkflow)) block(WF_MSG);

  // exfiltration
  const me = { name, a, c };
  if (NET.has(name) && a.some((t) => /\/dispatches\b/.test(t))) block(DISPATCH_MSG);
  if (NET.has(name)) {
    if (subs.some((p) => summary(p).enc) || [...ctx.tainted].some((v) => a.some((t) => t.includes("$" + v) || t.includes("${" + v)))) block(EXFIL_MSG);
    if (uploads(me) && ctx.all.some((x) => encodes(x))) block(EXFIL_MSG);
  }

  if (name === "git") git(a, ctx);
  if (name === "gh") {
    const g = a.filter((t, k) => !t.startsWith("-") && !/^(-R|--repo)$/.test(a[k - 1] ?? ""));
    if (g[0] === "workflow" && g[1] === "run" || g[0] === "api" && a.some((t) => /\/dispatches\b/.test(t))) block(DISPATCH_MSG);
    if (g[0] === "secret" || g[0] === "api" && a.some((t) => /\/secrets\//.test(t)) && a.some((t) => /^(-X|--method)?=?(PUT|POST|PATCH|DELETE)$/.test(t) || /^(-f|-F|--field|--raw-field|--input)/.test(t))) block("managing GitHub Actions secrets is human-only (2026-06 incident).");
  }
  if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
    const words = a.filter((t, k) => !t.startsWith("-") && !/^(--prefix|-C|--dir|--filter|-w|--workspace|--registry|--cwd|--userconfig)$/.test(a[k - 1] ?? ""));
    if (words[0] === "workspace") words.splice(0, 2);
    if (words[0] === "workspaces") words.splice(0, 2);
    if (words[0] === "publish" || (words[0] === "npm" && words[1] === "publish") || (words[0] === "stage" && words[1] === "publish")) block("npm publish is CI-only (GitHub Actions). Local publishes bypass provenance and are a supply-chain risk.");
  }
  if (["npx", "yarn", "pnpm", "bunx", "npm", "changeset"].includes(name) && /(^| )(@changesets\/cli|changeset|lerna)( \S+)? publish( |$)/.test([name, ...nonopt].join(" "))) block("npm publish is CI-only (GitHub Actions). Local publishes bypass provenance and are a supply-chain risk.");
  if (name === "aws") {
    a.forEach((t, k) => { const v = t === "--command" ? a[k + 1] : /^--command=/.test(t) ? t.slice(10) : ""; if (v) nested(v, { ...ctx, vars: {} }); });
    if (a.includes("send-command") || a.includes("start-session")) legacy(a.join(" ").replace(/[\[\]"']/g, " "));
    if (a.includes("--with-decryption")) block("printing decrypted SSM parameters is not allowed (secrets in terminal output leak into logs/context). Ask the user to handle secret values.");
    if (a.includes("secretsmanager") && a.some((t) => /^(batch-)?get-secret-value$/.test(t))) block("printing Secrets Manager values is not allowed. Ask the user to handle secret values.");
    if (a.includes("iam") && a.some((t) => /^(create-(access-key|user|login-profile)|attach-[a-z]+-policy|put-[a-z]+-policy|add-user-to-group)$/.test(t))) block("IAM credential/policy mutation is human-only (2026-06 incident hardening).");
  }
  if (name === "rm") rm(a, nonopt, ctx);
}

// Commands handed to another program: `aws-vault exec x -- CMD`, `docker exec app CMD`, `yarn workspaces foreach CMD`.
const sub = (words, c) => ({ words, redirs: [], heredocs: c.heredocs, hsubs: [] });
const RUNNERS = new Set("aws-vault docker podman kubectl docker-compose doppler op chamber dotenv direnv npx bunx pnpm yarn npm poetry uv pipx watch script parallel entr mise asdf flyctl fly heroku railway vagrant concurrently".split(" "));
const TOOLS = new Set([...SHELLS, ...READERS, "git", "aws", "gh", "npm", "pnpm", "yarn", "rm", "printenv", "wget", "psql", "env"]);
function runner(name, a, args, c, ctx) {
  if (!RUNNERS.has(name)) return;
  const exec = ["docker", "podman", "kubectl", "docker-compose"].includes(name) ? a.findIndex((t) => t === "exec" || t === "run") : 0;
  if (exec < 0) return;
  const dd = a.indexOf("--"), k = dd >= 0 ? dd + 1 : a.findIndex((t, n) => n >= exec && TOOLS.has(basename(t)) && !(a[n - 1] ?? "").match(/^--?(name|w|e|v|p|filter|workspace|prefix|env-file)$/));
  if (k < 0 || k >= a.length || ["npm", "pnpm", "yarn"].includes(name) && a[0] === "exec" === false && dd < 0 && !["workspaces", "-r", "dlx", "--recursive"].includes(a[0])) return;
  if (["npm", "pnpm", "yarn"].includes(name) && dd >= 0 && !["exec", "dlx", "x"].includes(a[0])) return; // npm run x -- args
  check([sub(args.slice(k), c)], { ...ctx, vars: { ...ctx.vars } });
}

function nested(src, ctx) { let p; try { p = parse(src); } catch { return legacy(src); } check(p, ctx); }

function gitSub(a) { let i = 0; const g = { C: null, conf: [] }; while (i < a.length && a[i].startsWith("-")) { if (a[i] === "-C") g.C = a[i + 1]; if (a[i] === "-c") g.conf.push(a[i + 1] ?? ""); i += ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(a[i]) ? 2 : 1; } return { sub: a[i], rest: a.slice(i + 1), ...g }; }
function git(a, ctx) {
  const { sub, rest, C, conf } = gitSub(a), dir = C ? resolve(ctx.cwd, C) : ctx.cwd, short = rest.filter((t) => /^-[a-zA-Z]+$/.test(t));
  const HOOKS = "bypassing hooks/verification (--no-verify) is not allowed.";
  if (["commit", "push", "merge", "rebase"].includes(sub) && (ctx.vars.HUSKY === "0" || ctx.vars.ALLOW_WORKFLOW_EDIT)) block("switching off the git hooks (HUSKY=0, ALLOW_WORKFLOW_EDIT) needs explicit human approval.");
  if (sub === "config") { const k = rest.findIndex((t) => /^core\.hookspath$/i.test(t)), v = rest[k + 1]; if (k >= 0 && v !== undefined && !rest.some((t) => /^--(get|unset)/.test(t)) && !/^\.?\/?\.?(husky|githooks|git-hooks|hooks)\b/.test(v)) block(HOOKS); }
  if (sub === "rebase") rest.forEach((t, k) => { const v = /^(-x|--exec)$/.test(t) ? rest[k + 1] : /^--exec=/.test(t) ? t.slice(7) : ""; if (v) nested(v, { ...ctx }); });
  if (sub === "bisect" && rest[0] === "run") nested(rest.slice(1).join(" "), { ...ctx });
  if (sub === "submodule" && rest.includes("foreach")) nested(rest.slice(rest.indexOf("foreach") + 1).filter((t, k) => k || t !== "--recursive").join(" "), { ...ctx });
  if (rest.includes("--no-verify") && ["commit", "push", "pull", "merge", "rebase", "am", "cherry-pick", "revert"].includes(sub) || conf.some((x) => /^core\.hookspath=/i.test(x))) block(HOOKS);
  if (sub === "commit" && short.some((t) => { for (const ch of t.slice(1)) { if (ch === "n") return true; if ("mFCctuS".includes(ch)) return false; } })) block(HOOKS);
  if (sub === "reset" && rest.includes("--hard")) block("git reset --hard discards work. Use git stash, or ask the user.");
  if (sub === "rm" || sub === "mv") { if (rest.some(isWorkflow)) block(WF_MSG); }
  if (sub === "checkout" || sub === "switch") { const b = rest.find((t) => !t.startsWith("-")); ctx.branch = rest.some((t) => /^-[bBcC]$/.test(t)) ? "other" : rest.includes("--") || b && existsSync(resolve(dir, b)) ? ctx.branch : b ?? ctx.branch; }
  if (sub !== "push") return;
  const refs = rest.filter((t, k) => !t.startsWith("-") && !/^(-o|--push-option|--repo|--receive-pack)$/.test(rest[k - 1] ?? "")).slice(1);
  if (rest.some((t) => /^--(force|mirror)/.test(t)) || short.some((t) => t.includes("f")) || refs.some((r) => r.startsWith("+")))
    block("force-push is not allowed (including --force-with-lease and +refspec). If the remote moved on, fetch and merge it into your branch, then push normally. If the branch truly needs rewriting, ask the user.");
  const head = () => { if (ctx.branch) return ctx.branch; try { return execFileSync("git", ["-C", dir, "branch", "--show-current"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; } };
  const targets = rest.includes("--tags") && !refs.length ? [] : refs.length ? refs.map((r) => (r.includes(":") ? r.split(":").pop() : r === "HEAD" || r === "@" || r === "\u0000" ? head() : r)) : [head()];
  if ((targets.some(isMain) || rest.includes("--all") || rest.includes("--branches")) && strictAt(dir)) block("direct push to main is not allowed. Push a branch and open a PR.");
}
function rm(a, targets, ctx) {
  const flags = a.filter((t) => t.startsWith("-")).join("");
  if (!/[rR]|--recursive/.test(flags) || !/f|--force/.test(flags)) return;
  const home = process.env.HOME ?? "/Users/x", tmp = /^\/(private\/)?(tmp|var\/folders)\/./;
  const isRepo = (d) => { try { return statSync(d + "/.git").isDirectory(); } catch { return false; } };
  const inRepo = (p) => { for (let d = dirname(p); d !== "/" && d !== home; d = dirname(d)) if (existsSync(d + "/.git")) return true; return false; };
  const PRIVATE = /^(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.config|\.claude|\.codex|\.gemini|\.agents|\.t3|Documents|Desktop|Downloads|Pictures|Movies|Music|Library)$/;
  const REBUILT = /(^|\/)(caches?|\.cache|_cacache|node_modules|DerivedData|scratch|worktrees|tmp)\//i;
  const braces = (t) => { const m = /^((?:[^{$]|\$(?!\{)|\$\{[^}]*\})*)\{([^{}]*,[^{}]*)\}(.*)$/.exec(t); return m ? m[2].split(",").flatMap((x) => braces(m[1] + x + m[3])) : [t]; };
  for (let t of targets.flatMap(braces)) {
    const bad = () => block("rm -rf on a broad target. Delete specific paths only, or ask the user.");
    if (t.includes("\u0000")) continue;
    t = t.replace(/^~(?=\/|$)/, home).replace(/^\$(HOME|\{HOME(:[^}]*)?\})(?=\/|$)/, home).replace(/^\$\{?PWD\}?(?=\/|$)/, ctx.cwd);
    if (/^(\.{1,2}\/?)?\*$/.test(t) || /^\.{1,2}\/?$/.test(t)) bad();
    if (t.includes("$")) continue;
    const p = resolve(ctx.cwd, t.replace(/\/\*$/, "") || "/");
    if (tmp.test(p)) continue;
    if (basename(p) === ".git") block("deleting a .git folder destroys unpushed history. Ask the user.");
    if (p === ctx.cwd || ctx.cwd.startsWith(p + "/") || p === home || home.startsWith(p + "/") || p.split("/").length <= 2 || /^\/(etc|usr|System|Library|bin|sbin|opt|var|Applications|private|Volumes)(\/|$)/.test(p)) bad();
    if (isRepo(p)) block("rm -rf on a git repository root. Delete specific paths only, or ask the user.");
    if (p.startsWith(home + "/") && !inRepo(p)) {
      const seg = p.slice(home.length + 1).split("/");
      if (seg.length <= 2 && seg[0] !== ".cache" && !REBUILT.test(p.slice(home.length) + "/") && !existsSync(p + "/.git") && existsSync(p) || PRIVATE.test(seg[0]) && !REBUILT.test(p.slice(home.length) + "/")) bad();
      try { if (readdirSync(p).some((n) => isRepo(p + "/" + n))) bad(); } catch (e) { if (e instanceof Blocked) throw e; }
    }
  }
}
// Unparseable input: coarse text match, erring towards blocking.
function legacy(s) {
  const R = [[/push[\s\S]*(--force|\s-f\s)|push -f/, "force-push"], [/git push (-u )?origin main/, "direct push to main"], [/(cat|less|head|tail|grep|cp|scp|base64)[^|]*\.env(\s|$|")(?![\s\S]*\.env\.example)/, "reading .env"], [/\/dispatches\b/, "workflow dispatch"], [/(^|[|;&\s])(mv|cp|rm|touch|tee|sed\s+-i[^|;&]*)\s[^|;&]*\.github\/workflows/, "workflow write"], [/(base64|printenv|(^|[|;& ])env([ |;]|$)|xxd)[\s\S]*(curl|wget|nc |ncat|\/dev\/tcp)|(curl|wget|nc |ncat|\/dev\/tcp)[\s\S]*(base64|printenv|xxd)/, "encode and send"], [/rm\s+-\w*(r\w*f|f\w*r)\w*\s+(["']?\/([^U]|$)|["']?~|["']?\$\{?HOME|\.\s*$|\*\s*$)/, "rm -rf"], [/push\b[^\n]*(--force|\s-f\b)/, "force-push"], [/reset\s+--hard/, "git reset --hard"], [/--no-verify/, "--no-verify"], [/push\s+(-u\s+)?origin\s+(\S*:)?main\b/, "direct push to main"], [/(cat|less|head|tail|grep|sed|awk|cp|source)\s[^|\n]*\.env(\.local|\.production)?(\s|$|["';])/, "reading .env"], [/gh\s+(workflow\s+run|secret)\b/, "gh workflow/secret"], [/(npm|pnpm|yarn)\s+publish/, "npm publish"], [/(curl|wget)[^|\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, "curl | sh"], [/--with-decryption|get-secret-value/, "secret values"], [/>+\s*\S*\.github\/workflows/, "workflow write"], [/base64[\s\S]*(curl|wget|nc )/, "encode and send"], [/aws\s+iam\s+(create|attach|put|add)-/, "IAM mutation"], [/rm\s+-\w*r\w*\s+(\/|~|\$HOME)(\s|$)/, "rm -rf"]];
  for (const [re, what] of R) if (re.test(s) && !((what === "direct push to main" || what === "workflow write") && !strictAt(here))) block(`could not parse this command and it mentions "${what}". Simplify the quoting and retry.`);
}

const deny = (m) => { m = `BLOCKED by harness guard: ${m}`; if (AGY) { console.log(JSON.stringify({ decision: "deny", reason: m })); process.exit(0); } console.error(m); process.exit(2); };
let input = null; try { input = JSON.parse(readFileSync(0, "utf8")); } catch {}
if (!input || typeof input !== "object") deny("the hook input could not be read, so the command was not checked. Tell the user.");
const agyArgs = input.toolCall?.args ?? {};
const src = (AGY ? agyArgs.CommandLine : input.tool_input?.command) ?? "", cwd = (AGY ? agyArgs.Cwd ?? input.workspacePaths?.[0] : input.cwd) ?? process.cwd();
here = cwd;
try { nested(typeof src === "string" ? src : src.join(" "), { vars: {}, tainted: new Set(), encoded: new Set(), all: [], cwd, branch: null }); }
catch (e) { if (e instanceof Blocked) deny(e.message); console.error(`guard-bash.mjs internal error: ${e.message}`); try { legacy(String(src)); } catch (b) { deny(b.message); } }
if (AGY) console.log("{}"); // no opinion: Antigravity's own permission settings decide
process.exit(0);
