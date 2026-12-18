//! The price label over the game: each tick, from the engine's item tooltip reading and the
//! prices downloaded (prices.rs), what the label says and where it goes (dock.rs), or that it
//! hides; and which item the player points at, for the Prices tab.
//!
//! The label shows only while the latest tick confirmed the tooltip (two whole frames in a row
//! agreeing on its box's size and its name), and moves with it as the cursor drifts. It hides on
//! the first tick that doesn't confirm it, after 600 ms with no confirming tick, whenever capture
//! isn't running, and while the game isn't in front. A name read unsure shows nothing, except a
//! name held back only by letters not learned yet: then the same card says MesoVibe is learning
//! the game's letters (and, when the Prices tab can teach it, to pick it there).
//!
//! The tooltip reader is on only while the player has "Prices next to item tooltips" on; off, no
//! tooltip is read and no whole frame is grabbed for one. What it learned of the name font is
//! kept on this computer (`tooltip-font.txt`), the names the player said aren't items in their
//! own file (`tooltip-dismissed.txt`), and the price file's cash items (names the game's item list
//! doesn't have) are given to it with their ids, so they're priced like any item.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use mesovibe_engine::capture::{Backend, CaptureState};
use mesovibe_engine::glyph::Rect;
use mesovibe_engine::recognizers::tooltip::{Candidate, Stats, Stuck, TooltipReader};
use mesovibe_engine::runner::{Runner, Tick};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::dock::{self, Docker};
use crate::prices::{self, LabelView, PriceBook, Prices};
use crate::store::{Learned, Store};

/// How long a label stays without a tick confirming it, as when frames stop coming, in
/// milliseconds.
const HOLD_MS: u64 = 600;

/// What the label window is told: what it says, and how wide its card is.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelShown {
    /// The price, when the label shows one.
    #[serde(flatten)]
    pub view: Option<LabelView>,
    /// When the name's letters are still being learned instead.
    pub learning: Option<LearningCard>,
    /// The card's width and the room left of it in the window, in logical pixels.
    pub card_width: f64,
    pub card_left: f64,
}

/// The card shown while a name's letters are being learned.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearningCard {
    /// The Prices tab can teach this name: it lists what the name could be.
    pub pick: bool,
}

/// What the player points at, for the Prices tab (`prices://pointed`): the items named, or a name
/// being learned that the tab can teach.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pointed {
    pub ids: Vec<u32>,
    pub stuck: Option<PointedStuck>,
}

/// A name being learned, for the Prices tab's "Which item is this?": its token, which the tab's
/// answer carries back, and the items it could be.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PointedStuck {
    pub token: u64,
    pub candidates: Vec<Candidate>,
}

/// What a confirmed item tooltip names, as the label needs it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Naming<'a> {
    /// The items it names: one, or a few the game names alike.
    Items(&'a [u32]),
    /// A name held back only by letters not learned yet, and the items it could be.
    Learning(&'a [Candidate]),
    /// A name read unsure: nothing shows.
    Unsure,
}

/// What the latest tick showed of an item tooltip, as the label needs it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Glimpse<'a> {
    /// Capture isn't running.
    NotCapturing,
    /// The tick read only the bottom rows: no whole frame to look for a tooltip in.
    NoWholeFrame,
    /// A whole frame without a tooltip confirmed (two whole frames in a row agreeing on its box's
    /// size and its name), or no game window.
    Unconfirmed,
    /// A confirmed tooltip: its box in game pixels, what it names, and what marks this copy.
    Confirmed {
        rect: Rect,
        naming: Naming<'a>,
        untradable: bool,
        stats: Stats,
    },
}

/// The tick's item tooltip as the label sees it, and the name being learned in it, if any, for
/// teaching the reader from the player's answer.
pub fn glimpse(tick: &Tick) -> (Glimpse<'_>, Option<&Stuck>) {
    if tick.state != CaptureState::Capturing {
        return (Glimpse::NotCapturing, None);
    }
    let Some(reading) = &tick.tooltip else {
        return (Glimpse::NoWholeFrame, None);
    };
    let confirmed = reading.tooltip.as_ref().filter(|t| t.confirmed);
    let (Some(tooltip), Some(_)) = (confirmed, tick.window.as_ref()) else {
        return (Glimpse::Unconfirmed, None);
    };
    let (naming, stuck) = match (&tooltip.items, &tooltip.stuck) {
        (Some(ids), _) => (Naming::Items(ids), None),
        (None, Some(stuck)) => (Naming::Learning(&stuck.candidates), Some(stuck)),
        (None, None) => (Naming::Unsure, None),
    };
    let glimpse = Glimpse::Confirmed {
        rect: tooltip.rect,
        naming,
        untradable: tooltip.untradable,
        stats: tooltip.stats,
    };
    (glimpse, stuck)
}

