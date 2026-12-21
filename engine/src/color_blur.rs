//! Reading frames whose color is blurred: a browser's screen share.
//!
//! A browser hands a shared window over as video. Video keeps every pixel's brightness but stores
//! color once per 2x2 block of pixels, so a pixel of thin text or at an edge takes on part of its
//! neighbours' color: white digits on an orange tile turn cream, a black outline beside a blue fill
//! turns navy. The readers' exact color tests miss those pixels, so for a frame that declares its
//! color blurred ([`Frame::with_blurred_color`](crate::frame::Frame::with_blurred_color)) they
//! tell ink from background by [`brightness`] instead, which the blur leaves alone. Frames from
//! the app's own capture never declare it, so the app reads exactly as before.

use crate::frame::Frame;
use crate::unstretch::Picture;

/// A pixel's brightness, 0 to 255: the weighted sum video keeps for each pixel (ITU-R BT.601's
/// weights; a share that uses BT.709's comes within a few steps of it).
pub fn brightness([r, g, b]: [u8; 3]) -> u8 {
    ((77 * u32::from(r) + 150 * u32::from(g) + 29 * u32::from(b) + 128) >> 8) as u8
}

/// A pixel's brightness as it was before the browser's conversion clipped it. White beside a
/// yellow icon pixel comes back (255, 255, 199): its red and green would be over 255 and are cut,
/// so [`brightness`] says 249, as dark as the slot background beside it. Chrome on Windows gives
/// the four pixels of each 2x2 block one color, so that color is read from a block-mate that wasn't
/// clipped, and the brightness from this pixel's channels that weren't.
///
/// Which of the four blocks around it the pixel is in isn't known, so each is tried: its unclipped
/// mates must agree on a color, and with that color this pixel's clipped channels must really fall
/// past 0 or 255 (a gray block beside a dark green pixel agrees with itself, but would make the
/// green's clipped red and blue positive). The block with the most such mates wins.
///
/// `around(dx, dy)` gives the pixel that far away, `None` past what the frame holds. Where no block
/// fits (as on a Mac, whose blur isn't blocks), or nothing was clipped, it's [`brightness`].
pub fn unclipped_brightness(p: [u8; 3], around: impl Fn(i64, i64) -> Option<[u8; 3]>) -> u8 {
    const SLACK: f64 = 6.0;
    let clipped = |p: [u8; 3]| p.iter().any(|&c| c == 0 || c == 255);
    if !clipped(p) {
        return brightness(p);
    }
    let channels = p.map(f64::from);
    let mut best: Option<(usize, f64)> = None;
    // The four blocks this pixel may be in, by where the block's top-left pixel is.
    for (ox, oy) in [(0, 0), (-1, 0), (0, -1), (-1, -1)] {
        let mates: Vec<[f64; 2]> = [(0, 0), (1, 0), (0, 1), (1, 1)]
            .into_iter()
            .map(|(dx, dy)| (ox + dx, oy + dy))
            .filter(|&d| d != (0, 0))
            .filter_map(|(dx, dy)| around(dx, dy))
            .filter(|&m| !clipped(m))
            .map(|m| {
                let [_, cb, cr] = ycc(m);
                [cb, cr]
            })
            .collect();
        let Some(first) = mates.first() else { continue };
        if !mates
            .iter()
            .all(|m| (m[0] - first[0]).abs() <= 2.0 && (m[1] - first[1]).abs() <= 2.0)
        {
            continue;
        }
        let n = mates.len() as f64;
        let (cb, cr) = (
            mates.iter().map(|m| m[0]).sum::<f64>() / n - 128.0,
            mates.iter().map(|m| m[1]).sum::<f64>() / n - 128.0,
        );
        // How far each channel sits above the brightness with this color: R, G and B are the
        // brightness plus these.
        let offsets = [
            1.596_026_8 * cr,
            -0.391_762_3 * cb - 0.812_967_6 * cr,
            2.017_232_1 * cb,
        ];
        let estimates: Vec<f64> = (0..3)
            .filter(|&c| (1.0..=254.0).contains(&channels[c]))
            .map(|c| channels[c] - offsets[c])
            .collect();
        if estimates.is_empty() {
            continue;
        }
        let light = estimates.iter().sum::<f64>() / estimates.len() as f64;
        // Chrome's own arithmetic rounds a few steps from this model's; a wrong block misses by
        // tens.
        let fits = (0..3).all(|c| match channels[c] {
            0.0 => light + offsets[c] <= SLACK,
            255.0 => light + offsets[c] >= 255.0 - SLACK,
            _ => (light + offsets[c] - channels[c]).abs() <= SLACK,
        });
        if fits && best.is_none_or(|(most, _)| mates.len() > most) {
            best = Some((mates.len(), light));
        }
    }
    match best {
        Some((_, light)) => light.round().clamp(0.0, 255.0) as u8,
        None => brightness(p),
    }
}

