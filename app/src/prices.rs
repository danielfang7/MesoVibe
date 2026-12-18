//! Free Market prices from Cozy Markets, through MesoVibe's price service on mesovibe.com
//! (web/api). The service holds the Cozy key and rebuilds one price file after each Cozy update;
//! the app downloads that file and keeps the last copy for when it's offline. The request carries
//! nothing about the player or the game. The answers the Prices tab and the price label give from
//! the file are shared with the browser version (`mesovibe_host::prices`), re-exported here.
//!
//! ```text
//!   start ──5 s──► download ─┬─ new file (200) ───► kept as prices.json, the panel told
//!     ▲                      ├─ same file (304) ──► noted
//!     │                      └─ offline, or the service down ──► the old copy stays
//!     └── 30 min after each Cozy update (00:30, 06:30, 12:30, 18:30 UTC) plus up to 10 min, never
//!         within an hour of the last try; an hour after a failure while there's no copy at all
//! ```

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub use mesovibe_host::prices::*;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::dock;
use crate::store::{try_read_json, write_bytes};

/// The price file. The `www` host, because the bare domain answers with a redirect to it.
const PRICES_URL: &str = "https://www.mesovibe.com/api/prices";

/// The first download, once the rest of MesoVibe has started.
const FIRST_DOWNLOAD: Duration = Duration::from_secs(5);
/// Cozy updates at these UTC hours; the service rebuilds the file 15 minutes later.
const SLOT_HOURS: [u64; 4] = [0, 6, 12, 18];
/// Downloads come this long after each hour, once the new file has been built.
const SLOT_MINUTE: u64 = 30;
/// Each player's download comes up to this much later, so players don't all ask at once.
const SPREAD: Duration = Duration::from_secs(10 * 60);
/// Never more than one download an hour, whatever the schedule says.
const MIN_GAP: Duration = Duration::from_secs(60 * 60);
/// The longest sleep before the schedule is read again. It's wall-clock time, which keeps going
/// while the computer sleeps, so a long sleep would oversleep a download that came due.
const WAKE_EVERY: Duration = Duration::from_secs(10 * 60);
/// How long one download may take.
const TIMEOUT: Duration = Duration::from_secs(30);

const FILE: &str = "prices.json";
const ETAG_FILE: &str = "prices.etag";
const RECENT_FILE: &str = "prices-recent.json";

/// Items Recently checked keeps.
const RECENT_MAX: usize = 8;

// MARK: downloading

/// Where the prices stand, for the panel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceStatus {
    /// A download is under way.
    pub downloading: bool,
    /// The last download failed: offline, or the price service down.
    pub failed: bool,
    /// When Cozy last updated each world's prices in the copy kept, as ISO times; none before
    /// the first download.
    pub updated: Option<Updated>,
    /// When the price service last answered, in ms since the epoch.
    pub checked_at_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Updated {
    pub windia: String,
    pub zenith: String,
}

fn updated(prices: &Prices) -> Updated {
    Updated {
        windia: prices.updated_at(World::Windia).to_string(),
        zenith: prices.updated_at(World::Zenith).to_string(),
    }
}

struct Inner {
    prices: Option<Arc<Prices>>,
    /// The ETag of the copy kept, sent so an unchanged file comes back as a short "not modified".
    etag: Option<String>,
    status: PriceStatus,
    /// Recently checked, newest first.
    recent: Vec<u32>,
}

/// The prices kept on this computer, and the thread that keeps them current.
pub struct PriceBook {
    dir: PathBuf,
    inner: Arc<Mutex<Inner>>,
}

impl PriceBook {
    /// Loads the copy kept in `dir`, if any, and starts the downloads.
    pub fn start(app: &AppHandle, dir: PathBuf) -> PriceBook {
        let book = PriceBook::open(dir);
        let (app, dir, inner) = (app.clone(), book.dir.clone(), Arc::clone(&book.inner));
        let _ = std::thread::Builder::new()
            .name("mesovibe-prices".to_string())
            .spawn(move || run(&app, &dir, &inner));
        book
    }

