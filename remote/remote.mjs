#!/usr/bin/env node
/**
 * remote/remote.mjs — see this desktop from any browser, with nothing installed on the viewer.
 *
 *   claudbot remote             status: what's up, the link, the safety checks
 *   claudbot remote on          start the viewer + tunnel now
 *   claudbot remote off         stop both (TightVNC itself keeps running, loopback-only)
 *   claudbot remote autostart   keep it up: at logon + a 10-min heartbeat that restarts what died
 *     uninstall                 stop doing that (and turn it off)
 *   claudbot remote run         one heartbeat (what the task runs)
 *
 * ── The chain ────────────────────────────────────────────────────────────────
 *
 *   TightVNC service  127.0.0.1:5900   VNC password; LoopbackOnly; HTTP viewer off; no firewall rule
 *   websockify+noVNC  127.0.0.1:6080   turns VNC into a web page; loopback only
 *   devtunnel host    outbound only    Microsoft relay → https://<id>-6080.<region>.devtunnels.ms
 *
 * Nothing listens on a LAN address and no router port is opened; the desktop only
 * dials out. The viewer must pass GitHub login as the tunnel OWNER (access list
 * "Owner only") and then the VNC password. TLS ends at Microsoft's relay — same
 * trust model as Chrome Remote Desktop's Google relay.
 *
 * ── Safety gates (checked before every host, refuses rather than degrades) ──
 *
 *   - the tunnel's access list must still be "Owner only" — never anonymous
 *   - nothing may be listening on 5900/6080 on a non-loopback address
 *
 * Desktop-only, Windows-only. Runs no model: zero cost to the Claude plan.
 * Same windowless-task scheme as tunnel/watchdog.mjs and widgets/autostart.mjs.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync, unlinkSync, openSync, readdirSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { appDir } from "../portable/paths.mjs";

const ROOT     = appDir();
const OUT_DIR  = path.join(ROOT, ".claudbot", "remote");
const NOVNC    = path.join(OUT_DIR, "novnc");
const SELF     = path.join(ROOT, "remote", "remote.mjs");
const SHIM     = path.join(OUT_DIR, "heartbeat.vbs");
const TASK_XML = path.join(OUT_DIR, "heartbeat.xml");
const LOG      = path.join(OUT_DIR, "remote.log");
const WS_LOG   = path.join(OUT_DIR, "websockify.log");
const DT_LOG   = path.join(OUT_DIR, "devtunnel.log");

const TUNNEL    = "desktop-screen";
const VNC_PORT  = 5900;
const WEB_PORT  = 6080;
const TASK_NAME = "\\Claudbot\\RemoteScreen";
const INTERVAL  = "PT10M";
const NOVNC_TAG = "v1.6.0";

const SYS32      = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const WSCRIPT    = path.join(SYS32, "wscript.exe");
const SCHTASKS   = path.join(SYS32, "schtasks.exe");
const WHERE      = path.join(SYS32, "where.exe");
const POWERSHELL = path.join(SYS32, "WindowsPowerShell", "v1.0", "powershell.exe");

const LOG_CAP = 256 * 1024;

// ─── logging ─────────────────────────────────────────────────────────────────

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    if (existsSync(LOG) && statSync(LOG).size > LOG_CAP) {
      const keep = readFileSync(LOG, "utf8").slice(-LOG_CAP / 2);
      writeFileSync(LOG, keep.slice(keep.indexOf("\n") + 1));
    }
    writeFileSync(LOG, line, { flag: "a" });
  } catch { /* still has a job to do */ }
  if (process.stdout.isTTY) console.log(`[remote] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ps = (cmd) => spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", cmd],
  { encoding: "utf8", windowsHide: true, timeout: 30_000 }).stdout ?? "";

// ─── finding the tools ───────────────────────────────────────────────────────

function which(name) {
  const r = spawnSync(WHERE, [name], { encoding: "utf8", windowsHide: true });
  return (r.stdout ?? "").split(/\r?\n/).map((s) => s.trim())
    .find((p) => p && existsSync(p) && !/\\WindowsApps\\/i.test(p)) ?? null;
}

function devtunnelExe() {
  const onPath = which("devtunnel");
  if (onPath) return onPath;
  // winget's user-scope install; PATH only picks it up in shells opened afterwards.
  const pkgs = path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Packages");
  if (!existsSync(pkgs)) return null;
  const dir = readdirSync(pkgs).find((d) => d.startsWith("Microsoft.devtunnel_"));
  const exe = dir && path.join(pkgs, dir, "devtunnel.exe");
  return exe && existsSync(exe) ? exe : null;
}

const pythonExe = () => which("python") ?? which("py");

function devtunnel(...args) {
  const exe = devtunnelExe();
  if (!exe) return { status: 127, out: "devtunnel not installed (winget install Microsoft.devtunnel)" };
  const r = spawnSync(exe, args, { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return { status: r.status, out: ((r.stdout ?? "") + (r.stderr ?? "")).trim() };
}

// ─── state ───────────────────────────────────────────────────────────────────

/** Is something accepting connections on 127.0.0.1:port? */
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(2000);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

/** Listening sockets on our ports, as "addr:port" strings. */
function listeners() {
  return ps(`Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ` +
            `Where-Object { $_.LocalPort -in ${VNC_PORT},${WEB_PORT} } | ` +
            `ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }`)
    .split(/\s+/).filter(Boolean);
}

const exposedListeners = () => listeners().filter((l) => !/^(127\.0\.0\.1|::1):/.test(l));

/** pids of our processes, matched by command line. */
function pidsOf(kind) {
  const filter = kind === "websockify"
    ? `$_.Name -match '^pythonw?\\.exe$' -and $_.CommandLine -match 'websockify' -and $_.CommandLine -match '${WEB_PORT}'`
    : `$_.Name -eq 'devtunnel.exe' -and $_.CommandLine -match 'host' -and $_.CommandLine -match '${TUNNEL}'`;
  return ps(`Get-CimInstance Win32_Process | Where-Object { ${filter} } | ForEach-Object { $_.ProcessId }`)
    .split(/\s+/).filter(Boolean).map(Number);
}

const vncService = () => ps("(Get-Service tvnserver -ErrorAction SilentlyContinue).Status").trim() || "not installed";

function tunnelUrl() {
  const m = existsSync(DT_LOG) && readFileSync(DT_LOG, "utf8").match(/Connect via browser:\s*(\S+)/);
  if (m) return `${m[1].replace(/\/$/, "")}/vnc.html`;
  const s = devtunnel("show", TUNNEL).out.match(/https:\/\/\S+devtunnels\.ms\/?/);
  return s ? `${s[0].replace(/\/$/, "")}/vnc.html` : null;
}

// ─── safety gates ────────────────────────────────────────────────────────────

function gates() {
  const problems = [];
  const acl = devtunnel("access", "list", TUNNEL);
  if (acl.status !== 0) problems.push(`can't read the tunnel's access list: ${acl.out.split("\n")[0]}`);
  else if (!/Owner only/i.test(acl.out) || /anonymous/i.test(acl.out))
    problems.push(`tunnel access is no longer owner-only:\n${acl.out}`);
  const exposed = exposedListeners();
  if (exposed.length) problems.push(`listening on a non-loopback address: ${exposed.join(", ")}`);
  return problems;
}

// ─── setup (idempotent) ──────────────────────────────────────────────────────

function ensureNovnc() {
  if (existsSync(path.join(NOVNC, "vnc.html"))) return true;
  log(`fetching noVNC ${NOVNC_TAG}`);
  const r = spawnSync("git", ["clone", "--depth", "1", "--branch", NOVNC_TAG, "https://github.com/novnc/noVNC.git", NOVNC],
    { encoding: "utf8", windowsHide: true });
  return r.status === 0;
}

function ensureTunnel() {
  const show = devtunnel("show", TUNNEL);
  if (show.status === 0) {
    // Push the expiry out on every heartbeat so the link never lapses.
    devtunnel("update", TUNNEL, "--expiration", "30d");
    return true;
  }
  if (/not logged in|login/i.test(show.out)) { log("devtunnel is not logged in — run: devtunnel user login -g"); return false; }
  log(`tunnel ${TUNNEL} missing — recreating it (the link will change)`);
  const c = devtunnel("create", TUNNEL, "--description", "home desktop screen (noVNC)");
  const p = devtunnel("port", "create", TUNNEL, "-p", String(WEB_PORT), "--protocol", "http");
  if (c.status !== 0 || p.status !== 0) { log(`create failed: ${c.out} ${p.out}`); return false; }
  return true;
}

// ─── up / down ───────────────────────────────────────────────────────────────

function launch(exe, args, logFile) {
  mkdirSync(OUT_DIR, { recursive: true });
  const fd = openSync(logFile, "w");
  const child = spawn(exe, args, { detached: true, stdio: ["ignore", fd, fd], windowsHide: true, cwd: OUT_DIR });
  child.unref();
  return child.pid;
}

async function up() {
  if (vncService() !== "Running") { log(`TightVNC service is ${vncService()} — nothing to show`); return 1; }
  if (!ensureNovnc()) { log("noVNC missing and couldn't be fetched"); return 1; }
  if (!ensureTunnel()) return 1;

  const problems = gates();
  if (problems.length) {
    down({ quiet: true });
    log(`REFUSING to host — ${problems.join("; ")}`);
    return 1;
  }

  if (!(await portOpen(WEB_PORT))) {
    const py = pythonExe();
    if (!py) { log("no python on PATH for websockify"); return 1; }
    const pid = launch(py, ["-m", "websockify", "--web", NOVNC, `127.0.0.1:${WEB_PORT}`, `127.0.0.1:${VNC_PORT}`], WS_LOG);
    log(`started websockify (pid ${pid})`);
    await sleep(2000);
    if (!(await portOpen(WEB_PORT))) { log(`websockify didn't come up — see ${WS_LOG}`); return 1; }
  }

  if (pidsOf("devtunnel").length === 0) {
    const pid = launch(devtunnelExe(), ["host", TUNNEL], DT_LOG);
    log(`started tunnel host (pid ${pid})`);
    for (let i = 0; i < 20; i++) {
      await sleep(1500);
      if (existsSync(DT_LOG) && /Ready to accept connections/.test(readFileSync(DT_LOG, "utf8"))) break;
    }
    if (!/Ready to accept connections/.test(readFileSync(DT_LOG, "utf8"))) {
      log(`tunnel host not ready — see ${DT_LOG}`); return 1;
    }
  }

  log(`up — ${tunnelUrl() ?? "(link unknown)"}`);
  return 0;
}

