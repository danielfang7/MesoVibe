// The browser test page (web-test.html), for development only: shares the game window, hands its
// frames to the engine worker and shows what the worker measured, for deciding whether a browser
// version can read the game as exactly as the app. See worker.ts.

import type { FromWorker, Stats, ToWorker } from "./messages";

declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const shareButton = $<HTMLButtonElement>("share");
const demoButton = $<HTMLButtonElement>("demo");
const stopButton = $<HTMLButtonElement>("stop");
const recordButton = $<HTMLButtonElement>("record");
const method = $<HTMLSelectElement>("method");
const label = $<HTMLInputElement>("label");
const message = $("message");
const facts = $("facts");
const recorded = $("recorded");

// Which build this is: CI names the branch and commit of the copy it publishes, so a tester on two
// computers can see both have the latest one.
const hosted = import.meta.env.VITE_WEB_TEST_BUILD;
const buildHint = "Build the engine first: node scripts/build-wasm.mjs --demo";
$("build").textContent = hosted ? `Built from ${hosted}.` : `Local build. ${buildHint}`;

const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
const send = (data: ToWorker, transfer: Transferable[] = []) => worker.postMessage(data, transfer);

let stream: MediaStream | null = null;
let pump: number | undefined;
let recording = false;
let latest: Stats | null = null;
let frameInfo: Record<string, unknown> = {};

/** EXP gained since reading began, for EXP/hr: gains within a level, and the rest of a level on a level up. */
const exp = { first: 0, gained: 0, last: null as null | { level: number | null; exp: number; needed: number | null } };

function show(text: string) {
  message.textContent = text;
}

function busy(sharing: boolean) {
  shareButton.disabled = sharing;
  demoButton.disabled = sharing;
  stopButton.disabled = !sharing;
  recordButton.disabled = !sharing || !("showDirectoryPicker" in window);
}

async function share() {
  show("");
  let media: MediaStream;
  try {
    media = await navigator.mediaDevices.getDisplayMedia({
      // The window at its own size: a picture scaled down to fit a limit is at no scale locating
      // knows, and wouldn't be the exact pixels the readers need.
      video: { displaySurface: "window", frameRate: { ideal: 8, max: 15 }, width: { max: 8192 }, height: { max: 8192 }, ...({ resizeMode: "none" } as object) },
      audio: false,
      // Hints the picker takes where it can: windows only, not this tab.
      ...({ monitorTypeSurfaces: "exclude", selfBrowserSurface: "exclude", surfaceSwitching: "exclude" } as object),
    } as DisplayMediaStreamOptions);
  } catch (error) {
    show(error instanceof DOMException && error.name === "NotAllowedError" ? "" : String(error));
    return;
  }
  const track = media.getVideoTracks()[0];
  if (track === undefined) {
    show("The share has no picture.");
    return;
  }
  const surface = (track.getSettings() as { displaySurface?: string }).displaySurface;
  if (surface && surface !== "window") {
    media.getTracks().forEach((t) => t.stop());
    show("Share the MapleStory Classic window itself, not a screen or a tab.");
    return;
  }
  stream = media;
  track.addEventListener("ended", stop);
  busy(true);
  frameInfo = { surface: surface ?? "unknown", settings: track.getSettings() };
  if ("MediaStreamTrackProcessor" in window) {
    const processor = new MediaStreamTrackProcessor({ track });
    send({ type: "start", source: "stream", readable: processor.readable }, [processor.readable as unknown as Transferable]);
  } else {
    // No track processor (Firefox, Safari): take frames from a video element, which a hidden tab
    // may slow down. The worker's numbers show whether it does.
    const video = document.createElement("video");
    video.muted = true;
    video.srcObject = media;
    await video.play();
    send({ type: "start", source: "frames" });
    pump = window.setInterval(() => {
      if (video.readyState < 2) return;
      const frame = new VideoFrame(video, { timestamp: performance.now() * 1000 });
      send({ type: "frame", frame }, [frame as unknown as Transferable]);
    }, 125);
  }
}

function stop() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  window.clearInterval(pump);
  send({ type: "end" });
  recording = false;
  recordButton.textContent = "Record to a folder";
  busy(false);
}

async function record() {
  if (recording) {
    send({ type: "record", folder: null, label: "" });
    recording = false;
    recordButton.textContent = "Record to a folder";
    return;
  }
  try {
    const folder = await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({
      id: "mesovibe-captures",
      mode: "readwrite",
    });
    send({ type: "record", folder, label: label.value.trim() || "browser" });
    recording = true;
    recordButton.textContent = "Stop recording";
  } catch (error) {
    // Cancelling the picker is no problem; anything else is.
    if (!(error instanceof DOMException && error.name === "AbortError")) show(`Couldn't pick a folder: ${error}`);
  }
}

const ms = (n: number | null | undefined) => (n == null ? "–" : `${n.toFixed(1)} ms`);

