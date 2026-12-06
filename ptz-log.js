// Diagnostics for "I pressed flip and the camera didn't flip".
//
// Observes only: nothing in here changes what a click does. Writes one JSON
// object per line:
//   poll    - background pan/tilt reading, once a second while streaming
//   ignored - a press that was dropped (debounce / previous press still busy)
//   press   - what the press read, how that compares to the last poll, what it sent
//   resend  - the camera hadn't moved, so serve.js sent the command again
//   sample  - pan/tilt re-read at intervals after the press
//   result  - verdict on whether the camera ended up where it was told to go
//
// Kept to old-Node syntax on purpose, since it runs on the belabox's Node.

const fs = require("fs");
const path = require("path");

const LOG_FILE = process.env.PTZ_LOG_FILE || path.join(__dirname, "ptz-log.jsonl");
const MAX_LOG_BYTES = 20 * 1024 * 1024; // one older file is kept as .1
const POLL_MS = process.env.PTZ_POLL_MS ? Number(process.env.PTZ_POLL_MS) : 1000; // 0 = off
const POLL_BACKOFF_MS = 10000;
const SAMPLE_AT_MS = [250, 500, 1000, 2000, 3000, 4000, 5000];
const FRESH_POLL_MS = 2500;
const TOLERANCE = 15 * 3600; // 15 degrees, in arc-seconds
const REPEAT_PRESS_MS = 8000;
const MOVING_MS = 3000; // after a press, polls and readings can differ because it's mid-swing

let lastPoll = null;
let lastPress = null;
let pressId = 0;
let writeChain = Promise.resolve();

function append(line) {
  return new Promise((resolve) => {
    fs.stat(LOG_FILE, (err, st) => {
      const write = () => fs.appendFile(LOG_FILE, line, () => resolve());
      if (!err && st.size > MAX_LOG_BYTES) fs.rename(LOG_FILE, LOG_FILE + ".1", write);
      else write();
    });
  });
}

function log(type, fields) {
  const line = JSON.stringify(Object.assign({ t: new Date().toISOString(), type }, fields));
  writeChain = writeChain.then(() => append(line + "\n"));
  if (type !== "poll" && type !== "sample") console.log(line); // also to the journal
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls only through the streaming socket: polling an idle camera would mean
// spawning v4l2-ctl every second. `isBusy` keeps polls out of a press's way.
async function startPolling(readViaSocket, isBusy) {
  let lastError = null;
  while (POLL_MS > 0) {
    await sleep(POLL_MS);
    if (isBusy()) continue;
    const started = Date.now();
    try {
      const pos = await readViaSocket();
      lastPoll = { pan: pos.pan, tilt: pos.tilt, at: Date.now() };
      lastError = null;
      log("poll", { pan: pos.pan, tilt: pos.tilt, ms: Date.now() - started });
    } catch (err) {
      const idle = err.code === "ENOENT" || err.code === "ECONNREFUSED"; // not streaming
      if (err.message !== lastError) log(idle ? "poll-idle" : "poll-error", { error: err.message });
      lastError = err.message;
      if (!idle) await sleep(POLL_BACKOFF_MS); // don't pile requests onto a stuck camera
    }
  }
}

function ignored(button, reason) {
  log("ignored", { button, reason });
}

// `press` is { button, at, read, target, setSource, error }, filled in as far as the click got.
// `reread` reads the position the same way the click did.
async function pressed(press, closestPreset, reread) {
  const id = ++pressId;
  const previous = lastPress;
  lastPress = press;

  const fresh = lastPoll && press.at - lastPoll.at < FRESH_POLL_MS ? lastPoll : null;
  const repeatMs = previous && previous.button === press.button ? press.at - previous.at : null;
  const disagrees = !!(fresh && press.read && closestPreset(fresh.pan) !== closestPreset(press.read.pan));

  const maybeMoving = !!(previous && press.at - previous.at < MOVING_MS);

  log("press", {
    id,
    button: press.button,
    read: press.read,
    lastPoll: fresh && { pan: fresh.pan, tilt: fresh.tilt, ageMs: press.at - fresh.at },
    panDelta: fresh && press.read ? press.read.pan - fresh.pan : null,
    readDisagreesWithPoll: disagrees,
    maybeMoving,
    target: press.target,
    setSource: press.setSource,
    sends: press.sends,
    totalMs: Date.now() - press.at,
    // The rider pressing again this soon usually means the last one didn't work.
    repeatAfterMs: repeatMs !== null && repeatMs < REPEAT_PRESS_MS ? repeatMs : null,
    error: press.error,
  });
  if (press.error) {
    log("result", { id, verdict: "ERROR", error: press.error });
    return;
  }

  let last = null;
  const sentAt = Date.now();
  for (const at of SAMPLE_AT_MS) {
    await sleep(Math.max(0, sentAt + at - Date.now()));
    if (lastPress !== press) {
      log("result", { id, verdict: "SUPERSEDED", byPressAfterMs: lastPress.at - press.at });
      return;
    }
    try {
      last = await reread();
      log("sample", { id, atMs: Date.now() - sentAt, pan: last.pan, tilt: last.tilt });
    } catch (err) {
      last = null;
      log("sample", { id, atMs: Date.now() - sentAt, error: err.message });
    }
  }

  let verdict;
  if (!last) verdict = "UNKNOWN_NO_READING";
  else if (Math.abs(last.pan - press.target) > TOLERANCE) {
    // Told to move, camera said OK, but it isn't there.
    verdict = Math.abs(last.pan - press.read.pan) <= TOLERANCE ? "CAMERA_DID_NOT_MOVE" : "STOPPED_SHORT";
  } else if (press.button === "flip" && disagrees) {
    // Flipped away from where the press reading said we were, not from where
    // the polls said we were. This is the "bad single reading" hypothesis.
    verdict = maybeMoving ? "REVERSED_MID_MOVE" : "NO_FLIP_BAD_READING";
  } else verdict = "OK";
  log("result", { id, verdict, finalPan: last && last.pan, target: press.target });
}

module.exports = { log, startPolling, ignored, pressed };
