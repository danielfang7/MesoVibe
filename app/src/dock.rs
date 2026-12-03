//! Keeps MesoVibe with the game window, so the player sees their numbers without switching
//! windows.
//!
//! When the game's display has room beside it, the panel sits flush against the game window (on
//! its right, else its left), matches its height and follows it, and stays above other apps'
//! windows while the game or MesoVibe is in front, as if it were part of the game. When there's
//! no room, the
//! mini-HUD, a small click-through card with the EXP/hr, time to level and level progress, sits
//! in the corner of the game area the player chose, above the game, while the game or MesoVibe
//! is in front. With the mini-HUD switched off there's no window over the game at all.
//!
//! With no room beside the game, the panel opens over it when the player asks for it (the Dock
//! icon, the tray, opening MesoVibe again): at the game's right edge, as tall as the game, above
//! it, with the mini-HUD hidden meanwhile since the panel shows all it does ([`over_game`]).
//! Going back to the game puts it away again (presence.rs).
//!
//! The chat overlay, when the player turns it on in the Chat view, is the same kind of
//! click-through window, just above the game's chat box, with the latest whisper, party and
//! friend lines (Chat Hub) at the chat's own size. It's off until then.
//!
//! The price label is one more: the Free Market price of the item the player points at, flush
//! under the game's own tooltip and as wide as it, or over it when the tooltip sits at the game's
//! bottom edge ([`label_rect`]). It's placed only from the tooltip found in the picture, never the
//! cursor, and shows only while the game is in front.
//!
//! MesoVibe only moves its own windows. Where the game window is comes from the window list
//! the capture already reads; the game is never moved, resized or sent anything.
//!
//! This module only places windows. Whether the panel exists, shows or hides is presence.rs's.

use std::sync::Mutex;

use mesovibe_engine::capture::{GameWindow, Placement, ScreenRect};
use mesovibe_engine::recognizers::chat::{self, ChatPlace};
use mesovibe_engine::unstretch;
use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    Position, Size, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::store::Store;

/// The panel window's label (tauri.conf.json).
pub const PANEL: &str = "panel";
/// The mini-HUD window's label (capabilities/hud.json).
pub const HUD: &str = "hud";
/// The mini-HUD window, in logical pixels: the 288px card at its tallest (202px, with a tip under
/// the level row and the two-line potion hint) and 8px around it for its shadow. The card holds a
/// status band, the level row and six figures in two rows of three (ui/src/hud.ts); the window
/// around it is see-through.
pub const HUD_WIDTH: f64 = 304.0;
pub const HUD_HEIGHT: f64 = 218.0;
/// The chat overlay window's label (capabilities/chat.json).
pub const CHAT: &str = "chat";
/// The price label window's label (capabilities/label.json).
pub const LABEL: &str = "price-label";
/// The price label's card, in logical pixels: its height (a 16px price row and a 13px credit row
/// with their padding and border), and the narrowest it gets.
pub const LABEL_HEIGHT: f64 = 52.0;
const LABEL_MIN_WIDTH: f64 = 180.0;
/// Room around the card in its window for the card's shadow, in logical pixels: at the sides and
/// below. None above, so the card's top edge is the window's and sits flush on the tooltip.
const LABEL_SHADOW: f64 = 8.0;
/// Chat lines the overlay has room for above the game's chat box.
const CHAT_LINES: u32 = 6;
/// The chat overlay in a box at the game's side: as wide as this, in game pixels (long lines
/// wrap), with room for `SIDE_LINES` lines and `SIDE_PADDING` around them. The box's top sits
/// `SIDE_FROM_TOP` of the game area's height down from its top: below the minimap and the quest
/// helper in the top corners, above the quick slots and notices at the bottom.
pub const SIDE_WIDTH: u32 = 300;
const SIDE_LINES: u32 = 8;
const SIDE_PADDING: u32 = 4;
const SIDE_FROM_TOP: f64 = 0.3;
/// How far the mini-HUD window sits inside the game area, in game pixels. The top keeps clear of
/// the buff icons (Haste and the like) in a row along the game's top right, the bottom of its
/// status bar and quick slots.
const INSET_SIDE: f64 = 4.0;
const INSET_TOP: f64 = 56.0;
const INSET_BOTTOM: f64 = 80.0;

/// What the mini-HUD shows of the session: the panel's Session Tracker summary, passed on by the
/// host, since the mini-HUD runs no plugins.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub exp_per_hour: Option<f64>,
    /// EXP per hour over the last five minutes of play, the rate the mini-HUD shows; absent from an
    /// older panel.
    #[serde(default)]
    pub recent_exp_per_hour: Option<f64>,
    /// EXP gained this session; absent from an older panel.
    #[serde(default)]
    pub exp_gained: f64,
    pub level: Option<u32>,
    pub pct_hundredths: Option<u32>,
    /// Minutes to the next level at the session's EXP per hour, as the panel shows it.
    pub minutes_to_level: Option<f64>,
    /// Mesos picked up per hour (the bookkeeping's Mesos pace), once two meso totals were read;
    /// absent from an older panel.
    #[serde(default)]
    pub loot_per_hour: Option<f64>,
    /// When the session just ended stops waiting for sales to add to it, in epoch milliseconds:
    /// the mini-HUD asks the player to sell at a shop by then. Left out when nothing waits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_out_by: Option<f64>,
    /// The session has no meso total read yet, or only an old one, though one can be read: the
    /// mini-HUD asks for the inventory.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ask_for_mesos: bool,
    /// A meso total was read this session, so the ask for the inventory is a reminder for a new
    /// mesos/hr rather than the start of counting; absent from an older panel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mesos_read: bool,
    /// The session is paused, by the player or on its own: the mini-HUD says so and dims.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paused: bool,
    /// It paused on its own, after a minute with no EXP.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto_paused: bool,
    /// Mesos spent on potions per hour, once some were counted; absent from an older panel.
    #[serde(default)]
    pub pot_cost_per_hour: Option<f64>,
    /// Potions can be counted but none has been: the mini-HUD asks for the pet's potions in a
    /// quick slot.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pots_uncounted: bool,
}

/// The latest [`Summary`], for a mini-HUD that has just opened.
#[derive(Default)]
pub struct Latest(Mutex<Option<Summary>>);

impl Latest {
    pub fn set(&self, summary: Option<Summary>) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = summary;
    }

    pub fn get(&self) -> Option<Summary> {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }
}

/// Where the panel goes when the player opens it while the game has no room beside it, set by
/// the docker each tick: `None` while the panel docks beside the game, stands free, or there's no
/// game. Read when the panel opens, so it shows there at once.
#[derive(Default)]
pub struct OverGame(Mutex<Option<Rect>>);

impl OverGame {
    fn set(&self, frame: Option<Rect>) {
        *self.0.lock().unwrap_or_else(|p| p.into_inner()) = frame;
    }

