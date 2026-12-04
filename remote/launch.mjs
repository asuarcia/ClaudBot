/**
 * Chat wake-phrase for the remote screen.
 *
 * Typing "launch vnc" (or "start vnc", "open the vnc", "/vnc" …) into the
 * orchestrator chat runs `remote.mjs on` and hands back the private link —
 * no model turn, no tokens, no visible console window.
 *
 * remote.mjs only prints to a TTY, so with piped stdio its verdict lives in
 * remote.log. We note the log's size before the run and read only what the
 * run appended: the "up — <url>" line on success, the last line otherwise.
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REMOTE = path.join(HERE, "remote.mjs");
const LOG = path.join(HERE, "..", ".claudbot", "remote", "remote.log");

// Whole-message match only, so "how does vnc work?" still goes to the model.
const WAKE = /^\/?(?:(?:launch|start|open|bring up|fire up|turn on)\s+(?:the\s+|my\s+)?)?(?:vnc|remote(?:\s+screen)?)(?:\s+(?:up|on|please|pls))?[.!]*$/i;

export function isVncWakePhrase(text) {
  const t = String(text ?? "").trim();
  // A bare "remote" is too vague to act on; bare "vnc" / "/vnc" is not.
  if (/^\/?remote(?:\s+screen)?$/i.test(t)) return false;
  return WAKE.test(t);
}

/** Pull the result out of the log lines a run appended. */
export function parseRun(appended) {
  const lines = appended.split(/\r?\n/).map((l) => l.replace(/^\S+Z\s+/, "").trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^up — (https:\/\/\S+)/);
    if (m) return { ok: true, url: m[1] };
  }
  return { ok: false, error: lines.at(-1) ?? "no output from remote.mjs" };
}

const logSize = () => (existsSync(LOG) ? statSync(LOG).size : 0);

/**
 * What the run appended. remote.mjs trims its log past 256 KB by rewriting it
 * smaller, so if a trim lands mid-run the old offset is past the new end, and
 * the run's lines sit at the tail instead. Fall back to the tail in that case.
 */
export function appendedSince(before, buf = existsSync(LOG) ? readFileSync(LOG) : Buffer.alloc(0)) {
  if (buf.length >= before) return buf.subarray(before).toString("utf8");
  return buf.subarray(Math.max(0, buf.length - 4096)).toString("utf8");
}

/** Bring the tunnel up (idempotent) and resolve to { ok, url } or { ok:false, error }. */
export function launchVnc({ timeoutMs = 120_000 } = {}) {
  const before = logSize();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [REMOTE, "on"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => { child.kill(); }, timeoutMs);
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(parseRun(appendedSince(before)));
    });
  });
}

/** Best-effort: put the link on the Windows clipboard. */
export function copyToClipboard(text) {
  if (process.platform !== "win32") return false;
  const r = spawnSync("clip", { input: text, windowsHide: true });
  return r.status === 0;
}
