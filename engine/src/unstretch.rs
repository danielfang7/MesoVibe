//! Undoes the game's stretch and a Mac's pixel doubling, so readers see the game's own 1x pixels
//! at every size and on every display.
//!
//! **Pixel doubling ([`unscale`]).** A Retina Mac shows each game pixel as a 2x2 block of identical
//! screen pixels: no smoothing, so taking one pixel from each block gives the game's picture back
//! exactly (checked pixel by pixel on Mac captures). Wine places the game up to a point off
//! where the window's bounds put it, and half a point is one pixel, so where the blocks start is
//! read from the pixels. The stretch below then applies to the recovered picture as on Windows.
//!
//! **The stretch ([`bottom_rows`]).**
//! Up to 768 lines tall the game draws at its own pixel size. Above that it draws a 768-line
//! picture and stretches it to fill the game area with bilinear filtering: a 1228x768 picture at
//! 1920x1200, and 1366x768 at 2560x1440 and in Full Screen there. Full Screen scales the size the
//! player chose, so at 1280x720 and 800x600 the picture is 720 or 600 lines tall: a frame says
//! which ([`Frame::source`]), and [`sources`] lists what a game area may be scaled from. A bilinear stretch is linear
//! and its geometry is known, so least squares undoes it. On recorded captures the recovered HUD
//! is within 1.2 (out of 255) of the same HUD at 1x, and every HUD glyph comes out exactly as it
//! is at 1x. So the same glyph shapes, learned once, read every size.
//!
//! Each direction is solved on its own (the stretch is separable), and each solve is a
//! tridiagonal system, because every stretched pixel mixes two neighbouring 1x pixels.

use crate::frame::Frame;

/// The tallest game area the game draws at 1x. Above it the game stretches a picture this tall.
pub const NATIVE_HEIGHT: u32 = 768;

/// Extra 1x rows solved above the ones asked for and then dropped: the rows nearest the top of
/// the solved band are the least constrained.
const GUARD_ROWS: usize = 2;

/// Extra 1x columns solved left of a right-edge band ([`bottom_right`]) and then dropped. The
/// band's edge pulls on its neighbours less with every column, so this many columns leave the
/// kept ones as the full-width recovery has them, to the byte.
const GUARD_COLUMNS: usize = 32;

/// The width of the picture `source` lines tall that the game stretches to fill a game area
/// `width` x `height`: the nearest even width with the same shape, which keeps the centered HUD
/// on whole pixels. Measured: 1228 at 1920x1200 (1228.8 by shape), 1366 at 2560x1440 (1365.3),
/// both 768 lines; 1280 for 720 lines in a 1512x850 Full Screen picture.
pub fn picture_width(width: u32, height: u32, source: u32) -> u32 {
    if height == 0 {
        return 0;
    }
    let half_width =
        (u64::from(width) * u64::from(source / 2) + u64::from(height / 2)) / u64::from(height);
    (2 * half_width) as u32
}

/// The size of the picture the game draws for a game area `width` x `height` (game pixels) when
/// its picture is `source` lines tall: the area itself up to `source` lines, else the picture the
/// game stretches to fill it (1366x768 for 1920x1080, 1228x768 for 1920x1200).
pub fn picture_size(width: u32, height: u32, source: u32) -> (u32, u32) {
    match height > source {
        true => (picture_width(width, height, source), source),
        false => (width, height),
    }
}

/// The whole 1x picture behind a stretched frame that holds the whole game area, for the readers
/// that look all over the picture (the meso total, item tooltips). The frame is taken at scale 1:
/// a Retina frame's blocks would pass for a stretch. `None` when the frame isn't stretched, holds
/// only the bottom rows, or the picture can't be recovered.
pub fn whole(frame: &Frame) -> Option<Picture> {
    match frame.first_row() {
        0 => bottom_rows(frame, frame.source()),
        _ => None,
    }
}

/// The game's sizes under 768 lines that Full Screen scales up as they are, so a game area may be
/// a picture of that size: (width, lines).
const SMALL_SIZES: [(u32, u32); 2] = [(1280, 720), (800, 600)];

/// How far, in pixels, a picture may be narrower than one of [`SMALL_SIZES`] for a game area to
/// be that size scaled up: the scaled picture's sides are rounded to whole pixels.
const SIZE_SLACK: u32 = 2;

/// The heights of the pictures a game area `width` x `height` (game pixels) may be scaled up
/// from, the usual first: 768 lines whenever it's taller than that (every larger size draws a
/// 768-line picture, of any width), and each of [`SMALL_SIZES`] that it's taller than and at least
/// as wide as, by shape. A wider area is that size between black bars at its sides, which Full
/// Screen leaves for 4:3 sizes on a wider display. They're centered and the scale is the same
/// both ways, so the area reads as a wider picture with black at its edges.
pub fn sources(width: u32, height: u32) -> Vec<u32> {
    let mut found = Vec::new();
    if height > NATIVE_HEIGHT {
        found.push(NATIVE_HEIGHT);
    }
    for (size_width, lines) in SMALL_SIZES {
        if height > lines && picture_width(width, height, lines) + SIZE_SLACK >= size_width {
            found.push(lines);
        }
    }
    found
}

/// Pixels owned in the layout [`Frame`] reads: rows `first_row..height` of a picture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Picture {
    width: u32,
    height: u32,
    first_row: u32,
    bgra: Vec<u8>,
    /// What the frame it came from declared ([`Frame::source`]).
    source: u32,
    /// Whether the frame it came from was blurred ([`Frame::blurred_color`]).
    blurred: bool,
}

impl Picture {
    pub fn frame(&self) -> Frame<'_> {
        Frame::bottom(
            self.width,
            self.height,
            self.first_row,
            self.width as usize * 4,
            &self.bgra,
        )
        .expect("a picture's buffer fits its size")
        .with_source(self.source)
        .with_blur_of(self.blurred)
    }

    /// The pixels of rows `first_row..height`, as [`Picture::frame`] reads them.
    pub fn into_bgra(self) -> Vec<u8> {
        self.bgra
    }

    /// New pixels for the rows `frame` holds, in its size and with what it declares (scale aside:
    /// at 1x): `None` unless `bgra` is exactly those rows, tightly packed.
    pub fn like(frame: &Frame, bgra: Vec<u8>) -> Option<Picture> {
        let rows = (frame.height() - frame.first_row()) as usize;
        (frame.scale() == 1 && bgra.len() == rows * frame.width() as usize * 4).then(|| Picture {
            width: frame.width(),
            height: frame.height(),
            first_row: frame.first_row(),
            bgra,
            source: frame.source(),
            blurred: frame.blurred_color(),
        })
    }
}

/// How many captured pixel rows a frame at `scale` must hold for [`unscale`] to recover `rows`
/// whole game rows, wherever the blocks start: what a capture backend reads back.
pub fn scaled_rows(rows: u32, scale: u32) -> u32 {
    rows.saturating_mul(scale)
        .saturating_add(scale.saturating_sub(1))
}

/// The game's own picture behind a frame that declares a backing scale above 1: one pixel from
/// each block, keeping the frame's bottom-strip shape in game rows. `None` when the frame is at
/// scale 1, when it holds no whole block, or when no placement of the blocks makes every block
/// one color in both directions (something scaled the game another way, which isn't supported).
pub fn unscale(frame: &Frame) -> Option<Picture> {
    unscale_found_in(frame, frame)
}

/// [`unscale`], and where the blocks start: (x, y) in captured pixels, each below the scale. A
/// reader that needs only a few game pixels of a larger frame at the same scale can read them at
/// that offset ([`block_offset`]) instead of undoing the whole frame.
pub fn unscale_with_offset(frame: &Frame) -> Option<(Picture, (u32, u32))> {
    let offset = block_offset(frame)?;
    Some((sample(frame, offset), offset))
}

