//! Loads private capture runs (PNG frames plus meta.json from the capture tools or `live_exp`)
//! as the engine's capture backends would hand them over. Shared by the replay examples; the
//! captures stay outside the repo.
//!
//! The engine reads sRGB, the colors the game draws. Mac runs from the capture helper are in the
//! display's color space (macOS's `screencapture` tags them Display P3 on a built-in Retina
//! screen), and so are `live_exp` recordings made on a Mac before 2026-11-04, when the engine's
//! stream began asking for sRGB. Those are converted to sRGB as they load.
//!
//! A run recorded in Full Screen on a display of another shape holds the black bar under the
//! game's picture, as the engine's grabs do. [`Scene`] cuts the bars off the way the engine does,
//! and finds the size Full Screen scaled up the way it does.
//!
//! Runs the browser test page recorded on a Retina Mac are read as the browser reads them: each
//! 2x2 block averaged into one game pixel, at the game's own size. A browser shares the window as
//! video, which stores one color per 2x2 block of pixels. A run's meta.json says whether the
//! readers trusted each game pixel's color (`"blurred": false`, the engine converted the video
//! itself on a Retina Mac); runs that don't say were read as blurred.
//!
//! With `MESOVIBE_REPLAY_AS_CHROME` set, any other run is read as Chrome on Windows would share it:
//! at the game's own pixel size (one pixel from each block of a Retina capture), each 2x2 block's
//! color averaged ([`color_blur::blur_like_chrome`]), the frames declared blurred. Its value is
//! where the blocks start in the game area, `x,y` with each 0 or 1: Chrome's blocks start at even
//! columns and rows of the window, so a game area at (1, 31) in its window, as on Windows 11, is
//! `1,1`. A reader is checked by replaying the same exact run with and without it.

use std::fs::File;
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use mesovibe_engine::color_blur;
use mesovibe_engine::frame::Frame;
use mesovibe_engine::letterbox;
use mesovibe_engine::recognizers::exp_bar::{self, ExpReading, Unreadable};
use mesovibe_engine::unstretch::{self, NATIVE_HEIGHT};

/// A capture frame's game area as BGRA, cropped using the run's meta.json, in captured pixels.
/// A run saved with --crop-bottom holds only the game area's bottom rows, from `first_row` down,
/// which is what the engine's capture backends read back too.
pub struct Image {
    pub width: u32,
    pub height: u32,
    pub first_row: u32,
    pub scale: u32,
    pub bgra: Vec<u8>,
    /// Recorded through a browser's screen share (the test page) with color shared across game
    /// pixels, so the readers read it as blurred.
    pub blurred: bool,
}

impl Image {
    pub fn frame(&self) -> Frame<'_> {
        Frame::bottom(
            self.width,
            self.height,
            self.first_row,
            self.width as usize * 4,
            &self.bgra,
        )
        .and_then(|f| f.with_scale(self.scale))
        .map(|f| f.with_blur_of(self.blurred))
        .expect("sized buffer")
    }
}

/// The macOS title bar above the game, in points (measured on macOS 26).
const MAC_TITLE_BAR: f64 = 28.0;

/// Where the game area sits in each image of a run, in captured pixels.
struct GameArea {
    x: i64,
    y: i64,
    width: u32,
    height: u32,
    /// Captured pixels per game pixel.
    scale: u32,
}

/// Saved by the macOS capture helper. Runs saved before the helper was renamed carry its earlier
/// name, so any `*-capture-macos` tool is the helper.
fn from_mac_helper(meta: &serde_json::Value) -> bool {
    meta["tool"]
        .as_str()
        .is_some_and(|tool| tool.ends_with("-capture-macos"))
}