function down({ quiet = false } = {}) {
  const pids = [...pidsOf("devtunnel"), ...pidsOf("websockify")];
  if (pids.length) ps(`Stop-Process -Id ${pids.join(",")} -Force -ErrorAction SilentlyContinue`);
  if (!quiet) log(pids.length ? `stopped (pids ${pids.join(", ")})` : "already off");
}

// ─── the task (same scheme as tunnel/watchdog.mjs) ───────────────────────────

const xmlEscape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function writeShim() {
  const cmdline = `"${process.execPath}" "${SELF}" run`;
  const vbs = [
    "' GENERATED by remote/remote.mjs - do not edit.",
    "' One remote-screen heartbeat with no console window.",
    "' Re-run `claudbot remote autostart` after moving the checkout.",
    `CreateObject("WScript.Shell").Run "${cmdline.replace(/"/g, '""')}", 0, False`,
    "",
  ].join("\r\n");
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(SHIM, vbs, "ascii");
}

function writeTaskXml() {
  const user = `${process.env.USERDOMAIN ?? ""}\\${process.env.USERNAME ?? ""}`;
  const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Author>Claudbot</Author>
    <Description>Keeps the private remote-screen tunnel (noVNC over a dev tunnel) up: at logon and every 10 min, restarts whatever died. Refuses to host if the tunnel stops being owner-only. Generated by remote/remote.mjs.</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlEscape(user)}</UserId>
      <Delay>PT1M</Delay>
    </LogonTrigger>
    <TimeTrigger>
      <Enabled>true</Enabled>
      <StartBoundary>2020-01-01T00:00:00</StartBoundary>
      <Repetition>
        <Interval>${INTERVAL}</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(WSCRIPT)}</Command>
      <Arguments>${xmlEscape(`"${SHIM}"`)}</Arguments>
      <WorkingDirectory>${xmlEscape(ROOT)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
  writeFileSync(TASK_XML, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]));
}