    pub fn get(&self) -> Option<Rect> {
        *self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// Where the panel opens over the game, if the game has no room beside it now.
pub fn over_game_frame(app: &AppHandle) -> Option<Rect> {
    app.try_state::<OverGame>().and_then(|over| over.get())
}

fn set_over_game(app: &AppHandle, frame: Option<Rect>) {
    if let Some(over) = app.try_state::<OverGame>() {
        over.set(frame);
    }
}

/// A corner of the game area, for the mini-HUD.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Corner {
    TopLeft,
    #[default]
    TopRight,
    BottomLeft,
    BottomRight,
}

/// Where the chat overlay sits in the game area.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChatPosition {
    /// On the top edge of the game's chat box, as split chat.
    AboveChat,
    /// In a box inside the game area's right edge.
    Right,
    /// In a box inside its left edge.
    #[default]
    Left,
}

/// A rectangle in desktop units (see [`ScreenRect`]).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn right(&self) -> f64 {
        self.x + self.width
    }

    fn bottom(&self) -> f64 {
        self.y + self.height
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.right() && y >= self.y && y < self.bottom()
    }

    /// Far enough from `other` to count as moved: half a unit on any edge.
    fn differs(&self, other: &Rect) -> bool {
        (self.x - other.x).abs() > 0.5
            || (self.y - other.y).abs() > 0.5
            || (self.width - other.width).abs() > 0.5
            || (self.height - other.height).abs() > 0.5
    }
}

impl From<ScreenRect> for Rect {
    fn from(r: ScreenRect) -> Rect {
        Rect {
            x: f64::from(r.x),
            y: f64::from(r.y),
            width: f64::from(r.width),
            height: f64::from(r.height),
        }
    }
}

/// A display, as far as docking cares.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Display {
    /// The whole display, in desktop units.
    pub bounds: Rect,
    /// The part windows may use (no menu bar, Dock or taskbar), in desktop units.
    pub work_area: Rect,
    /// Desktop units per logical pixel: 1 on a Mac (both are points), the display's scale on
    /// Windows (desktop units there are physical pixels).
    pub scale: f64,
}

/// The player's display choices (Settings > Display).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Choice {
    /// Keep MesoVibe with the game: the panel docks beside it, or the mini-HUD stands in.
    pub dock: bool,
    /// The mini-HUD may sit over the game when the panel has no room.
    pub mini_hud: bool,
    pub corner: Corner,
}

/// Where MesoVibe's windows go.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Layout {
    /// The panel's frame, flush beside the game window.
    Beside(Rect),
    /// No room beside the game: the mini-HUD window's frame, in a corner of the game area.
    MiniHud(Rect),
    /// Neither: the panel stays where the player put it, and there's no mini-HUD.
    Free,
}

/// Where MesoVibe's windows go for the game window at `game`. `panel_width` is the panel's
/// frame width in desktop units: docking keeps the width the player gave it.
pub fn layout(game: &Placement, displays: &[Display], panel_width: f64, choice: &Choice) -> Layout {
    if !choice.dock {
        return Layout::Free;
    }
    let frame = Rect::from(game.frame);
    let (cx, cy) = (frame.x + frame.width / 2.0, frame.y + frame.height / 2.0);
    let Some(display) = displays.iter().find(|d| d.work_area.contains(cx, cy)) else {
        return Layout::Free;
    };
    let work = display.work_area;
    let top = frame.y.max(work.y);
    let height = frame.bottom().min(work.bottom()) - top;
    if height > 0.0 && work.right() - frame.right() >= panel_width {
        return Layout::Beside(Rect {
            x: frame.right(),
            y: top,
            width: panel_width,
            height,
        });
    }
    if height > 0.0 && frame.x - work.x >= panel_width {
        return Layout::Beside(Rect {
            x: frame.x - panel_width,
            y: top,
            width: panel_width,
            height,
        });
    }
    if !choice.mini_hud {
        return Layout::Free;
    }
    let area = Rect::from(game.area);
    let (width, height) = (HUD_WIDTH * display.scale, HUD_HEIGHT * display.scale);
    let left = area.x + INSET_SIDE;
    let right = area.right() - INSET_SIDE - width;
    let upper = area.y + INSET_TOP;
    let lower = area.bottom() - INSET_BOTTOM - height;
    let (x, y) = match choice.corner {
        Corner::TopLeft => (left, upper),
        Corner::TopRight => (right, upper),
        Corner::BottomLeft => (left, lower),
        Corner::BottomRight => (right, lower),
    };
    Layout::MiniHud(Rect {
        x,
        y,
        width,
        height,
    })
}

/// The panel's frame over the game window at `game`, for when there's no room beside it: flush
/// with the game's right edge, as tall as the game within its display's work area (below the menu
/// bar, which shows while MesoVibe is in front), and `panel_width` wide, or the game's width if
/// that's narrower. `None` when the game isn't on a display.
pub fn over_game(game: &Placement, displays: &[Display], panel_width: f64) -> Option<Rect> {
    let frame = Rect::from(game.frame);
    let (cx, cy) = (frame.x + frame.width / 2.0, frame.y + frame.height / 2.0);
    let work = displays
        .iter()
        .find(|d| d.work_area.contains(cx, cy))?
        .work_area;
    let (left, right) = (frame.x.max(work.x), frame.right().min(work.right()));
    let (top, bottom) = (frame.y.max(work.y), frame.bottom().min(work.bottom()));
    let width = panel_width.min(right - left);
    (width > 0.0 && bottom > top).then_some(Rect {
        x: right - width,
        y: top,
        width,
        height: bottom - top,
    })
}

/// Where the chat overlay goes for the game window at `game` with its chat box at `place`: on the
/// box's top edge, as wide as the box up to its scrollbar, with room for [`CHAT_LINES`] lines at
/// the game's own size. `None` when there's no room above the box for a line.
pub fn chat_overlay(game: &Placement, place: &ChatPlace) -> Option<Rect> {
    if place.width == 0 || place.height == 0 {
        return None;
    }
    // Desktop units per game pixel, each way: the game area on screen is its 1x picture, scaled.
    let area = Rect::from(game.area);
    let (across, down) = (
        area.width / f64::from(place.width),
        area.height / f64::from(place.height),
    );
    let bottom = area.y + f64::from(place.top) * down;
    let top = (bottom - f64::from(CHAT_LINES * chat::LINE_HEIGHT) * down).max(area.y);
    (bottom - top >= f64::from(chat::LINE_HEIGHT) * down).then_some(Rect {
        x: area.x + f64::from(place.left) * across,
        y: top,
        width: f64::from(chat::BOX_WIDTH) * across,
        height: bottom - top,
    })
}

/// Desktop units per game pixel, each way, for a game area `width` by `height` game pixels shown
/// at `area`. Above `source` lines the game stretches a picture that tall to fill the area (768
/// lines, or less for some Full Screen sizes), so a game pixel is one of that picture's. `None` for
/// an empty area.
fn game_pixel(width: u32, height: u32, source: u32, area: &Rect) -> Option<(f64, f64)> {
    let (width, height) = if height > source {
        (unstretch::picture_width(width, height, source), source)
    } else {
        (width, height)
    };
    (width > 0 && height > 0).then(|| {
        (
            area.width / f64::from(width),
            area.height / f64::from(height),
        )
    })
}