fn game_area(meta: &serde_json::Value) -> Result<GameArea, String> {
    let num = |v: &serde_json::Value| v.as_f64().ok_or("meta.json: missing number".to_string());
    let window = &meta["window"];
    if from_mac_helper(meta) {
        // The macOS helper records the window's bounds in points, title bar included, and the
        // backing scale of its display. Full Screen windows fill a display and have no title bar.
        let bounds = &window["bounds"];
        let (w, h) = (num(&bounds["width"])?, num(&bounds["height"])?);
        let scale = meta["windowDisplayScale"].as_f64().unwrap_or(1.0);
        let fills_a_display = meta["displays"].as_array().is_some_and(|displays| {
            displays.iter().any(|d| {
                d["points"]["width"].as_f64() == Some(w)
                    && d["points"]["height"].as_f64() == Some(h)
            })
        });
        let title = if fills_a_display { 0.0 } else { MAC_TITLE_BAR };
        let px = |points: f64| (points * scale).round() as i64;
        return Ok(GameArea {
            x: 0,
            y: px(title),
            width: px(w) as u32,
            height: px(h - title) as u32,
            scale: scale.round() as u32,
        });
    }
    // The Windows tool and live_exp record the window and its game area in captured pixels.
    let (fx, fy) = (num(&window["frame"]["x"])?, num(&window["frame"]["y"])?);
    let client = &window["client"];
    Ok(GameArea {
        x: (num(&client["x"])? - fx) as i64,
        y: (num(&client["y"])? - fy) as i64,
        width: num(&client["width"])? as u32,
        height: num(&client["height"])? as u32,
        scale: meta["scale"].as_u64().unwrap_or(1) as u32,
    })
}

/// The color spaces runs come in.
#[derive(Clone, Copy, PartialEq)]
enum Colors {
    Srgb,
    DisplayP3,
}

/// A frame's color space: its PNG's cICP tag (ITU-T H.273 codes: primaries 1 is sRGB's, 12 is
/// Display P3's, both with sRGB's transfer curve, 13) or sRGB chunk, or else what the run's tool
/// is known to save.
fn colors_of(meta: &serde_json::Value, png: &png::Info) -> Result<Colors, String> {
    if png.srgb.is_some() {
        return Ok(Colors::Srgb);
    }
    if let Some(cicp) = &png.coding_independent_code_points {
        return match (cicp.color_primaries, cicp.transfer_function) {
            (1, 13) => Ok(Colors::Srgb),
            (12, 13) => Ok(Colors::DisplayP3),
            (primaries, transfer) => Err(format!(
                "colors tagged primaries {primaries}, transfer {transfer}: not sRGB or Display P3"
            )),
        };
    }
    match (meta["tool"].as_str(), meta["os"].as_str()) {
        _ if from_mac_helper(meta) => {
            Err("a Mac capture without a color tag: its colors can't be told".into())
        }
        // The engine's Mac stream handed over the display's colors until it asked for sRGB.
        (Some("live_exp"), Some("macos")) if meta["colorSpace"].is_null() => Ok(Colors::DisplayP3),
        _ => Ok(Colors::Srgb),
    }
}

/// sRGB's transfer curve, both ways, as tables: 8-bit values to linear light, and linear light in
/// 65,536 steps back to 8 bits (fine enough to round the darkest steps exactly).
fn curves() -> &'static ([f32; 256], Vec<u8>) {
    static CURVES: OnceLock<([f32; 256], Vec<u8>)> = OnceLock::new();
    CURVES.get_or_init(|| {
        let to_linear = std::array::from_fn(|v| {
            let c = v as f64 / 255.0;
            (if c <= 0.04045 {
                c / 12.92
            } else {
                ((c + 0.055) / 1.055).powf(2.4)
            }) as f32
        });
        let to_8bit = (0..=u16::MAX)
            .map(|step| {
                let l = f64::from(step) / f64::from(u16::MAX);
                let c = if l <= 0.003_130_8 {
                    l * 12.92
                } else {
                    1.055 * l.powf(1.0 / 2.4) - 0.055
                };
                (c * 255.0).round() as u8
            })
            .collect();
        (to_linear, to_8bit)
    })
}

