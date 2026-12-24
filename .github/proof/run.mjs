// Gateway proof for PR 220765. Real built Gateway + real Claude Code, stub Telegram Bot API, stub Anthropic API.
// env: MAIN_BIN, CAND_BIN, OLD_BIN = openclaw executables; OUT = output dir
import { spawn, execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
const silenceLines = (t) => t.split("\n").filter((l) => /^- (When a completion event asks|After a visible `message\(send\)`)/.test(l));

const OUT = process.env.OUT;
const USER = 1001;
const TOKEN = "424242:AAstub-token-for-local-proof-only-000000";
const KEY = `agent:main:telegram:direct:${USER}`;
const GWTOKEN = "local-proof-token";
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 10);
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${text}`);
  if (!ok) failures.push(text);
};

function readBody(req) {
  return new Promise((resolve) => {
    const parts = [];
    req.on("data", (d) => parts.push(d));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
  });
}

// ---------- Telegram ----------
function telegramStub() {
  const updates = [];
  const sent = [];
  const calls = {};
  let nextUpdate = 1;
  let nextMessage = 100;
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const url = new URL(req.url, "http://x");
    const method = url.pathname.split("/").pop();
    let args = Object.fromEntries(url.searchParams);
    try {
      args = { ...args, ...JSON.parse(body) };
    } catch {
      args = { ...args, raw: body.slice(0, 4000) };
    }
    calls[method] = (calls[method] ?? 0) + 1;
    let result = true;
    const bot = { id: 424242, is_bot: true, first_name: "Proof", username: "proof_bot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
    if (method === "getMe") result = bot;
    else if (method === "getWebhookInfo") result = { url: "", has_custom_certificate: false, pending_update_count: 0 };
    else if (method === "getMyCommands") result = [];
    else if (method === "getChat") result = { id: USER, type: "private", first_name: "Tester" };
    else if (method === "getUpdates") {
      const offset = Number(args.offset ?? 0);
      if (offset > 0) while (updates.length && updates[0].update_id < offset) updates.shift();
      for (let i = 0; i < 20 && !updates.length && !req.destroyed; i++) await sleep(50);
      result = updates.filter((u) => u.update_id >= offset);
    } else if (/^(send|edit|copy|forward)/.test(method) && method !== "sendChatAction" && !/Draft/.test(method)) {
      const text = args.text ?? args.caption ?? args.raw ?? JSON.stringify(args);
      sent.push({ method, text: String(text) });
      result = { message_id: Number(args.message_id ?? nextMessage++), date: Math.floor(Date.now() / 1000), from: bot, chat: { id: USER, type: "private", first_name: "Tester" }, text: String(text) };
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result }));
  });
  return {
    server, sent, calls,
    dm(text) {
      updates.push({ update_id: nextUpdate++, message: { message_id: nextMessage++, date: Math.floor(Date.now() / 1000), chat: { id: USER, type: "private", first_name: "Tester" }, from: { id: USER, is_bot: false, first_name: "Tester" }, text } });
    },
  };
}

// ---------- Anthropic ----------
const blockText = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (typeof b === "string" ? b : (b.text ?? (b.content ? blockText(b.content) : "")))).join("\n") : "");
function anthropicStub() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const pathname = new URL(req.url, "http://x").pathname;
    if (!pathname.endsWith("/messages")) {
      res.setHeader("content-type", "application/json");
      res.end(pathname.endsWith("/count_tokens") ? '{"input_tokens":100}' : "{}");
      return;
    }
    const json = JSON.parse(body);
    const blocks = (Array.isArray(json.system) ? json.system : [{ text: json.system ?? "" }]).map((b) => b.text ?? "").filter((t) => !t.startsWith("x-anthropic-billing-header"));
    const system = blocks.join("\n\n");
    const messages = json.messages.map((m) => ({ role: m.role, text: blockText(m.content) }));
    const all = messages.map((m) => m.text).join("\n");
    const marker = [...all.matchAll(/PROOF-TURN-(\d+)/g)].at(-1)?.[1];
    const entry = { at: Date.now(), marker, model: json.model, tools: (json.tools ?? []).length, system, messages, done: false };
    requests.push(entry);
    const text = `ack ${marker ?? "none"}`;
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const message = { id: `msg_${requests.length}`, type: "message", role: "assistant", model: json.model, content: [], stop_reason: null, stop_sequence: null, usage };
    if (!json.stream) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn" }));
    } else {
      res.setHeader("content-type", "text/event-stream");
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      ev("message_stop", {});
      res.end();
    }
    entry.done = true;
  });
  return { server, requests };
}

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

const CLAUDE = fs.realpathSync(process.env.PATH.split(":").map((d) => path.join(d, "claude")).find((f) => fs.existsSync(f)));
// Install prefixes differ per lane (p-main, p-pr, p-old); they are not part of the comparison.
const normalize = (text, root) => text.replaceAll(root, "<root>").replaceAll(/\/[^\s:]*\/p-(?:main|pr|old)\//g, "<install>/");

// ---------- live-session fingerprint fields ----------
// The registry hashes one JSON object into the fingerprint that decides process reuse. Record every field of it, hashed, next to the state dir.
const FP_CALL = "sha256Hex(JSON.stringify({argv:";
export function instrumentFingerprint(source) {
  if (source.split(FP_CALL).length !== 2) throw new Error(`fingerprint call found ${source.split(FP_CALL).length - 1} times`);
  return `${source.replace(FP_CALL, "sha256Hex(__proofFp({argv:")}
