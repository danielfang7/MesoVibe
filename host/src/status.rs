//! What the panel shows about capture and the readers, every tick: the [`Status`], built the same
//! way by the app and the browser version, and events as the panel receives them ([`Stamped`]).

use mesovibe_engine::capture::{Backend, CaptureState};
use mesovibe_engine::events::Event;
use mesovibe_engine::hp_mp_health::HpMpState;
use mesovibe_engine::recognizers::chat::ChatUnreadable;
use mesovibe_engine::recognizers::exp_bar::{Calibration, ExpBarReader, LevelRefused, Unreadable};
use mesovibe_engine::recognizers::meso_total::MesoState;
use mesovibe_engine::recognizers::quick_slots::QuickSlotState;
use mesovibe_engine::runner::{Runner, Tick};
use serde::Serialize;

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
    /// `ask` while the EXP bar shows only the percent and the level tiles' digits aren't known,
    /// so the panel asks the player for their level; `not_seen` or `mismatch` while it still asks
    /// because the last answer wasn't taken. `None` otherwise.
    pub ask_level: Option<&'static str>,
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

/// An event as the panel and plugins receive it: stamped with when it happened, in milliseconds
/// since the epoch.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stamped<'a> {
    pub at_ms: u64,
    pub event: &'a Event,
}

/// The status while reading is off (Safe mode), at `at_ms` (milliseconds since the epoch).
pub fn off_status(at_ms: u64) -> Status {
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
        ask_level: None,
        stale: false,
        hp_mp: None,
        hp_mp_state: HpMpState::Off,
        hp_mp_missing: None,
        map: None,
        mesos: None,
        slots: None,
        tooltips: None,
        at_ms,
    }
}

/// The status for `tick`, as the panel shows it: `blocked` is why capture is blocked, kept while
/// it stays blocked; `full_screen` whether the game window covers its display; `tooltips` how item
/// tooltips are read for the price label; `at_ms` the time, in milliseconds since the epoch.
pub fn status<B: Backend>(
    tick: &Tick,
    runner: &Runner<B>,
    blocked: Option<String>,
    full_screen: bool,
    tooltips: Option<&'static str>,
    at_ms: u64,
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
        ask_level: ask_level(runner.exp_reader()),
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
        at_ms,
    }
}

/// Whether the panel asks for the player's level, and why it asks again ([`Status::ask_level`]).
fn ask_level(reader: &ExpBarReader) -> Option<&'static str> {
    if !reader.needs_level() {
        return None;
    }
    Some(match reader.level_refused() {
        None => "ask",
        Some(LevelRefused::NotSeen) => "not_seen",
        Some(LevelRefused::Mismatch) => "mismatch",
    })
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

#[cfg(test)]
mod tests {
    use super::*;
    use mesovibe_engine::capture::Grab;
    use mesovibe_engine::unstretch;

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
            0,
        ))
        .unwrap();
        json.as_object_mut().unwrap().remove("atMs");
        json
    }

    // The panel reads the status by these exact field names and values (the panel's `Status` in ui/src/ipc.ts). Fails if a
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
                "askLevel": null,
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
        let mut json = serde_json::to_value(off_status(0)).unwrap();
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
                "askLevel": null,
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
}