/// Where the blocks start in a frame that declares a backing scale above 1: (x, y) in captured
/// pixels, each below the scale, so game pixel (x, y) is captured pixel
/// (x0 + scale * x, y0 + scale * y). `None` at scale 1, or when no placement of the blocks makes
/// every block one color.
pub fn block_offset(frame: &Frame) -> Option<(u32, u32)> {
    if frame.scale() < 2 {
        return None;
    }
    Some((phase(frame, false)?, phase(frame, true)?))
}

/// [`unscale`], with where the blocks start found in `probe`: the frame, or part of it.
fn unscale_found_in(frame: &Frame, probe: &Frame) -> Option<Picture> {
    let offset = block_offset(probe)?;
    (frame.scale() >= 2).then(|| sample(frame, offset))
}

/// The game's own picture behind a frame that declares a backing scale above 1, each block
/// averaged into one pixel, the blocks starting at the frame's top-left corner. `None` at scale 1.
///
/// For the pictures a browser shares, where [`unscale`] finds no block of one color: a browser
/// hands a shared window over as video, which keeps each pixel's brightness but stores color at
/// half size, so a pixel's color runs into its neighbors'. At a backing scale of 2 each 2x2 block
/// is one game pixel, and its average is that pixel, give or take where colors meet. A frame whose
/// blocks are one color comes back exactly as [`unscale`] gives it.
pub fn average(frame: &Frame) -> Option<Picture> {
    let scale = frame.scale();
    if scale < 2 {
        return None;
    }
    let (width, height) = (frame.width() / scale, frame.height() / scale);
    let first_row = frame.first_row().div_ceil(scale).min(height);
    let count = scale * scale;
    let block = (scale * 4) as usize;
    let mut bgra = Vec::with_capacity(((height - first_row) * width * 4) as usize);
    let mut sums = vec![0u32; (width * 4) as usize];
    for k in first_row..height {
        sums.fill(0);
        for y in scale * k..scale * (k + 1) {
            let row = &frame.row(y)[..width as usize * block];
            let sums = sums.as_chunks_mut::<4>().0.iter_mut();
            for (sum, pixels) in sums.zip(row.chunks_exact(block)) {
                for pixel in pixels.as_chunks::<4>().0 {
                    for (total, &value) in sum.iter_mut().zip(pixel) {
                        *total += u32::from(value);
                    }
                }
            }
        }
        bgra.extend(sums.iter().map(|total| ((total + count / 2) / count) as u8));
    }
    Some(Picture {
        width,
        height,
        first_row,
        bgra,
        source: frame.source(),
        blurred: frame.blurred_color(),
    })
}

/// [`average`], with the blocks starting at (`px`, `py`) in captured pixels, each below the scale:
/// where the game's pixels start in a browser's picture when Wine draws the game a pixel off
/// inside its window ([`block_offset_by_brightness`]). A block the frame's right or bottom edge
/// cuts is averaged from the pixels the frame holds. `None` at scale 1.
pub fn average_from(frame: &Frame, (px, py): (u32, u32)) -> Option<Picture> {
    let scale = frame.scale();
    if scale < 2 || px >= scale || py >= scale {
        return None;
    }
    if (px, py) == (0, 0) {
        return average(frame);
    }
    let (w, h) = (frame.width(), frame.height());
    let (width, height) = (w / scale, h / scale);
    let first_row = frame
        .first_row()
        .saturating_sub(py)
        .div_ceil(scale)
        .min(height);
    let mut bgra = Vec::with_capacity(((height - first_row) * width * 4) as usize);
    let mut sums = vec![0u32; (width * 4) as usize];
    let mut counts = vec![0u32; width as usize];
    for k in first_row..height {
        sums.fill(0);
        counts.fill(0);
        for y in py + scale * k..(py + scale * (k + 1)).min(h) {
            let row = frame.row(y);
            for (c, (sum, count)) in sums
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(counts.iter_mut())
                .enumerate()
            {
                let x0 = px + scale * c as u32;
                for x in x0..(x0 + scale).min(w) {
                    let i = x as usize * 4;
                    for (total, &value) in sum.iter_mut().zip(&row[i..i + 4]) {
                        *total += u32::from(value);
                    }
                    *count += 1;
                }
            }
        }
        for (sum, &count) in sums.as_chunks::<4>().0.iter().zip(&counts) {
            let n = count.max(1);
            bgra.extend(sum.iter().map(|total| ((total + n / 2) / n) as u8));
        }
    }
    Some(Picture {
        width,
        height,
        first_row,
        bgra,
        source: frame.source(),
        blurred: frame.blurred_color(),
    })
}

/// Where the blocks start in a frame at a backing scale above 1, by brightness: (x, y) in captured
/// pixels, each below the scale, where the fewest of a sample of blocks hold pixels of different
/// brightness. For a browser's picture, which keeps each pixel's brightness but stores color on a
/// 2x2 grid of its own: the game's blocks needn't fall on that grid, as when Wine draws the game a
/// pixel off inside its window, so they're found by brightness, not color. `None` at scale 1, or
/// in a frame too small to sample.
pub fn block_offset_by_brightness(frame: &Frame) -> Option<(u32, u32)> {
    let scale = frame.scale();
    let (w, first, h) = (frame.width(), frame.first_row(), frame.height());
    if scale < 2 || w < 4 * scale || h - first < 4 * scale {
        return None;
    }
    let light = |x: u32, y: u32| crate::color_blur::brightness(frame.rgb(x, y));
    let mixed = |(px, py): (u32, u32)| {
        let mut count = 0u32;
        let mut y = first + (py + scale - first % scale) % scale;
        while y + scale <= h {
            let mut x = px;
            while x + scale <= w {
                let first = light(x, y);
                if (0..scale)
                    .any(|dy| (0..scale).any(|dx| light(x + dx, y + dy).abs_diff(first) > 3))
                {
                    count += 1;
                }
                x += 3 * scale;
            }
            y += 3 * scale;
        }
        count
    };
    (0..scale)
        .flat_map(|py| (0..scale).map(move |px| (px, py)))
        .min_by_key(|&offset| mixed(offset))
}

/// One pixel from each block of a frame at a backing scale, with the blocks starting at
/// `(px, py)`.
fn sample(frame: &Frame, (px, py): (u32, u32)) -> Picture {
    let scale = frame.scale();
    let (width, height) = (frame.width() / scale, frame.height() / scale);
    // The first game row whose block starts inside the rows the frame holds.
    let first_row = frame.first_row().saturating_sub(py).div_ceil(scale);
    let mut bgra = Vec::with_capacity(((height - first_row) * width * 4) as usize);
    for k in first_row..height {
        for c in 0..width {
            bgra.extend_from_slice(&frame.bgra(px + scale * c, py + scale * k));
        }
    }
    Picture {
        width,
        height,
        first_row,
        bgra,
        source: frame.source(),
        blurred: frame.blurred_color(),
    }
}

