//! MesoVibe's engine in a browser, reading the game through a window the player shares.
//!
//! The page shares the game window (`getDisplayMedia`), and a worker hands its pictures to an
//! [`Engine`] here, built to WebAssembly. A shared picture is the whole window, title bar and
//! borders included, so the game area is found in it first ([`locate`]); then each tick the worker
//! copies only the rows the readers need ([`Engine::copy_rect`]) straight into this module's
//! memory ([`Engine::buffer`]) and the engine reads them, exactly as the app does.
//!
//! One difference: a browser hands the shared window over as video, which keeps each pixel's
//! brightness but stores one color per 2x2 block of pixels. Asked for BGRA, a browser may blend
//! each pixel's color with the neighboring blocks' (Chrome does on a Mac), so the page copies the
//! video's planes as they are and the engine converts them ([`yuv`]), each pixel taking its own
//! block's color. On a Retina Mac, where every game pixel is one block, the colors come back as the
//! game drew them, as long as the game's blocks fall on the video's own grid. Wine sometimes draws
//! the game a pixel off inside its window, and at 1x a block spans four game pixels: either way a
//! game pixel's color is shared with its neighbors', and the readers read such pictures as blurred
//! ([`Color`]). The copied rows of a Retina picture are read with each of the game's blocks
//! averaged into one game pixel, from where the blocks start ([`locate::Area::blocks`], found by
//! brightness, which video keeps for every pixel), so the engine sees a plain picture at the
//! game's own size.
//!
//! Like the app, this only ever reads pixels the player chose to share: it sends no input to the
//! game, reads no game memory or files, and touches no network traffic (see Fair play in
//! README.md).

use std::sync::{Arc, Mutex, Once};

use mesovibe_engine::capture::{Backend, CaptureError, GameWindow, Grab};
use mesovibe_engine::frame::Frame;
use mesovibe_engine::locate::{self, Area};
use mesovibe_engine::runner::Tick;
use mesovibe_engine::unstretch;
use mesovibe_host::chat::ChatLog;
use mesovibe_host::label::{Decision, Learned, LearningCard, TooltipFollower, TooltipKnowledge};
use mesovibe_host::names::{NamePictures, Saved};
use mesovibe_host::prices::{self, LabelView, Prices, World};
use mesovibe_host::snapshot::Snapshots;
use mesovibe_host::{HostCore, Kept, Shapes};
use serde_json::{Value, json};
use wasm_bindgen::prelude::wasm_bindgen;

#[cfg(any(test, feature = "demo"))]
pub mod demo;
pub mod yuv;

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

/// How the copied picture's colors were made, which says whether the readers can trust each game
/// pixel's color or must read it as blurred.
#[wasm_bindgen]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Color {
    /// The browser converted video to BGRA: one color per 2x2 block, perhaps blended with the
    /// neighboring blocks' (Chrome does on a Mac). Always read as blurred.
    #[default]
    Blended = 0,
    /// Each pixel's own: a frame straight from the share that the browser held as red, green and
    /// blue. (A frame drawn from a video element may hold blended color in the same format.)
    Pixels = 1,
    /// Converted here from the video's planes ([`Share::set_planes`]): one color per 2x2 block, the
    /// blocks starting at even coordinates. Exact where each game pixel covers whole blocks (a
    /// Retina picture at even offsets), else read as blurred.
    Blocks = 2,
}

/// The capture backend over a shared window: the pixels the page copied of its picture, and the
/// game area found in it.
#[derive(Debug, Default)]
pub struct Share {
    /// The copied pixels: the rows of `rect`, `rect.width * 4` bytes each, as BGRA.
    picture: Vec<u8>,
    /// How the copied pixels' colors were made.
    color: Color,
    /// The video planes the page copies into before they're converted into `picture`, and the
    /// format, matrix and size they were made room for.
    planes: Vec<u8>,
    planes_of: Option<(yuv::Format, yuv::Matrix, u32, u32)>,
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
            planes: std::mem::take(&mut self.planes),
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
    /// one-pixel border. It ends at even ones too where the picture has room, so each 2x2 block of
    /// color is copied whole. The grab skips what's around the area.
    pub fn copy_rect(&self, size: (u32, u32), rows: Option<u32>) -> Rect {
        let found = self.area.filter(|&(_, at)| at == size);
        match (found, rows) {
            (Some((area, _)), Some(rows)) => {
                let height = area.height * area.scale;
                let rows = unstretch::scaled_rows(rows, area.scale).min(height);
                let (right, bottom) = (area.left + area.width * area.scale, area.top + height);
                let (x, y) = (area.left & !1, (bottom - rows) & !1);
                let even = |end: u32, edge: u32| (end + (end & 1)).min(edge);
                Rect {
                    x,
                    y,
                    width: even(right, size.0) - x,
                    height: even(bottom, size.1) - y,
                }
            }
            _ => Rect::whole(size),
        }
    }