/// The brightness at (`x`, `y`) of `frame`: [`unclipped_brightness`] if its color is blurred,
/// else [`brightness`]. Panics outside the rows the frame holds, as [`Frame::rgb`] does.
pub fn brightness_at(frame: &Frame, x: u32, y: u32) -> u8 {
    let p = frame.rgb(x, y);
    if !frame.blurred_color() {
        return brightness(p);
    }
    unclipped_brightness(p, |dx, dy| {
        let (nx, ny) = (i64::from(x) + dx, i64::from(y) + dy);
        let held = (0..i64::from(frame.width())).contains(&nx)
            && (i64::from(frame.first_row())..i64::from(frame.height())).contains(&ny);
        held.then(|| frame.rgb(nx as u32, ny as u32))
    })
}

/// The rows `frame` holds as gray, each pixel its [`brightness_at`]: for a reader that tells ink
/// by brightness alone and must first undo a stretch, which mixes neighbouring pixels and with them
/// the 2x2 blocks that undoing the clipping needs. `None` for a frame at a backing scale.
pub fn gray(frame: &Frame) -> Option<Picture> {
    let mut bgra = Vec::with_capacity(
        (frame.height() - frame.first_row()) as usize * frame.width() as usize * 4,
    );
    for y in frame.first_row()..frame.height() {
        for x in 0..frame.width() {
            let light = brightness_at(frame, x, y);
            bgra.extend_from_slice(&[light, light, light, 255]);
        }
    }
    Picture::like(frame, bgra)
}

/// [`gray`], worked out only for the first `rows` rows and `columns` columns, the rest left black:
/// for a reader that reads only the frame's top-left corner but needs the frame's whole size (to
/// undo a stretch). `None` for a frame at a backing scale or holding only its bottom rows.
pub fn gray_top_left(frame: &Frame, rows: u32, columns: u32) -> Option<Picture> {
    if frame.first_row() != 0 {
        return None;
    }
    let (width, height) = (frame.width(), frame.height());
    let mut bgra = vec![0u8; (width * height * 4) as usize];
    for y in 0..rows.min(height) {
        for x in 0..columns.min(width) {
            let light = brightness_at(frame, x, y);
            let i = ((y * width + x) * 4) as usize;
            bgra[i..i + 4].copy_from_slice(&[light, light, light, 255]);
        }
    }
    Picture::like(frame, bgra)
}

/// Limited-range BT.601 luma and color differences of an RGB pixel, as Chrome on Windows stores it.
fn ycc(p: [u8; 3]) -> [f64; 3] {
    let [r, g, b] = p.map(f64::from);
    [
        16.0 + (65.481 * r + 128.553 * g + 24.966 * b) / 255.0,
        128.0 + (-37.797 * r - 74.203 * g + 112.0 * b) / 255.0,
        128.0 + (112.0 * r - 93.786 * g - 18.214 * b) / 255.0,
    ]
}