/// What the label does this tick.
#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    /// Show it over the tooltip whose box is `rect` (game pixels), with a price or the card saying
    /// the name's letters are being learned.
    Show {
        rect: Rect,
        view: Option<LabelView>,
        learning: Option<LearningCard>,
    },
    /// Leave it as it is: no whole frame this tick, and a tick confirmed the tooltip a moment ago.
    Stay,
    Hide,
}

/// The label's decisions from tick to tick, apart from its window and the files on this computer.
///
/// The label shows only while the latest tick confirmed the tooltip, and moves with it as the
/// cursor drifts. It hides on the first tick that doesn't confirm it, after [`HOLD_MS`] with no
/// confirming tick, and whenever capture isn't running. A name read unsure shows nothing, except
/// a name held back only by letters not learned yet: then the card says MesoVibe is learning the
/// game's letters (and, when the Prices tab can teach it, to pick it there).
#[derive(Debug, Default)]
pub struct LabelCore {
    /// When a tick last confirmed a tooltip, on the steady clock.
    confirmed_at: Option<u64>,
    /// What was last told to the Prices tab, so each pointing is told once.
    pointed: Option<Pointed>,
    /// The name being learned that the Prices tab was last told about: its token, and the items
    /// it could be. Kept after its tooltip is gone: the player answers in the panel, away from the
    /// game.
    learning: Option<(u64, Vec<Candidate>)>,
    tokens: u64,
    /// The label is on.
    on: bool,
    /// Letters were kept from an earlier session, or a price label showed in this one: past
    /// learning the game's letters from scratch.
    learned: bool,
}

impl LabelCore {
    /// The label was switched off: nothing shows, and a name being learned is forgotten.
    pub fn off(&mut self) {
        self.on = false;
        self.confirmed_at = None;
        self.learning = None;
    }

    /// The label is on. `started`: its tooltip reader started afresh this tick, from letters kept
    /// on this computer when `kept`.
    pub fn on(&mut self, started: bool, kept: bool) {
        self.on = true;
        if started {
            self.learned |= kept;
            self.learning = None;
        }
    }

    /// One tick: what the label does, and what to tell the Prices tab the player points at, when
    /// that changed. `price` gives the label for the items a tooltip names (`None` when there's
    /// nothing honest to show); `now_ms` is on a steady clock.
    pub fn decide(
        &mut self,
        glimpse: Glimpse,
        price: impl FnOnce(&[u32]) -> Option<LabelView>,
        now_ms: u64,
    ) -> (Decision, Option<Pointed>) {
        let (rect, naming, untradable, stats) = match glimpse {
            Glimpse::NotCapturing | Glimpse::Unconfirmed => {
                self.confirmed_at = None;
                return (Decision::Hide, None);
            }
            // A shown label holds a moment, as frames may come again.
            Glimpse::NoWholeFrame => {
                if self
                    .confirmed_at
                    .is_none_or(|at| now_ms.saturating_sub(at) > HOLD_MS)
                {
                    self.confirmed_at = None;
                    return (Decision::Hide, None);
                }
                return (Decision::Stay, None);
            }
            Glimpse::Confirmed {
                rect,
                naming,
                untradable,
                stats,
            } => (rect, naming, untradable, stats),
        };
        self.confirmed_at = Some(now_ms);
        let (shown, pointed) = match naming {
            Naming::Items(ids) => {
                let pointed = self.point(Pointed {
                    ids: ids.to_vec(),
                    stuck: None,
                });
                let view = price(ids).map(|view| LabelView {
                    untradable,
                    stats,
                    ..view
                });
                (view.map(|view| (Some(view), None)), pointed)
            }
            Naming::Learning(candidates) => {
                let token = self.learning_token(candidates);
                let pointed = self.point(Pointed {
                    ids: Vec::new(),
                    stuck: Some(PointedStuck {
                        token,
                        candidates: candidates.to_vec(),
                    }),
                });
                let card = LearningCard {
                    pick: !candidates.is_empty(),
                };
                (Some((None, Some(card))), pointed)
            }
            Naming::Unsure => (None, None),
        };
        let decision = match shown {
            Some((view, learning)) => Decision::Show {
                rect,
                view,
                learning,
            },
            None => Decision::Hide,
        };
        (decision, pointed)
    }

