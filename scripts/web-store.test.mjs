// What the browser version keeps: settings, plugin data and the readers' shapes, with the app's
// rules for plugin data.

import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_SETTINGS, MAX_PLUGIN_BYTES, Store, memory } from "../ui/src/web/store.ts";

/** A store over a map, with `broken` making reads of one plugin fail as a browser's can. */
function storeWith(start = {}) {
  const kv = memory();
  const broken = new Set();
  const backed = {
    get: async (shelf, key) => {
      if (broken.has(`${shelf}/${key}`)) throw new Error("read failed");
      return kv.get(shelf, key);
    },
    put: kv.put,
  };
  for (const [key, value] of Object.entries(start)) {
    const [shelf, name] = key.split("/");
    void kv.put(shelf, name, value);
  }
  return { store: new Store(backed, true), broken, kv };
}

// A plugin that couldn't read its history must not save over it. Fails if a save goes through
// after a failed read, or stays refused after a read works again.
test("a plugin whose data couldn't be read can't save over it until a read works", async () => {
  const { store, broken, kv } = storeWith({ "plugins/loot": JSON.stringify({ sessions: [1, 2, 3] }) });
  broken.add("plugins/loot");
  await assert.rejects(store.pluginGet("loot"));
  await assert.rejects(store.pluginSet("loot", { sessions: [] }), /couldn't be read/);
  assert.equal(await kv.get("plugins", "loot"), JSON.stringify({ sessions: [1, 2, 3] }), "history kept");
  broken.delete("plugins/loot");
  assert.deepEqual(await store.pluginGet("loot"), { sessions: [1, 2, 3] });
  await store.pluginSet("loot", { sessions: [4] });
  assert.deepEqual(await store.pluginGet("loot"), { sessions: [4] });
});

// Data that isn't JSON counts as unreadable too. Fails if it reads as nothing and a save replaces it.
test("plugin data that can't be understood is refused like data that can't be read", async () => {
  const { store } = storeWith({ "plugins/loot": "{not json" });
  await assert.rejects(store.pluginGet("loot"), /can't be understood/);
  await assert.rejects(store.pluginSet("loot", {}));
  assert.equal(await store.pluginGet("other"), null, "a plugin with nothing kept reads as null");
});

// The app's 4 MB limit holds in the browser. Fails if a larger save is kept.
test("a plugin can keep at most 4 MB", async () => {
  const { store } = storeWith();
  await store.pluginSet("loot", "a".repeat(MAX_PLUGIN_BYTES - 2));
  await assert.rejects(store.pluginSet("loot", "a".repeat(MAX_PLUGIN_BYTES)), /the limit is 4194304/);
});

// Settings added in a later version must start at their defaults. Fails if a missing setting is
// undefined, or unreadable settings break the page.
test("settings fill in what wasn't kept, and fall back to the defaults when unreadable", async () => {
  const { store } = storeWith({ "settings/settings": JSON.stringify({ firstRunDone: true, priceWorld: "zenith" }) });
  const settings = await store.settings();
  assert.equal(settings.firstRunDone, true);
  assert.equal(settings.priceWorld, "zenith");
  assert.equal(settings.priceLabel, DEFAULT_SETTINGS.priceLabel);
  assert.deepEqual(settings.chatOverlayChannels, DEFAULT_SETTINGS.chatOverlayChannels);
  const garbled = storeWith({ "settings/settings": "{" }).store;
  assert.deepEqual(await garbled.settings(), DEFAULT_SETTINGS);
});

// A reader that dropped its shapes must start from nothing next visit. Fails if the dropped shapes
// come back as an empty text, which the engine can't read.
test("shapes a reader dropped come back as none", async () => {
  const { store } = storeWith();
  await store.keep("expBar", "shapes");
  await store.keepNames(JSON.stringify({ names: { ab: { width: 2, height: 1, png: "data:" } } }));
  assert.deepEqual(await store.knowledge(), {
    expBar: "shapes",
    mesos: null,
    tooltipFont: null,
    tooltipDismissed: null,
    names: '{"names":{"ab":{"width":2,"height":1,"png":"data:"}}}',
  });
  assert.deepEqual(await store.namePictures(), { ab: { width: 2, height: 1, png: "data:" } });
  await store.keep("expBar", null);
  assert.equal((await store.knowledge()).expBar, null);
});

// The last price file is what the Prices tab shows offline, and Recently checked is the player's
// own list. Fails if either is lost between visits, or Recently checked grows past the app's 8.
test("the price file and Recently checked are kept for the next visit", async () => {
  const { store } = storeWith();
  assert.equal(await store.priceFile(), null);
  await store.keepPriceFile('{"version":1}', '"tag"');
  assert.deepEqual(await store.priceFile(), { text: '{"version":1}', etag: '"tag"' });
  await store.keepPriceFile('{"version":1}', null);
  assert.equal((await store.priceFile()).etag, null);
  await store.setPriceRecent([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(await store.priceRecent(), [1, 2, 3, 4, 5, 6, 7, 8]);
});