/// Where the chat overlay goes in a box at the game's side, for the game window `window` at
/// `game`, scaled up from a picture `source` lines tall: inside the game area's left or right
/// edge, below its top, at the game's own size. `None` when the game area is too small to hold
/// it.
pub fn chat_side(window: &GameWindow, game: &Placement, source: u32, left: bool) -> Option<Rect> {
    let area = Rect::from(game.area);
    let (across, down) = game_pixel(window.width, window.height, source, &area)?;
    let (width, height) = (
        f64::from(SIDE_WIDTH) * across,
        f64::from(SIDE_LINES * chat::LINE_HEIGHT + 2 * SIDE_PADDING) * down,
    );
    let inset = INSET_SIDE * across;
    let y = area.y + (area.height * SIDE_FROM_TOP).round();
    (area.width >= width + 2.0 * inset && y + height <= area.bottom()).then_some(Rect {
        x: if left {
            area.x + inset
        } else {
            area.right() - inset - width
        },
        y,
        width,
        height,
    })
}

/// Where the price label goes: the card's place and size, and its window's frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LabelPlace {
    /// The window's frame, in desktop units, with room for the card's shadow.
    pub frame: Rect,
    /// The card's width and the shadow room left of it, in logical pixels.
    pub card_width: f64,
    pub card_left: f64,
}

/// Where the price label goes for an item tooltip whose box is `tooltip` (x, y, width, height in
/// game pixels) in the game window `window` at `game`, scaled up from a picture `source` lines
/// tall, on a display with `scale` desktop units per logical pixel: flush against the tooltip's
/// bottom edge and as wide as it on screen, or against its top edge when there's no room below it
/// in the game area. A label wider than the tooltip (MesoVibe's own text sizes in a small game
/// window) grows away from the game area's nearer side, so it stays inside. `None` for an empty
/// game area.
pub fn label_rect(
    window: &GameWindow,
    game: &Placement,
    source: u32,
    tooltip: (u32, u32, u32, u32),
    scale: f64,
) -> Option<LabelPlace> {
    let area = Rect::from(game.area);
    let (across, down) = game_pixel(window.width, window.height, source, &area)?;
    let (tx, ty, tw, th) = tooltip;
    let left = area.x + f64::from(tx) * across;
    let width = f64::from(tw) * across;
    let card_width = (width / scale).max(LABEL_MIN_WIDTH);
    let card = (card_width * scale, LABEL_HEIGHT * scale);
    let below = area.y + f64::from(ty + th) * down;
    let y = if below + card.1 <= area.bottom() {
        below
    } else {
        (area.y + f64::from(ty) * down - card.1).max(area.y)
    };
    // Wider than the tooltip: grow away from the nearer side of the game area.
    let extra = card.0 - width;
    let x = if extra > 0.0 && left + width / 2.0 > area.x + area.width / 2.0 {
        left - extra
    } else {
        left
    };
    let shadow = LABEL_SHADOW * scale;
    Some(LabelPlace {
        frame: Rect {
            x: x - shadow,
            y,
            width: card.0 + 2.0 * shadow,
            height: card.1 + shadow,
        },
        card_width,
        card_left: LABEL_SHADOW,
    })
}

/// Applies [`layout`] to the real windows, from the engine thread, each tick.
#[derive(Default)]
pub struct Docker {
    /// Where the panel was last docked. It's moved again only when that changes, so a panel the
    /// player drags away stays put until the game window moves.
    docked: Option<Rect>,
    /// Where the panel was last put over the game, with no room beside it; moved again only when
    /// that changes, as `docked`.
    over_placed: Option<Rect>,
    /// The panel is kept above other windows (docked, with the game or MesoVibe in front).
    panel_on_top: bool,
    hud_shown: bool,
    chat_shown: bool,
    /// Where the chat overlay was last put, so the window moves only when that changes.
    chat_placed: Option<Rect>,
    /// Where the game's chat box was last seen. It stays put while the box can't be read for a
    /// moment (a map change, the player scrolling back).
    chat_box: Option<ChatPlace>,
    /// The game or MesoVibe was in front on the last tick: overlays show only then.
    in_front: bool,
    label_shown: bool,
    /// Where the price label was last put, so the window moves only when that changes.
    label_placed: Option<Rect>,
}

impl Docker {
    /// Places MesoVibe's windows for the game window this tick (`None`: no game found), scaled up
    /// from a picture `source` lines tall, with the game's chat box where the chat reader saw it
    /// this tick, if it did.
    pub fn follow(
        &mut self,
        app: &AppHandle,
        window: Option<&GameWindow>,
        source: u32,
        chat_box: Option<ChatPlace>,
    ) {
        if chat_box.is_some() {
            self.chat_box = chat_box;
        } else if window.is_none() {
            // The game is gone: the next one may be at another size or place.
            self.chat_box = None;
        }
        let Some(store) = app.try_state::<Store>() else {
            return;
        };
        let settings = store.settings();
        let choice = Choice {
            dock: settings.dock,
            mini_hud: settings.mini_hud,
            corner: settings.mini_hud_corner,
        };
        if !choice.mini_hud {
            // Switched off: no window over the game at all.
            self.close_hud(app);
        }
        if !settings.chat_overlay {
            self.close_chat(app);
        }
        let Some(panel) = app.get_webview_window(PANEL) else {
            set_over_game(app, None);
            return;
        };
        let Some(placement) = window.and_then(|w| w.placement) else {
            self.free(app, &panel);
            return;
        };
        let Some(panel_width) = frame_width(&panel) else {
            set_over_game(app, None);
            return;
        };
        let in_front = placement.front || panel_in_front(&panel);
        self.in_front = in_front;
        if !in_front {
            self.hide_label(app);
        }
        let displays = displays(app);
        let overlay = match settings.chat_overlay_position {
            ChatPosition::AboveChat => self
                .chat_box
                .and_then(|place| chat_overlay(&placement, &place)),
            side => {
                window.and_then(|w| chat_side(w, &placement, source, side == ChatPosition::Left))
            }
        }
        .filter(|_| settings.chat_overlay && in_front);
        match overlay {
            Some(target) => self.show_chat(app, &target),
            None => self.hide_chat(app),
        }
        let layout = layout(&placement, &displays, panel_width, &choice);
        let over = match layout {
            Layout::MiniHud(_) => over_game(&placement, &displays, panel_width),
            _ => None,
        };
        set_over_game(app, over);
        if over.is_none() {
            self.over_placed = None;
        }
        match layout {
            Layout::Beside(target) => {
                self.hide_hud(app);
                let minimized = panel.is_minimized().unwrap_or(false);
                if !minimized && self.docked.is_none_or(|d| d.differs(&target)) {
                    place_panel(&panel, &target);
                    self.docked = Some(target);
                }
                // Docked, it shows whenever the game does, even under another app's window.
                self.keep_on_top(&panel, in_front && !minimized);
            }
            Layout::MiniHud(target) => {
                self.docked = None;
                let up =
                    panel.is_visible().unwrap_or(false) && !panel.is_minimized().unwrap_or(false);
                match over.filter(|_| up) {
                    // The player opened the panel: it's over the game, above it while the game or
                    // MesoVibe is in front, as docked; and the mini-HUD, which would sit above it,
                    // stands down until the panel is put away.
                    Some(frame) => {
                        if self.over_placed.is_none_or(|placed| placed.differs(&frame)) {
                            place_panel(&panel, &frame);
                            self.over_placed = Some(frame);
                        }
                        self.keep_on_top(&panel, in_front);
                        self.hide_hud(app);
                    }
                    None => {
                        self.over_placed = None;
                        self.keep_on_top(&panel, false);
                        if in_front {
                            self.show_hud(app, &target);
                        } else {
                            self.hide_hud(app);
                        }
                    }
                }
            }
            Layout::Free => self.free(app, &panel),
        }
    }