/// A Display P3 color as sRGB: the same light, clamped to sRGB's gamut. Colors the game draws are
/// sRGB to begin with, so they come back as they were.
fn p3_to_srgb(rgb: [u8; 3]) -> [u8; 3] {
    // Linear Display P3 to linear sRGB; both use the D65 white point.
    const M: [[f32; 3]; 3] = [
        [1.224_940_1, -0.224_940_4, 0.0],
        [-0.042_056_9, 1.042_057_1, 0.0],
        [-0.019_637_6, -0.078_636_1, 1.098_273_5],
    ];
    let (to_linear, to_8bit) = curves();
    let l = rgb.map(|v| to_linear[usize::from(v)]);
    std::array::from_fn(|i| {
        let v = M[i][0] * l[0] + M[i][1] * l[1] + M[i][2] * l[2];
        to_8bit[(v.clamp(0.0, 1.0) * f32::from(u16::MAX)).round() as usize]
    })
}

pub fn load(run: &Path, png_path: &Path) -> Result<Image, String> {
    let meta: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(run.join("meta.json"))
            .map_err(|e| format!("{}: {e}", run.display()))?,
    )
    .map_err(|e| format!("meta.json: {e}"))?;
    let GameArea {
        x: cx,
        y: cy,
        width: cw,
        height: ch,
        scale,
    } = game_area(&meta)?;

    let file = File::open(png_path).map_err(|e| format!("{}: {e}", png_path.display()))?;
    let mut reader = png::Decoder::new(BufReader::new(file))
        .read_info()
        .map_err(|e| format!("{}: {e}", png_path.display()))?;
    let mut buf = vec![0; reader.output_buffer_size().ok_or("PNG too large")?];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| format!("{}: {e}", png_path.display()))?;
    let colors =
        colors_of(&meta, reader.info()).map_err(|e| format!("{}: {e}", png_path.display()))?;
    let channels = match info.color_type {
        png::ColorType::Rgb => 3,
        png::ColorType::Rgba => 4,
        other => {
            return Err(format!(
                "{}: unsupported PNG color type {other:?}",
                png_path.display()
            ));
        }
    };
    // A run saved with --crop-bottom holds only the bottom rows of the game area (more than asked
    // for above 768 lines, where the tool scales the strip with the game). Each PNG says how many:
    // a recording by `live_exp` saves the frames the engine grabbed whole, for the map's name.
    let (cx, cy, rows) = match meta["cropBottom"].as_u64() {
        Some(_) => (0, 0, info.height.min(ch)),
        None => (cx, cy, ch),
    };
    if cx < 0 || cy < 0 || cx as u32 + cw > info.width || cy as u32 + rows > info.height {
        return Err(format!(
            "{}: game area outside the image",
            png_path.display()
        ));
    }
    let mut bgra = vec![0u8; (cw * rows * 4) as usize];
    for y in 0..rows as usize {
        let row = &buf[(cy as usize + y) * info.line_size..];
        let out = &mut bgra[y * cw as usize * 4..];
        for x in 0..cw as usize {
            let p = &row[(cx as usize + x) * channels..];
            // Alpha matters on a Mac: a window's rounded corners are see-through.
            let alpha = if channels == 4 { p[3] } else { 255 };
            let [r, g, b] = match colors {
                Colors::Srgb => [p[0], p[1], p[2]],
                Colors::DisplayP3 => p3_to_srgb([p[0], p[1], p[2]]),
            };
            out[x * 4..x * 4 + 4].copy_from_slice(&[b, g, r, alpha]);
        }
    }
    let browser = meta["tool"].as_str() == Some("browser-test");
    if !browser && let Some(phase) = as_chrome()? {
        let exact = Image {
            width: cw,
            height: ch,
            first_row: ch - rows,
            scale,
            bgra,
            blurred: false,
        };
        return blur_like_chrome(exact, phase)
            .ok_or_else(|| format!("{}: its pixel blocks weren't found", png_path.display()));
    }
    let blurred = browser && meta["blurred"].as_bool().unwrap_or(true);
    if browser && scale > 1 {
        // The game's blocks start where their brightness says, which isn't always the area's
        // corner: Wine can draw the game a pixel off. Their colors were exact only where they also
        // fall on the video's own 2x2 grid, at even places in the shared picture.
        let frame = Frame::bottom(cw, ch, ch - rows, cw as usize * 4, &bgra)
            .and_then(|f| f.with_scale(scale))
            .ok_or_else(|| format!("{}: not a whole number of blocks", png_path.display()))?;
        let (ox, oy) = unstretch::block_offset_by_brightness(&frame).unwrap_or((0, 0));
        let off_grid = (cx as u32 + ox) % 2 == 1 || (cy as u32 + oy) % 2 == 1;
        let averaged = unstretch::average_from(&frame, (ox, oy))
            .ok_or_else(|| format!("{}: not a whole number of blocks", png_path.display()))?;
        return Ok(Image {
            width: cw / scale,
            height: ch / scale,
            first_row: averaged.frame().first_row(),
            scale: 1,
            bgra: averaged.into_bgra(),
            blurred: blurred || off_grid,
        });
    }
    Ok(Image {
        width: cw,
        height: ch,
        first_row: ch - rows,
        scale,
        bgra,
        blurred,
    })
}

