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
//! engine, and reading starts over from the kept shapes. Otherwise one odd frame would end
//! reading until MesoVibe restarted, with the mini-HUD left frozen over the game.

use std::panic::{self, AssertUnwindSafe};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mesovibe_engine::capture::{CaptureState, Grab};
use mesovibe_engine::unstretch;
use mesovibe_host::chat::ChatLog;
use mesovibe_host::status::{Stamped, off_status};
use mesovibe_host::{HostCore, Kept, Shapes};
use tauri::{AppHandle, Emitter, Manager};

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

/// The wait after a tick in `state`.
fn tick_wait(state: CaptureState) -> Duration {
    match state {
        CaptureState::NoGame => IDLE_TICK,
        CaptureState::Capturing | CaptureState::Paused | CaptureState::CaptureBlocked => TICK,
    }
}

fn run(app: &AppHandle, inbox: &Receiver<Command>, mut reading: bool) {
    let mut host: Option<HostCore<Platform>> = None;
    let mut docker = Docker::default();
    let mut presence = Presence::default();
    // A command that ended a long wait early, handled first on the next tick.
    let mut woke: Option<Command> = None;
    let mut watching = false;
    let mut last_snapshot: Option<Instant> = None;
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
                        if let Some(host) = host.as_mut() {
                            host.retry();
                        }
                    }
                    Command::Watch(on) => {
                        watching = on;
                        last_snapshot = None;
                    }
                    Command::TeachTooltip { token, choice } => {
                        if let Some(host) = host.as_mut() {
                            label.teach(app, host.runner_mut(), token, choice.as_deref());
                        }
                    }
                }
            }
            if reading {
                let (state, grabbed) = tick(app, &mut host, &mut docker, &mut presence, &mut label);
                let due = last_snapshot.is_none_or(|t| t.elapsed() >= SNAPSHOT_EVERY);
                if watching && grabbed && due {
                    // Only the bottom strip, never a whole frame read for the map's name or the
                    // meso total; a tick that read one leaves the picture as it was. While a meso
                    // box stays in view every tick reads a whole frame, so the picture waits until
                    // it closes.
                    let strip = host.as_ref().and_then(|host| host.runner().last_strip());
                    if let Some(strip) = strip {
                        if let Some(png) = snapshot(strip) {
                            let _ = app.emit("engine://snapshot", png);
                        }
                        last_snapshot = Some(Instant::now());
                    }
                }
                tick_wait(state)
            } else {
                // Dropping the engine stops capture and frees what it holds.
                host = None;
                docker.rest(app);
                presence.follow(app, presence::Game::Unknown, None);
                let _ = app.emit("engine://status", off_status(now_ms()));
                OFF_WAIT
            }
        }));
        let wait = match step {
            Ok(wait) => wait,
            Err(_) => {
                // The readers may be midway through a frame: start them again, from the kept
                // shapes, on the next step.
                host = None;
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
    host: &mut Option<HostCore<Platform>>,
    docker: &mut Docker,
    presence: &mut Presence,
    label: &mut LabelFollower,
) -> (CaptureState, bool) {
    let host = host.get_or_insert_with(|| HostCore::new(platform(), &stored_shapes(app)));
    let out = host.tick(steady_ms());
    for (shapes, now) in out.keep {
        keep(app, host, shapes, now);
    }
    let tick = out.tick;
    let full_screen = tick
        .window
        .as_ref()
        .and_then(|w| w.placement.as_ref())
        .is_some_and(|p| dock::fills_display(p, &dock::displays(app)));
    let _ = app.emit(
        "engine://status",
        host.status(&tick, full_screen, label.state(), now_ms()),
    );
    let chat_box = match &tick.chat {
        Some(Ok(reading)) => reading.place,
        _ => None,
    };
    docker.follow(app, tick.window.as_ref(), tick.source, chat_box);
    label.follow(app, host.runner_mut(), &tick, docker);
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

/// The readers' confirmed shapes as kept on this computer.
fn stored_shapes(app: &AppHandle) -> Kept {
    let store = app.try_state::<Store>();
    let text = |reader| store.as_ref().and_then(|store| store.knowledge(reader));
    Kept {
        exp_bar: text(Learned::ExpBar),
        mesos: text(Learned::MesoTotal),
    }
}

/// Keeps a reader's confirmed shapes when they changed (one more learned), and forgets them when
/// the reader dropped them because they no longer fit the game. A write that fails is tried again
/// on the next tick.
fn keep(app: &AppHandle, host: &mut HostCore<Platform>, shapes: Shapes, now: Option<String>) {
    let Some(store) = app.try_state::<Store>() else {
        return;
    };
    let reader = match shapes {
        Shapes::ExpBar => Learned::ExpBar,
        Shapes::Mesos => Learned::MesoTotal,
    };
    if store.keep_knowledge(reader, now.as_deref()).is_ok() {
        host.kept(shapes, now);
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
impl mesovibe_engine::capture::Backend for Unsupported {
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
    Some(format!(
        "data:image/png;base64,{}",
        mesovibe_host::base64(&png)
    ))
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