    /// Reading is off (Safe mode): nothing over the game, and the panel is a plain window.
    pub fn rest(&mut self, app: &AppHandle) {
        if let Some(panel) = app.get_webview_window(PANEL) {
            self.free(app, &panel);
        }
        self.close_hud(app);
        self.close_chat(app);
        self.close_label(app);
    }

    /// No game to stay with: the panel is a plain window, and the mini-HUD and chat overlay are
    /// hidden.
    fn free(&mut self, app: &AppHandle, panel: &WebviewWindow) {
        self.docked = None;
        self.over_placed = None;
        set_over_game(app, None);
        self.keep_on_top(panel, false);
        self.hide_hud(app);
        self.hide_chat(app);
        self.in_front = false;
        self.hide_label(app);
    }

    /// Changing the window level never activates MesoVibe, so the game keeps the keyboard.
    fn keep_on_top(&mut self, panel: &WebviewWindow, on: bool) {
        if self.panel_on_top != on {
            let _ = panel.set_always_on_top(on);
            self.panel_on_top = on;
        }
    }

    fn show_hud(&mut self, app: &AppHandle, target: &Rect) {
        let Some(hud) = app.get_webview_window(HUD).or_else(|| create_hud(app).ok()) else {
            return;
        };
        let _ = hud.set_position(position(target.x, target.y));
        if !self.hud_shown {
            show_overlay(&hud);
            self.hud_shown = true;
        }
    }

    fn hide_hud(&mut self, app: &AppHandle) {
        if self.hud_shown {
            if let Some(hud) = app.get_webview_window(HUD) {
                hide_overlay(&hud);
            }
            self.hud_shown = false;
        }
    }

    fn close_hud(&mut self, app: &AppHandle) {
        if let Some(hud) = app.get_webview_window(HUD) {
            let _ = hud.destroy();
        }
        self.hud_shown = false;
    }

    fn show_chat(&mut self, app: &AppHandle, target: &Rect) {
        let chat = match app.get_webview_window(CHAT) {
            Some(chat) => chat,
            None => match create_overlay(app, CHAT) {
                // A new window (the last one may have closed with its play session) is hidden and
                // not yet placed.
                Ok(chat) => {
                    self.chat_shown = false;
                    self.chat_placed = None;
                    chat
                }
                Err(_) => return,
            },
        };
        if self.chat_placed.is_none_or(|placed| placed.differs(target)) {
            let _ = chat.set_position(position(target.x, target.y));
            let _ = chat.set_size(size(target.width, target.height));
            self.chat_placed = Some(*target);
        }
        if !self.chat_shown {
            show_overlay(&chat);
            self.chat_shown = true;
        }
    }

    fn hide_chat(&mut self, app: &AppHandle) {
        if self.chat_shown {
            if let Some(chat) = app.get_webview_window(CHAT) {
                hide_overlay(&chat);
            }
            self.chat_shown = false;
        }
    }

    fn close_chat(&mut self, app: &AppHandle) {
        if let Some(chat) = app.get_webview_window(CHAT) {
            let _ = chat.destroy();
        }
        self.chat_shown = false;
        self.chat_placed = None;
    }

    /// Shows the price label at `place`, saying `view`, while the game is in front.
    pub fn show_label<T: Serialize + Clone>(
        &mut self,
        app: &AppHandle,
        place: &LabelPlace,
        view: &T,
    ) {
        if !self.in_front {
            self.hide_label(app);
            return;
        }
        let label = match app.get_webview_window(LABEL) {
            Some(label) => label,
            None => match create_overlay(app, LABEL) {
                Ok(label) => {
                    self.label_shown = false;
                    self.label_placed = None;
                    label
                }
                Err(_) => return,
            },
        };
        // What it says first, so it never shows the last item's price in the new place.
        let _ = app.emit_to(LABEL, "label://view", view.clone());
        if self
            .label_placed
            .is_none_or(|placed| placed.differs(&place.frame))
        {
            let _ = label.set_position(position(place.frame.x, place.frame.y));
            let _ = label.set_size(size(place.frame.width, place.frame.height));
            self.label_placed = Some(place.frame);
        }
        if !self.label_shown {
            show_overlay(&label);
            self.label_shown = true;
        }
    }

    pub fn hide_label(&mut self, app: &AppHandle) {
        if self.label_shown {
            if let Some(label) = app.get_webview_window(LABEL) {
                hide_overlay(&label);
            }
            self.label_shown = false;
        }
    }

    /// The price label switched off: no window for it at all.
    pub fn close_label(&mut self, app: &AppHandle) {
        if let Some(label) = app.get_webview_window(LABEL) {
            let _ = label.destroy();
        }
        self.label_shown = false;
        self.label_placed = None;
    }
}

fn create_hud(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    create_overlay(app, HUD)
}

/// The mini-HUD or the chat overlay window: borderless, see-through outside its card, above
/// other windows, out of the taskbar and the Dock's window list, never focused, and
/// click-through, so every click lands in the game below it.
fn create_overlay(app: &AppHandle, label: &str) -> tauri::Result<WebviewWindow> {
    let (page, title, width, height) = match label {
        // Sized to the chat box once placed.
        CHAT => (
            "chat.html",
            "MesoVibe chat",
            f64::from(chat::BOX_WIDTH),
            f64::from(CHAT_LINES * chat::LINE_HEIGHT),
        ),
        LABEL => (
            "label.html",
            "MesoVibe price label",
            LABEL_MIN_WIDTH + 2.0 * LABEL_SHADOW,
            LABEL_HEIGHT + LABEL_SHADOW,
        ),
        _ => ("hud.html", "MesoVibe mini-HUD", HUD_WIDTH, HUD_HEIGHT),
    };
    let hud = WebviewWindowBuilder::new(app, label, WebviewUrl::App(page.into()))
        .title(title)
        .inner_size(width, height)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .build()?;
    hud.set_ignore_cursor_events(true)?;
    above_the_game(&hud);
    Ok(hud)
}