/// Where the blocks start along one direction, in captured pixels: the first offset at which
/// every whole block the frame holds is one color. If two offsets both fit, the frame is one
/// color along that direction and either gives the same picture.
///
/// Pixels at the window's own see-through edges aren't the game's and aren't compared: a Mac
/// window's rounded corners are partly transparent (alpha below 255), and the opaque pixels next
/// to them can be off by one where macOS blends the corner in (seen in a recorded run).
fn phase(frame: &Frame, vertical: bool) -> Option<u32> {
    let (scale, width, first_row) = (frame.scale(), frame.width(), frame.first_row());
    let rows = frame.height() - first_row;
    let index = |x: u32, y: u32| ((y - first_row) * width + x) as usize;
    // Pixels within one pixel of a see-through one. Those are rare, so mark around each.
    let mut edge = vec![false; (rows * width) as usize];
    for y in first_row..frame.height() {
        for x in 0..width {
            if frame.bgra(x, y)[3] < 255 {
                for yy in y.saturating_sub(1).max(first_row)..(y + 2).min(frame.height()) {
                    for xx in x.saturating_sub(1)..(x + 2).min(width) {
                        edge[index(xx, yy)] = true;
                    }
                }
            }
        }
    }
    let (along, across) = match vertical {
        true => (first_row..frame.height(), 0..width),
        false => (0..width, first_row..frame.height()),
    };
    // (x, y) of the pixel `a` along and `b` across.
    let xy = |a: u32, b: u32| if vertical { (b, a) } else { (a, b) };
    (0..scale).find(|&p| {
        let mut compared = false;
        let mut start = along.start + (p + scale - along.start % scale) % scale;
        while start + scale <= along.end {
            for b in across.clone() {
                let pixel = |k: u32| xy(start + k, b);
                if (0..scale).any(|k| {
                    let (x, y) = pixel(k);
                    edge[index(x, y)]
                }) {
                    continue;
                }
                let (x0, y0) = pixel(0);
                let first = frame.bgra(x0, y0);
                if (1..scale).any(|k| {
                    let (x, y) = pixel(k);
                    frame.bgra(x, y) != first
                }) {
                    return false;
                }
                compared = true;
            }
            start += scale;
        }
        compared
    })
}

/// The vertical inverse that recovers the bottom `rows` 1x rows of a frame `height` tall that
/// stretches a picture `source` lines tall.
fn vertical(height: u32, source: u32, rows: u32) -> Option<Inverse> {
    if height <= source || rows == 0 || rows > source {
        return None;
    }
    let first_row = (source - rows) as usize;
    Inverse::new(height as usize, source as usize, first_row, GUARD_ROWS)
}

/// How many of a stretched frame's bottom rows [`bottom_rows`] reads to recover `rows` 1x rows:
/// what a capture backend must read back. `None` when a frame `height` tall isn't stretched from
/// `source` lines, or `rows` is 0 or more than `source`.
pub fn rows_needed(height: u32, source: u32, rows: u32) -> Option<u32> {
    let first = vertical(height, source, rows)?.taps.first()?.0;
    Some(height - first as u32)
}

/// The bottom `rows` rows of the 1x picture behind a stretched frame, at the picture's full
/// width, as the bottom strip of that picture (rows `source - rows` to `source`, where `source`
/// is [`Frame::source`]), so a reader measures up from the game's own height, as it does in an
/// unscaled picture. `None` when the frame isn't stretched (`source` lines or fewer), when `rows`
/// is 0 or more than `source`, when the picture would be narrower than one pixel, or when the
/// frame doesn't hold the bottom [`rows_needed`] rows the recovery reads (all it reads).
pub fn bottom_rows(frame: &Frame, rows: u32) -> Option<Picture> {
    let (width, height, source) = (frame.width(), frame.height(), frame.source());
    let picture_width = picture_width(width, height, source);
    if picture_width == 0 {
        return None;
    }
    let vertical = vertical(height, source, rows)?;
    if vertical
        .taps
        .first()
        .is_none_or(|&(j, ..)| j < frame.first_row() as usize)
    {
        return None;
    }
    let horizontal = Inverse::new(width as usize, picture_width as usize, 0, 0)?;
    let (width, rows, picture_width) = (width as usize, rows as usize, picture_width as usize);
    let dropped = vertical.unknowns - rows;

    // Vertical pass: for each frame column, the 1x rows. `columns[(row * width + x) * 3 + c]`.
    let columns = vertical_pass(frame, &vertical, 0, width, dropped, rows);

    // Horizontal pass: for each 1x row, the 1x columns.
    let mut bgra = vec![255u8; rows * picture_width * 4];
    horizontal_pass(
        (&columns, width, 0),
        rows,
        &horizontal,
        0..picture_width,
        (&mut bgra, picture_width, 0),
    );
    Some(Picture {
        width: picture_width as u32,
        height: source,
        first_row: source - rows as u32,
        bgra,
        source,
        blurred: frame.blurred_color(),
    })
}

/// [`bottom_rows`] for a reader that needs only the picture's right edge (the pickup notices):
/// only the rightmost `columns` 1x columns are recovered, and the columns left of them are left
/// black. It reads and solves only the frame columns those depend on, so it costs about
/// `columns` over the picture's width of the full recovery. `None` as for [`bottom_rows`].
pub fn bottom_right(frame: &Frame, rows: u32, columns: u32) -> Option<Picture> {
    let (width, height, source) = (frame.width(), frame.height(), frame.source());
    let picture_width = picture_width(width, height, source);
    if picture_width == 0 {
        return None;
    }
    if columns >= picture_width {
        return bottom_rows(frame, rows);
    }
    let vertical = vertical(height, source, rows)?;
    if vertical
        .taps
        .first()
        .is_none_or(|&(j, ..)| j < frame.first_row() as usize)
    {
        return None;
    }
    let first = (picture_width - columns) as usize;
    let horizontal = Inverse::new(width as usize, picture_width as usize, first, GUARD_COLUMNS)?;
    let (width, rows, picture_width) = (width as usize, rows as usize, picture_width as usize);
    let dropped_rows = vertical.unknowns - rows;
    let dropped_columns = horizontal.unknowns - (picture_width - first);
    // The frame columns the band's solve reads: from the first one it uses to the right edge.
    let from = horizontal.taps.first()?.0;
    let span = width - from;

    // Vertical pass, for those frame columns only. `band[(row * span + x - from) * 3 + c]`.
    let band = vertical_pass(frame, &vertical, from, span, dropped_rows, rows);

    // Horizontal pass, for the band's 1x columns; the guard columns are solved and dropped.
    // Opaque black everywhere first, so the columns left of the band stay black.
    let mut bgra = vec![0u8; rows * picture_width * 4];
    bgra.iter_mut()
        .skip(3)
        .step_by(4)
        .for_each(|alpha| *alpha = 255);
    horizontal_pass(
        (&band, span, from),
        rows,
        &horizontal,
        dropped_columns..horizontal.unknowns,
        (&mut bgra, picture_width, first),
    );
    Some(Picture {
        width: picture_width as u32,
        height: source,
        first_row: source - rows as u32,
        bgra,
        source,
        blurred: frame.blurred_color(),
    })
}

/// The top `rows` rows and left `columns` columns of the 1x picture behind a stretched frame:
/// the game's top-left corner, where the minimap is, as a picture `columns` wide and `rows` tall.
/// It reads and solves only the frame pixels those depend on. `None` when the frame isn't
/// stretched ([`Frame::source`] lines or fewer), doesn't hold its top rows, or `rows` or
/// `columns` is 0 or more than the picture has.
pub fn top_left(frame: &Frame, rows: u32, columns: u32) -> Option<Picture> {
    let (width, height, source) = (frame.width(), frame.height(), frame.source());
    if frame.first_row() != 0 || height <= source {
        return None;
    }
    let picture_width = picture_width(width, height, source) as usize;
    let (rows, columns) = (rows as usize, columns as usize);
    let vertical = Inverse::leading(height as usize, source as usize, rows, GUARD_COLUMNS)?;
    let horizontal = Inverse::leading(width as usize, picture_width, columns, GUARD_COLUMNS)?;
    // The frame columns the horizontal solve reads: from the left edge to its last tap.
    let span = horizontal.taps.last()?.0 + 1;

    // Vertical pass, for those frame columns only. `band[(row * span + x) * 3 + c]`.
    let band = vertical_pass(frame, &vertical, 0, span, 0, rows);

    // Horizontal pass, for the corner's 1x columns; the guard columns are solved and dropped.
    let mut bgra = vec![255u8; rows * columns * 4];
    horizontal_pass(
        (&band, span, 0),
        rows,
        &horizontal,
        0..columns,
        (&mut bgra, columns, 0),
    );
    Some(Picture {
        width: columns as u32,
        height: rows as u32,
        first_row: 0,
        bgra,
        source,
        blurred: frame.blurred_color(),
    })
}

