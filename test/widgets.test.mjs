import { test } from "node:test";
import assert from "node:assert/strict";
import { sparkPaths, musicFields } from "../widgets/bridge.mjs";
import { keepUserVars } from "../widgets/install.mjs";

test("sparkline spans its box, skips gaps, and closes along the bottom", () => {
  const [line, fill] = sparkPaths([0, 50, 75, 100], [10, null, 20, 15], 0, 100);
  assert.equal(line, "0.0,29.0 | LineTo 63.0,1.0 | LineTo 84.0,15.0");
  assert.equal(fill, `0.0,30 | LineTo ${line} | LineTo 84.0,30 | ClosePath 1`);
});

test("sparkline with too little data is still a valid path", () => {
  for (const p of [...sparkPaths([], [], 0, 1), ...sparkPaths([1], [5], 0, 1), ...sparkPaths([1, 2], [5, 5], undefined, undefined)])
    assert.equal(p, "0,0 | LineTo 0,0");
});

test("music always has seven fields, and drops the album Apple Music appends to the artist", () => {
  assert.deepEqual(musicFields({ state: "playing", title: "T", artist: "A — B", art: "x.png", pos: 65, len: 130 }),
    ["playing", "T", "A", "x.png", "0.5000", "1:05", "−1:05"]);
  for (const m of [null, { state: "off" }, { state: "paused", title: "T", len: 0, pos: 0 }])
    assert.equal(musicFields(m).length, 7);
});

test("updating a skin keeps the user's note, including $ signs", () => {
  const out = keepUserVars("PostIt.ini", "NoteTint=1\nLine1=\nLine2=\nW=320\n", "W=216\r\nLine1=owe $& $1 to Sam\r\nNoteTint=9\r\n");
  assert.equal(out, "NoteTint=9\nLine1=owe $& $1 to Sam\nLine2=\nW=320\n");
});