/// `MESOVIBE_REPLAY_AS_CHROME`'s block start, `x,y` (each 0 or 1), if it's set.
fn as_chrome() -> Result<Option<(u32, u32)>, String> {
    let Ok(value) = std::env::var("MESOVIBE_REPLAY_AS_CHROME") else {
        return Ok(None);
    };
    let bad = || format!("MESOVIBE_REPLAY_AS_CHROME={value}: want x,y with each 0 or 1");
    let (x, y) = value.split_once(',').ok_or_else(bad)?;
    let bit = |v: &str| match v.trim() {
        "0" => Ok(0),
        "1" => Ok(1),
        _ => Err(bad()),
    };
    Ok(Some((bit(x)?, bit(y)?)))
}

/// `image` as Chrome on Windows shares it: at the game's own pixel size, with color averaged over
/// 2x2 blocks starting at `phase` in the game area (see the module's notes). `None` for a Retina
/// frame whose blocks can't be found.
fn blur_like_chrome(image: Image, phase: (u32, u32)) -> Option<Image> {
    let mut image = match image.scale {
        1 => image,
        // A Retina capture's game pixels are its blocks, wherever they start: a whole frame's are
        // found over the frame, a strip's in its rows (the HUD, which a Mac draws in whole blocks).
        _ if image.first_row == 0 => whole_1x(&image)?,
        scale => {
            let one = unstretch::unscale(&image.frame())?;
            Image {
                width: image.width / scale,
                height: image.height / scale,
                first_row: one.frame().first_row(),
                scale: 1,
                bgra: one.into_bgra(),
                blurred: false,
            }
        }
    };
    // The buffer starts at `first_row`, which moves where the blocks start in it.
    let rows = image.height - image.first_row;
    let phase = (phase.0, (phase.1 + image.first_row) % 2);
    let stride = image.width as usize * 4;
    color_blur::blur_like_chrome(&mut image.bgra, image.width, rows, stride, phase);
    image.blurred = true;
    Some(image)
}

/// The whole game area at the game's own pixel size: one pixel from each block of a frame at a
/// backing scale, `None` at scale 1 or for a frame holding only its bottom rows.
///
/// The macOS capture helper's frames hold, in their top rows, the window's edge under its title
/// bar, which isn't drawn in the game's blocks, so `unstretch::unscale` (which wants every block
/// whole) refuses them. This picks where the blocks start by the fewest blocks that aren't one
/// color, over a sample of the frame away from its edges. For replays only: the engine never
/// undoes a whole frame, and its readers find the blocks in the rows they read.
// Each replay builds this file on its own, and only some undo whole frames.
#[allow(dead_code)]
pub fn whole_1x(image: &Image) -> Option<Image> {
    let frame = image.frame();
    let s = frame.scale();
    if s < 2 || frame.first_row() != 0 || frame.width() < 4 * s || frame.height() < 4 * s {
        return None;
    }
    let (w, h) = (frame.width(), frame.height());
    let mixed = |(px, py): (u32, u32)| {
        let mut count = 0u32;
        let mut y = py + 2 * s;
        while y + s + 2 * s <= h {
            let mut x = px + 2 * s;
            while x + s + 2 * s <= w {
                let first = frame.bgra(x, y);
                if (0..s).any(|dy| (0..s).any(|dx| frame.bgra(x + dx, y + dy) != first)) {
                    count += 1;
                }
                x += 7 * s;
            }
            y += 7 * s;
        }
        count
    };
    let offsets = (0..s).flat_map(|py| (0..s).map(move |px| (px, py)));
    let (px, py) = offsets.min_by_key(|&offset| mixed(offset))?;
    let (gw, gh) = (w / s, h / s);
    let mut bgra = Vec::with_capacity((gw * gh * 4) as usize);
    for y in 0..gh {
        for x in 0..gw {
            bgra.extend_from_slice(&frame.bgra(px + s * x, py + s * y));
        }
    }
    Some(Image {
        width: gw,
        height: gh,
        first_row: 0,
        scale: 1,
        bgra,
        blurred: frame.blurred_color(),
    })
}