    /// A label showed over the game, with a price when `priced`: past learning from scratch.
    pub fn shown(&mut self, priced: bool) {
        self.learned |= priced;
    }

    /// The player answered for the name being learned with `token`: true when it's still the
    /// latest one, which is then done. An answer for an older name changes nothing: the player
    /// pointed at something else meanwhile.
    pub fn answered(&mut self, token: u64) -> bool {
        match self.learning {
            Some((current, _)) if current == token => {
                self.learning = None;
                true
            }
            _ => false,
        }
    }

    /// Tell the Prices tab again from the next tooltip, whatever it is.
    pub fn repoint(&mut self) {
        self.pointed = None;
    }

    /// How item tooltips are read, for What MesoVibe sees and the Prices tab: `learning` until
    /// letters were kept from an earlier session or a price label has shown, then `reading`;
    /// `None` while the label is off.
    pub fn state(&self) -> Option<&'static str> {
        self.on
            .then_some(if self.learned { "reading" } else { "learning" })
    }

    /// The token for a name being learned: the same while the tooltip keeps offering the same
    /// items (its pieces change with the scene behind the box), a new one for another name.
    fn learning_token(&mut self, candidates: &[Candidate]) -> u64 {
        match &self.learning {
            Some((token, last)) if last == candidates => *token,
            _ => {
                self.tokens += 1;
                self.learning = Some((self.tokens, candidates.to_vec()));
                self.tokens
            }
        }
    }

    /// `pointed`, when it's not what the Prices tab was last told.
    fn point(&mut self, pointed: Pointed) -> Option<Pointed> {
        (self.pointed.as_ref() != Some(&pointed)).then(|| {
            self.pointed = Some(pointed.clone());
            pointed
        })
    }
}

/// Follows the engine's tooltip readings from tick to tick: the reader, the files it keeps, and
/// the label window, around the decisions in [`LabelCore`].
#[derive(Default)]
pub struct LabelFollower {
    core: LabelCore,
    /// The name being learned that the Prices tab was last told about, as the reader needs it to
    /// learn from the player's answer.
    stuck: Option<Stuck>,
    /// The price file the reader was last given the names that aren't items from.
    names_from: Option<Arc<Prices>>,
    /// The reader's letters and dismissed names as last kept on this computer.
    kept: Option<String>,
    dismissed_kept: Option<String>,
}

