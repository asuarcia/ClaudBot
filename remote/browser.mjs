#!/usr/bin/env node
/**
 * remote/browser.mjs — a browser that runs on this PC, used from another machine's tab.
 *
 *   claudbot browser          status + link
 *   claudbot browser on       start it (windowless, in the background)
 *   claudbot browser off      stop it (the profile — logins, cookies — is kept)
 *   claudbot browser serve    run in the foreground (what `on` detaches)
 *
 * ── How it works ────────────────────────────────────────────────────────────
 *
 *   headless Chrome   127.0.0.1:9333   own profile under .claudbot/remote/browser-profile
 *   this server       127.0.0.1:4810   one page + one WebSocket
 *
 * Only the page viewport is streamed (CDP Page.startScreencast, JPEG), and only
 * when it changes — no desktop capture, no VNC, no codec. The viewport is sized
 * to the viewer's window, so pages lay out for the laptop's screen. Frames are
 * acked by the viewer after it draws them, so a slow link drops frames instead
 * of queueing them (that queue is what makes remote screens feel laggy).
 * Mouse, wheel and keys go back as CDP Input events; paste goes in as text and
 * Ctrl+C copies the remote selection into the viewer's clipboard.
 *
 * Loopback only. To use it from the laptop, forward port 4810 over the VS Code
 * tunnel (Ports tab) — that forward is private to the tunnel owner.
 *
 * Desktop-only, Windows-first. Runs no model: zero cost to the Claude plan.
 */

import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync, statSync, openSync } from "node:fs";
import { appDir } from "../portable/paths.mjs";

const ROOT     = appDir();
const OUT_DIR  = path.join(ROOT, ".claudbot", "remote");
const PROFILE  = path.join(OUT_DIR, "browser-profile");
const PIDFILE  = path.join(OUT_DIR, "browser.pid");
const LOG      = path.join(OUT_DIR, "browser.log");
const SELF     = path.join(ROOT, "remote", "browser.mjs");

const PORT      = Number(process.env.CLAUDBOT_BROWSER_PORT ?? 4810);
const CDP_PORT  = Number(process.env.CLAUDBOT_BROWSER_CDP_PORT ?? 9333);
const HOME_URL  = "https://www.google.com/";
const LOG_CAP   = 256 * 1024;
const SYS32     = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");

// ─── small helpers ───────────────────────────────────────────────────────────

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  try {
    mkdirSync(OUT_DIR, { recursive: true });
    if (existsSync(LOG) && statSync(LOG).size > LOG_CAP) {
      const keep = readFileSync(LOG, "utf8").slice(-LOG_CAP / 2);
      writeFileSync(LOG, keep.slice(keep.indexOf("\n") + 1));
    }
    writeFileSync(LOG, line, { flag: "a" });
  } catch { /* logging is best-effort */ }
  if (process.stdout.isTTY) console.log(`[browser] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(1500);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

function chromeExe() {
  const env = process.env;
  const candidates = [
    env.CLAUDBOT_BROWSER_EXE,
    path.join(env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
  ];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

function readPid() {
  try { return Number(readFileSync(PIDFILE, "utf8").trim()) || null; } catch { return null; }
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// ─── minimal WebSocket server (RFC 6455, just what one viewer needs) ─────────

function wsAccept(req, socket) {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return null; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
               `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);

  const ws = { socket, open: true, onmessage: () => {}, onclose: () => {} };
  let buf = Buffer.alloc(0);
  let frag = [];

  ws.send = (data) => {
    if (!ws.open) return;
    const binary = Buffer.isBuffer(data);
    const payload = binary ? data : Buffer.from(String(data));
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
    else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    head[0] = 0x80 | (binary ? 0x2 : 0x1);
    socket.write(head); socket.write(payload);
  };
  ws.close = () => {
    if (!ws.open) return;
    ws.open = false;
    try { socket.end(Buffer.from([0x88, 0x00])); } catch {}
    ws.onclose();
  };

  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const maskOff = off; if (masked) off += 4;
      if (buf.length < off + len) return;
      const data = Buffer.from(buf.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) data[i] ^= buf[maskOff + (i & 3)];
      buf = buf.subarray(off + len);

      if (op === 0x8) { ws.close(); return; }
      if (op === 0x9) { const p = Buffer.alloc(2 + data.length); p[0] = 0x8a; p[1] = data.length; data.copy(p, 2); socket.write(p); continue; }
      if (op === 0xa) continue;
      frag.push(data);
      if (fin) { const msg = Buffer.concat(frag).toString("utf8"); frag = []; try { ws.onmessage(msg); } catch (e) { log(`viewer message error: ${e.message}`); } }
    }
  });
  socket.on("close", () => { if (ws.open) { ws.open = false; ws.onclose(); } });
  socket.on("error", () => {});
  return ws;
}

