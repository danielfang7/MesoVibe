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

use mesovibe_engine::capture::CaptureState;
use mesovibe_host::chat::ChatLog;
use mesovibe_host::snapshot::Snapshots;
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
    /// The level the player typed when the panel asked for it.
    TeachLevel(u16),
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
    let mut snapshots = Snapshots::default();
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
                    Command::Watch(on) => snapshots.watch(on),
                    Command::TeachTooltip { token, choice } => {
                        if let Some(host) = host.as_mut() {
                            label.teach(app, host.runner_mut(), token, choice.as_deref());
                        }
                    }
                    Command::TeachLevel(level) => {
                        if let Some(host) = host.as_mut() {
                            host.teach_level(level);
                        }
                    }
                }
            }
            if reading {
                let (state, png) = tick(
                    app,
                    &mut host,
                    &mut docker,
                    &mut presence,
                    &mut label,
                    &mut snapshots,
                );
                if let Some(png) = png {
                    let _ = app.emit("engine://snapshot", png);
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
/// capture state, and the "What MesoVibe sees" picture when one is due.
fn tick(
    app: &AppHandle,
    host: &mut Option<HostCore<Platform>>,
    docker: &mut Docker,
    presence: &mut Presence,
    label: &mut LabelFollower,
    snapshots: &mut Snapshots,
) -> (CaptureState, Option<String>) {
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
    let png = snapshots.after(host.runner(), &tick, steady_ms());
    (tick.state, png)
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
}
