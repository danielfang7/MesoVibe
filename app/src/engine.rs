//! Runs the engine (capture, recognizers, typed events) on its own thread and reports to the panel.
//!
//! The thread owns the platform's capture backend and ticks the engine at 4 Hz while reading is
//! on and a game window is known. With no game window it looks for one every 2 s, the way
//! MesoVibe waits in the tray for hours (presence.rs). Each tick sends the panel a small status
//! (`engine://status`) and each event (`engine://event`), and new whisper, party and friend lines
//! go to the Chat Hub's log and to MesoVibe's own windows only (`engine://chat`).
//! While the "What MesoVibe sees" view is open, it also sends the exact rows the engine read, as
//! a PNG, at most once a second (`engine://snapshot`). Each tick also keeps MesoVibe's windows
//! with the game window (`dock.rs`) and decides whether the panel should be built, hidden or
//! destroyed (`presence.rs`). Nothing is captured while reading is off (Safe mode).
//!
//! The shapes the EXP bar reader confirms (its digits), and the meso total's digits once named,
//! are kept on this computer (`Store`), and the next time reading starts the readers begin from
//! them, so they read from the first frame instead of learning again.
//!
//! An error (a panic) in one step doesn't stop the thread: the step is dropped, along with the
//! runner, and reading starts over from the kept shapes. Otherwise one odd frame would end
//! reading until MesoVibe restarted, with the mini-HUD left frozen over the game.

use std::panic::{self, AssertUnwindSafe};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mesovibe_engine::capture::{Backend, CaptureState, Grab};
use mesovibe_engine::events::Event;
use mesovibe_engine::hp_mp_health::HpMpState;
use mesovibe_engine::recognizers::chat::ChatUnreadable;
use mesovibe_engine::recognizers::exp_bar::{Calibration, ExpBarReader, Unreadable};
use mesovibe_engine::recognizers::meso_total::{MesoReader, MesoState};
use mesovibe_engine::recognizers::quick_slots::QuickSlotState;
use mesovibe_engine::runner::{Runner, Tick};
use mesovibe_engine::unstretch;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::chat::ChatLog;
use crate::dock::{self, Docker};
use crate::label::LabelFollower;
use crate::presence::{self, Presence};
use crate::store::{Learned, Store};

/// One engine tick: 4 Hz, the capture ceiling.
const TICK: Duration = Duration::from_millis(250);
/// The wait between looks for the game while no game window is known: the game takes far longer
/// than this to start, and MesoVibe may wait like this for hours.
const IDLE_TICK: Duration = Duration::from_secs(2);
/// How often the engine checks for commands while reading is off.
const OFF_WAIT: Duration = Duration::from_millis(500);
/// How often the "What MesoVibe sees" thumbnail updates while it's open.
const SNAPSHOT_EVERY: Duration = Duration::from_secs(1);
/// The wait after a step that hit an error, so one that keeps failing doesn't spin.
const AFTER_ERROR: Duration = Duration::from_secs(2);
/// The engine thread's name, by which the panic hook knows an error it recovers from.
const THREAD: &str = "mesovibe-engine";

#[cfg(target_os = "macos")]
type Platform = mesovibe_engine::capture::macos::MacBackend;
#[cfg(windows)]
type Platform = mesovibe_engine::capture::windows::WindowsBackend;
#[cfg(not(any(windows, target_os = "macos")))]
type Platform = Unsupported;

/// What the panel asks of the engine.
pub enum Command {
    /// Reading on (capture) or off (Safe mode).
    SetReading(bool),
    /// The player fixed what blocked capture: look again.
    Retry,
    /// The "What MesoVibe sees" view opened or closed.
    Watch(bool),
    /// The player's answer in the Prices tab for the name being learned with this token: the item
    /// it is, or none of the listed ones (`None`).
    TeachTooltip { token: u64, choice: Option<String> },
}

/// The handle the app keeps to its engine thread.
pub struct Engine {
    commands: Mutex<Sender<Command>>,
}

impl Engine {
    pub fn start(app: AppHandle, reading: bool) -> Engine {
        let (commands, inbox) = mpsc::channel();
        std::thread::Builder::new()
            .name(THREAD.to_string())
            .spawn(move || run(&app, &inbox, reading))
            .expect("start the engine thread");
        Engine {
            commands: Mutex::new(commands),
        }
    }

