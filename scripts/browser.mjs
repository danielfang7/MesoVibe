// Headless Chrome for the scripts that look at MesoVibe's own pages: the panel smoke test
// (panel.test.mjs) and the website's pictures (site-pictures.mjs). It drives Chrome over the
// DevTools protocol with Node's own WebSocket, so it needs no browser package, and serves the
// panel from the ui dev server. CHROME is null when no Chrome is installed; set MESOVIBE_CHROME to
// point at one.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/** The Chrome to drive, or null when none is installed. */
export const CHROME =
  [
    process.env.MESOVIBE_CHROME,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].find((path) => path && existsSync(path)) ?? null;

/**
 * What to stop if the script exits without closing it, after a failed test or picture: a Chrome
 * or a dev server left running would keep its port, and Chrome its profile folder.
 */
const running = new Set();
process.once("exit", () => {
  for (const stop of running) stop();
});

/** Resolves with the first match of `pattern` in a stream's text; fails at once if `child` exits first. */
function waitFor(child, stream, pattern, what) {
  return new Promise((resolve, reject) => {
    let seen = "";
    let done = false;
    const fail = (why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error(`${what} ${why}: ${seen.slice(-500) || "(no output)"}`));
    };
    const timer = setTimeout(() => fail("didn't start within 30 seconds"), 30_000);
    child.once("error", (error) => fail(`couldn't start (${error.message})`));
    child.once("exit", (code) => fail(`stopped before it was ready (exit code ${code})`));
    // Both outputs stay read to the end, so a full pipe never stalls the program.
    for (const output of new Set([stream, child.stderr])) {
      output.on("data", (chunk) => {
        if (done) return;
        // Colors off, whatever the environment forces.
        seen += String(chunk).replace(/\x1b\[[0-9;]*m/g, "");
        const match = output === stream && seen.match(pattern);
        if (match) {
          done = true;
          clearTimeout(timer);
          resolve(match);
        }
      });
    }
  });
}

/**
 * Starts the ui dev server on a free port, with the Session Tracker built from source into
 * ui/public/plugins, where the panel loads it from. Resolves with the server's origin.
 */
export async function serveUi() {
  const esbuild = createRequire(join(REPO, "plugins", "package.json"))("esbuild");
  const plugins = join(REPO, "ui", "public", "plugins");
  mkdirSync(plugins, { recursive: true });
  await esbuild.build({
    entryPoints: [join(REPO, "plugins/src/session-tracker/index.ts")],
    outfile: join(plugins, "session-tracker.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    alias: { "@mesovibe/sdk": join(REPO, "sdk/src/index.ts") },
    logLevel: "silent",
  });

  const viteDir = dirname(createRequire(join(REPO, "ui", "package.json")).resolve("vite/package.json"));
  const viteBin = join(viteDir, JSON.parse(readFileSync(join(viteDir, "package.json"), "utf8")).bin.vite);
  const port = 5300 + Math.floor(Math.random() * 400);
  const vite = spawn(process.execPath, [viteBin, "--port", String(port), "--host", "127.0.0.1"], {
    cwd: join(REPO, "ui"),
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  const stop = () => vite.kill();
  running.add(stop);
  try {
    await waitFor(vite, vite.stdout, /Local:/, "The ui dev server");
  } catch (error) {
    running.delete(stop);
    stop();
    throw error;
  }
  return {
    origin: `http://127.0.0.1:${port}`,
    close() {
      running.delete(stop);
      stop();
    },
  };
}

/** Starts a headless Chrome with a profile of its own, deleted on close. */
export async function launch() {
  if (CHROME === null) throw new Error("No Chrome found. Install Google Chrome, or set MESOVIBE_CHROME to a Chrome or Chromium program.");
  const profile = mkdtempSync(join(tmpdir(), "mesovibe-chrome-"));
  const chrome = spawn(CHROME, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    // On a CI machine with no screen in view, Chrome can treat its windows as covered and the
    // pages as hidden: it then stops drawing them, which stops IntersectionObserver and pauses
    // video. A test's page always counts as in view.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-features=CalculateNativeWinOcclusion",
    "about:blank",
  ]);
  const exited = new Promise((resolve) => chrome.once("exit", resolve));
  const removeProfile = () => rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  const stop = () => {
    chrome.kill();
    try {
      removeProfile();
    } catch {
      // Chrome may still be writing it as it stops; a temporary folder is all that's left.
    }
  };
  running.add(stop);
  let port;
  try {
    [, port] = await waitFor(chrome, chrome.stderr, /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//, "Chrome");
  } catch (error) {
    running.delete(stop);
    stop();
    throw error;
  }
  return {
    open: (url, options) => openPage(port, url, options),
    async close() {
      running.delete(stop);
      // Chrome keeps writing its profile while it shuts down: wait for it, then clean up.
      chrome.kill();
      let timer;
      await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 5_000)))]);
      clearTimeout(timer);
      removeProfile();
    },
  };
}

/** navigator.userAgentData's name for a navigator.platform value. */
function platformName(platform) {
  if (/^Mac/i.test(platform)) return "macOS";
  if (/^Win/i.test(platform)) return "Windows";
  if (/Linux/i.test(platform)) return "Linux";
  return platform;
}

