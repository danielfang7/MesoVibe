//! MesoVibe's engine in a browser, reading the game through a window the player shares.
//!
//! The page shares the game window (`getDisplayMedia`), and a worker hands its pictures to an
//! [`Engine`] here, built to WebAssembly. A shared picture is the whole window, title bar and
//! borders included, so the game area is found in it first ([`locate`]); then each tick the worker
//! copies only the rows the readers need ([`Engine::copy_rect`]) straight into this module's
//! memory ([`Engine::buffer`]) and the engine reads them, exactly as the app does.
//!
//! One difference: a browser hands the shared window over as video, which keeps each pixel's
//! brightness but stores color at half size, so a pixel's color runs into its neighbors'. On a
//! Retina Mac, where every game pixel is a 2x2 block, no block is then one color, and the app's
//! exact Retina reading would find nothing. So the copied rows are read with each block averaged
//! into one game pixel ([`unstretch::average`]), and the engine sees a plain picture at the game's
//! own size.
//!
//! Like the app, this only ever reads pixels the player chose to share: it sends no input to the
//! game, reads no game memory or files, and touches no network traffic (see Fair play in
//! README.md).

use std::sync::{Mutex, Once};

use mesovibe_engine::capture::{Backend, CaptureError, GameWindow, Grab};
use mesovibe_engine::frame::Frame;
use mesovibe_engine::locate::{self, Area};
use mesovibe_engine::runner::{Runner, Tick};
use mesovibe_engine::unstretch;
use serde_json::{Value, json};
use wasm_bindgen::prelude::wasm_bindgen;

#[cfg(any(test, feature = "demo"))]
pub mod demo;

/// While the game area isn't found, how many pictures pass between looks: about once a second at
/// four pictures a second, since a look that finds nothing costs a few hundred HUD checks.
const LOOK_EVERY: u32 = 4;

/// A rectangle of the shared picture, in its pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    fn whole((width, height): (u32, u32)) -> Rect {
        Rect {
            x: 0,
            y: 0,
            width,
            height,
        }
    }
}

/// The capture backend over a shared window: the pixels the page copied of its picture, and the
/// game area found in it.
#[derive(Debug, Default)]
pub struct Share {
    /// The copied pixels: the rows of `rect`, `rect.width * 4` bytes each, as BGRA.
    picture: Vec<u8>,
    /// The whole shared picture's size: `None` with no share.
    size: Option<(u32, u32)>,
    /// What part of the picture `picture` holds.
    rect: Rect,
    /// A new picture arrived since the last grab.
    fresh: bool,
    /// The game area, and the picture size it was found at.
    area: Option<(Area, (u32, u32))>,
    /// Identifies the share, as a window handle does: another share is another window.
    id: u64,
    /// Pictures since the last look, while the area isn't found.
    since_look: u32,
    /// The window last reported, kept while the area is looked for again after a size change.
    last: Option<GameWindow>,
}

impl Share {
    /// A new share began: another window, nothing found in it yet.
    pub fn start(&mut self) {
        *self = Share {
            id: self.id + 1,
            picture: std::mem::take(&mut self.picture),
            ..Share::default()
        };
    }

    /// The share ended: no window until another one starts.
    pub fn end(&mut self) {
        self.size = None;
        self.area = None;
        self.last = None;
        self.fresh = false;
    }

    /// The game area in the shared picture, while it's found at the picture's size.
    pub fn area(&self) -> Option<Area> {
        self.area
            .filter(|&(_, at)| Some(at) == self.size)
            .map(|(area, _)| area)
    }

    /// The part of a `size` picture to copy before the next tick: the bottom `rows` game rows of
    /// the game area once it's found, else the whole picture to look for it in. The part starts at
    /// even coordinates, a column or row early when the area doesn't: a browser won't copy a frame
    /// stored as 4:2:0 video (NV12, I420) from an odd one, and the area sits at odd ones under a
    /// one-pixel border. The grab skips what's left of and above the area.
    pub fn copy_rect(&self, size: (u32, u32), rows: Option<u32>) -> Rect {
        let found = self.area.filter(|&(_, at)| at == size);
        match (found, rows) {
            (Some((area, _)), Some(rows)) => {
                let height = area.height * area.scale;
                let rows = unstretch::scaled_rows(rows, area.scale).min(height);
                let (right, bottom) = (area.left + area.width * area.scale, area.top + height);
                let (x, y) = (area.left & !1, (bottom - rows) & !1);
                Rect {
                    x,
                    y,
                    width: right - x,
                    height: bottom - y,
                }
            }
            _ => Rect::whole(size),
        }
    }