/// Lifts an overlay window above the game's own window. While the game is the app in front, Wine
/// raises its window above the floating level that "always on top" gives, to just over the menu
/// bar's (layer 26 in the window list), so the overlays showed only while MesoVibe had focus.
/// The pop-up menu level is above that.
#[cfg(target_os = "macos")]
fn above_the_game(window: &WebviewWindow) {
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(pointer) = target.ns_window() else {
            return;
        };
        // SAFETY: the NSWindow behind this Tauri window, which lives as long as `target`, used on
        // the main thread as AppKit requires.
        let ns_window = unsafe { &*pointer.cast::<objc2_app_kit::NSWindow>() };
        ns_window.setLevel(objc2_app_kit::NSPopUpMenuWindowLevel);
    });
}

#[cfg(not(target_os = "macos"))]
fn above_the_game(_window: &WebviewWindow) {}

/// Whether the panel is the window in front, the one the player is using.
///
/// On Windows that's the foreground window, as for the game. Tauri's `is_focused` there also wants
/// the panel itself to hold the keyboard, and the web view inside takes the keyboard as soon as the
/// panel comes to the front, so it reads false while the player is using the panel.
#[cfg(windows)]
pub fn panel_in_front(panel: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // SAFETY: a read-only query that takes nothing.
    let front = unsafe { GetForegroundWindow() };
    panel.hwnd().is_ok_and(|handle| handle.0 == front)
}

#[cfg(not(windows))]
pub fn panel_in_front(panel: &WebviewWindow) -> bool {
    panel.is_focused().unwrap_or(false)
}

/// Shows an overlay without activating it, so the window in front stays in front.
///
/// On Windows, Tauri's `show` activates the window it shows. Windows doesn't let it while the game
/// is in front, but once the player clicks the panel from another app, MesoVibe may take the
/// front, and the overlay took it from the panel: the panel no longer counted as in front, so the
/// overlay hid, the panel came back to the front, the overlay showed again, and the panel flashed
/// between active and inactive until the player clicked another app.
#[cfg(windows)]
fn show_overlay(window: &WebviewWindow) {
    set_overlay_shown(window, true);
}

#[cfg(not(windows))]
fn show_overlay(window: &WebviewWindow) {
    let _ = window.show();
}

#[cfg(windows)]
fn hide_overlay(window: &WebviewWindow) {
    set_overlay_shown(window, false);
}

#[cfg(not(windows))]
fn hide_overlay(window: &WebviewWindow) {
    let _ = window.hide();
}

/// Shows or hides an overlay on Windows. Hidden this way too, never with Tauri's `hide`: Tauri
/// keeps its own record of whether a window shows, which this doesn't update, so its `hide` would
/// think the overlay already hidden and do nothing. Run on the main thread, after the moves and
/// resizes already sent there, so the overlay never shows in its old place first.
#[cfg(windows)]
fn set_overlay_shown(window: &WebviewWindow, shown: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_TOPMOST, SW_HIDE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW,
        SetWindowPos, ShowWindow,
    };
    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(handle) = target.hwnd() else {
            return;
        };
        // SAFETY: our own overlay window, on the thread that owns it.
        unsafe {
            if shown {
                // On top of the other always-on-top windows, where showing it used to put it.
                SetWindowPos(
                    handle.0,
                    HWND_TOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
                );
            } else {
                ShowWindow(handle.0, SW_HIDE);
            }
        }
    });
}

/// Moves and sizes the panel so its visible frame is `target`, keeping its width.
pub fn place_panel(panel: &WebviewWindow, target: &Rect) {
    let (Ok(outer), Ok(inner), Ok(scale)) =
        (panel.outer_size(), panel.inner_size(), panel.scale_factor())
    else {
        return;
    };
    let margins = invisible_margins(panel);
    // What the frame adds around the web view (the title bar, and on Windows its borders).
    let frame_height = desktop(f64::from(outer.height - inner.height), scale);
    let inner_height = target.height + margins.top + margins.bottom - frame_height;
    let inner_width = desktop(f64::from(inner.width), scale);
    let _ = panel.set_position(position(target.x - margins.left, target.y - margins.top));
    let _ = panel.set_size(size(inner_width, inner_height.max(1.0)));
}

/// The panel's visible frame width, in desktop units.
fn frame_width(panel: &WebviewWindow) -> Option<f64> {
    let outer = panel.outer_size().ok()?;
    let scale = panel.scale_factor().ok()?;
    let margins = invisible_margins(panel);
    Some(desktop(f64::from(outer.width), scale) - margins.left - margins.right)
}

/// The panel's visible frame, in desktop units.
pub fn panel_frame(panel: &WebviewWindow) -> Option<Rect> {
    let outer = panel.outer_position().ok()?;
    let size = panel.outer_size().ok()?;
    let scale = panel.scale_factor().ok()?;
    let margins = invisible_margins(panel);
    Some(Rect {
        x: desktop(f64::from(outer.x), scale) + margins.left,
        y: desktop(f64::from(outer.y), scale) + margins.top,
        width: desktop(f64::from(size.width), scale) - margins.left - margins.right,
        height: desktop(f64::from(size.height), scale) - margins.top - margins.bottom,
    })
}

/// Whether the game window covers a whole display: Full Screen, where nothing fits beside the
/// game and the game scales its picture to the display. Within a unit on each edge, since a Mac
/// reports window bounds in rounded points.
pub fn fills_display(game: &Placement, displays: &[Display]) -> bool {
    let frame = Rect::from(game.frame);
    displays.iter().any(|d| {
        let b = d.bounds;
        (frame.x - b.x).abs() <= 1.0
            && (frame.y - b.y).abs() <= 1.0
            && (frame.right() - b.right()).abs() <= 1.0
            && (frame.bottom() - b.bottom()).abs() <= 1.0
    })
}

/// The display a frame's center is on, if any.
pub fn display_of<'a>(frame: &Rect, displays: &'a [Display]) -> Option<&'a Display> {
    let (cx, cy) = (frame.x + frame.width / 2.0, frame.y + frame.height / 2.0);
    displays.iter().find(|d| d.work_area.contains(cx, cy))
}

pub fn displays(app: &AppHandle) -> Vec<Display> {
    app.available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let scale = m.scale_factor();
            let (position, whole) = (m.position(), m.size());
            let area = m.work_area();
            Display {
                bounds: Rect {
                    x: desktop(f64::from(position.x), scale),
                    y: desktop(f64::from(position.y), scale),
                    width: desktop(f64::from(whole.width), scale),
                    height: desktop(f64::from(whole.height), scale),
                },
                work_area: Rect {
                    x: desktop(f64::from(area.position.x), scale),
                    y: desktop(f64::from(area.position.y), scale),
                    width: desktop(f64::from(area.size.width), scale),
                    height: desktop(f64::from(area.size.height), scale),
                },
                scale: if cfg!(target_os = "macos") {
                    1.0
                } else {
                    scale
                },
            }
        })
        .collect()
}