impl LabelFollower {
    /// One tick: switches the tooltip reader with the setting, and shows, moves or hides the label.
    pub fn follow<B: Backend>(
        &mut self,
        app: &AppHandle,
        runner: &mut Runner<B>,
        tick: &Tick,
        docker: &mut Docker,
    ) {
        let Some(store) = app.try_state::<Store>() else {
            return;
        };
        let settings = store.settings();
        if !settings.price_label {
            if runner.tooltip_reader_mut().is_some() {
                runner.set_tooltip_reader(None);
            }
            docker.close_label(app);
            self.core.off();
            self.names_from = None;
            self.stuck = None;
            return;
        }
        let started = runner.tooltip_reader_mut().is_none();
        if started {
            let kept = store.knowledge(Learned::TooltipFont);
            let mut reader = kept
                .as_deref()
                .and_then(TooltipReader::from_knowledge)
                .unwrap_or_default();
            // A dismissed-names file that can't be read is ignored on its own.
            if let Some(text) = store.knowledge(Learned::TooltipDismissed) {
                let _ = reader.keep_dismissed(&text);
            }
            self.kept = reader.knowledge();
            self.dismissed_kept = reader.dismissed_knowledge();
            self.names_from = None;
            self.stuck = None;
            runner.set_tooltip_reader(Some(reader));
        }
        self.core.on(started, self.kept.is_some());
        let book = app.try_state::<PriceBook>();
        let prices = book.as_ref().and_then(|book| book.prices());
        if let (Some(reader), Some(file)) = (runner.tooltip_reader_mut(), &prices)
            && self
                .names_from
                .as_ref()
                .is_none_or(|from| !Arc::ptr_eq(from, file))
        {
            let names = file.other_names();
            reader.set_other_names(
                names
                    .iter()
                    .map(|(name, ids)| (name.as_str(), ids.as_slice())),
            );
            self.names_from = Some(Arc::clone(file));
        }
        self.keep(&store, runner);

        let (glimpse, stuck) = glimpse(tick);
        if let Some(stuck) = stuck {
            self.stuck = Some(stuck.clone());
        }
        let price =
            |ids: &[u32]| prices::label(prices.as_deref(), settings.price_world, ids, now_ms());
        let (decision, pointed) = self.core.decide(glimpse, price, crate::engine::steady_ms());
        if let Some(pointed) = pointed {
            let _ = app.emit_to(dock::PANEL, "prices://pointed", pointed);
        }
        match decision {
            Decision::Stay => {}
            Decision::Hide => docker.hide_label(app),
            Decision::Show {
                rect,
                view,
                learning,
            } => {
                let place = tick.window.as_ref().and_then(|window| {
                    let placement = window.placement.as_ref()?;
                    let frame = dock::Rect::from(placement.frame);
                    let scale =
                        dock::display_of(&frame, &dock::displays(app)).map_or(1.0, |d| d.scale);
                    dock::label_rect(
                        window,
                        placement,
                        tick.source,
                        (rect.x, rect.y, rect.width, rect.height),
                        scale,
                    )
                });
                match place {
                    Some(place) => {
                        self.core.shown(view.is_some());
                        docker.show_label(
                            app,
                            &place,
                            &LabelShown {
                                view,
                                learning,
                                card_width: place.card_width,
                                card_left: place.card_left,
                            },
                        );
                    }
                    None => docker.hide_label(app),
                }
            }
        }
    }

    /// The player's answer in the Prices tab for the name being learned with `token`: one of the
    /// items it could be, or none of them (`None`). An answer for a name that isn't the latest
    /// one changes nothing: the player pointed at something else meanwhile.
    pub fn teach<B: Backend>(
        &mut self,
        app: &AppHandle,
        runner: &mut Runner<B>,
        token: u64,
        choice: Option<&str>,
    ) {
        if !self.core.answered(token) {
            return;
        }
        let Some(stuck) = self.stuck.take() else {
            return;
        };
        let Some(reader) = runner.tooltip_reader_mut() else {
            return;
        };
        match choice {
            Some(name) => {
                let _ = reader.teach_name(&stuck, name);
            }
            None => reader.dismiss(&stuck),
        }
        // Told again from the next tooltip, whatever it is.
        self.core.repoint();
        if let Some(store) = app.try_state::<Store>() {
            self.keep(&store, runner);
        }
    }