    /// Room for `len` bytes of copied picture. What was copied before is gone until the page says
    /// what it copied this time ([`Share::set_picture`]): a copy that fails leaves nothing to read.
    pub fn buffer(&mut self, len: usize) -> &mut [u8] {
        self.rect = Rect::default();
        self.fresh = false;
        self.picture.resize(len, 0);
        &mut self.picture
    }

    /// The page copied `rect` of a `size` picture into the buffer; `fresh` is false when the share
    /// brought no new picture since the last copy. Looks for the game area when it isn't found
    /// (and the copy holds the whole picture). False when the buffer is too short for `rect`, and
    /// then nothing is kept.
    pub fn set_picture(&mut self, size: (u32, u32), rect: Rect, fresh: bool) -> bool {
        let inside = rect.x.checked_add(rect.width).is_some_and(|r| r <= size.0)
            && rect.y.checked_add(rect.height).is_some_and(|b| b <= size.1);
        let bytes = rect.width as usize * rect.height as usize * 4;
        if !inside || self.picture.len() < bytes {
            return false;
        }
        self.size = Some(size);
        self.rect = rect;
        self.fresh |= fresh;
        if self.area.is_some_and(|(_, at)| at != size) {
            self.area = None;
            self.since_look = 0;
        }
        if self.area.is_none() && fresh {
            if self.since_look.is_multiple_of(LOOK_EVERY) && rect == Rect::whole(size) {
                self.area = self
                    .copied()
                    .and_then(|picture| locate::locate(&picture))
                    .map(|area| (area, size));
            }
            self.since_look += 1;
        }
        true
    }

    /// The copied part of the picture as a frame of the whole picture's size.
    fn copied(&self) -> Option<Frame<'_>> {
        let (width, height) = self.size?;
        let whole = self.rect == Rect::whole((width, height));
        whole
            .then(|| Frame::new(width, height, width as usize * 4, &self.picture))
            .flatten()
    }

    /// The game window as the engine reads it: at the game's own size and scale 1, since a grab
    /// averages each block of a Retina picture into one game pixel.
    fn window(&self, area: Area) -> GameWindow {
        GameWindow {
            id: self.id,
            width: area.width,
            height: area.height,
            scale: 1,
            minimized: false,
            placement: None,
        }
    }
}

impl Backend for Share {
    /// The game window once its area is found. While it's looked for again after the picture's
    /// size changed, the window as it was, minimized: reading pauses instead of ending.
    fn find(&mut self) -> Option<GameWindow> {
        self.size?;
        match self.area() {
            Some(area) => {
                let window = self.window(area);
                self.last = Some(window);
                Some(window)
            }
            None => self.last.map(|window| GameWindow {
                minimized: true,
                ..window
            }),
        }
    }

    /// The bottom `rows` game rows of the area, from the copied rows, at the game's own size: a
    /// Retina picture's blocks averaged into game pixels. A copy that doesn't hold them all (the
    /// area changed on this tick, or the label wanted more) hands back what it holds as not fresh,
    /// never an error: an error would block capture for a while, and the next copy holds what the
    /// next tick asks for.
    fn grab(&mut self, _window: &GameWindow, rows: u32) -> Result<Grab, CaptureError> {
        let fresh = std::mem::take(&mut self.fresh);
        let Some(area) = self.area() else {
            return Ok(Grab {
                width: 0,
                height: 0,
                first_row: 0,
                bgra: Vec::new(),
                scale: 1,
                fresh: false,
                blurred: true,
            });
        };
        let (width, height) = (area.width * area.scale, area.height * area.scale);
        let wanted = height - unstretch::scaled_rows(rows, area.scale).min(height);
        let rect = self.rect;
        let across = rect.x <= area.left && rect.x + rect.width >= area.left + width;
        let reaches = rect.y + rect.height >= area.top + height;
        let held = (rect.y.max(area.top) - area.top).min(height);
        let mut first_row = match across && reaches {
            true => held.max(wanted),
            false => height,
        };
        let row = width as usize * 4;
        let mut bgra = Vec::with_capacity((height - first_row) as usize * row);
        for y in first_row..height {
            let from = ((area.top + y - rect.y) as usize * rect.width as usize
                + (area.left - rect.x) as usize)
                * 4;
            match self.picture.get(from..from + row) {
                Some(pixels) => bgra.extend_from_slice(pixels),
                // The buffer is shorter than the copy says: nothing of it can be trusted.
                None => {
                    bgra.clear();
                    first_row = height;
                    break;
                }
            }
        }
        if area.scale == 1 {
            return Ok(Grab {
                width,
                height,
                first_row,
                bgra,
                scale: 1,
                fresh: fresh && first_row <= wanted,
                blurred: true,
            });
        }
        let averaged = Frame::bottom(width, height, first_row, row, &bgra)
            .and_then(|frame| frame.with_scale(area.scale))
            .and_then(|frame| unstretch::average(&frame));
        let (first_row, bgra) = match averaged {
            Some(picture) => (picture.frame().first_row(), picture.into_bgra()),
            None => (area.height, Vec::new()),
        };
        Ok(Grab {
            width: area.width,
            height: area.height,
            first_row,
            bgra,
            scale: 1,
            fresh: fresh && first_row <= area.height - rows.min(area.height),
            blurred: true,
        })
    }