import{appendFileSync as __proofAppend}from"node:fs";import{createHash as __proofHash}from"node:crypto";
function __proofFp(o){const json=JSON.stringify(o);try{const h=(v)=>v===undefined?"<absent>":__proofHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0,10);const fields={};for(const k of Object.keys(o)){if(k==="env"){for(const[n,v]of o.env)fields["env."+n]=h(v)}else fields[k]=h(o[k])}__proofAppend(process.env.OPENCLAW_STATE_DIR+"/../fingerprints.jsonl",JSON.stringify({at:Date.now(),fields})+"\\n")}catch(e){console.error("proof fingerprint: "+e)}return json}
`;
}
function instrumentInstall(bin) {
  const dist = path.join(path.dirname(path.dirname(bin)), "lib/node_modules/openclaw/dist");
  const files = fs.readdirSync(dist, { recursive: true }).map(String).filter((f) => /\.m?js$/.test(f)).map((f) => path.join(dist, f)).filter((f) => fs.readFileSync(f, "utf8").includes(FP_CALL));
  if (files.length !== 1) throw new Error(`${dist}: ${files.length} fingerprint files`);
  fs.writeFileSync(files[0], instrumentFingerprint(fs.readFileSync(files[0], "utf8")));
  console.log(`instrumented ${path.basename(files[0])}`);
}
for (const bin of [process.env.MAIN_BIN, process.env.CAND_BIN, process.env.OLD_BIN]) instrumentInstall(bin);

// ---------- helpers ----------
function claudeProcesses() {
  const out = [];
  for (const pid of fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      // The live session passes its system prompt in the initialize request, not as a flag; it is the stream-json process outside isolated-completion dirs.
      if (!(argv.includes("-p") || argv.includes("--print")) || !argv.includes("--input-format")) continue;
      try { if (fs.readlinkSync(`/proc/${pid}/cwd`).includes("openclaw-isolated-completion-")) continue; } catch {}
      if (!/claude/.test(argv[0] + (argv[1] ?? ""))) continue;
      const at = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
      const start = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[19];
      let envKeys = {};
      try {
        for (const kv of fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
          const k = kv.split("=")[0];
          if (/^(HOME|USER|CLAUDE_CONFIG_DIR|XDG_CONFIG_HOME|ANTHROPIC_|CLAUDE_CODE_(OAUTH|API_KEY))/.test(k)) envKeys[k] = /TOKEN|KEY/.test(k) ? "<set>" : kv.slice(k.length + 1);
        }
      } catch {}
      out.push({ id: `${pid}@${start}`, resume: at("--resume"), session: at("--session-id"), sources: at("--setting-sources"), settings: at("--settings"), cwd: (() => { try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return undefined; } })(), env: envKeys });
    } catch {}
  }
  return out;
}

function bindings(stateDir) {
  const found = [];
  const files = fs.readdirSync(stateDir, { recursive: true }).filter((f) => String(f).endsWith(".sqlite")).map((f) => path.join(stateDir, String(f)));
  for (const file of files) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      for (const { name } of db.prepare("select name from sqlite_master where type='table'").all()) {
        let rows = [];
        try { rows = db.prepare(`select * from "${name}"`).all(); } catch { continue; }
        for (const row of rows) {
          const text = Object.values(row).filter((v) => typeof v === "string").join("\n");
          if (!text.includes(KEY) || !text.includes("extraSystemPromptHash")) continue;
          const hash = text.match(/"extraSystemPromptHash"\s*:\s*"([^"]+)"/)?.[1];
          const sid = text.match(/"claude-cli"\s*:\s*\{[^}]*?"sessionId"\s*:\s*"([^"]+)"/)?.[1];
          found.push({ table: name, hash, sid });
        }
      }
    } catch (e) {
      console.log(`sqlite ${path.basename(file)}: ${e.message}`);
    } finally { db?.close(); }
  }
  return found;
}

function run(bin, args, env, timeout = 180_000) {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout, maxBuffer: 20e6 }, (error, stdout, stderr) => resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr }));
  });
}

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timeout: ${what}`);
}

