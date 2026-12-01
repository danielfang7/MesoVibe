// GET /api/release: the latest MesoVibe version and its release date, for the line under the home
// page's download button. It reads the same update file every installed MesoVibe checks
// (app/tauri.conf.json, updater endpoint), so the site and the app always agree on what's latest.
// The page can't ask GitHub itself: the site's Content-Security-Policy only lets it fetch from
// mesovibe.com. The answer is cached for 10 minutes, so GitHub sees a few requests an hour at most.
//
// It takes its fetch as an argument, so scripts/release-service.test.mjs runs it without the network.

export const MANIFEST = "https://github.com/danielfang7/MesoVibe/releases/latest/download/latest.json";

const CACHED = "public, max-age=0, s-maxage=600, stale-while-revalidate=86400";
/** A failed answer is cached briefly, so a GitHub outage doesn't turn into a request per visit. */
const FAILED = "public, max-age=0, s-maxage=60";

function answer(body, status, cacheControl) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl },
  });
}

/** The latest release as `{ version, date }`, or a 502 when the update file is missing or odd. */
export async function release({ fetchImpl, timeoutMs = 5000 }) {
  try {
    const response = await fetchImpl(MANIFEST, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return answer({ error: "The update file isn't available." }, 502, FAILED);
    const manifest = await response.json();
    const version = typeof manifest.version === "string" ? manifest.version.replace(/^v/, "") : "";
    const date = new Date(typeof manifest.pub_date === "string" ? manifest.pub_date : NaN);
    // Only a plain version number and a real date reach the page, never other text from the file.
    if (!/^\d+\.\d+\.\d+$/.test(version) || Number.isNaN(date.getTime())) {
      return answer({ error: "The update file has no version or date." }, 502, FAILED);
    }
    return answer({ version, date: date.toISOString() }, 200, CACHED);
  } catch {
    return answer({ error: "The update file couldn't be read." }, 502, FAILED);
  }
}

export function GET() {
  return release({ fetchImpl: fetch });
}