function render() {
  const s = latest;
  const tick = s?.tick;
  const rows: [string, string][] = [
    ["State", tick ? `${tick.state}${tick.error ? ` (${tick.error})` : ""}` : "–"],
    ["Copy method", s?.method ?? method.value],
    ["Frame", s?.frame ? `${s.frame.format ?? "?"} ${s.frame.width}x${s.frame.height}` : "–"],
    ["Frame colors", s?.frame ? JSON.stringify(s.frame.colorSpace) : "–"],
    ["Copy into BGRA", s?.conversion ?? "–"],
    ["Colors", tick?.exact_color == null ? "–" : tick.exact_color ? "exact: each game pixel its own color" : "shared across game pixels: read as blurred"],
    ["Game area", tick?.window ? `${tick.window.width}x${tick.window.height} ${(tick.area?.scale ?? 1) > 1 ? `at ${tick.area!.scale}x, each block averaged` : "at 1x"}, at (${tick.area?.left ?? "?"}, ${tick.area?.top ?? "?"})${tick.window.minimized ? ", looking again" : ""}` : "not found yet"],
    ["Found after", s?.locatedAfterMs == null ? "–" : `${(s.locatedAfterMs / 1000).toFixed(2)} s`],
    ["Found again after a size change", s?.relocatedAfterMs == null ? "–" : `${(s.relocatedAfterMs / 1000).toFixed(2)} s`],
    ["Ticks with a new frame, last minute", s ? `${s.freshPerMinute} of ${s.ticksPerMinute}` : "–"],
    ["Copy time, last minute (mean, max)", s ? `${ms(s.copyMs.mean)}, ${ms(s.copyMs.max)}` : "–"],
    ["Engine time, last minute (mean, max)", s ? `${ms(s.tickMs.mean)}, ${ms(s.tickMs.max)}` : "–"],
    ["Worker busy, last minute", s ? `${(s.busyShare * 100).toFixed(1)}%` : "–"],
    ["EXP", tick?.exp ? ("unreadable" in tick.exp ? tick.exp.unreadable : `Lv ${tick.exp.level ?? "?"}, ${tick.exp.exp ?? "?"} EXP, ${(tick.exp.pct_hundredths / 100).toFixed(2)}%${tick.exp.confirmed ? " (confirmed)" : ""}`) : "–"],
    ["EXP/hr", expPerHour()],
    ["Share", JSON.stringify(frameInfo)],
  ];
  facts.replaceChildren(
    ...rows.map(([name, value]) => {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      const td = document.createElement("td");
      th.textContent = name;
      td.textContent = value;
      if (name === "State" && tick?.state === "Capturing") td.className = "ok";
      tr.append(th, td);
      return tr;
    }),
  );
}

function expPerHour(): string {
  const hours = (performance.now() - exp.first) / 3_600_000;
  if (exp.last === null || hours <= 0) return "–";
  return `${Math.round(exp.gained / hours).toLocaleString()} (${exp.gained.toLocaleString()} in ${(hours * 60).toFixed(1)} min)`;
}

function count(tick: Stats["tick"]) {
  for (const event of tick?.events ?? []) {
    if (event.type !== "ExpChanged" || typeof event.exp !== "number") continue;
    const now = { level: (event.level as number | null) ?? null, exp: event.exp as number, needed: (event.needed as number | null) ?? null };
    const before = exp.last;
    if (before === null) exp.first = performance.now();
    else if (now.level === before.level && now.exp > before.exp) exp.gained += now.exp - before.exp;
    else if (now.level !== null && before.level !== null && now.level === before.level + 1 && before.needed !== null)
      exp.gained += before.needed - before.exp + now.exp;
    exp.last = now;
  }
}

worker.addEventListener("message", ({ data }: MessageEvent<FromWorker>) => {
  switch (data.type) {
    case "stats":
      latest = data.stats;
      count(data.stats.tick);
      render();
      break;
    case "recorded":
      recorded.textContent = `${data.count} frames saved to ${data.folder}`;
      break;
    case "problem":
      show(data.message);
      if (/^Recording /.test(data.message) || /recording stopped/i.test(data.message)) {
        recording = false;
        recordButton.textContent = "Record to a folder";
      }
      break;
    case "ended":
      if (stream === null) busy(false);
      break;
  }
});
worker.addEventListener("error", (event) => show(`The engine worker failed: ${event.message}.${hosted ? "" : ` ${buildHint}`}`));

shareButton.addEventListener("click", share);
demoButton.addEventListener("click", () => {
  busy(true);
  send({ type: "start", source: "demo" });
});
stopButton.addEventListener("click", stop);
recordButton.addEventListener("click", record);
method.addEventListener("change", () => send({ type: "method", method: method.value as "planes" | "copyTo" | "canvas" }));
if (!navigator.mediaDevices?.getDisplayMedia) {
  shareButton.disabled = true;
  show("This browser can't share a window.");
}
render();