/// The pixels along one direction of a stretched frame, `stretched` long, that the picture's
/// pixels `from..to` alone make (the picture `source` long): both taps of each fall among them, so
/// nothing outside those pixels changes them. A reader that keys a small region on its exact
/// pixels reads these as captured: undoing the stretch spreads its rounding a few pixels, so the
/// region's recovered pixels move whenever something next to it changes.
pub fn stretched_within(stretched: u32, source: u32, from: u32, to: u32) -> std::ops::Range<u32> {
    let scale = f64::from(source) / f64::from(stretched);
    // The left tap, as `Inverse` places it; the right tap is the next pixel.
    let left = |j: u32| ((f64::from(j) + 0.5) * scale - 0.5).floor();
    let inside = |j: u32| left(j) >= f64::from(from) && left(j) + 1.0 < f64::from(to);
    // Start a little before the estimate: the pixels inside are one unbroken run.
    let near = ((f64::from(from) + 0.5) / scale) as u32;
    let start = (near.saturating_sub(2)..stretched)
        .find(|&j| inside(j))
        .unwrap_or(stretched);
    let end = (start..stretched)
        .find(|&j| !inside(j))
        .unwrap_or(stretched);
    start..end
}

/// Pixel rows at the top of a Mac window's game area that macOS draws itself, under its title
/// bar, rather than in the game's blocks (seen in recorded runs).
const WINDOW_EDGE: u32 = 4;

/// Why a frame has no 1x picture to read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum No1x {
    /// A backing scale whose blocks aren't one color (something scaled the game another way).
    Scale(u32),
    /// A stretched frame whose picture can't be recovered.
    Stretch,
    /// The frame doesn't hold the rows asked for.
    Rows,
}

/// How many of a game area's bottom rows hold the bottom `rows` rows of its 1x picture, in game
/// rows, when it's scaled up from a picture `source` lines tall: `rows` itself up to `source`
/// lines, or the rows the stretch recovery reads above that. What a capture backend reads back
/// for a reader that needs `rows` 1x rows.
pub fn rows_for(height: u32, source: u32, rows: u32) -> u32 {
    if height <= source {
        rows.min(height)
    } else {
        rows_needed(height, source, rows).unwrap_or(height)
    }
}

/// Calls `read` with the bottom `rows` rows of the frame's 1x picture: a frame that declares a
/// backing scale is undone first; then it's the frame itself up to [`Frame::source`] lines, or
/// else the rows recovered from the picture the game stretched. The bottom row of the picture `read` gets is
/// the game area's bottom row, so a reader measures up from its height.
pub fn with_bottom_1x<T>(
    frame: &Frame,
    rows: u32,
    read: impl FnOnce(&Frame) -> T,
) -> Result<T, No1x> {
    with_1x(frame, rows, None, read)
}

/// [`with_bottom_1x`] for a reader that needs only the picture's rightmost `columns` columns: a
/// stretched frame recovers only those ([`bottom_right`]), and the columns left of them are black.
/// Unstretched frames are read as they are, all columns included.
pub fn with_bottom_right_1x<T>(
    frame: &Frame,
    rows: u32,
    columns: u32,
    read: impl FnOnce(&Frame) -> T,
) -> Result<T, No1x> {
    with_1x(frame, rows, Some(columns), read)
}

/// Calls `read` with the top-left `columns` x `rows` corner of the 1x picture of a frame that
/// holds the whole game area: a frame that declares a backing scale is undone first; then it's the
/// frame itself up to [`Frame::source`] lines (all of it, so a reader must stay in the corner it
/// asked for), or
/// else the corner recovered from the picture the game stretched ([`top_left`]). `No1x::Rows`
/// when the frame doesn't hold its top rows.
pub fn with_top_left_1x<T>(
    frame: &Frame,
    rows: u32,
    columns: u32,
    read: impl FnOnce(&Frame) -> T,
) -> Result<T, No1x> {
    let scale = frame.scale();
    let corner = match scale > 1 && frame.height() / scale <= frame.source() {
        // Not stretched: the corner's own pixels are all a 1x read needs.
        true => frame.top_left(
            scaled_rows(columns, scale).min(frame.width()),
            scaled_rows(rows, scale).min(frame.height()),
        ),
        false => frame.top_left(frame.width(), frame.height()),
    }
    .ok_or(No1x::Rows)?;
    if scale > 1 {
        // Where the blocks start is found below the window's edge rows, which aren't blocks.
        let probe = corner.bottom_rows(corner.height().saturating_sub(WINDOW_EDGE));
        let picture = unscale_found_in(&corner, &probe).ok_or(No1x::Scale(scale))?;
        return with_top_left_1x(&picture.frame(), rows, columns, read);
    }
    if frame.height() <= frame.source() {
        return Ok(read(frame));
    }
    let picture = top_left(frame, rows, columns).ok_or(No1x::Stretch)?;
    Ok(read(&picture.frame()))
}

fn with_1x<T>(
    frame: &Frame,
    rows: u32,
    columns: Option<u32>,
    read: impl FnOnce(&Frame) -> T,
) -> Result<T, No1x> {
    let (scale, source) = (frame.scale(), frame.source());
    if scale > 1 {
        let held = scaled_rows(rows_for(frame.height() / scale, source, rows), scale);
        let picture = unscale(&frame.bottom_rows(held)).ok_or(No1x::Scale(scale))?;
        return with_1x(&picture.frame(), rows, columns, read);
    }
    if frame.first_row() + rows_for(frame.height(), source, rows) > frame.height() {
        return Err(No1x::Rows);
    }
    if frame.height() <= source {
        return Ok(read(frame));
    }
    let picture = match columns {
        Some(columns) => bottom_right(frame, rows, columns),
        None => bottom_rows(frame, rows),
    }
    .ok_or(No1x::Stretch)?;
    Ok(read(&picture.frame()))
}

/// The vertical pass of a recovery: for the frame columns `from..from + span`, the 1x rows
/// `skip..skip + rows` of what `vertical` solves for, as `out[(row * span + x - from) * 3 + c]`.
/// Columns are solved a band at a time, all of a band's together and row by row, so the frame is
/// read in order rather than a column at a time; each value comes out exactly as solving its
/// column alone gives it.
fn vertical_pass(
    frame: &Frame,
    vertical: &Inverse,
    from: usize,
    span: usize,
    skip: usize,
    rows: usize,
) -> Vec<f64> {
    /// Frame columns solved together: their rows stay in the processor's cache.
    const BAND: usize = 32;
    let mut out = vec![0f64; rows * span * 3];
    let mut solved = vec![0f64; vertical.unknowns * BAND * 3];
    for start in (0..span).step_by(BAND) {
        let columns = BAND.min(span - start);
        let n = columns * 3;
        let solved = &mut solved[..vertical.unknowns * n];
        let fill = |j: usize, line: &mut [f64]| {
            for k in 0..columns {
                let p = frame.rgb((from + start + k) as u32, j as u32);
                for c in 0..3 {
                    line[k * 3 + c] = f64::from(p[c]);
                }
            }
        };
        vertical.solve_many(n, fill, solved);
        for row in 0..rows {
            let at = (row * span + start) * 3;
            out[at..at + n].copy_from_slice(&solved[(skip + row) * n..(skip + row + 1) * n]);
        }
    }
    out
}