/**
 * Opens `url` in a new tab and resolves once it has loaded. Everything in `options` is set before
 * the page's own code runs:
 * - `width`, `height` (CSS pixels, 360×720 unless given) and `scale` (device pixels per CSS pixel);
 * - `scheme`: "light" or "dark", as the system's prefers-color-scheme;
 * - `reducedMotion`: true for prefers-reduced-motion, so no animation is caught halfway;
 * - `userAgent`, and `platform` as navigator.platform says it (e.g. "MacIntel", "Win32");
 * - `touch`: true, or a number of touch points, for a touch screen;
 * - `javascript`: false to load the page with scripts turned off;
 * - `transparent`: true to draw no white behind a see-through page;
 * - `init`: a script to run in the page before any of its own.
 */
async function openPage(port, url, options = {}) {
  const { width = 360, height = 720, scale = 1, scheme, reducedMotion, userAgent, platform, touch, javascript = true, transparent, init } = options;
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`couldn't connect to Chrome's tab for ${url}`));
  });
  let id = 0;
  const pending = new Map();
  const errors = [];
  let onLoad = null;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Runtime.exceptionThrown") errors.push(message.params.exceptionDetails.text);
    if (message.method === "Page.loadEventFired") onLoad?.();
    const waiting = pending.get(message.id);
    if (waiting) {
      pending.delete(message.id);
      if (message.error) waiting.reject(new Error(`${waiting.method}: ${message.error.message}`));
      else waiting.resolve(message.result);
    }
  };
  socket.onclose = () => {
    for (const waiting of pending.values()) waiting.reject(new Error(`${waiting.method}: Chrome closed the tab for ${url}`));
    pending.clear();
  };
  /** Sends one DevTools-protocol command to this tab, and resolves with its result. */
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      if (socket.readyState !== WebSocket.OPEN) return reject(new Error(`${method}: the tab for ${url} is closed`));
      pending.set(++id, { method, resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    // Chrome's own text is just "Uncaught"; the description carries the actual error.
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };

  await send("Runtime.enable");
  await send("Page.enable");
  const metrics = (w, h) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: scale, mobile: false });
  await metrics(width, height);
  const media = [];
  if (scheme) media.push({ name: "prefers-color-scheme", value: scheme });
  if (reducedMotion) media.push({ name: "prefers-reduced-motion", value: "reduce" });
  if (media.length > 0) await send("Emulation.setEmulatedMedia", { features: media });
  if (userAgent || platform) {
    const override = { userAgent: userAgent ?? (await evaluate("navigator.userAgent")) };
    if (platform) {
      override.platform = platform;
      override.userAgentMetadata = { platform: platformName(platform), platformVersion: "", architecture: "", model: "", mobile: false };
    }
    await send("Emulation.setUserAgentOverride", override);
  }
  if (touch) await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: touch === true ? 5 : touch });
  if (javascript === false) await send("Emulation.setScriptExecutionDisabled", { value: true });
  if (transparent) await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
  if (init) await send("Page.addScriptToEvaluateOnNewDocument", { source: init });

  let timer;
  const loaded = new Promise((resolve, reject) => {
    onLoad = resolve;
    timer = setTimeout(() => reject(new Error(`${url} didn't finish loading within 30 seconds`)), 30_000);
  });
  const { errorText } = await send("Page.navigate", { url });
  if (errorText) {
    clearTimeout(timer);
    socket.close();
    throw new Error(`couldn't open ${url}: ${errorText}`);
  }
  await loaded.finally(() => clearTimeout(timer));

  /**
   * Polls `expression` until it's truthy, and returns it. A page that is still loading can throw
   * (no document.body yet, which a cold Vite start makes likely for the first page, as Vite may
   * reload it), so an error means "not yet" and only fails the wait at its deadline, where the
   * last error is reported.
   */
  const until = async (expression, what, ms = 30_000) => {
    const deadline = Date.now() + ms;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(expression);
        if (value) return value;
        lastError = null;
      } catch (error) {
        lastError = error;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const seen = await evaluate(`document.body?.innerText ?? "(no page body)"`).catch((error) => String(error));
    throw new Error(`timed out waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ""}: ${seen}`);
  };
  /** Clicks the first button whose text is `text`; false when there's none. */
  const click = (text) =>
    evaluate(
      `(() => { const b = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)}); if (!b) return false; b.click(); return true; })()`,
    );
  /** Moves the mouse onto the middle of the first element matching `selector`, as a player would. */
  const hover = async (selector) => {
    const { x, y } = await evaluate(
      `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`,
    );
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  };
  /**
   * A picture of the page as a Buffer: the whole window, or `clip` ({ x, y, width, height } in CSS
   * pixels), at the page's scale. `format` is "png" (the default), "jpeg" or "webp"; `quality`
   * (0 to 100) is for the last two.
   */
  const shot = async ({ clip, format = "png", quality } = {}) => {
    const params = { format };
    if (quality !== undefined) params.quality = quality;
    if (clip) params.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
    const { data } = await send("Page.captureScreenshot", params);
    return Buffer.from(data, "base64");
  };
  return {
    evaluate,
    until,
    send,
    shot,
    click,
    hover,
    /** Sizes the page's window, as the host sizes the mini-HUD's. */
    resize: metrics,
    /** Uncaught errors the page has thrown so far. */
    errors,
    close() {
      socket.close();
      // Closes the tab too, so its timers stop using the computer for the tabs still open.
      fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
    },
  };
}