    /// The copy kept in `dir`, without downloading.
    fn open(dir: PathBuf) -> PriceBook {
        let (prices, etag) = load(&dir);
        let recent = try_read_json::<Vec<u32>>(&dir.join(RECENT_FILE))
            .ok()
            .flatten()
            .unwrap_or_default();
        let status = PriceStatus {
            downloading: false,
            failed: false,
            updated: prices.as_ref().map(updated),
            checked_at_ms: None,
        };
        PriceBook {
            dir,
            inner: Arc::new(Mutex::new(Inner {
                prices: prices.map(Arc::new),
                etag,
                status,
                recent: recent.into_iter().take(RECENT_MAX).collect(),
            })),
        }
    }

    pub fn status(&self) -> PriceStatus {
        lock(&self.inner).status.clone()
    }

    /// The prices kept, for one lookup. The lock is let go before the lookup runs, so a download
    /// finishing meanwhile never waits on a search.
    pub fn prices(&self) -> Option<Arc<Prices>> {
        lock(&self.inner).prices.clone()
    }

    pub fn recent(&self) -> Vec<u32> {
        lock(&self.inner).recent.clone()
    }

    /// Replaces Recently checked (the panel adds to it, clears it and undoes a clear).
    pub fn set_recent(&self, ids: Vec<u32>) -> Result<(), String> {
        let mut ids = ids;
        ids.truncate(RECENT_MAX);
        let text = serde_json::to_vec(&ids).map_err(|e| e.to_string())?;
        let mut inner = lock(&self.inner);
        write_bytes(&self.dir.join(RECENT_FILE), &text)?;
        inner.recent = ids;
        Ok(())
    }
}

/// The copy kept and its ETag. A copy that can't be read is set aside, and its ETag dropped, so
/// the next download fetches the whole file again.
fn load(dir: &Path) -> (Option<Prices>, Option<String>) {
    let path = dir.join(FILE);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(_) => return (None, None),
    };
    match parse(&bytes) {
        Ok(prices) => {
            let etag = std::fs::read_to_string(dir.join(ETAG_FILE))
                .ok()
                .map(|tag| tag.trim().to_string())
                .filter(|tag| !tag.is_empty());
            (Some(prices), etag)
        }
        Err(_) => {
            let _ = std::fs::rename(&path, dir.join(format!("{FILE}.corrupt")));
            let _ = std::fs::remove_file(dir.join(ETAG_FILE));
            (None, None)
        }
    }
}

/// The download thread: downloads when due, forever.
fn run(app: &AppHandle, dir: &Path, inner: &Mutex<Inner>) {
    let client = match client(&app.package_info().version.to_string()) {
        Ok(client) => client,
        // Nothing can download: say so, rather than "Getting prices…" for good.
        Err(_) => {
            let mut inner = lock(inner);
            inner.status.failed = true;
            tell(app, &inner.status);
            return;
        }
    };
    let mut due = now_ms().saturating_add(FIRST_DOWNLOAD.as_millis() as u64);
    loop {
        let now = now_ms();
        if now < due {
            std::thread::sleep(Duration::from_millis(due - now).min(WAKE_EVERY));
            continue;
        }
        let tried = now_ms();
        let ok = download(app, dir, inner, &client);
        let has_copy = lock(inner).prices.is_some();
        due = next_download(tried, ok, has_copy, spread_ms());
    }
}

/// The HTTP client: the same TLS as MesoVibe's update check, and a user agent naming only
/// MesoVibe and its version.
fn client(version: &str) -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .user_agent(format!("MesoVibe/{version}"))
        .timeout(TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}

/// One download. Whether the price service answered.
fn download(app: &AppHandle, dir: &Path, inner: &Mutex<Inner>, client: &reqwest::Client) -> bool {
    let etag = {
        let mut inner = lock(inner);
        inner.status.downloading = true;
        tell(app, &inner.status);
        inner.etag.clone()
    };
    let fetched = tauri::async_runtime::block_on(fetch(client, etag.as_deref()));
    let answered = fetched.and_then(|(status, etag, body)| answer(status, etag, body));
    let mut inner = lock(inner);
    inner.status.downloading = false;
    let ok = match answered {
        Ok(Answer::New {
            prices,
            bytes,
            etag,
        }) => {
            // Kept on disk for the next start; if that fails, this run still uses it.
            if write_bytes(&dir.join(FILE), &bytes).is_ok() {
                let _ = match &etag {
                    Some(tag) => write_bytes(&dir.join(ETAG_FILE), tag.as_bytes()),
                    None => std::fs::remove_file(dir.join(ETAG_FILE)).map_err(|e| e.to_string()),
                };
            }
            inner.status.updated = Some(updated(&prices));
            inner.prices = Some(Arc::from(prices));
            inner.etag = etag;
            true
        }
        Ok(Answer::Same) => true,
        Err(_) => false,
    };
    inner.status.failed = !ok;
    if ok {
        inner.status.checked_at_ms = Some(now_ms());
    }
    tell(app, &inner.status);
    ok
}