/// The horizontal pass of a recovery: for each of `rows` rows of `band` (what [`vertical_pass`]
/// gave: rows `span` frame columns wide, starting at frame column `from`), the 1x columns `keep`
/// of what `horizontal` solves for, written as BGRA into rows of `bgra` `width` pixels wide from
/// column `left`. Rows are solved a band at a time, as in [`vertical_pass`], to the same bits as
/// solving each alone: one row's solve is a chain of steps that each wait on the last, and
/// solving many side by side keeps the processor busy.
fn horizontal_pass(
    (band, span, from): (&[f64], usize, usize),
    rows: usize,
    horizontal: &Inverse,
    keep: std::ops::Range<usize>,
    (bgra, width, left): (&mut [u8], usize, usize),
) {
    /// Rows solved together.
    const BAND: usize = 32;
    let mut solved = vec![0f64; horizontal.unknowns * BAND * 3];
    for start in (0..rows).step_by(BAND) {
        let count = BAND.min(rows - start);
        let n = count * 3;
        let solved = &mut solved[..horizontal.unknowns * n];
        let fill = |j: usize, line: &mut [f64]| {
            for r in 0..count {
                let at = ((start + r) * span + j - from) * 3;
                line[r * 3..r * 3 + 3].copy_from_slice(&band[at..at + 3]);
            }
        };
        horizontal.solve_many(n, fill, solved);
        for (k, x) in keep.clone().enumerate() {
            let values = &solved[x * n..(x + 1) * n];
            for r in 0..count {
                let at = ((start + r) * width + left + k) * 4;
                for c in 0..3 {
                    // RGB in, BGRA out.
                    bgra[at + 2 - c] = values[r * 3 + c].round().clamp(0.0, 255.0) as u8;
                }
            }
        }
    }
}

/// The least-squares inverse of a one-dimensional bilinear stretch from `source` pixels to
/// `stretched` pixels, for the source pixels from `first - guard` to the end. Stretched pixel `j`
/// samples source position `(j + 0.5) * source / stretched - 0.5`, clamped at the edges, which
/// is how the game's stretch lines up (fitted on recorded captures to a hundredth of a pixel).
#[derive(Debug)]
struct Inverse {
    /// Source pixels solved for, from `start`.
    unknowns: usize,
    /// Each stretched pixel used: its index, the unknown its left tap falls on, and the weight
    /// of its right tap (the left tap's is 1 minus that). The right tap is the next unknown,
    /// or the same one at the far edge.
    taps: Vec<(usize, usize, f64)>,
    /// Off-diagonal of the normal equations: how much unknowns `i` and `i + 1` share.
    shared: Vec<f64>,
    /// The Thomas algorithm's forward factors, which depend only on the geometry.
    factor: Vec<f64>,
    pivot: Vec<f64>,
}

impl Inverse {
    fn new(stretched: usize, source: usize, first: usize, guard: usize) -> Option<Inverse> {
        if stretched <= source || first >= source {
            return None;
        }
        Inverse::band(stretched, source, first.saturating_sub(guard), source)
    }

    /// The inverse for the first `count` source pixels, solved with `guard` more past them and
    /// only from the stretched pixels that fall inside those.
    fn leading(stretched: usize, source: usize, count: usize, guard: usize) -> Option<Inverse> {
        if stretched <= source || count == 0 || count > source {
            return None;
        }
        Inverse::band(stretched, source, 0, (count + guard).min(source))
    }

    /// The inverse for the source pixels `start..end`, from the stretched pixels whose taps both
    /// fall among them.
    fn band(stretched: usize, source: usize, start: usize, end: usize) -> Option<Inverse> {
        let unknowns = end - start;
        let scale = source as f64 / stretched as f64;
        let mut taps = Vec::new();
        for j in 0..stretched {
            let t = (j as f64 + 0.5) * scale - 0.5;
            let left = t.floor();
            let weight = t - left;
            let clamp = |i: f64| i.clamp(0.0, (source - 1) as f64) as usize;
            let (left_tap, right_tap) = (clamp(left), clamp(left + 1.0));
            if left_tap < start || right_tap >= end {
                continue;
            }
            let weight = if right_tap == left_tap { 0.0 } else { weight };
            taps.push((j, left_tap - start, weight));
        }
        // Normal equations (the stretch's matrix times its transpose): tridiagonal.
        let mut diagonal = vec![0f64; unknowns];
        let mut shared = vec![0f64; unknowns];
        for &(_, i, w) in &taps {
            diagonal[i] += (1.0 - w) * (1.0 - w);
            if w > 0.0 {
                diagonal[i + 1] += w * w;
                shared[i] += (1.0 - w) * w;
            }
        }
        let mut factor = vec![0f64; unknowns];
        let mut pivot = vec![0f64; unknowns];
        for i in 0..unknowns {
            let p = match i {
                0 => diagonal[0],
                _ => diagonal[i] - shared[i - 1] * factor[i - 1],
            };
            if p <= 1e-9 {
                return None;
            }
            pivot[i] = p;
            factor[i] = shared[i] / p;
        }
        Some(Inverse {
            unknowns,
            taps,
            shared,
            factor,
            pivot,
        })
    }

    /// [`Inverse::solve`] for `n` lines at once: `fill(j, line)` writes stretched pixel `j` of
    /// each line, and `out` (`unknowns` rows of `n`) gets each line's source pixels, in the same
    /// steps as solving each line alone, so to the same bits.
    fn solve_many(&self, n: usize, mut fill: impl FnMut(usize, &mut [f64]), out: &mut [f64]) {
        out.fill(0.0);
        let mut line = vec![0f64; n];
        for &(j, i, w) in &self.taps {
            fill(j, &mut line);
            let (head, tail) = out.split_at_mut((i + 1) * n);
            for (o, v) in head[i * n..].iter_mut().zip(&line) {
                *o += (1.0 - w) * v;
            }
            if w > 0.0 {
                for (o, v) in tail[..n].iter_mut().zip(&line) {
                    *o += w * v;
                }
            }
        }
        for i in 0..self.unknowns {
            let (head, tail) = out.split_at_mut(i * n);
            let row = &mut tail[..n];
            if i > 0 {
                let shared = self.shared[i - 1];
                for (o, before) in row.iter_mut().zip(&head[(i - 1) * n..]) {
                    *o -= shared * before;
                }
            }
            let pivot = self.pivot[i];
            row.iter_mut().for_each(|o| *o /= pivot);
        }
        for i in (0..self.unknowns.saturating_sub(1)).rev() {
            let (head, tail) = out.split_at_mut((i + 1) * n);
            let factor = self.factor[i];
            for (o, after) in head[i * n..].iter_mut().zip(&tail[..n]) {
                *o -= factor * after;
            }
        }
    }

    /// Fills `out` (length `unknowns`) with the source pixels that best explain the stretched
    /// values `stretched(j)`: one line alone, what [`Inverse::solve_many`] must match.
    #[cfg(test)]
    fn solve(&self, stretched: impl Fn(usize) -> f64, out: &mut [f64]) {
        out.fill(0.0);
        for &(j, i, w) in &self.taps {
            let v = stretched(j);
            out[i] += (1.0 - w) * v;
            if w > 0.0 {
                out[i + 1] += w * v;
            }
        }
        for i in 0..self.unknowns {
            if i > 0 {
                out[i] -= self.shared[i - 1] * out[i - 1];
            }
            out[i] /= self.pivot[i];
        }
        for i in (0..self.unknowns.saturating_sub(1)).rev() {
            out[i] -= self.factor[i] * out[i + 1];
        }
    }
}