    /// Room for `len` bytes of copied picture. What was copied before is gone until the page says
    /// what it copied this time ([`Share::set_picture`]): a copy that fails leaves nothing to read.
    pub fn buffer(&mut self, len: usize) -> &mut [u8] {
        self.forget_copy();
        self.picture.resize(len, 0);
        &mut self.picture
    }

    fn forget_copy(&mut self) {
        self.rect = Rect::default();
        self.fresh = false;
        self.planes_of = None;
    }

    /// Room for a `width` x `height` part of a picture held as `format` video with colors made by
    /// `matrix`, and where each plane goes in it. What was copied before is gone, as with
    /// [`Share::buffer`].
    pub fn planes(
        &mut self,
        format: yuv::Format,
        matrix: yuv::Matrix,
        width: u32,
        height: u32,
    ) -> (&mut [u8], Vec<yuv::Plane>) {
        self.forget_copy();
        let (layout, len) = format.layout(width, height);
        self.planes.resize(len, 0);
        self.planes_of = Some((format, matrix, width, height));
        (&mut self.planes, layout)
    }

    /// The page copied `rect` of a `size` picture into the planes ([`Share::planes`]): converts
    /// them to BGRA and takes them as [`Share::set_picture`] does. False when the planes were made
    /// room for at another size, or for nothing.
    pub fn set_planes(&mut self, size: (u32, u32), rect: Rect, fresh: bool) -> bool {
        let Some((format, matrix, width, height)) = self.planes_of.take() else {
            return false;
        };
        if (width, height) != (rect.width, rect.height) {
            return false;
        }
        self.picture.resize(width as usize * height as usize * 4, 0);
        yuv::to_bgra(
            format,
            matrix,
            width,
            height,
            &self.planes,
            &mut self.picture,
        ) && self.set_picture(size, rect, fresh, Color::Blocks)
    }