    /// Nothing to free: the copied rows stay for the next tick, marked not fresh.
    fn stop(&mut self) {
        self.fresh = false;
    }
}

/// The last panic's message, for the page to show: a panic in WebAssembly can't be caught, so the
/// instance is unusable after it, and the page starts a new one.
static PANICKED: Mutex<Option<String>> = Mutex::new(None);
static HOOK: Once = Once::new();

/// The engine as the page's worker drives it.
#[wasm_bindgen]
pub struct Engine {
    runner: Runner<Share>,
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl Engine {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Engine {
        // Once, and keeping the usual hook after it: tests and native callers still see the panic.
        HOOK.call_once(|| {
            let usual = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                if let Ok(mut message) = PANICKED.lock() {
                    *message = Some(info.to_string());
                }
                usual(info);
            }));
        });
        Engine {
            runner: Runner::new(Share::default()),
        }
    }

    /// A new share began: another game window.
    pub fn start_share(&mut self) {
        self.runner.backend_mut().start();
    }

    /// The share ended (the player stopped it, or closed the game).
    pub fn end_share(&mut self) {
        self.runner.backend_mut().end();
    }

    /// What to copy of a `width` x `height` shared picture before the next tick, as
    /// `[x, y, width, height]`.
    pub fn copy_rect(&mut self, width: u32, height: u32) -> Vec<u32> {
        let rows = self.runner.rows_wanted();
        let rect = self.runner.backend_mut().copy_rect((width, height), rows);
        vec![rect.x, rect.y, rect.width, rect.height]
    }

    /// Where `len` bytes of copied picture go in this module's memory, as an offset into it. Valid
    /// until the next call into the module, which may move it.
    pub fn buffer(&mut self, len: usize) -> usize {
        self.runner.backend_mut().buffer(len).as_mut_ptr() as usize
    }

    /// The page copied `[x, y, rect_width, rect_height]` of a `width` x `height` picture into the
    /// buffer, as BGRA; `fresh` is false when it's the same picture as last time. False when the
    /// buffer is too short for it.
    #[allow(clippy::too_many_arguments)]
    pub fn set_picture(
        &mut self,
        width: u32,
        height: u32,
        x: u32,
        y: u32,
        rect_width: u32,
        rect_height: u32,
        fresh: bool,
    ) -> bool {
        let rect = Rect {
            x,
            y,
            width: rect_width,
            height: rect_height,
        };
        self.runner
            .backend_mut()
            .set_picture((width, height), rect, fresh)
    }

    /// One tick at `now_ms` on the page's steady clock (`performance.now()`), as JSON: the capture
    /// state, the window, the game area found, the EXP bar and the events.
    pub fn tick(&mut self, now_ms: f64) -> String {
        let tick = self.runner.tick(now_ms.max(0.0) as u64);
        let area = self.runner.backend_mut().area();
        report(&tick, area).to_string()
    }

    /// The player pressed Retry after capture was blocked.
    pub fn retry(&mut self) {
        self.runner.retry();
    }
}

/// The message of the panic that stopped an instance, if one did.
#[wasm_bindgen]
pub fn panic_message() -> Option<String> {
    PANICKED.lock().ok().and_then(|message| message.clone())
}

/// A tick as the page reads it.
fn report(tick: &Tick, area: Option<Area>) -> Value {
    json!({
        "state": format!("{:?}", tick.state),
        "window": tick.window.map(|w| json!({
            "width": w.width,
            "height": w.height,
            "scale": w.scale,
            "minimized": w.minimized,
        })),
        "area": area.map(|a| json!({"left": a.left, "top": a.top, "scale": a.scale})),
        "exp": tick.exp.as_ref().map(|reading| match reading {
            Ok(r) => json!({
                "level": r.level,
                "exp": r.exp,
                "pct_hundredths": r.pct_hundredths,
                "confirmed": r.confirmed,
            }),
            Err(why) => json!({"unreadable": format!("{why:?}")}),
        }),
        "events": tick.events,
        "whole": tick.whole.is_some(),
        "stale": tick.stale,
        "error": tick.error.as_ref().map(|e| e.0.clone()),
    })
}

#[cfg(test)]
mod tests;
