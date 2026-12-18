//! The price label over the game: each tick, from the engine's item tooltip reading and the
//! prices downloaded (prices.rs), what the label says and where it goes (dock.rs), or that it
//! hides; and which item the player points at, for the Prices tab. The decisions (when it shows,
//! holds and hides, the learning card, what the Prices tab is told) are shared with the browser
//! version (`mesovibe_host::label`); this places the label window over the game, which also hides
//! while the game isn't in front.
//!
//! The tooltip reader is on only while the player has "Prices next to item tooltips" on; off, no
//! tooltip is read and no whole frame is grabbed for one. What it learned of the name font is
//! kept on this computer (`tooltip-font.txt`), the names the player said aren't items in their
//! own file (`tooltip-dismissed.txt`), and the price file's cash items (names the game's item list
//! doesn't have) are given to it with their ids, so they're priced like any item.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use mesovibe_engine::capture::Backend;
use mesovibe_engine::recognizers::tooltip::{Stuck, TooltipReader};
use mesovibe_engine::runner::{Runner, Tick};
use mesovibe_host::label::{Decision, LabelCore, LearningCard, glimpse};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::dock::{self, Docker};
use crate::prices::{self, LabelView, PriceBook, Prices};
use crate::store::{Learned, Store};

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