/// A length Tauri gives in physical pixels, in desktop units: points on a Mac, the same physical
/// pixels on Windows.
fn desktop(physical: f64, scale: f64) -> f64 {
    if cfg!(target_os = "macos") {
        physical / scale
    } else {
        physical
    }
}

fn position(x: f64, y: f64) -> Position {
    if cfg!(target_os = "macos") {
        LogicalPosition::new(x, y).into()
    } else {
        PhysicalPosition::new(x.round() as i32, y.round() as i32).into()
    }
}

fn size(width: f64, height: f64) -> Size {
    if cfg!(target_os = "macos") {
        LogicalSize::new(width, height).into()
    } else {
        PhysicalSize::new(width.round() as u32, height.round() as u32).into()
    }
}

/// The parts of a window's frame that take no space on screen, in desktop units.
#[derive(Debug, Default, Clone, Copy)]
struct Margins {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

/// Windows 10 and 11 give a window invisible resize borders outside what's drawn, so a panel
/// placed by its outer frame would leave a gap. macOS draws the whole frame.
#[cfg(windows)]
fn invisible_margins(window: &WebviewWindow) -> Margins {
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::Graphics::Dwm::{DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
    let Ok(handle) = window.hwnd() else {
        return Margins::default();
    };
    let hwnd: HWND = handle.0;
    let zero = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let (mut drawn, mut outer) = (zero, zero);
    // SAFETY: RECT out-values of the sizes these read-only queries of our own window expect.
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS as u32,
            (&mut drawn as *mut RECT).cast(),
            size_of::<RECT>() as u32,
        ) == 0
            && GetWindowRect(hwnd, &mut outer) != 0
    };
    if !ok {
        return Margins::default();
    }
    Margins {
        left: f64::from(drawn.left - outer.left),
        top: f64::from(drawn.top - outer.top),
        right: f64::from(outer.right - drawn.right),
        bottom: f64::from(outer.bottom - drawn.bottom),
    }
}