    /// The page copied `rect` of a `size` picture into the buffer, its colors made as `color`
    /// says; `fresh` is false when the share brought no new picture since the last copy. Looks
    /// for the game area when it isn't found (and the copy holds the whole picture). False when the
    /// buffer is too short for `rect`, and then nothing is kept.
    pub fn set_picture(&mut self, size: (u32, u32), rect: Rect, fresh: bool, color: Color) -> bool {
        let inside = rect.x.checked_add(rect.width).is_some_and(|r| r <= size.0)
            && rect.y.checked_add(rect.height).is_some_and(|b| b <= size.1);
        let bytes = rect.width as usize * rect.height as usize * 4;
        if !inside || self.picture.len() < bytes {
            return false;
        }
        self.size = Some(size);
        self.rect = rect;
        self.color = color;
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

    /// Whether the readers must read `area`'s colors as blurred: unless each game pixel has its own
    /// color, which it does when the browser held every pixel's, or when the engine converted the
    /// video and each game pixel covers whole 2x2 blocks of it: the game's own blocks, which start
    /// a pixel off the area's corner when Wine draws the game that way, at even places in the
    /// picture.
    pub fn blurred(&self, area: Area) -> bool {
        match self.color {
            Color::Pixels => false,
            Color::Blocks => {
                let (x, y) = (area.left + area.blocks.0, area.top + area.blocks.1);
                !(area.scale.is_multiple_of(2) && x.is_multiple_of(2) && y.is_multiple_of(2))
            }
            Color::Blended => true,
        }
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
        let blurred = self.blurred(area);
        if area.scale == 1 {
            return Ok(Grab {
                width,
                height,
                first_row,
                bgra,
                scale: 1,
                fresh: fresh && first_row <= wanted,
                blurred,
            });
        }
        let averaged = Frame::bottom(width, height, first_row, row, &bgra)
            .and_then(|frame| frame.with_scale(area.scale))
            .and_then(|frame| unstretch::average_from(&frame, area.blocks));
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
            blurred,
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

/// The engine as the page's worker drives it, with what the app's engine loop keeps around it: the
/// chat log, the map name pictures kept for Past sessions, and the Free Market prices with the item
/// tooltip reader that says which item the player points at.
#[wasm_bindgen]
pub struct Engine {
    host: HostCore<Share>,
    chat: ChatLog,
    names: NamePictures,
    /// The item tooltip reader, while the player wants the item they point at in Prices.
    tooltips: TooltipFollower,
    /// What the price label says of the item the player points at now, for the pop-out window.
    label: Option<LabelSays>,
    /// What the tooltip reader learned in earlier sessions, read when it starts.
    tooltip_kept: TooltipKnowledge,
    /// The price file, once the page has handed one over.
    prices: Option<Arc<Prices>>,
    /// "Show the item I point at in Prices", the setting the app calls "Prices next to item
    /// tooltips": it turns the tooltip reader on.
    price_label: bool,
    world: World,
    /// Whether the panel shows "What MesoVibe sees", for its picture.
    snapshots: Snapshots,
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
        Engine::starting(
            &Kept::default(),
            NamePictures::default(),
            TooltipKnowledge::default(),
        )
    }

    /// An engine whose readers start from the shapes kept in earlier sessions, with the map name
    /// pictures kept: `kept` is JSON, `{"expBar", "mesos", "tooltipFont", "tooltipDismissed",
    /// "names"}`, each the text this engine handed over to keep (`host.keep`, `host.names`), or
    /// null.
    pub fn restored(kept: &str) -> Engine {
        let kept: Value = serde_json::from_str(kept).unwrap_or_default();
        let text = |key: &str| kept[key].as_str().map(str::to_string);
        let names = text("names")
            .and_then(|saved| serde_json::from_str::<Saved>(&saved).ok())
            .map(NamePictures::from)
            .unwrap_or_default();
        let shapes = Kept {
            exp_bar: text("expBar"),
            mesos: text("mesos"),
        };
        let tooltips = TooltipKnowledge {
            font: text("tooltipFont"),
            dismissed: text("tooltipDismissed"),
        };
        Engine::starting(&shapes, names, tooltips)
    }

    /// The price file the page downloaded, kept for the Prices tab's answers and the tooltip
    /// reader. As JSON: `{"updated": {"windia", "zenith"}}`, when Cozy last updated each world's
    /// prices, or `{"error": text}` for a file this build can't read, when the one handed over
    /// before stays in use.
    pub fn set_prices(&mut self, bytes: &[u8]) -> String {
        match prices::parse(bytes) {
            Ok(file) => {
                let updated = json!({
                    "windia": file.updated_at(World::Windia),
                    "zenith": file.updated_at(World::Zenith),
                });
                self.prices = Some(Arc::new(file));
                json!({ "updated": updated }).to_string()
            }
            Err(error) => json!({ "error": error }).to_string(),
        }
    }

    /// The player's price settings: `label` turns the tooltip reader on for the item they point
    /// at, `world` (`"windia"` or `"zenith"`) is whose prices it's told.
    pub fn set_price_settings(&mut self, label: bool, world: &str) {
        self.price_label = label;
        self.world = world_of(world);
    }

    /// "Find an item": the game's items whose names fit `query`, best first, with their prices in
    /// `world`, as JSON.
    pub fn price_search(&self, query: &str, world: &str) -> String {
        to_json(&prices::search(
            self.prices.as_deref(),
            world_of(world),
            query,
        ))
    }

    /// Rows for these items, in this order, as JSON.
    pub fn price_rows(&self, ids: Vec<u32>, world: &str) -> String {
        to_json(&prices::rows(self.prices.as_deref(), world_of(world), &ids))
    }

    /// Biggest moves this week in `world`, as JSON.
    pub fn price_movers(&self, world: &str) -> String {
        to_json(&prices::movers(self.prices.as_deref(), world_of(world)))
    }

    /// One item's detail in `world`, as JSON; null when the game has no such item.
    pub fn price_item(&self, id: u32, world: &str) -> String {
        to_json(&prices::detail(self.prices.as_deref(), world_of(world), id))
    }

    /// The item's page on Cozy Markets, or with no item Cozy's front page; none when Cozy has no
    /// page for it.
    pub fn price_page(&self, id: Option<u32>, world: &str) -> Option<String> {
        prices::page(self.prices.as_deref(), world_of(world), id)
    }

    /// The player's answer to "Which item is this?" for the name being learned with `token`: the
    /// item's name, or none for "None of these".
    pub fn teach_tooltip(&mut self, token: f64, choice: Option<String>) {
        let runner = self.host.runner_mut();
        self.tooltips
            .teach(runner, token.max(0.0) as u64, choice.as_deref());
    }

    /// The level the player typed when the panel asked for it: the EXP bar shows only the
    /// percent and the level tiles' digits aren't known. Whether it was taken shows in the next
    /// tick's status.
    pub fn teach_level(&mut self, level: u16) {
        self.host.teach_level(level);
    }

    /// A new share began: another game window.
    pub fn start_share(&mut self) {
        self.host.runner_mut().backend_mut().start();
    }

    /// The share ended (the player stopped it, or closed the game).
    pub fn end_share(&mut self) {
        self.host.runner_mut().backend_mut().end();
    }

    /// What to copy of a `width` x `height` shared picture before the next tick, as
    /// `[x, y, width, height]`.
    pub fn copy_rect(&mut self, width: u32, height: u32) -> Vec<u32> {
        let rows = self.host.runner().rows_wanted();
        let rect = self
            .host
            .runner_mut()
            .backend_mut()
            .copy_rect((width, height), rows);
        vec![rect.x, rect.y, rect.width, rect.height]
    }

    /// Where `len` bytes of copied picture go in this module's memory, as an offset into it. Valid
    /// until the next call into the module, which may move it.
    pub fn buffer(&mut self, len: usize) -> usize {
        self.host
            .runner_mut()
            .backend_mut()
            .buffer(len)
            .as_mut_ptr() as usize
    }

    /// The page copied `[x, y, rect_width, rect_height]` of a `width` x `height` picture into the
    /// buffer, as BGRA with colors made as `color` says; `fresh` is false when it's the same picture
    /// as last time. False when the buffer is too short for it.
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
        color: Color,
    ) -> bool {
        let rect = rect(x, y, rect_width, rect_height);
        self.host
            .runner_mut()
            .backend_mut()
            .set_picture((width, height), rect, fresh, color)
    }

    /// Room for a `width` x `height` part of a picture the browser holds as `format` video
    /// (`VideoFrame.format`) in `color_space` (`VideoFrame.colorSpace.toJSON()`, as JSON), as
    /// `[at, len, offset, stride, offset, stride, ...]`: where the room is in this module's
    /// memory, how long it is, and where each plane goes in it, for `VideoFrame.copyTo`'s layout.
    /// Valid until the next call into the module. Empty when the engine doesn't convert that
    /// format or color space ([`yuv::Matrix::of_color_space`]): copy BGRA into [`Engine::buffer`]
    /// instead.
    pub fn planes_buffer(
        &mut self,
        format: &str,
        color_space: &str,
        width: u32,
        height: u32,
    ) -> Vec<u32> {
        let (Some(format), Some(matrix)) = (yuv::Format::parse(format), matrix_of(color_space))
        else {
            return Vec::new();
        };
        let (room, layout) = self
            .host
            .runner_mut()
            .backend_mut()
            .planes(format, matrix, width, height);
        let mut plan = vec![room.as_mut_ptr() as u32, room.len() as u32];
        plan.extend(
            layout
                .iter()
                .flat_map(|p| [p.offset as u32, p.stride as u32]),
        );
        plan
    }

    /// The page copied `[x, y, rect_width, rect_height]` of a `width` x `height` picture into the
    /// planes buffer ([`Engine::planes_buffer`]); the engine converts them, each pixel taking its
    /// own 2x2 block's color. As [`Engine::set_picture`] otherwise.
    #[allow(clippy::too_many_arguments)]
    pub fn set_planes(
        &mut self,
        width: u32,
        height: u32,
        x: u32,
        y: u32,
        rect_width: u32,
        rect_height: u32,
        fresh: bool,
    ) -> bool {
        let rect = rect(x, y, rect_width, rect_height);
        self.host
            .runner_mut()
            .backend_mut()
            .set_planes((width, height), rect, fresh)
    }

    /// One tick at `now_ms` on the page's steady clock (`performance.now()`), as JSON: the capture
    /// state, the window, the game area found, the EXP bar and the events.
    pub fn tick(&mut self, now_ms: f64, at_ms: f64) -> String {
        let now_ms = now_ms.max(0.0) as u64;
        let out = self.host.tick(now_ms);
        let at_ms = at_ms.max(0.0) as u64;
        let host = self.host_out(&out.tick, &out.keep, at_ms, now_ms);
        let share = self.host.runner_mut().backend_mut();
        let area = share.area();
        let mut report = report(&out.tick, area, area.map(|a| !share.blurred(a)));
        report["host"] = host;
        report.to_string()
    }

    /// A reader's shapes were kept (`host.keep`): they aren't offered again until they change.
    /// `reader` is `"expBar"`, `"mesos"`, `"tooltipFont"` or `"tooltipDismissed"`, `text` what was
    /// kept, or null for none.
    pub fn kept(&mut self, reader: &str, text: Option<String>) {
        let shapes = match reader {
            "expBar" => Shapes::ExpBar,
            "mesos" => Shapes::Mesos,
            "tooltipFont" => {
                self.tooltip_kept.font = text.clone();
                return self.tooltips.kept(Learned::Font, text);
            }
            "tooltipDismissed" => {
                self.tooltip_kept.dismissed = text.clone();
                return self.tooltips.kept(Learned::Dismissed, text);
            }
            _ => return,
        };
        self.host.kept(shapes, text);
    }

    /// The chat lines read so far, oldest first, as JSON, as the panel asks for them when it opens.
    pub fn chat_history(&self) -> String {
        serde_json::to_string(&self.chat.history()).unwrap_or_else(|_| "[]".into())
    }

    /// The player pressed Retry after capture was blocked.
    pub fn retry(&mut self) {
        self.host.retry();
    }

    /// The panel opened "What MesoVibe sees" (`true`) or left it: while it's open, ticks bring the
    /// rows the engine read as a picture (`snapshot`), at most once a second.
    pub fn watch(&mut self, on: bool) {
        self.snapshots.watch(on);
    }
}

impl Engine {
    fn starting(kept: &Kept, names: NamePictures, tooltips: TooltipKnowledge) -> Engine {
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
            host: HostCore::new(Share::default(), kept),
            chat: ChatLog::default(),
            names,
            tooltips: TooltipFollower::default(),
            label: None,
            tooltip_kept: tooltips,
            prices: None,
            price_label: true,
            world: World::Windia,
            snapshots: Snapshots::default(),
        }
    }