// ─── Chrome over CDP ─────────────────────────────────────────────────────────

class Browser {
  constructor() {
    this.id = 0;
    this.pending = new Map();
    this.tabs = new Map();        // targetId → { targetId, sessionId, url, title }
    this.active = null;           // targetId
    this.viewer = null;           // ws
    this.size = { w: 1280, h: 800, dpr: 1 };
    this.quality = 70;
    this.lastFrame = null;        // { sessionId, ack } awaiting the viewer
    this.ua = null;
  }

  async launch() {
    const exe = chromeExe();
    if (!exe) throw new Error("no Chrome or Edge found");
    mkdirSync(PROFILE, { recursive: true });
    if (await portOpen(CDP_PORT)) throw new Error(`port ${CDP_PORT} is already taken`);
    this.proc = spawn(exe, [
      "--headless=new",
      `--remote-debugging-port=${CDP_PORT}`,
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${PROFILE}`,
      "--no-first-run", "--no-default-browser-check",
      "--disable-features=Translate,MediaRouter",
      "--window-size=1280,800",
      "about:blank",
    ], { stdio: "ignore", windowsHide: true });
    this.proc.on("exit", (code) => { log(`chrome exited (${code})`); process.exit(1); });

    let info;
    for (let i = 0; i < 60 && !info; i++) {
      await sleep(250);
      try { info = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); } catch {}
    }
    if (!info) throw new Error("chrome never opened its debugging port");
    // Headless announces itself in the UA, and some sites refuse it.
    const ver = String(info.Browser).split("/")[1] ?? "131.0.0.0";
    this.ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${ver} Safari/537.36`;
    // ...and in the client hints (sec-ch-ua), which is what Google actually checks.
    const major = ver.split(".")[0];
    const brand = /msedge/i.test(exe) ? "Microsoft Edge" : "Google Chrome";
    this.uaMeta = {
      brands: [{ brand, version: major }, { brand: "Chromium", version: major }, { brand: "Not_A Brand", version: "24" }],
      fullVersionList: [{ brand, version: ver }, { brand: "Chromium", version: ver }, { brand: "Not_A Brand", version: "24.0.0.0" }],
      platform: "Windows", platformVersion: "15.0.0", architecture: "x86", model: "", mobile: false, bitness: "64",
    };

    this.cdp = new WebSocket(info.webSocketDebuggerUrl);
    await new Promise((res, rej) => { this.cdp.onopen = res; this.cdp.onerror = rej; });
    this.cdp.onmessage = (e) => this.onCdp(JSON.parse(e.data));
    this.cdp.onclose = () => { log("cdp closed"); process.exit(1); };

    await this.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfos } = await this.send("Target.getTargets");
    for (const t of targetInfos) if (t.type === "page") await this.attach(t);
    const first = [...this.tabs.keys()][0];
    if (first) { await this.activate(first); this.navigate(HOME_URL); }
    else await this.newTab(HOME_URL);
    log(`chrome up (${path.basename(exe)} ${ver})`);
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.cdp.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }

  onCdp(m) {
    if (m.id) {
      const p = this.pending.get(m.id); this.pending.delete(m.id);
      if (!p) return;
      m.error ? p.reject(new Error(`${p.method}: ${m.error.message}`)) : p.resolve(m.result);
      return;
    }
    const { method, params, sessionId } = m;
    switch (method) {
      case "Target.targetCreated":
        if (params.targetInfo.type === "page") {
          this.attach(params.targetInfo).then(() => {
            // A page that opens a tab (target=_blank, window.open) — follow it.
            if (params.targetInfo.openerId) this.activate(params.targetInfo.targetId);
          }).catch((e) => log(e.message));
        }
        break;
      case "Target.targetInfoChanged": {
        const t = this.tabs.get(params.targetInfo.targetId);
        if (t) { t.url = params.targetInfo.url; t.title = params.targetInfo.title; this.pushTabs(); }
        break;
      }
      case "Target.targetDestroyed":
        if (this.tabs.delete(params.targetId)) {
          if (this.active === params.targetId) {
            this.active = null;
            const next = [...this.tabs.keys()].at(-1);
            next ? this.activate(next) : this.newTab(HOME_URL);
          }
          this.pushTabs();
        }
        break;
      case "Page.screencastFrame": {
        const tab = this.tabs.get(this.active);
        if (!tab || tab.sessionId !== sessionId || !this.viewer) {
          this.send("Page.screencastFrameAck", { sessionId: params.sessionId }, sessionId).catch(() => {});
          return;
        }
        this.lastFrame = { cdpSession: sessionId, ack: params.sessionId };
        this.viewer.send(Buffer.from(params.data, "base64"));
        break;
      }
      case "Page.javascriptDialogOpening":
        if (this.viewer) this.viewer.send(JSON.stringify({ t: "dialog", sessionId, ...params }));
        else this.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
        break;
    }
  }

  async attach(info) {
    if (this.tabs.has(info.targetId)) return;
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: info.targetId, flatten: true });
    this.tabs.set(info.targetId, { targetId: info.targetId, sessionId, url: info.url, title: info.title });
    await Promise.all([
      this.send("Page.enable", {}, sessionId),
      this.send("Network.setUserAgentOverride", { userAgent: this.ua, userAgentMetadata: this.uaMeta }, sessionId),
    ]).catch(() => {});
    this.pushTabs();
  }

  async applySize(tab) {
    const { w, h, dpr } = this.size;
    await this.send("Emulation.setDeviceMetricsOverride",
      { width: w, height: h, deviceScaleFactor: dpr, mobile: false }, tab.sessionId).catch(() => {});
  }

  async startCast(tab) {
    const { w, h, dpr } = this.size;
    this.lastFrame = null;
    await this.send("Page.startScreencast", {
      format: "jpeg", quality: this.quality,
      maxWidth: Math.round(w * dpr), maxHeight: Math.round(h * dpr), everyNthFrame: 1,
    }, tab.sessionId).catch((e) => log(e.message));
  }

  async activate(targetId) {
    const next = this.tabs.get(targetId);
    if (!next) return;
    const prev = this.tabs.get(this.active);
    if (prev && prev !== next) await this.send("Page.stopScreencast", {}, prev.sessionId).catch(() => {});
    this.active = targetId;
    await this.send("Target.activateTarget", { targetId }).catch(() => {});
    await this.applySize(next);
    if (this.viewer) await this.startCast(next);
    this.pushTabs();
  }

  async newTab(url) {
    const { targetId } = await this.send("Target.createTarget", { url: Browser.toUrl(url) ?? "about:blank" });
    for (let i = 0; i < 40 && !this.tabs.has(targetId); i++) await sleep(25);
    if (!this.tabs.has(targetId)) await this.attach({ targetId, url, title: "" });
    await this.activate(targetId);
  }

  get tab() { return this.tabs.get(this.active); }

  /** What the address bar typed → a URL Chrome will load (bare words search Google). */
  static toUrl(input) {
    const s = String(input ?? "").trim();
    if (!s) return null;
    if (/^(about|chrome|data|file):/i.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
    if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(s)) return "http://" + s;
    if (/^[^\s]+\.[a-z]{2,}(:\d+)?(\/.*)?$/i.test(s)) return "https://" + s;
    return "https://www.google.com/search?q=" + encodeURIComponent(s);
  }

  navigate(input) {
    const tab = this.tab, url = Browser.toUrl(input);
    if (tab && url) this.send("Page.navigate", { url }, tab.sessionId).catch((e) => log(e.message));
  }

  async history(delta) {
    const tab = this.tab; if (!tab) return;
    const { currentIndex, entries } = await this.send("Page.getNavigationHistory", {}, tab.sessionId);
    const entry = entries[currentIndex + delta];
    if (entry) await this.send("Page.navigateToHistoryEntry", { entryId: entry.id }, tab.sessionId);
  }

  pushTabs() {
    if (!this.viewer) return;
    this.viewer.send(JSON.stringify({
      t: "tabs", active: this.active,
      tabs: [...this.tabs.values()].map(({ targetId, url, title }) => ({ id: targetId, url, title })),
    }));
  }

  // ── viewer ──

  async connect(ws) {
    if (this.viewer) { log("new viewer took over"); this.viewer.close(); }
    this.viewer = ws;
    ws.onclose = () => {
      if (this.viewer !== ws) return;
      this.viewer = null;
      const tab = this.tab;
      if (tab) this.send("Page.stopScreencast", {}, tab.sessionId).catch(() => {});
    };
    ws.onmessage = (raw) => this.onViewer(JSON.parse(raw));
    this.pushTabs();
    log("viewer connected");
  }

  async onViewer(m) {
    const tab = this.tab;
    const sid = tab?.sessionId;
    switch (m.t) {
      case "size": {
        const w = Math.max(200, Math.min(3840, m.w | 0)), h = Math.max(150, Math.min(2160, m.h | 0));
        const dpr = Math.max(0.5, Math.min(2, Number(m.dpr) || 1));
        if (m.quality) this.quality = Math.max(20, Math.min(95, m.quality | 0));
        this.size = { w, h, dpr };
        if (tab) { await this.applySize(tab); await this.send("Page.stopScreencast", {}, sid).catch(() => {}); await this.startCast(tab); }
        break;
      }
      case "ack":
        if (this.lastFrame) {
          const f = this.lastFrame; this.lastFrame = null;
          this.send("Page.screencastFrameAck", { sessionId: f.ack }, f.cdpSession).catch(() => {});
        }
        break;
      case "mouse":
        if (sid) this.send("Input.dispatchMouseEvent", {
          type: m.type, x: m.x, y: m.y, button: m.button ?? "none", buttons: m.buttons ?? 0,
          clickCount: m.clickCount ?? 0, modifiers: m.mods ?? 0,
          ...(m.type === "mouseWheel" ? { deltaX: m.dx ?? 0, deltaY: m.dy ?? 0 } : {}),
        }, sid).catch(() => {});
        break;
      case "key": {
        if (!sid) break;
        const base = { key: m.key, code: m.code, windowsVirtualKeyCode: m.keyCode, nativeVirtualKeyCode: m.keyCode,
                       modifiers: m.mods ?? 0, location: m.location ?? 0, autoRepeat: !!m.repeat };
        if (m.down) {
          const ctrlish = (m.mods & 2) || (m.mods & 4);
          const text = m.key === "Enter" ? "\r" : (m.key.length === 1 && !ctrlish ? m.key : "");
          await this.send("Input.dispatchKeyEvent",
            text ? { ...base, type: "keyDown", text, unmodifiedText: text } : { ...base, type: "rawKeyDown" }, sid).catch(() => {});
        } else {
          await this.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" }, sid).catch(() => {});
        }
        break;
      }
      case "text":
        if (sid && m.text) this.send("Input.insertText", { text: m.text }, sid).catch(() => {});
        break;
      case "copy": {
        if (!sid) break;
        const expr = `(() => { const a = document.activeElement;
          if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA") && typeof a.selectionStart === "number")
            return a.value.slice(a.selectionStart, a.selectionEnd);
          return String(getSelection()); })()`;
        const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sid).catch(() => null);
        const text = r?.result?.value ?? "";
        if (text) this.viewer?.send(JSON.stringify({ t: "clip", text }));
        break;
      }
      case "navigate": this.navigate(m.url); break;
      case "back": this.history(-1).catch(() => {}); break;
      case "forward": this.history(1).catch(() => {}); break;
      case "reload": if (sid) this.send("Page.reload", {}, sid).catch(() => {}); break;
      case "newtab": this.newTab(m.url || HOME_URL).catch((e) => log(e.message)); break;
      case "switch": this.activate(m.id).catch(() => {}); break;
      case "close": this.send("Target.closeTarget", { targetId: m.id }).catch(() => {}); break;
      case "dialog":
        this.send("Page.handleJavaScriptDialog", { accept: !!m.accept, promptText: m.text ?? "" }, m.sessionId).catch(() => {});
        break;
    }
  }
}