/// Stretches a picture the way the game does, for tests: bilinear, with the same alignment and
/// edge clamping as [`Inverse`], rounded to 8 bits. `picture` is RGB rows of `width` pixels (768
/// of them for the game's larger sizes); only the stretched rows from `from_row` down are drawn,
/// the rest stay black.
#[cfg(test)]
pub(crate) fn stretch(
    picture: &[[u8; 3]],
    width: u32,
    to_width: u32,
    to_height: u32,
    from_row: u32,
) -> Vec<u8> {
    let w = width as usize;
    let h = picture.len() / w;
    assert_eq!(picture.len(), w * h);
    let sample = |n: usize, to: u32, j: u32| {
        let t = (f64::from(j) + 0.5) * n as f64 / f64::from(to) - 0.5;
        let left = t.floor();
        let clamp = |i: f64| i.clamp(0.0, (n - 1) as f64) as usize;
        (clamp(left), clamp(left + 1.0), t - left)
    };
    let mut bgra = vec![0u8; (to_width * to_height * 4) as usize];
    for y in from_row..to_height {
        let (y0, y1, fy) = sample(h, to_height, y);
        for x in 0..to_width {
            let (x0, x1, fx) = sample(w, to_width, x);
            let i = ((y * to_width + x) * 4) as usize;
            for c in 0..3 {
                let p = |yy: usize, xx: usize| f64::from(picture[yy * w + xx][c]);
                let top = p(y0, x0) * (1.0 - fx) + p(y0, x1) * fx;
                let bottom = p(y1, x0) * (1.0 - fx) + p(y1, x1) * fx;
                bgra[i + 2 - c] = (top * (1.0 - fy) + bottom * fy).round() as u8;
            }
            bgra[i + 3] = 255;
        }
    }
    bgra
}

#[cfg(test)]
mod tests {

    // Solving many lines together must give each line exactly what solving it alone gives, so
    // the faster recovery reads the same pixels as before. Fails if the batched steps drift.
    #[test]
    fn solving_lines_together_matches_solving_each_alone() {
        for (stretched, source, first) in [(1080, 768, 0), (1200, 768, 600), (1920, 1366, 0)] {
            let inverse = Inverse::new(stretched, source, first, GUARD_ROWS).unwrap();
            let n = 7;
            let value = |j: usize, k: usize| ((j * 31 + k * 17 + j * j * k) % 256) as f64;
            let mut together = vec![0f64; inverse.unknowns * n];
            let fill = |j: usize, line: &mut [f64]| {
                for (k, v) in line.iter_mut().enumerate() {
                    *v = value(j, k);
                }
            };
            inverse.solve_many(n, fill, &mut together);
            let mut alone = vec![0f64; inverse.unknowns];
            for k in 0..n {
                inverse.solve(|j| value(j, k), &mut alone);
                for (i, a) in alone.iter().enumerate() {
                    assert_eq!(
                        together[i * n + k].to_bits(),
                        a.to_bits(),
                        "{stretched} {i} {k}"
                    );
                }
            }
        }
    }
    use super::*;

    #[test]
    fn picture_width_is_the_nearest_even_width_of_the_same_shape() {
        assert_eq!(picture_width(1920, 1200, NATIVE_HEIGHT), 1228);
        assert_eq!(picture_width(2560, 1440, NATIVE_HEIGHT), 1366);
        assert_eq!(picture_width(1920, 1080, NATIVE_HEIGHT), 1366);
        assert_eq!(picture_width(3840, 2160, NATIVE_HEIGHT), 1366);
        assert_eq!(picture_width(2560, 1600, NATIVE_HEIGHT), 1228);
        assert_eq!(picture_width(10, 0, NATIVE_HEIGHT), 0);
        // Full Screen at 1280x720 on a 14-inch MacBook Pro, and on a 1080p display.
        assert_eq!(picture_width(1512, 850, 720), 1280);
        assert_eq!(picture_width(1920, 1080, 720), 1280);
        assert_eq!(picture_width(1308, 982, 600), 800);
    }

    // Full Screen scales the size the player chose, so a game area can be a 1280x720 or 800x600
    // picture as well as a 768-line one, with black bars at its sides when the display is wider.
    // Fails if one of those is missed, or offered for an area narrower than its shape or no
    // taller than it.
    #[test]
    fn a_game_area_may_be_scaled_from_the_game_sizes_it_can_hold() {
        assert_eq!(
            sources(1512, 850),
            [768, 720, 600],
            "16:9 Full Screen on a MacBook"
        );
        assert_eq!(sources(2560, 1440), [768, 720, 600]);
        assert_eq!(sources(1308, 982), [768, 600], "4:3 alone");
        assert_eq!(
            sources(1512, 982),
            [768, 600],
            "4:3 between side bars on a MacBook"
        );
        assert_eq!(sources(1024, 1000), [768], "narrower than 800x600's shape");
        assert_eq!(
            sources(1366, 768),
            [720, 600],
            "1280x720 scaled to a 1366x768 display"
        );
        assert_eq!(sources(1280, 720), [600]);
        assert_eq!(
            sources(800, 600),
            Vec::<u32>::new(),
            "the game's own pixels"
        );
    }

    /// A busy 1x picture: hard one-pixel edges in every color, like HUD text.
    fn busy_picture(width: u32) -> Vec<[u8; 3]> {
        busy_picture_of(width, NATIVE_HEIGHT)
    }

    fn busy_picture_of(width: u32, lines: u32) -> Vec<[u8; 3]> {
        (0..lines)
            .flat_map(|y| {
                (0..width).map(move |x| {
                    let v = |k: u32| ((x * 7 + y * 13 + k * 29 + (x ^ y) * 3) % 251) as u8;
                    if (x / 3 + y / 2) % 4 == 0 {
                        [255, 255, 255]
                    } else {
                        [v(0), v(1), v(2)]
                    }
                })
            })
            .collect()
    }

    // Larger sizes stretch a 768-line picture; Full Screen at 1280x720 and 800x600 scales a 720-
    // and a 600-line one. Fails if the recovery is off for any of them, reads rows it didn't ask
    // the capture for, or hands readers a picture whose bottom isn't the game's own bottom row.
    #[test]
    fn recovers_the_1x_rows_of_a_stretched_picture() {
        for (width, height, source) in [
            (1920, 1200, NATIVE_HEIGHT),
            (2560, 1440, NATIVE_HEIGHT),
            (1920, 1080, NATIVE_HEIGHT),
            (1512, 850, 720),
            (1920, 1080, 720),
            (1308, 982, 600),
        ] {
            let narrow = picture_width(width, height, source);
            let picture = busy_picture_of(narrow, source);
            let rows = 32;
            let needed = rows_needed(height, source, rows).unwrap();
            // The capture tool's 40-row strips (scaled with the stretch) hold enough rows.
            assert!(needed <= (40 * height).div_ceil(source), "{needed}");
            // Read back only the rows the recovery needs, as a capture backend does.
            let from_row = height - needed;
            let bgra = stretch(&picture, narrow, width, height, from_row);
            let stride = width as usize * 4;
            let strip = &bgra[from_row as usize * stride..];
            let frame = Frame::bottom(width, height, from_row, stride, strip)
                .unwrap()
                .with_source(source);
            let short = Frame::bottom(width, height, from_row + 1, stride, &strip[stride..]);
            assert_eq!(
                bottom_rows(&short.unwrap().with_source(source), rows),
                None,
                "one row short"
            );
            let recovered = bottom_rows(&frame, rows).unwrap();
            let recovered = recovered.frame();
            // The bottom of the game's own picture, so readers measure up from there.
            assert_eq!(
                (recovered.width(), recovered.height(), recovered.first_row()),
                (narrow, source, source - rows)
            );
            let mut worst = 0;
            for y in source - rows..source {
                for x in 0..narrow {
                    let truth = picture[(y * narrow + x) as usize];
                    let got = recovered.rgb(x, y);
                    for c in 0..3 {
                        worst = worst.max(truth[c].abs_diff(got[c]));
                    }
                }
            }
            assert!(worst <= 3, "{width}x{height}: off by up to {worst}");
        }
    }