/// What Chrome on Windows does to a shared window, for tests: each pixel's brightness kept, each
/// 2x2 block's color averaged and shared by its four pixels (I420, BT.601, limited range, as
/// measured against captures of the same screen). Blocks start at columns and rows of the parity
/// `phase` gives (0 or 1 each way): a game area inside a shared window starts wherever the window's
/// border puts it, an odd column and row on Windows. Blocks cut by the edges keep the pixels they
/// have.
#[cfg(any(test, feature = "test-support"))]
pub fn blur_like_chrome(
    bgra: &mut [u8],
    width: u32,
    height: u32,
    stride: usize,
    phase: (u32, u32),
) {
    let at = |x: u32, y: u32| y as usize * stride + x as usize * 4;
    let ycc = |bgra: &[u8], i: usize| {
        let (r, g, b) = (
            f64::from(bgra[i + 2]),
            f64::from(bgra[i + 1]),
            f64::from(bgra[i]),
        );
        [
            16.0 + (65.481 * r + 128.553 * g + 24.966 * b) / 255.0,
            128.0 + (-37.797 * r - 74.203 * g + 112.0 * b) / 255.0,
            128.0 + (112.0 * r - 93.786 * g - 18.214 * b) / 255.0,
        ]
    };
    let starts = |phase: u32, size: u32| (i64::from(phase % 2) - 2..i64::from(size)).step_by(2);
    for by in starts(phase.1, height) {
        for bx in starts(phase.0, width) {
            let pixels: Vec<usize> = [(0, 0), (1, 0), (0, 1), (1, 1)]
                .into_iter()
                .map(|(dx, dy)| (bx + dx, by + dy))
                .filter(|&(x, y)| {
                    (0..i64::from(width)).contains(&x) && (0..i64::from(height)).contains(&y)
                })
                .map(|(x, y)| at(x as u32, y as u32))
                .collect();
            if pixels.is_empty() {
                continue;
            }
            let colors: Vec<[f64; 3]> = pixels.iter().map(|&i| ycc(bgra, i)).collect();
            let n = colors.len() as f64;
            let cb = (colors.iter().map(|c| c[1]).sum::<f64>() / n).round() - 128.0;
            let cr = (colors.iter().map(|c| c[2]).sum::<f64>() / n).round() - 128.0;
            for (&i, c) in pixels.iter().zip(&colors) {
                let y = 1.164_383_6 * (c[0].round() - 16.0);
                let channel = |v: f64| v.round().clamp(0.0, 255.0) as u8;
                bgra[i] = channel(y + 2.017_232_1 * cb);
                bgra[i + 1] = channel(y - 0.391_762_3 * cb - 0.812_967_6 * cr);
                bgra[i + 2] = channel(y + 1.596_026_8 * cr);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// White beside black keeps both; white beside orange turns cream but stays bright. Fails if
    /// the simulation stops sharing color in blocks or stops keeping brightness.
    #[test]
    fn a_block_shares_its_color_and_each_pixel_keeps_its_brightness() {
        // One 2x2 block: white, orange, orange, white.
        let white = [255, 255, 255, 255];
        let orange = [17, 136, 255, 255];
        let mut bgra = [white, orange, orange, white].concat();
        blur_like_chrome(&mut bgra, 2, 2, 8, (0, 0));
        let px = |i: usize| [bgra[i * 4 + 2], bgra[i * 4 + 1], bgra[i * 4]];
        // The white pixels lost blue, as Chrome's do (255, 245, 193 measured beside a tile).
        assert!(px(0)[2] < 200, "white kept its color: {:?}", px(0));
        // Brightness stays: white far above the tile.
        assert!(brightness(px(0)) >= 230, "{:?}", px(0));
        assert!(brightness(px(1)) <= 170, "{:?}", px(1));
        // A block of one color comes back as it was, within rounding.
        let mut flat = [orange; 4].concat();
        blur_like_chrome(&mut flat, 2, 2, 8, (0, 0));
        for (a, b) in flat.iter().zip(orange.iter().cycle()) {
            assert!(a.abs_diff(*b) <= 2, "{flat:?}");
        }
    }

    /// White that the conversion clipped beside a yellow pixel comes back at full brightness, above
    /// the near-white slot background, which isn't clipped. Fails if the clipping is left in, as
    /// then white reads as dark as the background.
    #[test]
    fn white_clipped_beside_yellow_comes_back_at_full_brightness() {
        let white = [255, 255, 255, 255];
        let yellow = [6, 253, 255, 255];
        let background = [250, 249, 248, 255];
        // Two blocks side by side: white and yellow over white and yellow; then the background.
        let row = [white, yellow, background, background].concat();
        let mut bgra = [row.clone(), row].concat();
        blur_like_chrome(&mut bgra, 4, 2, 16, (0, 0));
        let px = |x: usize, y: usize| {
            let i = (y * 4 + x) * 4;
            [bgra[i + 2], bgra[i + 1], bgra[i]]
        };
        let around = |x: usize, y: usize| {
            move |dx: i64, dy: i64| {
                let (nx, ny) = (x as i64 + dx, y as i64 + dy);
                ((0..4).contains(&nx) && (0..2).contains(&ny)).then(|| px(nx as usize, ny as usize))
            }
        };
        assert!(brightness(px(0, 0)) < 252, "clipped: {:?}", px(0, 0));
        assert_eq!(
            unclipped_brightness(px(0, 0), around(0, 0)),
            255,
            "{:?}",
            px(0, 0)
        );
        assert!(unclipped_brightness(px(2, 0), around(2, 0)).abs_diff(249) <= 1);
    }
}
