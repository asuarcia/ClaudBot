import { test } from "node:test";
import assert from "node:assert/strict";
import { isVncWakePhrase, parseRun, appendedSince } from "../remote/launch.mjs";

test("wake phrases trigger", () => {
  for (const t of ["launch vnc", "Launch VNC", "start vnc", "open the vnc", "vnc", "/vnc",
    "launch vnc!", "start the remote screen", "bring up vnc", "vnc please", "turn on my vnc", "  launch vnc  "]) {
    assert.ok(isVncWakePhrase(t), t);
  }
});

test("ordinary chat does not trigger", () => {
  for (const t of ["how does vnc work?", "launch vnc and then check my email", "remote",
    "what is a vnc", "launch the rocket", "", "stop vnc", "I want to launch vnc later"]) {
    assert.ok(!isVncWakePhrase(t), t);
  }
});

test("parseRun finds the link among appended lines", () => {
  const log = [
    "2026-12-04T15:47:33.104Z started websockify (pid 14056)",
    "2026-12-04T15:47:41.084Z up — https://abc-6080.use2.devtunnels.ms/vnc.html",
    "",
  ].join("\n");
  assert.deepEqual(parseRun(log), { ok: true, url: "https://abc-6080.use2.devtunnels.ms/vnc.html" });
});

test("parseRun reports the failure line", () => {
  const r = parseRun("2026-12-04T15:47:33.104Z TightVNC service is Stopped — nothing to show\n");
  assert.equal(r.ok, false);
  assert.match(r.error, /TightVNC service is Stopped/);
  assert.equal(parseRun("").ok, false);
});

test("appendedSince survives the log being trimmed mid-run", () => {
  const buf = Buffer.from(["old line", "2026-12-04T15:47:41.084Z up — https://x-6080.use2.devtunnels.ms/vnc.html", ""].join("\n"));
  assert.equal(parseRun(appendedSince(10, buf)).ok, true);          // normal: offset inside the file
  assert.equal(parseRun(appendedSince(999_999, buf)).ok, true);     // trimmed: offset past the end
  assert.equal(appendedSince(buf.length, buf), "");                 // nothing appended
});