    // Guards the right-edge window: it must give exactly the full recovery's pixels in its
    // columns (so a reader can't tell which one ran) and leave the rest black.
    #[test]
    fn a_right_edge_window_matches_the_full_recovery_in_its_columns() {
        for (width, height) in [(1920, 1200), (2560, 1440), (1920, 1080)] {
            let narrow = picture_width(width, height, NATIVE_HEIGHT);
            let picture = busy_picture(narrow);
            let (rows, columns) = (40, 370);
            let from_row = height - rows_needed(height, NATIVE_HEIGHT, rows).unwrap();
            let bgra = stretch(&picture, narrow, width, height, from_row);
            let stride = width as usize * 4;
            let frame = Frame::bottom(
                width,
                height,
                from_row,
                stride,
                &bgra[from_row as usize * stride..],
            )
            .unwrap();
            let full = bottom_rows(&frame, rows).unwrap();
            let window = bottom_right(&frame, rows, columns).unwrap();
            let (full, window) = (full.frame(), window.frame());
            assert_eq!(
                (window.width(), window.height(), window.first_row()),
                (full.width(), full.height(), full.first_row())
            );
            for y in NATIVE_HEIGHT - rows..NATIVE_HEIGHT {
                for x in 0..narrow {
                    let want = if x >= narrow - columns {
                        full.rgb(x, y)
                    } else {
                        [0, 0, 0]
                    };
                    assert_eq!(window.rgb(x, y), want, "{width}x{height} at ({x}, {y})");
                }
            }
            // A window as wide as the picture is the full recovery.
            assert_eq!(
                bottom_right(&frame, rows, narrow),
                bottom_rows(&frame, rows)
            );
        }
    }

    // Guards the top-left corner (the minimap): it must give exactly the full recovery's pixels,
    // so a map's name has one shape at every size. Fails if the band's guard is too thin or its
    // edges are solved from pixels outside it.
    #[test]
    fn a_top_left_corner_matches_the_full_recovery() {
        for (width, height) in [(1920, 1200), (2560, 1440), (1920, 1080)] {
            let narrow = picture_width(width, height, NATIVE_HEIGHT);
            let picture = busy_picture(narrow);
            let (rows, columns) = (96, 512);
            let bgra = stretch(&picture, narrow, width, height, 0);
            let frame = Frame::new(width, height, width as usize * 4, &bgra).unwrap();
            let full = bottom_rows(&frame, NATIVE_HEIGHT).unwrap();
            let corner = top_left(&frame, rows, columns).unwrap();
            let (full, corner) = (full.frame(), corner.frame());
            assert_eq!((corner.width(), corner.height()), (columns, rows));
            for y in 0..rows {
                for x in 0..columns {
                    assert_eq!(
                        corner.rgb(x, y),
                        full.rgb(x, y),
                        "{width}x{height} at ({x}, {y})"
                    );
                }
            }
            // A bottom strip has no top-left corner to recover.
            let strip = Frame::bottom(
                width,
                height,
                1,
                width as usize * 4,
                &bgra[width as usize * 4..],
            );
            assert_eq!(top_left(&strip.unwrap(), rows, columns), None);
        }
    }

    // Guards keys taken from a stretched frame's own pixels: the pixels picked for a region must
    // come from that region alone. Fails if a change anywhere outside it moves one of them, or if
    // the pick leaves out pixels that come from the region alone.
    #[test]
    fn the_stretched_pixels_within_a_region_come_from_it_alone() {
        for (width, height) in [(1920, 1200), (1920, 1080)] {
            let narrow = picture_width(width, height, NATIVE_HEIGHT);
            let picture = busy_picture(narrow);
            let (xs, ys) = (700..728, 640..645);
            let mut outside = picture.clone();
            for y in 0..NATIVE_HEIGHT {
                for x in 0..narrow {
                    if !xs.contains(&x) || !ys.contains(&y) {
                        let p = &mut outside[(y * narrow + x) as usize];
                        *p = [255 - p[0], 255 - p[1], 255 - p[2]];
                    }
                }
            }
            let a = stretch(&picture, narrow, width, height, 0);
            let b = stretch(&outside, narrow, width, height, 0);
            let at = |bgra: &[u8], x: u32, y: u32| {
                let i = ((y * width + x) * 4) as usize;
                [bgra[i], bgra[i + 1], bgra[i + 2]]
            };
            let cols = stretched_within(width, narrow, xs.start, xs.end);
            let rows = stretched_within(height, NATIVE_HEIGHT, ys.start, ys.end);
            // About the region's size stretched, less a pixel or two at each edge.
            assert!(cols.len() >= 34 && rows.len() >= 4, "{cols:?} {rows:?}");
            for y in rows.clone() {
                for x in cols.clone() {
                    assert_eq!(at(&a, x, y), at(&b, x, y), "{width}x{height} at ({x}, {y})");
                }
            }
            // The columns and rows just past the pick do mix in pixels from outside.
            for x in [cols.start - 1, cols.end] {
                let moved = rows.clone().any(|y| at(&a, x, y) != at(&b, x, y));
                assert!(moved, "{width}x{height} column {x}");
            }
            for y in [rows.start - 1, rows.end] {
                let moved = cols.clone().any(|x| at(&a, x, y) != at(&b, x, y));
                assert!(moved, "{width}x{height} row {y}");
            }
        }
    }