    /// What the app's engine loop does with a tick, for the page to do the same: the status for
    /// the panel, the game events stamped with `at_ms`, the new chat lines, the map name pictures
    /// to save when a map settled (`names`, the whole text to keep), and the readers' shapes to
    /// keep (`keep`, then [`Engine::kept`]), with the item the player points at for the Prices tab
    /// (`pointed`, when it changed), what the price label says of it for the pop-out (`label`, while
    /// the player points at it) and the "What MesoVibe sees" picture (`snapshot`, when one is due).
    /// A browser has no Full Screen to dock to and can't put the label over the game.
    fn host_out(
        &mut self,
        tick: &Tick,
        keep: &[(Shapes, Option<String>)],
        at_ms: u64,
        now_ms: u64,
    ) -> Value {
        let status = self.host.status(tick, false, self.tooltips.state(), at_ms);
        let kept = self.tooltip_kept.clone();
        let (decision, pointed) = self.tooltips.follow(
            self.host.runner_mut(),
            tick,
            self.price_label,
            || kept,
            self.prices.as_ref(),
            self.world,
            at_ms,
            now_ms,
        );
        // Where the app shows the label over the game, a priced name read is just as far past
        // learning the game's letters.
        if let Decision::Show { view, .. } = &decision {
            self.tooltips.shown(view.is_some());
        }
        self.label = label_after(self.label.take(), decision);
        let learned = self.tooltips.to_keep(self.host.runner_mut());
        let events: Vec<Value> = tick
            .events
            .iter()
            .map(|event| json!({"atMs": at_ms, "event": event}))
            .collect();
        let chat = match &tick.chat {
            Some(Ok(reading)) => self.chat.record(reading, at_ms),
            _ => Vec::new(),
        };
        let names = match &tick.map {
            Some(Some(name)) => self
                .names
                .remember(&name.key, &name.picture, at_ms)
                .and_then(|_| self.names.saved())
                .ok()
                .and_then(|saved| String::from_utf8(saved).ok()),
            _ => None,
        };
        let shapes = keep.iter().map(|(shapes, text)| {
            let reader = match shapes {
                Shapes::ExpBar => "expBar",
                Shapes::Mesos => "mesos",
            };
            json!({"reader": reader, "text": text})
        });
        let learned = learned.into_iter().map(|(learned, text)| {
            let reader = match learned {
                Learned::Font => "tooltipFont",
                Learned::Dismissed => "tooltipDismissed",
            };
            json!({"reader": reader, "text": text})
        });
        let keep: Vec<Value> = shapes.chain(learned).collect();
        let snapshot = self.snapshots.after(self.host.runner(), tick, now_ms);
        json!({
            "status": status,
            "events": events,
            "chat": chat,
            "names": names,
            "keep": keep,
            "pointed": pointed,
            "label": self.label,
            "snapshot": snapshot,
        })
    }
}