#[cfg(not(windows))]
fn invisible_margins(_window: &WebviewWindow) -> Margins {
    Margins::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The height of the picture the game scales up above it, unless Full Screen says otherwise.
    const NATIVE: u32 = unstretch::NATIVE_HEIGHT;

    /// A 1512×982-point Mac display with a 33-point menu bar, like a 14-inch MacBook Pro's.
    const MAC: Display = Display {
        bounds: Rect {
            x: 0.0,
            y: 0.0,
            width: 1512.0,
            height: 982.0,
        },
        work_area: Rect {
            x: 0.0,
            y: 33.0,
            width: 1512.0,
            height: 949.0,
        },
        scale: 1.0,
    };

    fn game(x: i32, y: i32, width: u32, height: u32) -> Placement {
        Placement {
            frame: ScreenRect {
                x,
                y,
                width,
                height: height + 28,
            },
            area: ScreenRect {
                x,
                y: y + 28,
                width,
                height,
            },
            front: true,
        }
    }

    const ON: Choice = Choice {
        dock: true,
        mini_hud: true,
        corner: Corner::TopRight,
    };

    // With room beside the game, the panel docks flush, matches its height, and tries the right
    // first. Fails if the panel overlaps the game, leaves a gap, or docks left when the right fits.
    #[test]
    fn with_room_beside_the_game_the_panel_docks_flush_to_it() {
        // An 1024×768 game on the left of the display leaves 488 points on its right.
        let at_left = game(0, 40, 1024, 768);
        assert_eq!(
            layout(&at_left, &[MAC], 360.0, &ON),
            Layout::Beside(Rect {
                x: 1024.0,
                y: 40.0,
                width: 360.0,
                height: 796.0
            })
        );
        // Pushed to the right edge, it docks on the left instead.
        let at_right = game(488, 40, 1024, 768);
        assert_eq!(
            layout(&at_right, &[MAC], 360.0, &ON),
            Layout::Beside(Rect {
                x: 128.0,
                y: 40.0,
                width: 360.0,
                height: 796.0
            })
        );
    }

    /// `a` and `b` within a millionth of a unit on every edge.
    fn close(a: Rect, b: Rect) -> bool {
        [
            (a.x, b.x),
            (a.y, b.y),
            (a.width, b.width),
            (a.height, b.height),
        ]
        .iter()
        .all(|(p, q)| (p - q).abs() < 1e-6)
    }

    // The chat overlay sits on the game's chat box, as wide as the box, with the game's own
    // line size. Fails if it covers the box, drifts from it, or ignores how the game is scaled.
    #[test]
    fn the_chat_overlay_sits_on_top_of_the_games_chat_box() {
        // A 1366×768 game at 1x on a Mac, with its chat box's top 207 rows above the bottom.
        let place = ChatPlace {
            width: 1366,
            height: 768,
            left: 283,
            top: 561,
        };
        let mac = game(76, 40, 1366, 768);
        let rect = chat_overlay(&mac, &place).expect("room above the box");
        assert!(close(
            rect,
            Rect {
                x: 76.0 + 283.0,
                y: 68.0 + 561.0 - 96.0,
                width: 551.0,
                height: 96.0
            }
        ));
        // Full screen on a Windows display: 1920×1080 pixels showing the game's 1366×768 picture.
        let screen = ScreenRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let full = Placement {
            frame: screen,
            area: screen,
            front: true,
        };
        let (across, down) = (1920.0 / 1366.0, 1080.0 / 768.0);
        assert!(close(
            chat_overlay(&full, &place).expect("room above the box"),
            Rect {
                x: 283.0 * across,
                y: (561.0 - 96.0) * down,
                width: 551.0 * across,
                height: 96.0 * down
            }
        ));
        // Near the game's top edge it takes the room there is, and with no room for a line, none.
        let high = ChatPlace { top: 40, ..place };
        let squeezed = chat_overlay(&mac, &high).expect("room for two lines");
        assert_eq!((squeezed.y, squeezed.height), (68.0, 40.0));
        assert_eq!(chat_overlay(&mac, &ChatPlace { top: 10, ..place }), None);
        // A reading with no game size can't be scaled to the screen.
        assert_eq!(chat_overlay(&mac, &ChatPlace { width: 0, ..place }), None);
        assert_eq!(chat_overlay(&mac, &ChatPlace { height: 0, ..place }), None);
    }

    // The side boxes sit inside the game's left or right edge, below its top, at the game's own
    // size. Fails if a box leaves the game, ignores a stretched game's scale, or crowds a small one.
    #[test]
    fn the_chat_overlay_box_sits_inside_either_side_of_the_game() {
        let window = |width, height| GameWindow {
            id: 7,
            width,
            height,
            scale: 1,
            minimized: false,
            placement: None,
        };
        let height = f64::from(SIDE_LINES * chat::LINE_HEIGHT + 2 * SIDE_PADDING);
        // A 1366×768 game at 1x on a Mac: a game pixel is a point.
        let mac = game(76, 40, 1366, 768);
        let right = chat_side(&window(1366, 768), &mac, NATIVE, false).expect("room on the right");
        assert!(close(
            right,
            Rect {
                x: 76.0 + 1366.0 - 4.0 - 300.0,
                y: 68.0 + 230.0,
                width: 300.0,
                height
            }
        ));
        let left = chat_side(&window(1366, 768), &mac, NATIVE, true).expect("room on the left");
        assert!(close(
            left,
            Rect {
                x: 76.0 + 4.0,
                ..right
            }
        ));
        // Full screen at 1920×1080: the game stretched its 1366×768 picture, so its text is that
        // much larger, and so is the box.
        let screen = ScreenRect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let full = Placement {
            frame: screen,
            area: screen,
            front: true,
        };
        let (across, down) = (1920.0 / 1366.0, 1080.0 / 768.0);
        assert!(close(
            chat_side(&window(1920, 1080), &full, NATIVE, false).expect("room on the right"),
            Rect {
                x: 1920.0 - (4.0 + 300.0) * across,
                y: 324.0,
                width: 300.0 * across,
                height: height * down
            }
        ));
        // Full Screen at 1280×720 on the same display: a 720-line picture scaled up, so the text
        // and the box are larger again.
        let (across, down) = (1920.0 / 1280.0, 1080.0 / 720.0);
        assert!(close(
            chat_side(&window(1920, 1080), &full, 720, false).expect("room on the right"),
            Rect {
                x: 1920.0 - (4.0 + 300.0) * across,
                y: 324.0,
                width: 300.0 * across,
                height: height * down
            }
        ));
        // A game area narrower than the box has no room for it.
        assert_eq!(
            chat_side(&window(300, 600), &game(76, 40, 300, 600), NATIVE, false),
            None
        );
    }

    // A 1361-point game on a 1512-point display leaves no room: the mini-HUD sits in the chosen
    // corner, clear of the game's top buttons and status bar. Fails if it lands outside the game.
    #[test]
    fn without_room_the_mini_hud_sits_in_the_chosen_corner_of_the_game() {
        let full = game(76, 40, 1361, 768);
        let hud = |corner| {
            let choice = Choice { corner, ..ON };
            match layout(&full, &[MAC], 360.0, &choice) {
                Layout::MiniHud(rect) => rect,
                other => panic!("expected the mini-HUD, got {other:?}"),
            }
        };
        let top_right = hud(Corner::TopRight);
        assert_eq!(
            (top_right.x, top_right.y),
            (76.0 + 1361.0 - 4.0 - HUD_WIDTH, 68.0 + INSET_TOP)
        );
        assert_eq!((top_right.width, top_right.height), (HUD_WIDTH, HUD_HEIGHT));
        let bottom_left = hud(Corner::BottomLeft);
        assert_eq!(
            (bottom_left.x, bottom_left.y),
            (80.0, 68.0 + 768.0 - 80.0 - HUD_HEIGHT)
        );
    }

    // With no room beside the game, the panel the player opens sits over the game's right edge, as
    // tall as the game but below the menu bar, which shows while MesoVibe is in front. Fails if it
    // spills off the game or the display, or hides under the menu bar in Full Screen.
    #[test]
    fn without_room_the_panel_opens_over_the_games_right_edge() {
        let windowed = game(76, 40, 1361, 768);
        assert_eq!(
            over_game(&windowed, &[MAC], 360.0),
            Some(Rect {
                x: 76.0 + 1361.0 - 360.0,
                y: 40.0,
                width: 360.0,
                height: 796.0
            })
        );
        let whole = ScreenRect {
            x: 0,
            y: 0,
            width: 1512,
            height: 982,
        };
        let full_screen = Placement {
            frame: whole,
            area: whole,
            front: true,
        };
        assert_eq!(
            over_game(&full_screen, &[MAC], 360.0),
            Some(Rect {
                x: 1152.0,
                y: 33.0,
                width: 360.0,
                height: 949.0
            })
        );
        // Never wider than the game.
        let narrow = game(0, 40, 300, 768);
        assert_eq!(
            over_game(&narrow, &[MAC], 360.0).map(|r| (r.x, r.width)),
            Some((0.0, 300.0))
        );
        // Off every display: nowhere to put it.
        assert_eq!(over_game(&game(5000, 40, 1024, 768), &[MAC], 360.0), None);
    }

    // With docking off nothing moves, and with the mini-HUD off there's no window over the game.
    #[test]
    fn switched_off_nothing_docks_and_nothing_sits_over_the_game() {
        let full = game(76, 40, 1361, 768);
        let no_dock = Choice { dock: false, ..ON };
        assert_eq!(layout(&full, &[MAC], 360.0, &no_dock), Layout::Free);
        let no_hud = Choice {
            mini_hud: false,
            ..ON
        };
        assert_eq!(layout(&full, &[MAC], 360.0, &no_hud), Layout::Free);
        let roomy = game(0, 40, 1024, 768);
        assert!(matches!(
            layout(&roomy, &[MAC], 360.0, &no_hud),
            Layout::Beside(_)
        ));
    }

    // With several displays, the game's own display decides, bounds the docked height and sets
    // the HUD's scale. Fails if another display's room is used or the panel runs under the taskbar.
    #[test]
    fn the_display_under_the_game_decides_and_bounds_the_panel() {
        // A 1920×1080 display at 150% beside a full-HD one, with a 48-pixel taskbar.
        let left = Display {
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: 1920.0,
                height: 1080.0,
            },
            work_area: Rect {
                x: 0.0,
                y: 0.0,
                width: 1920.0,
                height: 1032.0,
            },
            scale: 1.0,
        };
        let right = Display {
            bounds: Rect {
                x: 1920.0,
                y: 0.0,
                width: 1920.0,
                height: 1080.0,
            },
            work_area: Rect {
                x: 1920.0,
                y: 0.0,
                width: 1920.0,
                height: 1032.0,
            },
            scale: 1.5,
        };
        // Taller than the work area: the panel stops above the taskbar.
        let tall = Placement {
            frame: ScreenRect {
                x: 100,
                y: 0,
                width: 1366,
                height: 1060,
            },
            ..game(100, 0, 1366, 1000)
        };
        assert_eq!(
            layout(&tall, &[right, left], 360.0, &ON),
            Layout::Beside(Rect {
                x: 1466.0,
                y: 0.0,
                width: 360.0,
                height: 1032.0
            })
        );
        // Full screen on the right display: no room, and the HUD is sized at 150%.
        let full = game(1920, 0, 1920, 1032);
        match layout(&full, &[left, right], 540.0, &ON) {
            Layout::MiniHud(rect) => {
                assert_eq!(
                    (rect.width, rect.height),
                    (HUD_WIDTH * 1.5, HUD_HEIGHT * 1.5)
                );
                assert!(rect.x >= 1920.0, "on the game's display");
            }
            other => panic!("expected the mini-HUD, got {other:?}"),
        }
        // A game off every display: nothing to dock to.
        let lost = game(-5000, 0, 1366, 768);
        assert_eq!(layout(&lost, &[left, right], 540.0, &ON), Layout::Free);
    }

    // Full Screen is a game window that covers its whole display, menu bar and taskbar included.
    // Fails if a windowed game, or one that only fills the work area, is called Full Screen, or a
    // Full Screen game on a second display isn't.
    #[test]
    fn full_screen_is_a_game_window_that_covers_its_display() {
        let whole = |x: i32, y: i32, width: u32, height: u32| Placement {
            frame: ScreenRect {
                x,
                y,
                width,
                height,
            },
            ..game(x, y, width, height)
        };
        assert!(fills_display(&whole(0, 0, 1512, 982), &[MAC]));
        assert!(!fills_display(&game(76, 40, 1366, 768), &[MAC]), "windowed");
        assert!(
            !fills_display(&whole(0, 33, 1512, 949), &[MAC]),
            "the work area only"
        );
        let second = Display {
            bounds: Rect {
                x: 1920.0,
                y: 0.0,
                width: 2560.0,
                height: 1440.0,
            },
            ..MAC
        };
        assert!(fills_display(&whole(1920, 0, 2560, 1440), &[MAC, second]));
        assert!(
            !fills_display(&whole(1900, 0, 2560, 1440), &[MAC, second]),
            "across two displays"
        );
    }

    // The panel's mesos/hr, 5-minute rate and session EXP reach the mini-HUD under the same keys,
    // along with the close-out time, the ask for a meso reading and the pause, and an older panel's
    // summary without them still reads. Fails if the host drops or renames any.
    #[test]
    fn the_summary_carries_loot_per_hour_to_the_mini_hud() {
        let from_panel = serde_json::json!({
            "expPerHour": 48210.0,
            "recentExpPerHour": 43412.0,
            "expGained": 96420.0,
            "level": 42,
            "pctHundredths": 6462,
            "minutesToLevel": 174.5,
            "lootPerHour": 21480.0,
            "potCostPerHour": 3120.0,
        });
        let summary: Summary = serde_json::from_value(from_panel.clone()).unwrap();
        assert_eq!(summary.loot_per_hour, Some(21480.0));
        assert_eq!(summary.recent_exp_per_hour, Some(43412.0));
        assert_eq!(summary.exp_gained, 96420.0);
        assert_eq!(summary.pot_cost_per_hour, Some(3120.0));
        let latest = Latest::default();
        latest.set(Some(summary));
        let to_hud = serde_json::to_value(latest.get()).unwrap();
        assert_eq!(to_hud, from_panel);

        let older: Summary = serde_json::from_value(serde_json::json!({
            "expPerHour": 48210.0,
            "level": 42,
            "pctHundredths": 6462,
            "minutesToLevel": 51.0,
        }))
        .unwrap();
        assert_eq!(older.loot_per_hour, None);
        assert_eq!(older.recent_exp_per_hour, None);
        assert_eq!(older.exp_gained, 0.0);
        assert!(!older.ask_for_mesos);
        assert!(!older.mesos_read);
        assert!(!older.paused);
        assert_eq!(older.pot_cost_per_hour, None);
        assert_eq!(older.level, Some(42));

        let asking = serde_json::json!({
            "expPerHour": 48210.0,
            "recentExpPerHour": null,
            "expGained": 96420.0,
            "level": 42,
            "pctHundredths": 6462,
            "minutesToLevel": null,
            "lootPerHour": 21480.0,
            "closeOutBy": 1800000000000.0,
            "askForMesos": true,
            "mesosRead": true,
            "potCostPerHour": null,
            "paused": true,
            "autoPaused": true,
            "potsUncounted": true,
        });
        let summary: Summary = serde_json::from_value(asking.clone()).unwrap();
        assert_eq!(summary.close_out_by, Some(1_800_000_000_000.0));
        assert!(summary.ask_for_mesos && summary.mesos_read);
        assert!(summary.paused && summary.auto_paused && summary.pots_uncounted);
        latest.set(Some(summary));
        assert_eq!(serde_json::to_value(latest.get()).unwrap(), asking);
    }

    // The price label sits flush under the tooltip and as wide as it on screen; over it when the
    // tooltip ends at the game's bottom; and a label wider than a small tooltip grows away from the
    // game's nearer side. Fails if the label covers the tooltip, leaves a gap, or runs off the game.
    #[test]
    fn the_price_label_sits_flush_under_the_tooltip() {
        let window = GameWindow {
            id: 7,
            width: 1366,
            height: 768,
            scale: 1,
            minimized: false,
            placement: None,
        };
        // A 1366x768 game at 1x on a Mac: a game pixel is a point, a logical pixel too.
        let mac = game(76, 40, 1366, 768);
        let area = Rect::from(mac.area);
        let place = label_rect(&window, &mac, NATIVE, (300, 200, 236, 206), 1.0).unwrap();
        assert!(
            close(
                place.frame,
                Rect {
                    x: area.x + 300.0 - LABEL_SHADOW,
                    y: area.y + 406.0,
                    width: 236.0 + 2.0 * LABEL_SHADOW,
                    height: LABEL_HEIGHT + LABEL_SHADOW,
                }
            ),
            "{place:?}"
        );
        assert_eq!((place.card_width, place.card_left), (236.0, LABEL_SHADOW));
        // At the bottom: over the tooltip, its bottom on the tooltip's top.
        let low = label_rect(&window, &mac, NATIVE, (300, 700, 236, 68), 1.0).unwrap();
        assert!(
            (low.frame.y + LABEL_HEIGHT - (area.y + 700.0)).abs() < 0.01,
            "{low:?}"
        );
        // Windows at 150%: desktop units are pixels, 1.5 per logical pixel.
        let pc = game(0, 0, 1366, 768);
        let scaled = label_rect(&window, &pc, NATIVE, (300, 200, 236, 206), 1.5).unwrap();
        assert!(
            (scaled.card_width - 236.0 / 1.5).abs() < 0.01 || scaled.card_width == 180.0,
            "{scaled:?}"
        );
        assert!((scaled.frame.height - (LABEL_HEIGHT + LABEL_SHADOW) * 1.5).abs() < 0.01);
        // A small game window's tooltip is narrower than the label: on the right half it grows left.
        let small = GameWindow {
            width: 800,
            height: 600,
            ..window
        };
        let tiny = game(0, 0, 400, 300);
        let right = label_rect(&small, &tiny, NATIVE, (600, 100, 140, 80), 1.0).unwrap();
        let card_right = right.frame.x + right.card_left + right.card_width;
        assert!(
            (card_right - (300.0 + 70.0)).abs() < 0.01,
            "ends with the tooltip: {right:?}"
        );
        let left = label_rect(&small, &tiny, NATIVE, (40, 100, 140, 80), 1.0).unwrap();
        assert!(
            (left.frame.x + left.card_left - 20.0).abs() < 0.01,
            "starts with the tooltip: {left:?}"
        );
    }
}