    pub fn send(&self, command: Command) {
        let commands = self
            .commands
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = commands.send(command);
    }
}

/// Whether a panic on this thread is one the engine recovers from: it's on the engine thread.
pub fn recovers_here() -> bool {
    std::thread::current().name() == Some(THREAD)
}

/// What the panel shows about capture and the EXP bar, every tick.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// Reading is switched on.
    pub reading: bool,
    /// `off`, `no_game`, `capturing`, `paused` or `blocked`.
    pub state: &'static str,
    pub game: Option<Game>,
    /// The game window covers its whole display: Full Screen, where the game scales its picture
    /// to the display and only some of its sizes can be read.
    pub full_screen: bool,
    /// The EXP bar this tick, when it was read.
    pub exp: Option<Reading>,
    /// Why the EXP bar couldn't be read this tick (`learning`, `screen_dark`, `hud_not_found`,
    /// ...), when it wasn't.
    pub unreadable: Option<&'static str>,
    /// Why capture is blocked, in words the player can act on.
    pub error: Option<String>,
    /// The chat box this tick: `reading`, `not_found`, `scrolled_back` or `unsupported`, when
    /// capturing.
    pub chat: Option<&'static str>,
    /// `learning`, `provisional` or `confirmed`.
    pub calibration: &'static str,
    /// This tick brought no new frame.
    pub stale: bool,
    /// The HP and MP numbers this tick, when they were read.
    pub hp_mp: Option<HpMpReading>,
    /// How the HP and MP numbers are being read: `off`, `learning`, `reading`, `covered`,
    /// `not_found` or `missing_digits`.
    pub hp_mp_state: HpMpState,
    /// While `missing_digits`: the digits the EXP field hasn't shown yet, such as "7" or "045".
    /// The one the numbers wait for is among them.
    pub hp_mp_missing: Option<String>,
    /// The map the player is on: `None` before one settled; its key, or no key when its name
    /// can't be read.
    pub map: Option<MapStatus>,
    /// How the meso total is read: `reading`, `learning` or `unsupported` (at this game size), or
    /// `None` while reading is off. Plugins hear it as `Readers.mesos`.
    pub mesos: Option<MesoState>,
    /// How the quick slots are read: `reading`, `not_found` or `unsupported` (at this game size),
    /// or `None` while reading is off. Plugins hear it as `Readers.slots`.
    pub slots: Option<QuickSlotState>,
    /// How item tooltips are read for the price label: `learning` (the game's letters, from the
    /// items the player points at) or `reading`; `None` while the label or reading is off.
    pub tooltips: Option<&'static str>,
    pub at_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapStatus {
    pub key: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub width: u32,
    pub height: u32,
    pub scale: u32,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub level: Option<u16>,
    /// Worked out from the percent when the HUD shows only that (`exp_shown` false), and `None`
    /// when the level's EXP needed isn't known to work it out from.
    pub exp: Option<u64>,
    pub exp_shown: bool,
    pub pct_hundredths: u16,
    pub needed: Option<u64>,
    pub confirmed: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HpMpReading {
    pub hp: u32,
    pub max_hp: u32,
    pub mp: u32,
    pub max_mp: u32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Stamped<'a> {
    at_ms: u64,
    event: &'a Event,
}

/// The wait after a tick in `state`.
fn tick_wait(state: CaptureState) -> Duration {
    match state {
        CaptureState::NoGame => IDLE_TICK,
        CaptureState::Capturing | CaptureState::Paused | CaptureState::CaptureBlocked => TICK,
    }
}

fn run(app: &AppHandle, inbox: &Receiver<Command>, mut reading: bool) {
    let mut runner: Option<Runner<Platform>> = None;
    let mut docker = Docker::default();
    let mut presence = Presence::default();
    // A command that ended a long wait early, handled first on the next tick.
    let mut woke: Option<Command> = None;
    let mut watching = false;
    let mut last_snapshot: Option<Instant> = None;
    // Why capture is blocked, kept while it stays blocked: the error comes on one tick only.
    let mut blocked: Option<String> = None;
    let mut kept = Kept::default();
    let mut label = LabelFollower::default();
    loop {
        let started = Instant::now();
        // The panic hook (main.rs) keeps a note of an error here. What a failed step left half
        // done is dropped below, or put right by the next step.
        let step = panic::catch_unwind(AssertUnwindSafe(|| {
            for command in woke.take().into_iter().chain(inbox.try_iter()) {
                match command {
                    Command::SetReading(on) => reading = on,
                    Command::Retry => {
                        if let Some(runner) = runner.as_mut() {
                            runner.retry();
                        }
                        blocked = None;
                    }
                    Command::Watch(on) => {
                        watching = on;
                        last_snapshot = None;
                    }
                    Command::TeachTooltip { token, choice } => {
                        if let Some(runner) = runner.as_mut() {
                            label.teach(app, runner, token, choice.as_deref());
                        }
                    }
                }
            }
            if reading {
                let (state, grabbed) = tick(
                    app,
                    &mut runner,
                    &mut docker,
                    &mut presence,
                    &mut blocked,
                    &mut kept,
                    &mut label,
                );
                let due = last_snapshot.is_none_or(|t| t.elapsed() >= SNAPSHOT_EVERY);
                if watching && grabbed && due {
                    // Only the bottom strip, never a whole frame read for the map's name or the
                    // meso total; a tick that read one leaves the picture as it was. While a meso
                    // box stays in view every tick reads a whole frame, so the picture waits until
                    // it closes.
                    let strip = runner.as_ref().and_then(|runner| runner.last_strip());
                    if let Some(strip) = strip {
                        if let Some(png) = snapshot(strip) {
                            let _ = app.emit("engine://snapshot", png);
                        }
                        last_snapshot = Some(Instant::now());
                    }
                }
                tick_wait(state)
            } else {
                // Dropping the runner stops capture and frees what it holds.
                runner = None;
                blocked = None;
                docker.rest(app);
                presence.follow(app, presence::Game::Unknown, None);
                let _ = app.emit("engine://status", off_status());
                OFF_WAIT
            }
        }));
        let wait = match step {
            Ok(wait) => wait,
            Err(_) => {
                // The readers may be midway through a frame: start them again, from the kept
                // shapes, on the next step.
                runner = None;
                blocked = None;
                AFTER_ERROR
            }
        };
        let left = wait.saturating_sub(started.elapsed());
        if wait > TICK {
            // A long wait ends early for a command, so turning reading on or retrying is instant.
            match inbox.recv_timeout(left) {
                Ok(command) => woke = Some(command),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
        } else {
            // A tick's own wait runs out, so reading never goes past 4 Hz.
            std::thread::sleep(left);
        }
    }
}

/// One tick of reading: capture, report, and keep MesoVibe's windows with the game. Returns the
/// capture state, and whether the engine grabbed rows (for the "What MesoVibe sees" thumbnail).
fn tick(
    app: &AppHandle,
    runner: &mut Option<Runner<Platform>>,
    docker: &mut Docker,
    presence: &mut Presence,
    blocked: &mut Option<String>,
    kept: &mut Kept,
    label: &mut LabelFollower,
) -> (CaptureState, bool) {
    let runner = runner.get_or_insert_with(|| {
        let (runner, now) = kept_runner(app);
        *kept = now;
        runner
    });
    let tick = runner.tick(steady_ms());
    let exp_bar = runner.exp_reader().knowledge();
    keep(app, Learned::ExpBar, exp_bar, &mut kept.exp_bar);
    let mesos = runner.meso_reader().knowledge();
    keep(app, Learned::MesoTotal, mesos, &mut kept.mesos);
    if let Some(error) = &tick.error {
        *blocked = Some(error.0.clone());
    }
    if tick.state != CaptureState::CaptureBlocked {
        *blocked = None;
    }
    let full_screen = tick
        .window
        .as_ref()
        .and_then(|w| w.placement.as_ref())
        .is_some_and(|p| dock::fills_display(p, &dock::displays(app)));
    let _ = app.emit(
        "engine://status",
        status(&tick, runner, blocked.clone(), full_screen, label.state()),
    );
    let chat_box = match &tick.chat {
        Some(Ok(reading)) => reading.place,
        _ => None,
    };
    docker.follow(app, tick.window.as_ref(), tick.source, chat_box);
    label.follow(app, runner, &tick, docker);
    let game = match &tick.window {
        Some(window) => presence::Game::Present {
            placed: window.placement.is_some(),
            front: window.placement.as_ref().is_some_and(|p| p.front),
        },
        None => presence::Game::Absent,
    };
    let placement = tick.window.as_ref().and_then(|w| w.placement.as_ref());
    presence.follow(app, game, placement);
    let at_ms = now_ms();
    // A settled map's name picture, kept so Past sessions can show it later.
    if let Some(Some(name)) = &tick.map
        && let Err(e) =
            app.state::<crate::game_text::GameText>()
                .remember(&name.key, &name.picture, at_ms)
    {
        eprintln!("Couldn't keep the map's name picture: {e}");
    }
    for event in &tick.events {
        let _ = app.emit("engine://event", Stamped { at_ms, event });
    }
    if let (Some(Ok(reading)), Some(log)) = (&tick.chat, app.try_state::<ChatLog>()) {
        let lines = log.record(reading, at_ms);
        if !lines.is_empty() {
            // Only to MesoVibe's own panel and chat overlay, never to every window.
            for window in [dock::PANEL, dock::CHAT] {
                let _ = app.emit_to(window, "engine://chat", &lines);
            }
        }
    }
    (tick.state, tick.exp.is_some() || tick.stale)
}

/// The readers' confirmed shapes as last kept on this computer.
#[derive(Default)]
struct Kept {
    exp_bar: Option<String>,
    mesos: Option<String>,
}

/// A runner whose EXP bar and meso total readers start from the shapes kept on this computer,
/// where they still read, and the text they would keep.
fn kept_runner(app: &AppHandle) -> (Runner<Platform>, Kept) {
    let store = app.try_state::<Store>();
    let text = |reader| store.as_ref().and_then(|store| store.knowledge(reader));
    let exp = text(Learned::ExpBar)
        .and_then(|text| ExpBarReader::from_knowledge(&text))
        .unwrap_or_default();
    let mesos = text(Learned::MesoTotal)
        .and_then(|text| MesoReader::from_knowledge(&text))
        .unwrap_or_default();
    let kept = Kept {
        exp_bar: exp.knowledge(),
        mesos: mesos.knowledge(),
    };
    (Runner::with_readers(platform(), exp, mesos), kept)
}

/// Keeps a reader's confirmed shapes when they change (one more learned), and forgets them when
/// the reader dropped them because they no longer fit the game: a confirmed reader has knowledge
/// until it drops it.
fn keep(app: &AppHandle, reader: Learned, now: Option<String>, kept: &mut Option<String>) {
    if now == *kept {
        return;
    }
    let Some(store) = app.try_state::<Store>() else {
        return;
    };
    if store.keep_knowledge(reader, now.as_deref()).is_ok() {
        *kept = now;
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn platform() -> Platform {
    Platform::new()
}

#[cfg(not(any(windows, target_os = "macos")))]
fn platform() -> Platform {
    Unsupported
}

/// No capture on this OS: the game is never found.
#[cfg(not(any(windows, target_os = "macos")))]
pub struct Unsupported;

#[cfg(not(any(windows, target_os = "macos")))]
impl Backend for Unsupported {
    fn find(&mut self) -> Option<mesovibe_engine::capture::GameWindow> {
        None
    }
    fn grab(
        &mut self,
        _window: &mesovibe_engine::capture::GameWindow,
        _rows: u32,
    ) -> Result<Grab, mesovibe_engine::capture::CaptureError> {
        Err(mesovibe_engine::capture::CaptureError(
            "MesoVibe captures on Windows and macOS only.".to_string(),
        ))
    }
    fn stop(&mut self) {}
}

/// Milliseconds on a steady clock, for the engine's own timing (the HP and MP checks), which
/// measures only the time between ticks. Unlike [`now_ms`], it never jumps when the system clock
/// is set.
pub(crate) fn steady_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    u64::try_from(START.get_or_init(Instant::now).elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn off_status() -> Status {
    Status {
        reading: false,
        state: "off",
        game: None,
        full_screen: false,
        exp: None,
        unreadable: None,
        error: None,
        chat: None,
        calibration: "learning",
        stale: false,
        hp_mp: None,
        hp_mp_state: HpMpState::Off,
        hp_mp_missing: None,
        map: None,
        mesos: None,
        slots: None,
        tooltips: None,
        at_ms: now_ms(),
    }
}

fn status<B: Backend>(
    tick: &Tick,
    runner: &Runner<B>,
    blocked: Option<String>,
    full_screen: bool,
    tooltips: Option<&'static str>,
) -> Status {
    let (exp, unreadable) = match &tick.exp {
        Some(Ok(r)) => (
            Some(Reading {
                level: r.level,
                exp: r.exp,
                exp_shown: r.exp_shown,
                pct_hundredths: r.pct_hundredths,
                needed: r.needed,
                confirmed: r.confirmed,
            }),
            None,
        ),
        Some(Err(why)) => (None, Some(reason(why))),
        None => (None, None),
    };
    Status {
        reading: true,
        state: match tick.state {
            CaptureState::NoGame => "no_game",
            CaptureState::Capturing => "capturing",
            CaptureState::Paused => "paused",
            CaptureState::CaptureBlocked => "blocked",
        },
        game: tick.window.map(|w| Game {
            width: w.width,
            height: w.height,
            scale: w.scale,
        }),
        full_screen,
        exp,
        unreadable,
        error: blocked,
        chat: tick.chat.as_ref().map(|chat| match chat {
            Ok(_) => "reading",
            Err(ChatUnreadable::NotFound) => "not_found",
            Err(ChatUnreadable::ScrolledBack) => "scrolled_back",
            Err(ChatUnreadable::Unsupported(_)) => "unsupported",
        }),
        calibration: match runner.exp_reader().calibration() {
            Calibration::Learning => "learning",
            Calibration::Provisional => "provisional",
            Calibration::Confirmed => "confirmed",
        },
        stale: tick.stale,
        hp_mp: match tick.hp_mp {
            Some(Ok(r)) => Some(HpMpReading {
                hp: r.hp,
                max_hp: r.max_hp,
                mp: r.mp,
                max_mp: r.max_mp,
            }),
            _ => None,
        },
        hp_mp_state: runner.hp_mp_state(),
        hp_mp_missing: runner.hp_mp_missing(),
        map: runner.current_map().map(|key| MapStatus {
            key: key.map(str::to_string),
        }),
        mesos: Some(runner.meso_state()),
        slots: Some(runner.quick_slot_state()),
        tooltips: match tick.state {
            CaptureState::Capturing => tooltips,
            _ => None,
        },
        at_ms: now_ms(),
    }
}

/// A stable name for why the EXP bar wasn't read, for the panel.
pub fn reason(why: &Unreadable) -> &'static str {
    match why {
        Unreadable::UnsupportedSize { .. } => "unsupported_size",
        Unreadable::UnsupportedScale { .. } => "unsupported_scale",
        Unreadable::NotCalibrated => "not_calibrated",
        Unreadable::Learning => "learning",
        Unreadable::HudNotFound => "hud_not_found",
        Unreadable::ScreenDark => "screen_dark",
        Unreadable::NoText(_) => "no_text",
        Unreadable::UnknownGlyph(_) => "unknown_glyph",
        Unreadable::Garbled(_) => "garbled",
    }
}

/// The rows the engine read, at the game's own pixel size, as a PNG data URL: exactly what
/// MesoVibe sees, never more. It stays on this computer.
pub fn snapshot(grab: &Grab) -> Option<String> {
    let frame = grab.frame()?;
    let picture;
    let frame = if grab.scale > 1 {
        picture = unstretch::unscale(&frame)?;
        picture.frame()
    } else {
        frame
    };
    let (width, top) = (frame.width(), frame.first_row());
    let rows = frame.height() - top;
    let mut rgb = Vec::with_capacity((width * rows * 3) as usize);
    for y in top..frame.height() {
        for x in 0..width {
            rgb.extend_from_slice(&frame.rgb(x, y));
        }
    }
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, width, rows);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&rgb).ok()?;
    }
    Some(format!("data:image/png;base64,{}", base64(&png)))
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = u32::from(chunk[0]) << 16
            | u32::from(*chunk.get(1).unwrap_or(&0)) << 8
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(ALPHABET[(n >> (18 - 6 * i) & 63) as usize]));
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    // Fails if the idle wait applies while capturing or paused, or the idle look runs at 4 Hz.
    #[test]
    fn the_engine_slows_down_only_with_no_game_window() {
        assert_eq!(tick_wait(CaptureState::NoGame), Duration::from_secs(2));
        for state in [
            CaptureState::Capturing,
            CaptureState::Paused,
            CaptureState::CaptureBlocked,
        ] {
            assert_eq!(tick_wait(state), Duration::from_millis(250), "{state:?}");
        }
    }

    /// A backend with no game, for a runner whose own state (calibration, HP and MP, map, mesos,
    /// slots) is as it starts.
    struct NoGame;

    impl Backend for NoGame {
        fn find(&mut self) -> Option<mesovibe_engine::capture::GameWindow> {
            None
        }
        fn grab(
            &mut self,
            _window: &mesovibe_engine::capture::GameWindow,
            _rows: u32,
        ) -> Result<Grab, mesovibe_engine::capture::CaptureError> {
            Err(mesovibe_engine::capture::CaptureError("no game".into()))
        }
        fn stop(&mut self) {}
    }

    fn tick_in(state: CaptureState) -> Tick {
        Tick {
            state,
            window: None,
            exp: None,
            hp_mp: None,
            chat: None,
            map: None,
            mesos: None,
            whole: None,
            tooltip: None,
            events: Vec::new(),
            error: None,
            stale: false,
            source: unstretch::NATIVE_HEIGHT,
        }
    }

    /// The status for `tick` as the panel receives it, without its time.
    fn sent(
        tick: &Tick,
        blocked: Option<&str>,
        full_screen: bool,
        tooltips: Option<&'static str>,
    ) -> serde_json::Value {
        let runner = Runner::new(NoGame);
        let mut json = serde_json::to_value(status(
            tick,
            &runner,
            blocked.map(str::to_string),
            full_screen,
            tooltips,
        ))
        .unwrap();
        json.as_object_mut().unwrap().remove("atMs");
        json
    }

    // The panel reads the status by these exact field names and values (ui/src/ipc.ts). Fails if a
    // field is renamed, dropped, added or mapped differently, which the panel wouldn't notice.
    #[test]
    fn the_status_the_panel_receives_keeps_its_fields_and_values() {
        use mesovibe_engine::capture::GameWindow;
        use mesovibe_engine::recognizers::exp_bar::ExpReading;
        use mesovibe_engine::recognizers::hp_mp::HpMp;
        let mut tick = tick_in(CaptureState::Capturing);
        tick.window = Some(GameWindow {
            id: 1,
            width: 1366,
            height: 768,
            scale: 2,
            minimized: false,
            placement: None,
        });
        tick.exp = Some(Ok(ExpReading {
            level: Some(41),
            exp: Some(126_987),
            exp_shown: true,
            pct_hundredths: 3916,
            needed: Some(324_240),
            confirmed: true,
        }));
        tick.hp_mp = Some(Ok(HpMp {
            hp: 900,
            max_hp: 1200,
            mp: 300,
            max_mp: 450,
        }));
        tick.chat = Some(Err(ChatUnreadable::NotFound));
        tick.stale = true;
        assert_eq!(
            sent(&tick, None, true, Some("reading")),
            serde_json::json!({
                "reading": true,
                "state": "capturing",
                "game": {"width": 1366, "height": 768, "scale": 2},
                "fullScreen": true,
                "exp": {
                    "level": 41,
                    "exp": 126_987,
                    "expShown": true,
                    "pctHundredths": 3916,
                    "needed": 324_240,
                    "confirmed": true,
                },
                "unreadable": null,
                "error": null,
                "chat": "not_found",
                "calibration": "learning",
                "stale": true,
                "hpMp": {"hp": 900, "maxHp": 1200, "mp": 300, "maxMp": 450},
                "hpMpState": "off",
                "hpMpMissing": null,
                "map": null,
                "mesos": "learning",
                "slots": "not_found",
                "tooltips": "reading",
            })
        );
    }

    // Each capture state, each reason the EXP bar wasn't read and each chat state has the name the
    // panel switches on. Fails if one is renamed or two share a name.
    #[test]
    fn each_state_and_reason_keeps_its_name() {
        use mesovibe_engine::recognizers::exp_bar::Field;
        use mesovibe_engine::unstretch::No1x;
        for (state, name) in [
            (CaptureState::NoGame, "no_game"),
            (CaptureState::Capturing, "capturing"),
            (CaptureState::Paused, "paused"),
            (CaptureState::CaptureBlocked, "blocked"),
        ] {
            assert_eq!(sent(&tick_in(state), None, false, None)["state"], name);
        }
        for (why, name) in [
            (
                Unreadable::UnsupportedSize {
                    width: 800,
                    height: 600,
                },
                "unsupported_size",
            ),
            (
                Unreadable::UnsupportedScale { scale: 3 },
                "unsupported_scale",
            ),
            (Unreadable::NotCalibrated, "not_calibrated"),
            (Unreadable::Learning, "learning"),
            (Unreadable::HudNotFound, "hud_not_found"),
            (Unreadable::ScreenDark, "screen_dark"),
            (Unreadable::NoText(Field::Exp), "no_text"),
            (Unreadable::UnknownGlyph(Field::Level), "unknown_glyph"),
            (Unreadable::Garbled(Field::Exp), "garbled"),
        ] {
            let mut tick = tick_in(CaptureState::Capturing);
            tick.exp = Some(Err(why));
            let json = sent(&tick, None, false, None);
            assert_eq!(
                (&json["unreadable"], &json["exp"]),
                (&serde_json::json!(name), &serde_json::Value::Null)
            );
        }
        for (chat, name) in [
            (Err(ChatUnreadable::NotFound), "not_found"),
            (Err(ChatUnreadable::ScrolledBack), "scrolled_back"),
            (Err(ChatUnreadable::Unsupported(No1x::Rows)), "unsupported"),
        ] {
            let mut tick = tick_in(CaptureState::Capturing);
            tick.chat = Some(chat);
            assert_eq!(sent(&tick, None, false, None)["chat"], name);
        }
    }

    // What capture blocked on reaches the panel as written; the tooltip reader's state shows only
    // while capturing; HP and MP that weren't read send nothing. Fails if a paused or blocked
    // engine claims to read tooltips, or an error goes missing.
    #[test]
    fn errors_tooltips_and_unread_numbers_reach_the_panel_as_they_are() {
        use mesovibe_engine::recognizers::hp_mp::HpMpUnreadable;
        let mut blocked = tick_in(CaptureState::CaptureBlocked);
        blocked.hp_mp = Some(Err(HpMpUnreadable::NoHud));
        let json = sent(
            &blocked,
            Some("Turn on Screen Recording."),
            false,
            Some("learning"),
        );
        assert_eq!(json["error"], "Turn on Screen Recording.");
        assert_eq!(json["tooltips"], serde_json::Value::Null);
        assert_eq!(json["hpMp"], serde_json::Value::Null);
        assert_eq!(json["game"], serde_json::Value::Null);
        for state in [CaptureState::NoGame, CaptureState::Paused] {
            assert_eq!(
                sent(&tick_in(state), None, false, Some("reading"))["tooltips"],
                serde_json::Value::Null
            );
        }
        assert_eq!(
            sent(
                &tick_in(CaptureState::Capturing),
                None,
                false,
                Some("learning")
            )["tooltips"],
            "learning"
        );
    }

    // With reading off (Safe mode) the panel gets a status that says so and nothing else.
    #[test]
    fn reading_off_sends_an_off_status() {
        let mut json = serde_json::to_value(off_status()).unwrap();
        json.as_object_mut().unwrap().remove("atMs");
        assert_eq!(
            json,
            serde_json::json!({
                "reading": false,
                "state": "off",
                "game": null,
                "fullScreen": false,
                "exp": null,
                "unreadable": null,
                "error": null,
                "chat": null,
                "calibration": "learning",
                "stale": false,
                "hpMp": null,
                "hpMpState": "off",
                "hpMpMissing": null,
                "map": null,
                "mesos": null,
                "slots": null,
                "tooltips": null,
            })
        );
    }

    #[test]
    fn base64_matches_the_standard_alphabet() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn a_snapshot_is_the_grab_at_the_games_own_size() {
        // A 4x2 game area at backing scale 2, every pixel doubled: an 8x4 grab.
        let mut bgra = Vec::new();
        for y in 0..4u8 {
            for x in 0..8u8 {
                bgra.extend_from_slice(&[x / 2, y / 2, 9, 255]);
            }
        }
        let grab = Grab {
            width: 8,
            height: 4,
            first_row: 0,
            bgra,
            scale: 2,
            fresh: true,
            blurred: false,
        };
        let png = snapshot(&grab).expect("a PNG");
        assert!(png.starts_with("data:image/png;base64,iVBOR"), "{png}");
    }
}
