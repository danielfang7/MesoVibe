// The /api/release endpoint in web/api: the version and date under the home page's download button,
// read from the app's own update file. Run against a fake fetch, so no network is needed.
import { test } from "node:test";
import assert from "node:assert/strict";

import { MANIFEST, release } from "../web/api/release.js";

function fakeFetch(respond) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return respond();
  };
  return { fetchImpl, calls };
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });

// Fails if the endpoint stops passing the version and date through, reads another file, or drops
// the cache header that keeps GitHub to a few requests an hour.
test("a good update file gives the version and date, cached for 10 minutes", async () => {
  const { fetchImpl, calls } = fakeFetch(() => json({ version: "0.9.0", pub_date: "2026-11-28T22:33:36Z", notes: "x" }));
  const response = await release({ fetchImpl });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { version: "0.9.0", date: "2026-11-28T22:33:36.000Z" });
  assert.match(response.headers.get("Cache-Control"), /s-maxage=600/);
  assert.equal(calls[0].url, MANIFEST);
  assert.equal(calls[0].options.redirect, "follow");
});

// Fails if text from the update file other than a plain version number and a date can reach the page.
test("an update file without a plain version or a real date is a 502", async () => {
  for (const body of [
    { version: "1.0", pub_date: "2026-11-28T22:33:36Z" },
    { version: "0.9.0<script>", pub_date: "2026-11-28T22:33:36Z" },
    { version: "0.9.0", pub_date: "soon" },
    { pub_date: "2026-11-28T22:33:36Z" },
    {},
  ]) {
    const response = await release({ fetchImpl: fakeFetch(() => json(body)).fetchImpl });
    assert.equal(response.status, 502, JSON.stringify(body));
    assert.equal((await response.json()).version, undefined);
  }
});

// Fails if a GitHub error, a non-JSON answer or a network failure throws instead of answering 502
// (the page then keeps the version written into it).
test("GitHub errors, bad JSON and network failures are a 502, cached briefly", async () => {
  const failures = [
    () => json({ message: "Not Found" }, 404),
    () => new Response("<html>oops</html>", { status: 200 }),
    () => {
      throw new TypeError("fetch failed");
    },
  ];
  for (const respond of failures) {
    const response = await release({ fetchImpl: fakeFetch(respond).fetchImpl });
    assert.equal(response.status, 502);
    assert.match(response.headers.get("Cache-Control"), /s-maxage=60\b/);
  }
});

// Fails if a "v0.9.0" tag-style version stops being accepted as 0.9.0.
test("a version written with a leading v is read as the plain number", async () => {
  const response = await release({ fetchImpl: fakeFetch(() => json({ version: "v1.2.3", pub_date: "2027-01-05T00:00:00Z" })).fetchImpl });
  assert.equal((await response.json()).version, "1.2.3");
});