// ─── the page the laptop opens ───────────────────────────────────────────────

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PC browser</title>
<style>
  :root { color-scheme: dark; --bar: #1f2023; --tab: #2a2b2f; --line: #34353a; --fg: #e6e6e6; --dim: #9a9ba0; --acc: #8ab4f8; }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #111; color: var(--fg); font: 13px system-ui, sans-serif; overflow: hidden; }
  #tabs { display: flex; gap: 2px; padding: 6px 6px 0; background: #17181a; overflow-x: auto; scrollbar-width: none; }
  .tab { display: flex; align-items: center; gap: 6px; max-width: 220px; min-width: 90px; padding: 6px 8px 6px 12px;
         background: transparent; border-radius: 8px 8px 0 0; cursor: default; color: var(--dim); white-space: nowrap; }
  .tab.on { background: var(--bar); color: var(--fg); }
  .tab span { overflow: hidden; text-overflow: ellipsis; flex: 1; }
  .tab b { font-weight: normal; padding: 0 4px; border-radius: 4px; color: var(--dim); }
  .tab b:hover { background: #3a3b40; color: var(--fg); }
  #plus { background: none; border: 0; color: var(--dim); font-size: 18px; padding: 0 10px; cursor: pointer; }
  #bar { display: flex; gap: 4px; align-items: center; padding: 6px; background: var(--bar); border-bottom: 1px solid var(--line); }
  #bar button { background: none; border: 0; color: var(--fg); font-size: 16px; width: 30px; height: 28px; border-radius: 50%; cursor: pointer; }
  #bar button:hover { background: #33343a; }
  #url { flex: 1; height: 30px; border-radius: 15px; border: 1px solid transparent; background: #2b2c30; color: var(--fg);
         padding: 0 14px; font: inherit; outline: none; }
  #url:focus { border-color: var(--acc); }
  #state { color: var(--dim); font-size: 11px; padding: 0 6px; white-space: nowrap; }
  #view { position: relative; flex: 1; }
  #screen { display: block; width: 100%; height: 100%; cursor: default; touch-action: none; outline: none; }
  #kb { position: absolute; opacity: 0; width: 1px; height: 1px; left: 0; top: 0; pointer-events: none; }
  body { display: flex; flex-direction: column; }
</style></head>
<body>
  <div id="tabs"></div>
  <div id="bar">
    <button id="back" title="Back (Alt+Left)">&#8592;</button>
    <button id="fwd" title="Forward (Alt+Right)">&#8594;</button>
    <button id="reload" title="Reload (F5)">&#8635;</button>
    <input id="url" spellcheck="false" autocomplete="off" placeholder="Search or type a URL">
    <span id="state">connecting…</span>
  </div>
  <div id="view"><canvas id="screen" tabindex="0"></canvas><textarea id="kb" autocapitalize="off" autocomplete="off"></textarea></div>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  const canvas = $("screen"), ctx = canvas.getContext("2d"), kb = $("kb"), url = $("url"), state = $("state");
  let ws, tabs = [], active = null, frames = 0, lastSize = "";
  const send = (m) => ws && ws.readyState === 1 && ws.send(JSON.stringify(m));
  const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

  function connect() {
    ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + location.pathname.replace(/\/?$/, "/") + "ws");
    ws.binaryType = "blob";
    ws.onopen = () => { state.textContent = "connected"; lastSize = ""; sendSize(); };
    ws.onclose = () => { state.textContent = "reconnecting…"; setTimeout(connect, 1000); };
    ws.onmessage = async (e) => {
      if (typeof e.data !== "string") {
        try {
          const bmp = await createImageBitmap(e.data);
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) { canvas.width = bmp.width; canvas.height = bmp.height; }
          ctx.drawImage(bmp, 0, 0); bmp.close(); frames++;
        } finally { send({ t: "ack" }); }
        return;
      }
      const m = JSON.parse(e.data);
      if (m.t === "tabs") { tabs = m.tabs; active = m.active; renderTabs(); }
      else if (m.t === "clip") navigator.clipboard?.writeText(m.text).catch(() => {});
      else if (m.t === "dialog") {
        let accept = true, text = "";
        if (m.type === "alert") alert(m.message);
        else if (m.type === "prompt") { const r = prompt(m.message, m.defaultPrompt || ""); accept = r !== null; text = r || ""; }
        else accept = confirm(m.message);
        send({ t: "dialog", sessionId: m.sessionId, accept, text });
      }
    };
  }

  function renderTabs() {
    const el = $("tabs"); el.innerHTML = "";
    for (const t of tabs) {
      const d = document.createElement("div");
      d.className = "tab" + (t.id === active ? " on" : "");
      const s = document.createElement("span"); s.textContent = t.title || t.url || "New tab"; d.title = t.url;
      const x = document.createElement("b"); x.textContent = "×";
      x.onclick = (e) => { e.stopPropagation(); send({ t: "close", id: t.id }); };
      d.onclick = () => send({ t: "switch", id: t.id });
      d.onauxclick = (e) => { if (e.button === 1) send({ t: "close", id: t.id }); };
      d.append(s, x); el.append(d);
    }
    const p = document.createElement("button"); p.id = "plus"; p.textContent = "+"; p.title = "New tab";
    p.onclick = () => { send({ t: "newtab" }); url.focus(); };
    el.append(p);
    const cur = tabs.find((t) => t.id === active);
    if (cur && document.activeElement !== url) url.value = cur.url === "about:blank" ? "" : cur.url;
    document.title = (cur?.title || "PC browser") + " — PC browser";
  }

  function sendSize() {
    const r = $("view").getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const key = [Math.round(r.width), Math.round(r.height), dpr].join("x");
    if (key === lastSize) return; lastSize = key;
    send({ t: "size", w: Math.round(r.width), h: Math.round(r.height), dpr });
  }
  let rt; new ResizeObserver(() => { clearTimeout(rt); rt = setTimeout(sendSize, 150); }).observe($("view"));

  // ── mouse ──
  const BTN = ["left", "middle", "right"];
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  let moveQueued = null;
  canvas.addEventListener("pointermove", (e) => {
    const first = !moveQueued;
    moveQueued = { t: "mouse", type: "mouseMoved", ...pos(e), buttons: e.buttons, button: e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : "none", mods: mods(e) };
    if (first) requestAnimationFrame(() => { send(moveQueued); moveQueued = null; });
  });
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId); kb.focus({ preventScroll: true });
    send({ t: "mouse", type: "mousePressed", ...pos(e), button: BTN[e.button] || "left", buttons: e.buttons, clickCount: e.detail || 1, mods: mods(e) });
    e.preventDefault();
  });
  canvas.addEventListener("pointerup", (e) => {
    send({ t: "mouse", type: "mouseReleased", ...pos(e), button: BTN[e.button] || "left", buttons: e.buttons, clickCount: e.detail || 1, mods: mods(e) });
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("wheel", (e) => {
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
    send({ t: "mouse", type: "mouseWheel", ...pos(e), dx: e.deltaX * k, dy: e.deltaY * k, mods: mods(e) });
    e.preventDefault();
  }, { passive: false });

  // ── keyboard (a hidden textarea holds focus so paste works) ──
  kb.addEventListener("keydown", (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === "v") return;              // let the paste event fire
    if (ctrl && e.key.toLowerCase() === "c") send({ t: "copy" });
    if (ctrl && e.key.toLowerCase() === "x") send({ t: "copy" });
    if (ctrl && e.key.toLowerCase() === "l") { e.preventDefault(); url.focus(); url.select(); return; }
    if (e.altKey && e.key === "ArrowLeft") { e.preventDefault(); send({ t: "back" }); return; }
    if (e.altKey && e.key === "ArrowRight") { e.preventDefault(); send({ t: "forward" }); return; }
    if (e.key === "F5") { e.preventDefault(); send({ t: "reload" }); return; }
    if (e.isComposing) return;
    e.preventDefault();
    send({ t: "key", down: true, key: e.key, code: e.code, keyCode: e.keyCode, mods: mods(e), location: e.location, repeat: e.repeat });
  });
  kb.addEventListener("keyup", (e) => {
    if (e.isComposing) return;
    send({ t: "key", down: false, key: e.key, code: e.code, keyCode: e.keyCode, mods: mods(e), location: e.location });
  });
  kb.addEventListener("paste", (e) => { e.preventDefault(); send({ t: "text", text: e.clipboardData.getData("text") }); });
  kb.addEventListener("input", () => { kb.value = ""; });   // IME / on-screen keyboard leftovers

  // ── toolbar ──
  $("back").onclick = () => send({ t: "back" });
  $("fwd").onclick = () => send({ t: "forward" });
  $("reload").onclick = () => send({ t: "reload" });
  url.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { send({ t: "navigate", url: url.value }); kb.focus(); }
    if (e.key === "Escape") { renderTabs(); kb.focus(); }
  });
  url.addEventListener("focus", () => url.select());

  connect();
  kb.focus();
})();
</script></body></html>`;

// ─── serve ───────────────────────────────────────────────────────────────────

// Any web page can open a WebSocket to localhost, and the browser would hand it
// this one — logins and all. So: the Host must be loopback (or the VS Code /
// devtunnels forward), which defeats DNS rebinding, and the Origin must be this
// same page, which defeats every other site.
const OK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$|^[a-z0-9-]+\.[a-z0-9-]+\.devtunnels\.ms$/i;

function trusted(req, { needOrigin }) {
  const host = String(req.headers.host ?? "");
  if (!OK_HOST.test(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return !needOrigin;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); } catch { return false; }
}

async function serve() {
  const browser = new Browser();
  await browser.launch();

  const server = http.createServer((req, res) => {
    if (!trusted(req, { needOrigin: false })) { res.writeHead(403); res.end(); return; }
    const p = new URL(req.url, "http://x").pathname;
    if (p === "/" || p === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(PAGE);
    } else if (p === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, tabs: browser.tabs.size, viewer: !!browser.viewer }));
    } else { res.writeHead(404); res.end(); }
  });
  server.on("upgrade", (req, socket) => {
    // Before anything else: a refused peer that resets would otherwise crash the server.
    socket.on("error", () => {});
    if (!new URL(req.url, "http://x").pathname.endsWith("/ws")) { socket.destroy(); return; }
    if (!trusted(req, { needOrigin: true })) {
      log(`refused websocket from origin=${req.headers.origin ?? "-"} host=${req.headers.host ?? "-"}`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return;
    }
    const ws = wsAccept(req, socket);
    if (ws) browser.connect(ws);
  });
  server.on("clientError", (_e, socket) => socket.destroy());
  await new Promise((res, rej) => { server.once("error", rej); server.listen(PORT, "127.0.0.1", res); });
  writeFileSync(PIDFILE, String(process.pid));
  log(`up — http://localhost:${PORT}`);

  const stop = () => { try { browser.proc?.kill(); } catch {} try { unlinkSync(PIDFILE); } catch {} process.exit(0); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
}