const schtasks = (...args) => spawnSync(SCHTASKS, args, { encoding: "utf8", windowsHide: true });
const taskRegistered = () => schtasks("/Query", "/TN", TASK_NAME).status === 0;

async function autostart() {
  writeShim();
  writeTaskXml();
  const r = schtasks("/Create", "/TN", TASK_NAME, "/XML", TASK_XML, "/F");
  if (r.status !== 0) { console.error(`[remote] registering the task failed:\n${r.stdout}${r.stderr}`); return 1; }
  log(`autostart: registered ${TASK_NAME} (logon + every 10 min)`);
  return up();
}

function unautostart() {
  if (taskRegistered()) schtasks("/Delete", "/TN", TASK_NAME, "/F");
  for (const f of [SHIM, TASK_XML]) if (existsSync(f)) { try { unlinkSync(f); } catch { /* leave */ } }
  log(`autostart: removed ${TASK_NAME}`);
  down();
}

// ─── status ──────────────────────────────────────────────────────────────────

async function status() {
  const ok = (b) => (b ? "✓" : "✗");
  const vnc = vncService();
  const web = await portOpen(WEB_PORT);
  const host = pidsOf("devtunnel").length > 0;
  const problems = gates();
  const exposed = exposedListeners();
  console.log("");
  console.log(`  ${ok(vnc === "Running")} TightVNC     ${vnc}  (127.0.0.1:${VNC_PORT}, password required)`);
  console.log(`  ${ok(web)} noVNC        ${web ? `serving on 127.0.0.1:${WEB_PORT}` : "off"}`);
  console.log(`  ${ok(host)} tunnel       ${host ? "hosting" : "off"}  (${TUNNEL})`);
  console.log(`  ${ok(!problems.some((p) => /access/.test(p)))} access       ${problems.find((p) => /access/.test(p)) ?? "owner only — GitHub login as you"}`);
  console.log(`  ${ok(!exposed.length)} exposure     ${exposed.length ? `LAN-reachable: ${exposed.join(", ")}` : "loopback only, nothing on the LAN"}`);
  console.log(`  ${ok(taskRegistered())} autostart    ${taskRegistered() ? `${TASK_NAME} (logon + every 10 min)` : "off — claudbot remote autostart"}`);
  if (host || web) console.log(`\n  link  ${tunnelUrl() ?? "(unknown)"}`);
  if (existsSync(LOG)) {
    console.log(`\n  ${LOG}`);
    for (const l of readFileSync(LOG, "utf8").trimEnd().split("\n").slice(-4)) console.log(`    ${l}`);
  }
  console.log("");
}

// ─── entry ───────────────────────────────────────────────────────────────────

if (process.platform !== "win32") {
  console.error("[remote] Windows only.");
  process.exit(1);
}

const [verb = "status", sub] = process.argv.slice(2);
switch (verb) {
  case "status": await status(); break;
  case "on":
    // Undo a previous `off`: the heartbeat goes back to keeping it up.
    if (taskRegistered()) schtasks("/Change", "/TN", TASK_NAME, "/ENABLE");
    process.exitCode = await up();
    break;
  case "run":    process.exitCode = await up(); break;
  case "off":
    // Pause the heartbeat too, or it would bring everything back within 10 minutes.
    if (taskRegistered()) { schtasks("/Change", "/TN", TASK_NAME, "/DISABLE"); log("autostart paused until `claudbot remote on`"); }
    down();
    break;
  case "autostart":
    if (sub === "uninstall") unautostart();
    else process.exitCode = await autostart();
    break;
  default:
    console.error(`[remote] Unknown verb "${verb}". Use: status | on | off | autostart [uninstall]`);
    process.exit(1);
}
