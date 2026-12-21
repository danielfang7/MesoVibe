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

use std::time::{SystemTime, UNIX_EPOCH};

use mesovibe_engine::capture::Backend;
use mesovibe_engine::runner::{Runner, Tick};
use mesovibe_host::label::{
    Decision, Learned as TooltipLearned, LearningCard, TooltipFollower, TooltipKnowledge,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::dock::{self, Docker};
use crate::prices::{LabelView, PriceBook};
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

/// Follows the engine's tooltip readings from tick to tick, around [`TooltipFollower`]: the
/// setting, the files the reader's learning is kept in, and the label window.
#[derive(Default)]
pub struct LabelFollower {
    tooltips: TooltipFollower,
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
        let book = app.try_state::<PriceBook>();
        let prices = book.as_ref().and_then(|book| book.prices());
        let stored = || TooltipKnowledge {
            font: store.knowledge(Learned::TooltipFont),
            dismissed: store.knowledge(Learned::TooltipDismissed),
        };
        let (decision, pointed) = self.tooltips.follow(
            runner,
            tick,
            settings.price_label,
            stored,
            prices.as_ref(),
            settings.price_world,
            now_ms(),
            crate::engine::steady_ms(),
        );
        if !settings.price_label {
            docker.close_label(app);
            return;
        }
        self.keep(&store, runner);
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
                        self.tooltips.shown(view.is_some());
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

    /// The player's answer in the Prices tab for the name being learned with `token`: see
    /// [`TooltipFollower::teach`].
    pub fn teach<B: Backend>(
        &mut self,
        app: &AppHandle,
        runner: &mut Runner<B>,
        token: u64,
        choice: Option<&str>,
    ) {
        self.tooltips.teach(runner, token, choice);
        if let Some(store) = app.try_state::<Store>() {
            self.keep(&store, runner);
        }
    }

    /// How item tooltips are read: see [`TooltipFollower::state`].
    pub fn state(&self) -> Option<&'static str> {
        self.tooltips.state()
    }

    /// Keeps what the reader learned, and the names dismissed, when they changed.
    fn keep<B: Backend>(&mut self, store: &Store, runner: &mut Runner<B>) {
        for (learned, text) in self.tooltips.to_keep(runner) {
            let file = match learned {
                TooltipLearned::Font => Learned::TooltipFont,
                TooltipLearned::Dismissed => Learned::TooltipDismissed,
            };
            if store.keep_knowledge(file, text.as_deref()).is_ok() {
                self.tooltips.kept(learned, text);
            }
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}