async fn fetch(
    client: &reqwest::Client,
    etag: Option<&str>,
) -> Result<(u16, Option<String>, Vec<u8>), String> {
    let mut request = client.get(PRICES_URL);
    if let Some(tag) = etag {
        request = request.header(reqwest::header::IF_NONE_MATCH, tag);
    }
    let response = request.send().await.map_err(|e| e.to_string())?;
    let status = response.status().as_u16();
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|tag| tag.to_str().ok())
        .map(str::to_string);
    if response
        .content_length()
        .is_some_and(|n| n > MAX_FILE_BYTES as u64)
    {
        return Err("The price file is too big to be the price file.".into());
    }
    let body = response.bytes().await.map_err(|e| e.to_string())?;
    Ok((status, etag, body.to_vec()))
}

/// What the price service's answer means.
enum Answer {
    /// A new file, read and ready.
    New {
        prices: Box<Prices>,
        bytes: Vec<u8>,
        etag: Option<String>,
    },
    /// The file hasn't changed since the copy kept.
    Same,
}

fn answer(status: u16, etag: Option<String>, body: Vec<u8>) -> Result<Answer, String> {
    match status {
        200 => {
            let prices = Box::new(parse(&body)?);
            Ok(Answer::New {
                prices,
                bytes: body,
                etag,
            })
        }
        304 => Ok(Answer::Same),
        503 => Err("The price service has no prices right now.".into()),
        other => Err(format!("The price service answered {other}.")),
    }
}

/// When the next download is due (ms since the epoch), after one tried at `tried_ms`: the next
/// slot after it, but never within an hour of it. While there's no copy at all, a failure is
/// tried again an hour later, so a first start while offline doesn't wait hours for prices once
/// the computer is back online.
fn next_download(tried_ms: u64, ok: bool, has_copy: bool, spread_ms: u64) -> u64 {
    let gap = tried_ms.saturating_add(MIN_GAP.as_millis() as u64);
    if !ok && !has_copy {
        return gap;
    }
    const HOUR: u64 = 60 * 60 * 1000;
    const DAY: u64 = 24 * HOUR;
    let day = tried_ms / DAY * DAY;
    let slot = (0..=1)
        .flat_map(|d| SLOT_HOURS.map(|h| day + d * DAY + h * HOUR + SLOT_MINUTE * 60 * 1000))
        .map(|at| at + spread_ms)
        .find(|&at| at > tried_ms)
        .unwrap_or(gap);
    slot.max(gap)
}

/// A fresh spread for the next slot, from 0 up to [`SPREAD`]. Not secret, so the standard
/// library's randomly keyed hasher is random enough.
fn spread_ms() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(now_ms());
    hasher.finish() % (SPREAD.as_millis() as u64 + 1)
}

/// Tells the panel. Only the panel listens: never every window.
fn tell(app: &AppHandle, status: &PriceStatus) {
    let _ = app.emit_to(dock::PANEL, "prices://status", status.clone());
}

