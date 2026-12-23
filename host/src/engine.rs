//! The engine as each host runs it: one capture backend and the readers, starting from the shapes
//! they confirmed in earlier sessions, with the status the panel shows each tick.

use mesovibe_engine::capture::{Backend, CaptureState};
use mesovibe_engine::recognizers::exp_bar::ExpBarReader;
use mesovibe_engine::recognizers::meso_total::MesoReader;
use mesovibe_engine::runner::{Runner, Tick};

use crate::status::{self, Status};

/// The shapes the readers confirmed, as kept on the device: the EXP bar's digits, and the meso
/// total's once named. The readers start from them, so they read from the first frame instead of
/// learning again.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Kept {
    pub exp_bar: Option<String>,
    pub mesos: Option<String>,
}

/// Which reader's shapes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shapes {
    ExpBar,
    Mesos,
}

/// One tick's result.
pub struct TickOut {
    /// What the engine read this tick.
    pub tick: Tick,
    /// The readers' shapes that changed since they were last kept: one more learned, or `None`
    /// when a reader dropped them because they no longer fit the game. Keep them, then say so
    /// ([`HostCore::kept`]).
    pub keep: Vec<(Shapes, Option<String>)>,
}

/// The engine with what its readers learned, and why capture is blocked while it is.
pub struct HostCore<B> {
    runner: Runner<B>,
    /// Why capture is blocked, kept while it stays blocked: the error comes on one tick only.
    blocked: Option<String>,
    /// The readers' shapes as last kept on the device.
    kept: Kept,
}

impl<B: Backend> HostCore<B> {
    /// The engine reading through `backend`, its readers starting from the shapes `kept` where
    /// they still read.
    pub fn new(backend: B, kept: &Kept) -> HostCore<B> {
        let exp = kept
            .exp_bar
            .as_deref()
            .and_then(ExpBarReader::from_knowledge)
            .unwrap_or_default();
        let mesos = kept
            .mesos
            .as_deref()
            .and_then(MesoReader::from_knowledge)
            .unwrap_or_default();
        let kept = Kept {
            exp_bar: exp.knowledge(),
            mesos: mesos.knowledge(),
        };
        HostCore {
            runner: Runner::with_readers(backend, exp, mesos),
            blocked: None,
            kept,
        }
    }

    pub fn runner(&self) -> &Runner<B> {
        &self.runner
    }

    pub fn runner_mut(&mut self) -> &mut Runner<B> {
        &mut self.runner
    }

    /// The player fixed what blocked capture: look for the game again.
    pub fn retry(&mut self) {
        self.runner.retry();
        self.blocked = None;
    }

    /// The level the player typed when the panel asked for it ([`Status::ask_level`]). Whether
    /// it was taken shows in the next tick's status: the question goes, or says why not.
    ///
    /// [`Status::ask_level`]: crate::status::Status::ask_level
    pub fn teach_level(&mut self, level: u16) {
        let _ = self.runner.teach_level(level);
    }

    /// One tick at `now_ms` on a steady clock.
    pub fn tick(&mut self, now_ms: u64) -> TickOut {
        let tick = self.runner.tick(now_ms);
        let mut keep = Vec::new();
        let exp_bar = self.runner.exp_reader().knowledge();
        if exp_bar != self.kept.exp_bar {
            keep.push((Shapes::ExpBar, exp_bar));
        }
        let mesos = self.runner.meso_reader().knowledge();
        if mesos != self.kept.mesos {
            keep.push((Shapes::Mesos, mesos));
        }
        if let Some(error) = &tick.error {
            self.blocked = Some(error.0.clone());
        }
        if tick.state != CaptureState::CaptureBlocked {
            self.blocked = None;
        }
        TickOut { tick, keep }
    }

    /// A reader's shapes were kept on the device: they aren't offered again until they change.
    pub fn kept(&mut self, shapes: Shapes, now: Option<String>) {
        match shapes {
            Shapes::ExpBar => self.kept.exp_bar = now,
            Shapes::Mesos => self.kept.mesos = now,
        }
    }

    /// The status for `tick`, as the panel shows it: `full_screen` whether the game window covers
    /// its display, `tooltips` how item tooltips are read for the price label, `at_ms` the time
    /// in milliseconds since the epoch.
    pub fn status(
        &self,
        tick: &Tick,
        full_screen: bool,
        tooltips: Option<&'static str>,
        at_ms: u64,
    ) -> Status {
        status::status(
            tick,
            &self.runner,
            self.blocked.clone(),
            full_screen,
            tooltips,
            at_ms,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mesovibe_engine::capture::{CaptureError, GameWindow, Grab};

    /// A game window whose capture is refused, as when Screen Recording is off.
    struct Refused;

    impl Backend for Refused {
        fn find(&mut self) -> Option<GameWindow> {
            Some(GameWindow {
                id: 1,
                width: 1366,
                height: 768,
                scale: 1,
                minimized: false,
                placement: None,
            })
        }
        fn grab(&mut self, _window: &GameWindow, _rows: u32) -> Result<Grab, CaptureError> {
            Err(CaptureError("Turn on Screen Recording.".into()))
        }
        fn stop(&mut self) {}
    }

    // Why capture is blocked reaches the panel on every tick while it stays blocked, though the
    // error comes on one tick only, and goes once the player retries. Fails if the message
    // flashes for one tick, or outlives the retry.
    #[test]
    fn the_reason_capture_is_blocked_stays_until_a_retry() {
        let mut host = HostCore::new(Refused, &Kept::default());
        let mut errors = Vec::new();
        for now in [0, 250, 500, 750] {
            let out = host.tick(now);
            let status = host.status(&out.tick, false, None, 0);
            errors.push((status.state, status.error));
        }
        let blocked = Some("Turn on Screen Recording.".to_string());
        assert_eq!(errors[0], ("blocked", blocked.clone()));
        assert!(
            errors.iter().all(|e| *e == ("blocked", blocked.clone())),
            "{errors:?}"
        );
        host.retry();
        let out = host.tick(1_000);
        assert_eq!(
            host.status(&out.tick, false, None, 0).error,
            blocked,
            "failed again"
        );
        host.retry();
        assert_eq!(host.blocked, None);
    }

    // Shapes kept from an earlier session that no reader can use aren't offered to keep again,
    // and a reader with none offers nothing: only a change is kept. Fails if the host rewrites the
    // kept shapes every tick.
    #[test]
    fn only_shapes_that_changed_are_offered_to_keep() {
        let mut host = HostCore::new(
            Refused,
            &Kept {
                exp_bar: Some("not shapes".into()),
                mesos: None,
            },
        );
        assert_eq!(host.kept, Kept::default(), "what the readers would keep");
        assert!(host.tick(0).keep.is_empty());
        host.kept(Shapes::ExpBar, Some("learned".into()));
        assert_eq!(
            host.tick(250).keep,
            vec![(Shapes::ExpBar, None)],
            "the reader has none now"
        );
    }
}
