// Protects release-manifest.mjs: latest.json is the one file every installed MesoVibe reads to find
// an update, so a wrong URL or signature would break updates everywhere at once. Keys and
// signatures here come from the real `tauri signer`, the format the updater plugin checks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { bundleFiles, tar, webBundleName } from "./pack-web.mjs";
import { ASSETS, WEB_CI, WINDOWS_CI, cargoVersion, checkWebBundle, draftArgs, linkedAssets, parseArgs, stageRelease, webRunFor, windowsInstallerName, windowsRunFor } from "./release-manifest.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const CONFIG = JSON.parse(readFileSync(join(REPO, "app/tauri.conf.json"), "utf8"));
const CARGO = readFileSync(join(REPO, "Cargo.toml"), "utf8");
const WEB = readFileSync(join(REPO, "web/index.html"), "utf8");
const VERSION = cargoVersion(CARGO);

function tauri(...args) {
  const run = spawnSync("pnpm", ["exec", "tauri", ...args], { cwd: REPO, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(run.status, 0, `tauri ${args[0]} ${args[1]}: ${run.stderr}`);
}

/** A throwaway update key, files signed with it, and a config that trusts it. */
function setUp() {
  const dir = mkdtempSync(join(tmpdir(), "mesovibe-release-"));
  const key = join(dir, "updater.key");
  tauri("signer", "generate", "--ci", "-w", key, "-p", "test");
  const files = {};
  for (const [which, content] of Object.entries({ mac: "a Mac update", dmg: "a disk image", windows: "a Windows installer" })) {
    files[which] = join(dir, `${which}.bin`);
    writeFileSync(files[which], content);
  }
  for (const which of ["mac", "windows"]) tauri("signer", "sign", "-f", key, "-p", "test", files[which]);
  const pubkey = readFileSync(`${key}.pub`, "utf8").trim();
  const config = { ...CONFIG, plugins: { updater: { ...CONFIG.plugins.updater, pubkey } } };
  const signatures = { mac: readFileSync(`${files.mac}.sig`, "utf8").trim(), windows: readFileSync(`${files.windows}.sig`, "utf8").trim() };
  const release = (change = {}) =>
    stageRelease({ version: VERSION, notes: "Fixes.", files, signatures, config, cargoToml: CARGO, webHtml: WEB, out: join(dir, "out"), now: new Date("2026-11-05T12:00:00.123Z"), ...change });
  return { dir, key, files, signatures, config, release };
}

// latest.json points every platform at a file this release uploads, under the names the website
// links, with signatures the updater accepts. Fails if a target key, URL, name or signature drifts.
test("a release is staged with latest.json at stable names, signed with the update key", (t) => {
  const { dir, signatures, release } = setUp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const staged = release();
  assert.deepEqual(staged.map((path) => path.slice(join(dir, "out").length + 1)).sort(), Object.values(ASSETS).sort());
  const manifest = JSON.parse(readFileSync(join(dir, "out", ASSETS.manifest), "utf8"));
  const base = `https://github.com/danielfang7/MesoVibe/releases/download/v${VERSION}/`;
  assert.deepEqual(manifest, {
    version: VERSION,
    notes: "Fixes.",
    pub_date: "2026-11-05T12:00:00Z",
    platforms: {
      "darwin-aarch64": { signature: signatures.mac, url: `${base}MesoVibe.app.tar.gz` },
      "windows-x86_64": { signature: signatures.windows, url: `${base}MesoVibe-Setup.exe` },
    },
  });
  const sums = readFileSync(join(dir, "out", ASSETS.checksums), "utf8");
  for (const name of [ASSETS.mac, ASSETS.dmg, ASSETS.windows, ASSETS.manifest]) assert.match(sums, new RegExp(`^[0-9a-f]{64}  ${name.replaceAll(".", "\\.")}$`, "m"));
});

// No release ships a signature installed copies would reject. Fails if the check is skipped, or
// accepts another key or a changed file.
test("a signature from another key, or for a changed file, stops the release", (t) => {
  const { dir, files, release } = setUp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const other = join(dir, "other.key");
  tauri("signer", "generate", "--ci", "-w", other, "-p", "test");
  const foreign = join(dir, "foreign.bin");
  writeFileSync(foreign, "a Windows installer");
  tauri("signer", "sign", "-f", other, "-p", "test", foreign);
  assert.throws(() => release({ signatures: { mac: readFileSync(`${files.mac}.sig`, "utf8"), windows: readFileSync(`${foreign}.sig`, "utf8") } }), /signed with another key/);
  writeFileSync(files.mac, "a Mac update, changed after signing");
  assert.throws(() => release(), /doesn't match the file/);
});

// Fails if any of these checks is dropped.
test("a release refuses a wrong version, a missing signature, a dead web link or no public key", (t) => {
  const { dir, signatures, config, release } = setUp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => release({ version: "9.9.9" }), /isn't the app's version in Cargo\.toml/);
  assert.throws(() => release({ signatures: { mac: signatures.mac } }), /No signature for the windows update/);
  assert.throws(() => release({ webHtml: `${WEB}<a href="https://github.com/x/y/releases/latest/download/MesoVibe-x64.dmg">` }), /MesoVibe-x64\.dmg/);
  const unkeyed = { ...config, plugins: { updater: { ...config.plugins.updater, pubkey: "" } } };
  assert.throws(() => release({ config: unkeyed }), /no updater public key/);
});

// The tag GitHub makes on publishing must name the commit that was built. Fails if the draft drops
// --target and the tag lands on whatever main is at publish time.
test("a draft release tags the commit it was built from", () => {
  const args = draftArgs({ version: "0.2.0", notesFile: "notes.md", commit: "2641533abc", files: ["a.dmg", "latest.json"] });
  assert.deepEqual(args.slice(0, 6), ["release", "create", "v0.2.0", "--draft", "--target", "2641533abc"]);
  assert.deepEqual(args.slice(-4), ["--notes-file", "notes.md", "a.dmg", "latest.json"]);
});

// Fails if the page or ASSETS renames a download.
test("the website links only files a release uploads", () => {
  const linked = linkedAssets(WEB);
  assert.ok(linked.length >= 2, "the page links the installers");
  for (const name of linked) assert.ok(Object.values(ASSETS).includes(name), name);
});

// The Windows installer CI built is taken only from the release commit's own push to main, once that
// run has succeeded, never from a pull request's run or another commit's. Fails if another build
// could ship, or a build still running or failed is taken.
test("the Windows installer from CI is the release commit's finished build on main", () => {
  const commit = "9635f9108f70d134e83b629c4a42929b4bd47c43";
  const run = (databaseId, change = {}) => ({ databaseId, event: "push", headBranch: "main", headSha: commit, status: "completed", conclusion: "success", ...change });
  assert.equal(windowsRunFor([run(3, { conclusion: "cancelled" }), run(2)], commit), 2);
  assert.throws(() => windowsRunFor([run(4, { event: "pull_request", headBranch: "feat/x" })], commit), /no Windows build of 9635f91 on main/);
  assert.throws(() => windowsRunFor([run(5, { headSha: "0".repeat(40) })], commit), /no Windows build of 9635f91 on main/);
  assert.throws(() => windowsRunFor([run(6, { status: "in_progress", conclusion: "" })], commit), /still building .*gh run watch 6/);
  assert.throws(() => windowsRunFor([run(7, { conclusion: "failure" })], commit), /didn't succeed \(failure\)/);
  assert.equal(windowsInstallerName("0.10.0"), "MesoVibe_0.10.0_x64-setup.exe");
});

// A release takes its Windows installer one way: CI's build or a file. Fails if neither, or both,
// are accepted.
test("a release takes the Windows installer from CI or from a file, not both", () => {
  const base = ["--version", "0.10.0", "--notes", "notes.md", "--mac", "MesoVibe.app.tar.gz", "--dmg", "MesoVibe.dmg", "--no-web"];
  assert.equal(parseArgs([...base, "--windows-from-ci"]).windowsFromCi, true);
  assert.equal(parseArgs([...base, "--windows", "setup.exe"]).windows, "setup.exe");
  assert.throws(() => parseArgs(base), /one way/);
  assert.throws(() => parseArgs([...base, "--windows", "setup.exe", "--windows-from-ci"]), /one way/);
});

// Fails if CI's Windows workflow stops building on pushes to main or renames its artifact, which
// would leave --windows-from-ci nothing to download.
test("CI's Windows workflow uploads the installer a release takes", () => {
  const workflow = readFileSync(join(REPO, ".github", "workflows", WINDOWS_CI.workflow), "utf8");
  assert.match(workflow, new RegExp(`name: ${WINDOWS_CI.artifact}\\r?\\n`));
  assert.match(workflow, /push:\r?\n\s+branches: \[main\]/);
  assert.match(workflow, /pnpm tauri build --bundles nsis/);
});

/** A browser version bundle as scripts/pack-web.mjs packs it, with the page at `base`. */
const webBundle = (base = "/web/") =>
  gzipSync(tar(bundleFiles([{ name: "web.html", bytes: Buffer.from(`<script type="module" src="${base}assets/web-1.js"></script>`) }, { name: "assets/web-1.js", bytes: Buffer.from("1") }])));

// The browser version is attached under its versioned name, which the website's build downloads,
// and listed in SHA256SUMS with the hash browser.json names. Fails if it's renamed or left out.
test("a release attaches the browser version under its versioned name, in SHA256SUMS", (t) => {
  const { dir, files, release } = setUp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundle = webBundle();
  const web = join(dir, "packed.tar.gz");
  writeFileSync(web, bundle);
  const staged = release({ files: { ...files, web } }).map((path) => path.slice(join(dir, "out").length + 1));
  assert.ok(staged.includes(webBundleName(VERSION)), staged.join(", "));
  const sums = readFileSync(join(dir, "out", ASSETS.checksums), "utf8");
  assert.ok(sums.includes(`${createHash("sha256").update(bundle).digest("hex")}  ${webBundleName(VERSION)}\n`), sums);
});

// Fails if a file that isn't the page packed for /web/ can ship as the browser version.
test("a release refuses a browser version that isn't packed for the website", () => {
  checkWebBundle(webBundle());
  assert.throws(() => checkWebBundle(webBundle("/MesoVibe/web/")), /served at \/web\//);
  assert.throws(() => checkWebBundle(gzipSync(tar([{ name: "assets/web-1.js", bytes: Buffer.from("1") }]))), /no index.html/);
  assert.throws(() => checkWebBundle(Buffer.from("not a bundle")), /isn't a bundle/);
});

// The browser version comes one way, as the Windows installer does, and from the release commit's
// own build on main. Fails if none or two ways are accepted, or another run's bundle is taken.
test("a release takes the browser version from CI, from a file, or not at all", () => {
  const base = ["--version", "0.10.0", "--notes", "notes.md", "--mac", "MesoVibe.app.tar.gz", "--dmg", "MesoVibe.dmg", "--windows-from-ci"];
  assert.equal(parseArgs([...base, "--web-from-ci"]).webFromCi, true);
  assert.equal(parseArgs([...base, "--web", "web.tar.gz"]).web, "web.tar.gz");
  assert.equal(parseArgs([...base, "--no-web"]).noWeb, true);
  assert.throws(() => parseArgs(base), /browser version one way/);
  assert.throws(() => parseArgs([...base, "--web-from-ci", "--no-web"]), /browser version one way/);
  const commit = "9635f9108f70d134e83b629c4a42929b4bd47c43";
  const run = (databaseId, change = {}) => ({ databaseId, event: "push", headBranch: "main", headSha: commit, status: "completed", conclusion: "success", ...change });
  assert.equal(webRunFor([run(3, { event: "pull_request", headBranch: "feat/x" }), run(2)], commit), 2);
  assert.throws(() => webRunFor([run(6, { status: "in_progress", conclusion: "" })], commit), /still building the browser version/);
  assert.throws(() => webRunFor([], commit), /no browser version build of 9635f91 on main.*--web/);
});

// Fails if CI stops packing the browser version on pushes to main or renames its artifact, which
// would leave --web-from-ci nothing to download.
test("CI packs and keeps the browser version a release takes", () => {
  const workflow = readFileSync(join(REPO, ".github", "workflows", WEB_CI.workflow), "utf8");
  assert.match(workflow, new RegExp(`name: ${WEB_CI.artifact}\\r?\\n`));
  assert.match(workflow, /push:\r?\n\s+branches: \[main\]/);
  assert.match(workflow, /node scripts\/pack-web\.mjs/);
});