    /// How item tooltips are read: see [`LabelCore::state`].
    pub fn state(&self) -> Option<&'static str> {
        self.core.state()
    }

    /// Keeps what the reader learned, and the names dismissed, when they changed.
    fn keep<B: Backend>(&mut self, store: &Store, runner: &mut Runner<B>) {
        let Some(reader) = runner.tooltip_reader_mut() else {
            return;
        };
        let letters = reader.knowledge();
        if letters != self.kept
            && store
                .keep_knowledge(Learned::TooltipFont, letters.as_deref())
                .is_ok()
        {
            self.kept = letters;
        }
        let dismissed = reader.dismissed_knowledge();
        if dismissed != self.dismissed_kept
            && store
                .keep_knowledge(Learned::TooltipDismissed, dismissed.as_deref())
                .is_ok()
        {
            self.dismissed_kept = dismissed;
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use mesovibe_engine::capture::GameWindow;
    use mesovibe_engine::recognizers::tooltip::{Tooltip, TooltipReading};

    const BOX: Rect = Rect {
        x: 400,
        y: 150,
        width: 288,
        height: 113,
    };

    fn view() -> LabelView {
        LabelView {
            usual: Some(1_200_000.0),
            change: None,
            npc: Some(100),
            world: "Windia",
            old_since_ms: None,
            untradable: false,
            stats: Stats::Plain,
        }
    }

    fn items(ids: &[u32]) -> Glimpse<'_> {
        Glimpse::Confirmed {
            rect: BOX,
            naming: Naming::Items(ids),
            untradable: false,
            stats: Stats::Plain,
        }
    }

    fn learning(candidates: &[Candidate]) -> Glimpse<'_> {
        Glimpse::Confirmed {
            rect: BOX,
            naming: Naming::Learning(candidates),
            untradable: false,
            stats: Stats::Plain,
        }
    }

    fn candidates(names: &[&str]) -> Vec<Candidate> {
        names
            .iter()
            .enumerate()
            .map(|(i, name)| Candidate {
                name: name.to_string(),
                ids: vec![4_000_000 + i as u32],
            })
            .collect()
    }

    // A confirmed tooltip naming an item shows its price over the box, marked as this copy is,
    // and tells the Prices tab what's pointed at once, until it changes. Fails if the label shows
    // without a price, loses the copy's marks, or the tab is told on every tick.
    #[test]
    fn shows_the_price_over_a_confirmed_tooltip_and_points_once() {
        let mut core = LabelCore::default();
        let marked = Glimpse::Confirmed {
            rect: BOX,
            naming: Naming::Items(&[4_000_021]),
            untradable: true,
            stats: Stats::Scrolled,
        };
        let (decision, pointed) = core.decide(marked, |_| Some(view()), 0);
        assert_eq!(
            decision,
            Decision::Show {
                rect: BOX,
                view: Some(LabelView {
                    untradable: true,
                    stats: Stats::Scrolled,
                    ..view()
                }),
                learning: None,
            }
        );
        assert_eq!(
            pointed,
            Some(Pointed {
                ids: vec![4_000_021],
                stuck: None
            })
        );
        assert_eq!(
            core.decide(marked, |_| Some(view()), 250).1,
            None,
            "told once"
        );
        let other = core.decide(items(&[4_000_022]), |_| Some(view()), 500).1;
        assert_eq!(other.map(|p| p.ids), Some(vec![4_000_022]));
        // No honest price: nothing shows, though the tab still hears what's pointed at.
        let (decision, pointed) = core.decide(items(&[4_000_023]), |_| None, 750);
        assert_eq!(decision, Decision::Hide);
        assert!(pointed.is_some());
    }

    // Without a whole frame the label stays up to 600 ms after the last confirming tick, then
    // hides; an unconfirmed tooltip, or capture stopping, hides it at once and ends the hold.
    // Fails if the label lingers over the game or flickers between whole frames.
    #[test]
    fn holds_600_ms_between_whole_frames_and_hides_when_not_confirmed() {
        let mut core = LabelCore::default();
        assert_eq!(
            core.decide(Glimpse::NoWholeFrame, |_| None, 0).0,
            Decision::Hide,
            "nothing to hold"
        );
        core.decide(items(&[1]), |_| Some(view()), 1_000);
        assert_eq!(
            core.decide(Glimpse::NoWholeFrame, |_| None, 1_600).0,
            Decision::Stay
        );
        assert_eq!(
            core.decide(Glimpse::NoWholeFrame, |_| None, 1_601).0,
            Decision::Hide
        );
        assert_eq!(
            core.decide(Glimpse::NoWholeFrame, |_| None, 1_602).0,
            Decision::Hide
        );
        for gone in [Glimpse::Unconfirmed, Glimpse::NotCapturing] {
            core.decide(items(&[1]), |_| Some(view()), 2_000);
            assert_eq!(
                core.decide(gone, |_| None, 2_100).0,
                Decision::Hide,
                "{gone:?}"
            );
            assert_eq!(
                core.decide(Glimpse::NoWholeFrame, |_| None, 2_200).0,
                Decision::Hide,
                "{gone:?}"
            );
        }
        let unsure = Glimpse::Confirmed {
            rect: BOX,
            naming: Naming::Unsure,
            untradable: false,
            stats: Stats::Plain,
        };
        assert_eq!(
            core.decide(unsure, |_| Some(view()), 3_000),
            (Decision::Hide, None)
        );
    }

    // A name held back by letters not learned yet shows the learning card, with "pick it in
    // Prices" when the tab can list what it could be. It keeps one token while it offers the same
    // items, and only the latest token's answer counts. Fails if an old answer teaches the wrong
    // name, or the same name gets a new token every tick.
    #[test]
    fn a_name_being_learned_shows_the_card_and_keeps_its_token() {
        let mut core = LabelCore::default();
        let two = candidates(&["Red Whip", "Red Viper"]);
        let (decision, pointed) = core.decide(learning(&two), |_| None, 0);
        assert_eq!(
            decision,
            Decision::Show {
                rect: BOX,
                view: None,
                learning: Some(LearningCard { pick: true }),
            }
        );
        let first = pointed.and_then(|p| p.stuck).map(|s| s.token).unwrap();
        assert_eq!(
            core.decide(learning(&two), |_| None, 250).1,
            None,
            "same name, same token"
        );
        let other = candidates(&["Blue Whip"]);
        let second = core
            .decide(learning(&other), |_| None, 500)
            .1
            .and_then(|p| p.stuck)
            .map(|s| s.token)
            .unwrap();
        assert_ne!(first, second);
        assert!(
            !core.answered(first),
            "an older name's answer changes nothing"
        );
        assert!(core.answered(second));
        assert!(!core.answered(second), "answered once");
        let (decision, _) = core.decide(learning(&[]), |_| None, 750);
        assert!(matches!(
            decision,
            Decision::Show {
                learning: Some(LearningCard { pick: false }),
                ..
            }
        ));
        // Switching the label off forgets the name being learned.
        let (_, pointed) = core.decide(learning(&two), |_| None, 1_000);
        let token = pointed.and_then(|p| p.stuck).map(|s| s.token).unwrap();
        core.off();
        assert!(!core.answered(token));
    }

    // Tooltips read as learning until letters were kept from an earlier session or a price label
    // showed, and as nothing while the label is off. Fails if What MesoVibe sees misreports them.
    #[test]
    fn the_reader_state_follows_kept_letters_and_shown_prices() {
        let mut core = LabelCore::default();
        assert_eq!(core.state(), None);
        core.on(true, false);
        assert_eq!(core.state(), Some("learning"));
        core.shown(false);
        assert_eq!(
            core.state(),
            Some("learning"),
            "a learning card isn't a price"
        );
        core.shown(true);
        assert_eq!(core.state(), Some("reading"));
        core.off();
        assert_eq!(core.state(), None);
        let mut kept = LabelCore::default();
        kept.on(true, true);
        assert_eq!(kept.state(), Some("reading"));
    }

    // The engine's tick becomes what the label sees: no capture, no whole frame, a tooltip not
    // confirmed or no game window, or a confirmed one and what it names. Fails if an unconfirmed
    // tooltip or one without a game window reaches the label.
    #[test]
    fn a_tick_becomes_what_the_label_sees() {
        let tooltip = |confirmed| Tooltip {
            rect: BOX,
            items: Some(vec![1_002_003]),
            name: Some("Mithril Ingot".to_string()),
            confirmed,
            unsure: None,
            untradable: false,
            stats: Stats::Plain,
            stuck: None,
        };
        let window = GameWindow {
            id: 1,
            width: 1366,
            height: 768,
            scale: 1,
            minimized: false,
            placement: None,
        };
        let tick = |state, reading: Option<TooltipReading>, window: Option<GameWindow>| Tick {
            state,
            window,
            exp: None,
            hp_mp: None,
            chat: None,
            map: None,
            mesos: None,
            whole: None,
            tooltip: reading,
            events: Vec::new(),
            error: None,
            stale: false,
            source: 768,
        };
        let seen = |reading, window| {
            let tick = tick(CaptureState::Capturing, reading, window);
            let (glimpse, stuck) = glimpse(&tick);
            assert!(stuck.is_none());
            format!("{glimpse:?}")
        };
        let paused = tick(
            CaptureState::Paused,
            Some(TooltipReading {
                tooltip: Some(tooltip(true)),
            }),
            Some(window),
        );
        assert_eq!(glimpse(&paused).0, Glimpse::NotCapturing);
        assert_eq!(
            seen(None, Some(window)),
            format!("{:?}", Glimpse::NoWholeFrame)
        );
        for (reading, window) in [
            (TooltipReading { tooltip: None }, Some(window)),
            (
                TooltipReading {
                    tooltip: Some(tooltip(false)),
                },
                Some(window),
            ),
            (
                TooltipReading {
                    tooltip: Some(tooltip(true)),
                },
                None,
            ),
        ] {
            assert_eq!(
                seen(Some(reading), window),
                format!("{:?}", Glimpse::Unconfirmed)
            );
        }
        assert_eq!(
            seen(
                Some(TooltipReading {
                    tooltip: Some(tooltip(true))
                }),
                Some(window)
            ),
            format!("{:?}", items(&[1_002_003]))
        );
    }
}