fn lock(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    inner
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Opens an address in the player's browser.
pub fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let wide = |text: &str| {
            text.encode_utf16()
                .chain(std::iter::once(0))
                .collect::<Vec<u16>>()
        };
        let (verb, file) = (wide("open"), wide(url));
        // SAFETY: both strings are NUL-terminated UTF-16 that outlive the call; the owner window,
        // parameters and directory may be null.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        // Above 32 means it opened (ShellExecuteW's documented convention).
        if result as isize > 32 {
            Ok(())
        } else {
            Err("Windows couldn't open the page in your browser.".to_string())
        }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use mesovibe_host::prices::test_support::sample_file;

    use super::*;

    const HOUR: u64 = 60 * 60 * 1000;
    const MINUTE: u64 = 60 * 1000;
    /// 2026-11-25T00:00:00Z.
    const DAY_START: u64 = 1_795_564_800_000;

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "mesovibe-prices-{name}-{}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    // Downloads land 30 minutes after each Cozy update plus the spread, never within an hour of
    // the last. Fails if a slot is skipped, two downloads come within an hour, or the day wraps
    // wrong.
    #[test]
    fn downloads_follow_cozys_updates_and_never_come_within_an_hour() {
        let at = |h: u64, m: u64| DAY_START + h * HOUR + m * MINUTE;
        // At start, 05:00: the 06:30 slot.
        assert_eq!(next_download(at(5, 0), true, true, 0), at(6, 30));
        assert_eq!(next_download(at(5, 0), true, true, 7 * MINUTE), at(6, 37));
        // Started at 06:05: 06:30 is too soon, so an hour after, not 12:30.
        assert_eq!(next_download(at(6, 5), true, true, 0), at(7, 5));
        // Just after a slot's download: the next slot.
        assert_eq!(next_download(at(6, 34), true, true, 0), at(12, 30));
        // Late in the day: tomorrow's first slot.
        assert_eq!(
            next_download(at(18, 40), true, true, 0),
            DAY_START + 24 * HOUR + 30 * MINUTE
        );
        // Offline with a copy kept: the next slot, like any other.
        assert_eq!(next_download(at(6, 34), false, true, 0), at(12, 30));
    }

    // A first start while offline keeps trying hourly, so prices arrive soon after the computer is
    // back online. Fails if it waits for the next slot, or tries more than once an hour.
    #[test]
    fn with_no_copy_a_failed_download_is_tried_again_an_hour_later() {
        let tried = DAY_START + 6 * HOUR + 40 * MINUTE;
        assert_eq!(next_download(tried, false, false, 0), tried + HOUR);
    }

    // The service's answers: a new file, "not modified", and failures. Fails if a 304 drops the
    // copy, a 503 reads as success, or a broken 200 is kept.
    #[test]
    fn the_services_answers_mean_new_same_or_failed() {
        let new = answer(200, Some("\"abc\"".into()), sample_file().into_bytes());
        assert!(matches!(new, Ok(Answer::New { etag: Some(ref tag), .. }) if tag == "\"abc\""));
        assert!(matches!(answer(304, None, Vec::new()), Ok(Answer::Same)));
        assert!(answer(503, None, Vec::new()).is_err());
        assert!(answer(404, None, Vec::new()).is_err());
        assert!(answer(200, None, b"{}".to_vec()).is_err());
    }

    // The copy kept comes back after a restart, with its ETag; a damaged one is set aside so the
    // next download fetches the whole file. Fails if a damaged copy blocks prices for good or its
    // ETag is still sent.
    #[test]
    fn the_copy_kept_survives_a_restart_and_a_damaged_one_is_set_aside() {
        let dir = temp_dir("load");
        std::fs::write(dir.join(FILE), sample_file()).unwrap();
        std::fs::write(dir.join(ETAG_FILE), "\"abc\"\n").unwrap();
        let book = PriceBook::open(dir.clone());
        assert!(book.prices().is_some());
        assert_eq!(lock(&book.inner).etag.as_deref(), Some("\"abc\""));
        assert_eq!(
            book.status().updated.map(|u| u.windia),
            Some("2026-11-25T18:08:59.000Z".to_string())
        );

        std::fs::write(dir.join(FILE), "{\"version\":1,\"worl").unwrap();
        let damaged = PriceBook::open(dir.clone());
        assert!(damaged.prices().is_none());
        assert_eq!(lock(&damaged.inner).etag, None, "the ETag goes with it");
        assert!(dir.join(format!("{FILE}.corrupt")).exists());
        assert!(!dir.join(ETAG_FILE).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    // Recently checked comes back after a restart, holding at most eight. Fails if it's lost or
    // grows past eight.
    #[test]
    fn recently_checked_survives_a_restart() {
        let dir = temp_dir("recent");
        let book = PriceBook::open(dir.clone());
        assert!(book.recent().is_empty());
        book.set_recent((1..=10).collect()).unwrap();
        assert_eq!(
            PriceBook::open(dir.clone()).recent(),
            (1..=8).collect::<Vec<_>>()
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