/// What the price label says of the item the player points at: its price, or that its name's letters
/// are being learned.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
struct LabelSays {
    #[serde(flatten)]
    view: Option<LabelView>,
    learning: Option<LearningCard>,
}

/// What the label says after `decision`, when it said `before`. The app's label window keeps what it
/// shows until it's told otherwise; the page is told the whole of it each tick.
fn label_after(before: Option<LabelSays>, decision: Decision) -> Option<LabelSays> {
    match decision {
        Decision::Show { view, learning, .. } => Some(LabelSays { view, learning }),
        Decision::Stay => before,
        Decision::Hide => None,
    }
}

/// The world named `"windia"` or `"zenith"`; Cozy's default for anything else.
fn world_of(name: &str) -> World {
    match name {
        "zenith" => World::Zenith,
        _ => World::Windia,
    }
}

fn to_json(value: &impl serde::Serialize) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "null".into())
}

/// How to convert video in `color_space`, `VideoFrame.colorSpace.toJSON()` as JSON, when the
/// engine converts it.
fn matrix_of(color_space: &str) -> Option<yuv::Matrix> {
    let space: Value = serde_json::from_str(color_space).ok()?;
    let text = |key: &str| space[key].as_str();
    yuv::Matrix::of_color_space(
        text("primaries")?,
        text("transfer")?,
        text("matrix")?,
        space["fullRange"].as_bool()?,
    )
}