// ─── commands ────────────────────────────────────────────────────────────────

async function status() {
  const pid = readPid();
  const up = alive(pid) && await portOpen(PORT);
  console.log(up
    ? `PC browser is up — http://localhost:${PORT}\n` +
      `From the laptop: in VS Code connected to the tunnel, open the Ports tab, forward ${PORT}, and open it.`
    : "PC browser is off. Start it with: claudbot browser on");
  return 0;
}

async function on() {
  if (alive(readPid()) && await portOpen(PORT)) return status();
  if (await portOpen(PORT)) { console.error(`port ${PORT} is taken by something else`); return 1; }
  mkdirSync(OUT_DIR, { recursive: true });
  const out = openSync(LOG, "a");
  const child = spawn(process.execPath, [SELF, "serve"], { detached: true, stdio: ["ignore", out, out], windowsHide: true });
  child.unref();
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    if (await portOpen(PORT)) return status();
    if (!alive(child.pid)) break;
  }
  console.error(`it didn't come up — see ${LOG}`);
  return 1;
}

function off() {
  const pid = readPid();
  if (!alive(pid)) { try { unlinkSync(PIDFILE); } catch {} console.log("PC browser was already off."); return 0; }
  // /T takes Chrome (a child of the server) down with it.
  spawnSync(path.join(SYS32, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  try { unlinkSync(PIDFILE); } catch {}
  log("stopped");
  console.log("PC browser stopped (profile kept).");
  return 0;
}

const cmd = process.argv[2] ?? "status";
const run = { status, on, off, serve: () => serve().catch((e) => { log(`failed: ${e.message}`); process.exit(1); }) }[cmd];
if (!run) { console.error(`usage: claudbot browser [status|on|off]`); process.exit(2); }
const code = await run();
if (typeof code === "number") process.exit(code);