    // Guards reading the corner of a Retina frame: the doubling is undone from the corner's own
    // pixels, at every phase. Fails if a row or column of the corner comes out shifted.
    #[test]
    fn the_top_left_corner_of_a_doubled_frame_comes_back_exactly() {
        let (width, height) = (120, 40);
        let picture: Vec<[u8; 3]> = busy_picture(width)[..(width * height) as usize].to_vec();
        for phase in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            let bgra = doubled(&picture, width, phase);
            let frame = Frame::new(2 * width, 2 * height, (2 * width * 4) as usize, &bgra)
                .and_then(|f| f.with_scale(2))
                .unwrap();
            let (rows, columns) = (20, 50);
            let read = with_top_left_1x(&frame, rows, columns, |corner| {
                assert!(corner.width() >= columns && corner.height() >= rows);
                for y in 0..rows {
                    for x in 0..columns {
                        assert_eq!(
                            corner.rgb(x, y),
                            picture[(y * width + x) as usize],
                            "{phase:?} at ({x}, {y})"
                        );
                    }
                }
            });
            assert!(read.is_ok());
        }
        let bgra = vec![0u8; 100 * 40 * 4];
        let strip = Frame::bottom(100, 50, 10, 100 * 4, &bgra).unwrap();
        assert_eq!(with_top_left_1x(&strip, 5, 5, |_| ()), Err(No1x::Rows));
    }

    /// `picture` (RGB rows of `width`) as a Mac shows it at backing scale 2: every pixel a 2x2
    /// block, with the blocks starting `phase` pixels in, and black where the picture doesn't
    /// reach (the band Wine leaves when it places the game off the window's edge).
    fn doubled(picture: &[[u8; 3]], width: u32, (px, py): (u32, u32)) -> Vec<u8> {
        let height = picture.len() as u32 / width;
        let mut bgra = vec![0u8; (4 * width * height * 4) as usize];
        for y in 0..2 * height {
            for x in 0..2 * width {
                let i = ((y * 2 * width + x) * 4) as usize;
                let rgb = match (x.checked_sub(px), y.checked_sub(py)) {
                    (Some(sx), Some(sy)) => picture[((sy / 2) * width + sx / 2) as usize],
                    _ => [0, 0, 0],
                };
                bgra[i..i + 4].copy_from_slice(&[rgb[2], rgb[1], rgb[0], 255]);
            }
        }
        bgra
    }

    // Fails if the phase is misread by a row, a row or column is dropped at the strip's top, or
    // see-through corner pixels throw the phase off. The frame holds only the rows a backend reads.
    #[test]
    fn undoes_pixel_doubling_exactly_at_every_phase() {
        let (width, height) = (120, 40);
        let picture: Vec<[u8; 3]> = busy_picture(width)[..(width * height) as usize].to_vec();
        for phase in [(0, 0), (1, 0), (0, 1), (1, 1)] {
            let mut bgra = doubled(&picture, width, phase);
            let stride = (2 * width * 4) as usize;
            // The window's rounded bottom corners: see-through pixels of any color.
            for (x, y) in [
                (0, 2 * height - 1),
                (1, 2 * height - 1),
                (2 * width - 1, 2 * height - 2),
            ] {
                let i = y as usize * stride + x as usize * 4;
                bgra[i..i + 4].copy_from_slice(&[9, 99, 199, 40]);
            }
            // An opaque pixel beside them, one off where macOS blended the corner in.
            let i = (2 * height - 2) as usize * stride + 4;
            bgra[i] = bgra[i].wrapping_add(1);
            let rows = 12;
            let from = 2 * height - scaled_rows(rows, 2);
            let strip = &bgra[from as usize * stride..];
            let frame = Frame::bottom(2 * width, 2 * height, from, stride, strip)
                .and_then(|f| f.with_scale(2))
                .unwrap();
            let (recovered, offset) = unscale_with_offset(&frame).unwrap();
            assert_eq!(
                offset, phase,
                "where the blocks start, for readers that sample there"
            );
            let recovered = recovered.frame();
            assert_eq!((recovered.width(), recovered.height()), (width, height));
            assert!(recovered.first_row() <= height - rows, "{phase:?}");
            for y in recovered.first_row()..height {
                for x in 0..width {
                    // The see-through corners are the window's, not the game's.
                    if y == height - 1 && (x <= 1 || x == width - 1) {
                        continue;
                    }
                    let truth = picture[(y * width + x) as usize];
                    assert_eq!(recovered.rgb(x, y), truth, "{phase:?} at ({x}, {y})");
                }
            }
        }
    }

    #[test]
    fn refuses_a_frame_that_is_not_pixel_doubled() {
        // A smoothly scaled 2x frame (bilinear, the game's own stretch) has no flat blocks.
        let picture = busy_picture(60);
        let bgra = stretch(&picture, 60, 120, 1536, 1536 - 40);
        let stride = 120 * 4;
        let strip = &bgra[(1536 - 40) * stride..];
        let frame = Frame::bottom(120, 1536, 1536 - 40, stride, strip).unwrap();
        assert!(unscale(&frame.with_scale(2).unwrap()).is_none());
        // Nothing to undo at scale 1, and a strip without one whole block can't be placed.
        assert!(unscale(&frame).is_none());
        let one_row = Frame::bottom(120, 1536, 1535, stride, &strip[39 * stride..]).unwrap();
        assert!(unscale(&one_row.with_scale(2).unwrap()).is_none());
    }

    /// A doubled picture (blocks from the corner) as a browser shares it: no block one color, each
    /// block's pixels a level above and below the game pixel's, averaging to it.
    fn dithered(mut bgra: Vec<u8>, width: u32) -> Vec<u8> {
        let stride = (width * 4) as usize;
        for (i, value) in bgra.iter_mut().enumerate() {
            let (x, y) = ((i % stride) / 4, i / stride);
            if i % 4 < 3 && (1..=254).contains(value) {
                *value = if (x + y) % 2 == 0 {
                    *value + 1
                } else {
                    *value - 1
                };
            }
        }
        bgra
    }

    // A browser's share of a Retina window has no block of one color, so the blocks are averaged
    // instead of sampled. Fails if a game pixel comes back off, or a row is dropped or shifted at
    // the top of a strip that starts partway through a block.
    #[test]
    fn averages_blocks_a_browser_shared_back_into_game_pixels() {
        let (width, height) = (120, 40);
        let picture: Vec<[u8; 3]> = busy_picture(width)[..(width * height) as usize].to_vec();
        let bgra = dithered(doubled(&picture, width, (0, 0)), 2 * width);
        let stride = (2 * width * 4) as usize;
        let whole = Frame::new(2 * width, 2 * height, stride, &bgra)
            .and_then(|f| f.with_scale(2))
            .unwrap();
        assert!(unscale(&whole).is_none(), "no block is one color");
        for from in [0, 2 * height - 25] {
            let strip = Frame::bottom(
                2 * width,
                2 * height,
                from,
                stride,
                &bgra[from as usize * stride..],
            )
            .and_then(|f| f.with_scale(2))
            .unwrap();
            let averaged = average(&strip).unwrap();
            let averaged = averaged.frame();
            assert_eq!((averaged.width(), averaged.height()), (width, height));
            assert_eq!(averaged.first_row(), from.div_ceil(2));
            for y in averaged.first_row()..height {
                for x in 0..width {
                    let truth = picture[(y * width + x) as usize];
                    assert_eq!(averaged.rgb(x, y), truth, "from row {from}, at ({x}, {y})");
                }
            }
        }
        assert!(average(&Frame::new(2 * width, 2 * height, stride, &bgra).unwrap()).is_none());
    }

    #[test]
    fn leaves_frames_at_1x_alone() {
        let bgra = vec![0u8; 1366 * 768 * 4];
        let frame = Frame::new(1366, 768, 1366 * 4, &bgra).unwrap();
        assert_eq!(bottom_rows(&frame, 32), None);
        // 100x800 is a 96x768 picture stretched.
        let bgra = vec![0u8; 100 * 800 * 4];
        let frame = Frame::new(100, 800, 100 * 4, &bgra).unwrap();
        assert!(bottom_rows(&frame, 0).is_none());
        assert!(bottom_rows(&frame, 769).is_none());
        assert!(bottom_rows(&frame, 32).is_some());
        assert_eq!(rows_needed(768, NATIVE_HEIGHT, 32), None);
        assert_eq!(rows_needed(1080, NATIVE_HEIGHT, 0), None);
    }

    // A Retina picture's blocks are found by brightness wherever they start, and averaged from
    // there into the game's pixels, a block the frame's edge cuts from what it holds. Fails if the
    // blocks are taken from the corner, a cut block is left out, or blocks are told by color,
    // which video shares on a 2x2 grid of its own that a game drawn a pixel off doesn't fall on.
    #[test]
    fn blocks_a_pixel_off_are_found_by_brightness_and_averaged_from_there() {
        // A 6x4 game, each pixel its own brightness, doubled and moved a pixel right and down, its
        // color leaning one way or the other by video's grid at the same brightness.
        let (gw, gh) = (6u32, 4u32);
        let shade = |x: u32, y: u32| (40 + 20 * x + 25 * y) as u8;
        let (w, h) = (gw * 2, gh * 2);
        let mut bgra = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h {
            for x in 0..w {
                let v = match (x, y) {
                    (0, _) | (_, 0) => 0,
                    _ => shade((x - 1) / 2, (y - 1) / 2),
                };
                // Red up by 20 and green down by 10 leaves brightness within a level.
                let lean: i16 = if (x / 2 + y / 2) % 2 == 0 { 1 } else { -1 };
                let r = (i16::from(v) + 20 * lean).clamp(0, 255) as u8;
                let g = (i16::from(v) - 10 * lean).clamp(0, 255) as u8;
                bgra.extend_from_slice(&[v, g, r, 255]);
            }
        }
        let frame = Frame::new(w, h, w as usize * 4, &bgra)
            .unwrap()
            .with_scale(2)
            .unwrap();
        assert_eq!(block_offset_by_brightness(&frame), Some((1, 1)));
        let picture = average_from(&frame, (1, 1)).unwrap();
        let game = picture.frame();
        assert_eq!((game.width(), game.height()), (gw, gh));
        for y in 0..gh {
            for x in 0..gw {
                let light = crate::color_blur::brightness(game.rgb(x, y));
                assert!(light.abs_diff(shade(x, y)) <= 1, "({x}, {y}): {light}");
            }
        }
        // From the corner, each pixel would mix four of the game's.
        let corner = average(&frame).unwrap();
        let light = crate::color_blur::brightness(corner.frame().rgb(2, 1));
        assert!(light.abs_diff(shade(2, 1)) > 5);
    }
}