fn rect(x: u32, y: u32, width: u32, height: u32) -> Rect {
    Rect {
        x,
        y,
        width,
        height,
    }
}

/// Where each plane of a whole `width` x `height` picture held as `format` video goes in one buffer,
/// as `[len, offset, stride, offset, stride, ...]`, for the page to copy a picture it records. Empty
/// for a format not converted here.
#[wasm_bindgen]
pub fn planes_layout(format: &str, width: u32, height: u32) -> Vec<u32> {
    let Some(format) = yuv::Format::parse(format) else {
        return Vec::new();
    };
    let (layout, len) = format.layout(width, height);
    let mut plan = vec![len as u32];
    plan.extend(
        layout
            .iter()
            .flat_map(|p| [p.offset as u32, p.stride as u32]),
    );
    plan
}

/// A whole picture's planes, copied as [`planes_layout`] says, as BGRA, converted as the engine
/// converts what it reads: for the page to record. Nothing for a format or color space not
/// converted here, or planes too short.
#[wasm_bindgen]
pub fn planes_to_bgra(
    format: &str,
    color_space: &str,
    width: u32,
    height: u32,
    planes: &[u8],
) -> Option<Vec<u8>> {
    let format = yuv::Format::parse(format)?;
    let matrix = matrix_of(color_space)?;
    let mut bgra = vec![0; width as usize * height as usize * 4];
    yuv::to_bgra(format, matrix, width, height, planes, &mut bgra).then_some(bgra)
}

/// The message of the panic that stopped an instance, if one did.
#[wasm_bindgen]
pub fn panic_message() -> Option<String> {
    PANICKED.lock().ok().and_then(|message| message.clone())
}

/// A tick as the page reads it. `exact_color` says whether the readers trust each game pixel's
/// color (`None` with no area found).
fn report(tick: &Tick, area: Option<Area>, exact_color: Option<bool>) -> Value {
    json!({
        "state": format!("{:?}", tick.state),
        "window": tick.window.map(|w| json!({
            "width": w.width,
            "height": w.height,
            "scale": w.scale,
            "minimized": w.minimized,
        })),
        "area": area.map(|a| json!({"left": a.left, "top": a.top, "scale": a.scale})),
        "exact_color": exact_color,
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