/// What the engine carries from frame to frame about the game's picture: the black bar Full
/// Screen leaves above and below it on a display of another shape, and the height of the picture
/// the game scales up (768 lines, or a smaller size chosen in Full Screen). Kept across runs, a
/// game area of another size starts again with no bar at 768 lines, as the engine does.
pub struct Scene {
    bar: u32,
    source: u32,
    /// The game area's size, in game pixels.
    size: Option<(u32, u32)>,
    /// The size, bar and height of the picture last read, and whether the last frame changed it.
    read: Option<(u32, u32, u32, u32)>,
    changed: bool,
}

impl Default for Scene {
    fn default() -> Self {
        Scene {
            bar: 0,
            source: NATIVE_HEIGHT,
            size: None,
            read: None,
            changed: false,
        }
    }
}

impl Scene {
    /// The game's picture in a frame, as the engine reads it: without the bars, declared at the
    /// height it's scaled up from. A frame too dark to measure keeps the last bar.
    pub fn picture<'a>(&mut self, frame: Frame<'a>) -> Frame<'a> {
        let size = (
            frame.width() / frame.scale(),
            frame.height() / frame.scale(),
        );
        if self.size != Some(size) {
            self.bar = 0;
            self.source = NATIVE_HEIGHT;
            self.size = Some(size);
        }
        if let Some(measured) = letterbox::bottom_bar(&frame) {
            self.bar = measured;
        }
        let read = (size.0, size.1, self.bar, self.source);
        self.changed = self.read.is_some_and(|before| before != read);
        self.read = Some(read);
        letterbox::inside(&frame, self.bar)
            .unwrap_or(frame)
            .with_source(self.source)
    }

    /// Whether the last frame's picture differs in size, bar or height from the one before: the
    /// engine then has its readers check what they learned (`recheck`).
    // Each replay builds this file on its own, and only those with learning readers use this.
    #[allow(dead_code)]
    pub fn changed(&self) -> bool {
        self.changed
    }

    /// After the EXP bar reader read `frame` (from [`Scene::picture`]): as the engine does, reads
    /// from the next frame at another of the game's sizes if the HUD shows only there.
    // Each replay builds this file on its own and uses only one of `follow` and `look`.
    #[allow(dead_code)]
    pub fn follow(&mut self, frame: &Frame, reading: &Result<ExpReading, Unreadable>) {
        if let Some(lines) = exp_bar::other_source(frame, reading) {
            self.source = lines;
        }
    }

    /// For a replay with no EXP bar reader: looks for the HUD at the game's other sizes whenever
    /// it doesn't show at the current one, and returns `frame` declared at the size it shows at.
    // Each replay builds this file on its own and uses only one of `follow` and `look`.
    #[allow(dead_code)]
    pub fn look<'a>(&mut self, frame: Frame<'a>) -> Frame<'a> {
        if let Some(lines) = exp_bar::hud_source(&frame) {
            self.source = lines;
        }
        frame.with_source(self.source)
    }
}

pub fn frames_of(run: &Path) -> Vec<PathBuf> {
    let mut frames: Vec<PathBuf> = std::fs::read_dir(run)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "png"))
        .collect();
    frames.sort();
    frames
}