let portSeq = 20100;
async function lane(name, runtime) {
  const root = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP ?? "/tmp", `proof-${name}-`));
  const home = path.join(root, "home");
  const stateDir = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  for (const d of [path.join(home, ".claude"), stateDir, workspace]) fs.mkdirSync(d, { recursive: true });
  const tg = telegramStub();
  const api = anthropicStub();
  const tgPort = await listen(tg.server);
  const apiPort = await listen(api.server);
  const base = `http://127.0.0.1:${apiPort}`;
  // The gateway starts Claude Code with ANTHROPIC_* cleared and user settings off, so only a wrapper can point it at the stub.
  const binDir = path.join(root, "bin");
  fs.mkdirSync(binDir);
  fs.writeFileSync(path.join(binDir, "claude"), `#!/bin/sh\nexport ANTHROPIC_BASE_URL=${base} ANTHROPIC_API_KEY=sk-ant-local-stub CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1\nunset CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR ANTHROPIC_AUTH_TOKEN\nexec "${CLAUDE}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "local-stub", refreshToken: "local-stub", expiresAt: Date.now() + 864e5, scopes: ["user:inference"], subscriptionType: "max" } }));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }));
  // The gateway clears ANTHROPIC_* and restricts setting sources; only managed settings still apply, so the stub address goes there.
  const managed = JSON.stringify({ env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: "sk-ant-local-stub", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } });
  if (process.env.GITHUB_ACTIONS !== "true") throw new Error("refusing to write /etc/claude-code outside CI");
  for (const args of [["mkdir", "-p", "/etc/claude-code"], ["tee", "/etc/claude-code/managed-settings.json"]]) {
    const r = spawnSync("sudo", ["-n", ...args], { input: args[0] === "tee" ? managed : undefined, stdio: ["pipe", "ignore", "inherit"] });
    if (r.status !== 0) throw new Error(`${name}: sudo ${args[0]} failed`);
  }
  // OpenClaw passes --setting-sources user, so user settings are read; this is what actually reaches the stub.
  fs.writeFileSync(path.join(home, ".claude/settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: "sk-ant-local-stub", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } }));
  const embedded = runtime === "embedded";
  const model = embedded ? "stub/claude-haiku-4-5" : "anthropic/claude-haiku-4-5";
  const port = portSeq++;
  const configPath = path.join(root, "openclaw.json");
  const gatewayLog = path.join(root, "gateway.log");
  fs.writeFileSync(configPath, JSON.stringify({
    gateway: { mode: "local", port, bind: "loopback", auth: { mode: "token", token: GWTOKEN }, controlUi: { enabled: false }, tools: { allow: ["sessions_send"] } },
    logging: { file: gatewayLog, level: "debug" },
    session: { dmScope: "per-channel-peer" },
    ...(embedded ? { models: { providers: { stub: { api: "anthropic-messages", baseUrl: base, apiKey: "sk-ant-local-stub", request: { allowPrivateNetwork: true }, models: [{ id: "claude-haiku-4-5", name: "stub", contextWindow: 200000, maxTokens: 8192 }] } } } } : {}),
    agents: {
      defaults: { workspace, skipBootstrap: true, model: { primary: model }, models: { [model]: embedded ? {} : { agentRuntime: { id: "claude-cli" } } } },
      entries: { main: {} },
    },
    plugins: { enabled: true, allow: ["telegram", "anthropic"], entries: { telegram: { enabled: true }, anthropic: { enabled: true } } },
    channels: { telegram: { enabled: true, botToken: TOKEN, apiRoot: `http://127.0.0.1:${tgPort}`, dmPolicy: "allowlist", allowFrom: [USER] } },
    update: { checkOnStart: false },
  }, null, 2));
  const env = { PATH: `${binDir}:${process.env.PATH}`, HOME: home, LANG: "C.UTF-8", TERM: "dumb", OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath };
  let gateway;
  let bin;
  const seen = new Map();
  const poll = setInterval(() => { for (const p of claudeProcesses()) if (!seen.has(p.id)) seen.set(p.id, { ...p, at: Date.now() }); }, 40);
  const start = async (b) => {
    bin = b;
    const log = fs.openSync(path.join(OUT, `${name}-gateway-stdout.log`), "a");
    gateway = spawn(bin, ["gateway", "--port", String(port)], { env, stdio: ["ignore", log, log] });
    gateway.on("exit", (code, sig) => { gateway.done = `${code}/${sig}`; });
    await waitFor(async () => {
      if (gateway.done) throw new Error(`${name}: gateway exited ${gateway.done}`);
      return await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false);
    }, 180_000, `${name}: gateway ready`);
    const before = tg.calls.getUpdates ?? 0;
    await waitFor(() => (tg.calls.getUpdates ?? 0) > before, 60_000, `${name}: telegram polling`);
  };
  const stop = async () => {
    gateway.kill("SIGTERM");
    await waitFor(() => gateway.done, 60_000, `${name}: gateway stop`);
  };
  const rows = [];
  let lastProc;
  let lastFp;
  const turn = async (kind, fire, label) => {
    const n = rows.length + 1;
    const known = new Set(seen.keys());
    const t0 = Date.now();
    const text = `Please answer briefly. PROOF-TURN-${n}`;
    const fired = await fire(text);
    const req = await waitFor(() => api.requests.find((r) => r.at >= t0 && r.marker === String(n) && r.tools > 0 && r.done), 150_000, `${name}: turn ${n} (${kind}) model request; fire=${JSON.stringify(fired ?? null).slice(0, 1500)}`);
    await sleep(5000);
    const spawned = [...seen.values()].filter((p) => !known.has(p.id));
    const bound = embedded ? [] : bindings(stateDir);
    const lastUser = req.messages.findLastIndex((m) => m.role === "user" && m.text.includes(`PROOF-TURN-${n}`));
    const turnText = req.messages.slice(lastUser).map((m) => m.text).join("\n");
    const row = {
      n, kind, label, system: sha(normalize(req.system, root)), systemChars: req.system.length, binding: bound[0]?.hash ? sha(bound[0].hash) : undefined, native: bound[0]?.sid ? sha(bound[0].sid) : undefined,
      process: embedded ? "-" : spawned.length ? (lastProc ? "restart" : "new") : "reused", spawns: spawned.length,
      resumed: spawned.length ? Boolean(spawned.at(-1).resume) : undefined,
      silentInSystem: /## Silent Replies/.test(req.system), silentInTurn: /## Silent Replies/.test(turnText),
      silenceLinesInSystem: silenceLines(req.system), silenceLinesInTurn: silenceLines(turnText),
      noReplyMentionsInTurn: (turnText.match(/NO_REPLY/g) ?? []).length, history: req.messages.length,
      requests: api.requests.filter((r) => r.at >= t0 && r.tools > 0).length,
    };
    if (!embedded) {
      const file = path.join(root, "fingerprints.jsonl");
      const seenFp = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((f) => f.at >= t0) : [];
      row.fpRecords = seenFp.length;
      const fp = seenFp.at(-1)?.fields;
      if (fp && lastFp) row.fpChanged = [...new Set([...Object.keys(fp), ...Object.keys(lastFp)])].filter((k) => fp[k] !== lastFp[k]).map((k) => `${k} (${lastFp[k] ?? "<missing>"} -> ${fp[k] ?? "<missing>"})`);
      lastFp = fp ?? lastFp;
    }
    if (spawned.length) lastProc = spawned.at(-1).id;
    rows.push(row);
    fs.writeFileSync(path.join(OUT, `${name}-turn${n}-system.txt`), normalize(req.system, root));
    fs.writeFileSync(path.join(OUT, `${name}-turn${n}-message.txt`), normalize(turnText, root));
    console.log(`${name} ${JSON.stringify(row)}`);
    return { row, req, turnText: normalize(turnText, root) };
  };
  const fires = {
    dm: (t) => void tg.dm(t),
    deliver: (t) => run(bin, ["agent", "--agent", "main", "--session-key", KEY, "--message", t, "--deliver"], env),
    sessionsSend: async (t) => {
      const r = await fetch(`http://127.0.0.1:${port}/tools/invoke`, { method: "POST", headers: { authorization: `Bearer ${GWTOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ tool: "sessions_send", sessionKey: "main", args: { sessionKey: KEY, message: t, timeoutSeconds: 60 } }) });
      return { status: r.status, body: (await r.text()).slice(0, 1000) };
    },
    scheduled: (t) => run(bin, ["cron", "add", "--name", "proof", "--agent", "main", "--at", "3s", "--session", `session:${KEY}`, "--message", t, "--announce", "--channel", "telegram", "--to", String(USER)], env),
  };
  return {
    name, root, env, rows, turn, fires, start, stop, tg,
    async finish() {
      clearInterval(poll);
      if (gateway && !gateway.done) await stop().catch(() => gateway.kill("SIGKILL"));
      tg.server.closeAllConnections(); tg.server.close();
      api.server.closeAllConnections(); api.server.close();
      if (fs.existsSync(gatewayLog)) fs.copyFileSync(gatewayLog, path.join(OUT, `${name}-gateway.log`));
      if (fs.existsSync(path.join(root, "fingerprints.jsonl"))) fs.copyFileSync(path.join(root, "fingerprints.jsonl"), path.join(OUT, `${name}-fingerprints.jsonl`));
      fs.writeFileSync(path.join(OUT, `${name}-requests.json`), JSON.stringify(api.requests.map((r) => ({ at: r.at, marker: r.marker, model: r.model, tools: r.tools, system: sha(r.system), messages: r.messages.length })), null, 1));
      fs.writeFileSync(path.join(OUT, `${name}-telegram.json`), JSON.stringify({ calls: tg.calls, sent: tg.sent }, null, 1));
      fs.writeFileSync(path.join(OUT, `${name}-rows.json`), JSON.stringify(rows, null, 1));
      fs.writeFileSync(path.join(OUT, `${name}-claude-procs.json`), JSON.stringify([...seen.values()].map((p) => ({ ...p, cwd: p.cwd && normalize(p.cwd, root) })), null, 1));
    },
  };
}

const results = {};
async function guarded(name, fn) {
  console.log(`\n=== ${name} ===`);
  try { results[name] = await fn(); } catch (e) { check(false, `${name}: ${e.stack ?? e}`); }
}

const sequence = [["dm", "Telegram DM"], ["deliver", "`openclaw agent --deliver`"], ["dm", "Telegram DM"], ["sessionsSend", "`sessions_send`"], ["dm", "Telegram DM"], ["scheduled", "scheduled turn"], ["dm", "Telegram DM"]];
const mixed = (name, bin) => guarded(name, async () => {
  const l = await lane(name, "claude-cli");
  try {
    await l.start(bin);
    for (const [k, label] of sequence) await l.turn(k, l.fires[k], label);
    return l.rows;
  } finally { await l.finish(); }
});
await mixed("main", process.env.MAIN_BIN);
await mixed("pr", process.env.CAND_BIN);

for (const [name, bin] of [["embedded-main", process.env.MAIN_BIN], ["embedded-pr", process.env.CAND_BIN]]) {
  await guarded(name, async () => {
    const l = await lane(name, "embedded");
    try {
      await l.start(bin);
      const systems = [];
      const turns = [];
      for (const [k, label] of [["dm", "Telegram DM"], ["deliver", "`openclaw agent --deliver`"]]) {
        const { req, turnText } = await l.turn(k, l.fires[k], label);
        systems.push(normalize(req.system, l.root));
        turns.push(turnText.replaceAll(/\w{3} \d{4}-\d\d-\d\d \d\d:\d\d \w+/g, "<time>"));
      }
      return { rows: l.rows, systems, turns };
    } finally { await l.finish(); }
  });
}

await guarded("upgrade", async () => {
  const l = await lane("upgrade", "claude-cli");
  try {
    await l.start(process.env.OLD_BIN);
    await l.turn("dm", l.fires.dm, "DM on v2026.12.16 with the earlier local patch");
    await l.turn("dm", l.fires.dm, "DM on v2026.12.16 with the earlier local patch");
    await l.stop();
    const doctor = await run(process.env.CAND_BIN, ["doctor", "--fix", "--non-interactive"], l.env, 300_000);
    console.log(`doctor exit ${doctor.code}`);
    fs.writeFileSync(path.join(OUT, "upgrade-doctor.txt"), doctor.stdout + doctor.stderr);
    await l.start(process.env.CAND_BIN);
    await l.turn("dm", l.fires.dm, "first DM after upgrade");
    await l.turn("deliver", l.fires.deliver, "`openclaw agent --deliver`");
    await l.turn("dm", l.fires.dm, "Telegram DM");
    return l.rows;
  } finally { await l.finish(); }
});

// ---------- report ----------
const table = (rows) => {
  const names = { system: new Map(), binding: new Map(), native: new Map() };
  const id = (kind, prefix, v) => { if (!v) return "?"; const m = names[kind]; if (!m.has(v)) m.set(v, `${prefix}${m.size + 1}`); return m.get(v); };
  return ["| Turn | System prompt | Binding | Native session | Claude process | Silent Replies in |", "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.label} | ${id("system", "S", r.system)} | ${id("binding", "B", r.binding)} | ${id("native", "N", r.native)} | ${r.process}${r.resumed ? " (resumed)" : ""} | ${[r.silentInSystem && "system prompt", r.silentInTurn && "turn"].filter(Boolean).join(" + ") || "-"} |`)].join("\n");
};
let md = "";
for (const k of ["main", "pr", "upgrade"]) if (results[k]) md += `\n### ${k}\n\n${table(results[k])}\n\nFingerprint fields that changed since the previous turn:\n\n${results[k].map((r) => `- ${r.n}. ${r.label}: ${r.n === 1 ? "first turn" : r.fpChanged ? r.fpChanged.join(", ") || "none" : "not recorded"}`).join("\n")}\n`;
const uniq = (rows, f) => new Set(rows.map((r) => r[f])).size;
const pr = results.pr;
for (const k of ["main", "pr", "upgrade"]) {
  if (!results[k]) continue;
  check(results[k].every((r) => r.fpRecords > 0), `${k}: fingerprint fields recorded for every turn`);
  check(results[k].slice(1).every((r) => (r.process === "reused") === (r.fpChanged?.length === 0) || r.label.includes("after upgrade")), `${k}: Claude restarts exactly when a fingerprint field changed`);
}
if (pr) {
  check(uniq(pr, "system") === 1, "pr: one system prompt for all seven turns");
  check(uniq(pr, "binding") === 1 && pr[0].binding, "pr: one binding hash for all seven turns");
  check(uniq(pr, "native") === 1 && pr[0].native, "pr: one native session");
  check(pr[1].process === "reused" && pr[2].process === "reused", "pr: agent --deliver and the next DM keep the warm process");
  check(!pr.some((r) => r.silentInSystem), "pr: no Silent Replies section in the system prompt");
  check(pr[1].silentInTurn && !pr[0].silentInTurn, "pr: the deliver turn carries Silent Replies, the DM does not");
  check(pr.every((r) => r.silenceLinesInSystem.length === 0), "pr: no silence-dependent messaging line in the system prompt");
  pr.forEach((r, i) => check(JSON.stringify(r.silenceLinesInTurn) === JSON.stringify(results.main[i].silenceLinesInSystem) && r.silenceLinesInTurn.length > 0, `pr: ${r.label} carries the messaging lines that main has in the system prompt (${r.silenceLinesInTurn.length} vs ${results.main[i].silenceLinesInSystem.length})`));
}
const em = results["embedded-main"]; const ep = results["embedded-pr"];
if (em && ep) {
  check(!ep.rows[0].silentInSystem, "embedded pr: DM has no Silent Replies section");
  check(ep.rows[1].silentInSystem === em.rows[1].silentInSystem, "embedded: deliver turn matches main on Silent Replies");
  ep.turns.forEach((t, i) => check(t === em.turns[i], `embedded: ${ep.rows[i].label} turn text is identical to main`));
  ep.systems.forEach((s, i) => check(s === em.systems[i], `embedded: ${ep.rows[i].label} system prompt is identical to main (${s.length} vs ${em.systems[i].length} chars)`));
}
const up = results.upgrade;
if (up) {
  check(uniq(up, "native") === 1 && up[0].native, "upgrade: same native session across the upgrade");
  check(up[2].resumed === true, "upgrade: first turn resumes the saved native session");
  check(up[2].binding === up[3].binding && up[3].binding === up[4].binding, "upgrade: binding hash changes at most once");
  check(up[3].process === "reused" && up[4].process === "reused", "upgrade: later turns keep the warm process");
}
console.log(md);
fs.writeFileSync(path.join(OUT, "report.md"), md);
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 1));
console.log(failures.length ? `\n${failures.length} FAILED` : "\nALL PASSED");
process.exit(failures.length ? 1 : 0);
