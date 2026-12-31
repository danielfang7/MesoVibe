//! Finding the game area in a picture of the whole game window.
//!
//! A system capture asks the window manager where the game area is. A browser's window share
//! can't: it hands over the whole window, title bar and borders included, and nothing else. So
//! the area is found in the picture itself. The game area sits at the bottom of its window,
//! centered, with the same border at its sides and below it, at most [`MAX_BORDER`] pixels; the
//! title bar is whatever is above it. Each size the game draws ([`SIZES`]), as drawn or stretched
//! to fill a larger area, at a backing scale of 2 or 1, is a candidate, and one is taken only where
//! the HUD shows where that area puts it ([`exp_bar::hud_row`]): on that very row if any candidate
//! has it there, else a row off, as when Wine draws the game a point lower inside its window. A
//! window in Full Screen is all game area, with black bars the readers already cut
//! ([`letterbox`]). Bars are Full Screen's alone, so a picture with them is taken for that before
//! any other: a title bar's worth of black can make a stretched area pass by chance.
//!
//! At a backing scale of 2 the HUD is looked for with each 2x2 block averaged into one pixel
//! ([`unstretch::average_from`]), the way the browser then reads the area: a browser shares a
//! window as video, which runs a pixel's color into its neighbors', so no block is one color and
//! the app's exact Retina reading finds nothing. The blocks are found by brightness, which video
//! keeps for each pixel ([`unstretch::block_offset_by_brightness`]): they don't always start at the
//! area's corner, as Wine can draw the game a pixel off inside its window ([`Area::blocks`]).
//!
//! Nothing is found while the HUD isn't on screen: the login and character screens have none, so
//! a caller keeps looking. Looking costs up to a few hundred small HUD checks when nothing is
//! found, so a caller looks about once a second, not on every frame.

use crate::frame::Frame;
use crate::letterbox;
use crate::recognizers::exp_bar;
use crate::recognizers::meso_total::SIZES;
use crate::unstretch::{self, NATIVE_HEIGHT};

/// The widest border a window has at its sides and below the game area, in captured pixels: the
/// resize borders Windows 10 keeps around a window, which a window capture includes. Windows 11
/// draws one pixel, and a Mac none.
pub const MAX_BORDER: u32 = 8;

/// The backing scales a window may be captured at, the larger first: a Retina picture, every game
/// pixel doubled, would also pass for a picture the game stretched to twice its size.
const SCALES: [u32; 2] = [2, 1];

/// Where the game area is in a picture of the whole window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    /// The area's top-left corner in the picture, in captured pixels.
    pub left: u32,
    pub top: u32,
    /// The area's size in the game's own pixels.
    pub width: u32,
    pub height: u32,
    /// Captured pixels per game pixel, each way.
    pub scale: u32,
    /// Where the game's pixel blocks start inside the area, in captured pixels, each below the
    /// scale: (0, 0) but when Wine draws the game a pixel off inside its Mac window. Always (0, 0)
    /// at scale 1.
    pub blocks: (u32, u32),
}

impl Area {
    /// The area's pixels in `window`, the picture it was found in, declaring its scale.
    pub fn in_picture<'a>(&self, window: &Frame<'a>) -> Option<Frame<'a>> {
        window
            .within(
                self.left,
                self.top,
                self.width * self.scale,
                self.height * self.scale,
            )?
            .with_scale(self.scale)
    }
}

/// The game area in `window`, a picture of the whole game window at scale 1 (as captured), or
/// `None` while the HUD doesn't show in any area a game window could have.
pub fn locate(window: &Frame) -> Option<Area> {
    if barred(window)
        && let Some(area) = full_screen(window)
    {
        return Some(area);
    }
    let mut row_off = None;
    for scale in SCALES {
        for area in candidates(window.width(), window.height(), scale) {
            match area.in_picture(window).and_then(|f| hud_row(&f)) {
                Some((0, blocks)) => return Some(Area { blocks, ..area }),
                Some((_, blocks)) => row_off = row_off.or(Some(Area { blocks, ..area })),
                None => {}
            }
        }
    }
    row_off.or_else(|| full_screen(window))
}

/// Where the HUD shows in a game area's picture, as the browser reads the area: at a backing scale
/// above 1, with each block of the rows the HUD takes up averaged into one pixel, from where the
/// blocks start, which comes back with the row.
fn hud_row(area: &Frame) -> Option<(i32, (u32, u32))> {
    let scale = area.scale();
    if scale < 2 {
        return shown(area).map(|row| (row, (0, 0)));
    }
    let (width, height) = (area.width() / scale, area.height() / scale);
    let rows = std::iter::once(area.source())
        .chain(unstretch::sources(width, height))
        .map(|source| exp_bar::rows_needed(height, source))
        .max()?;
    let strip = area.bottom_rows(unstretch::scaled_rows(rows, scale));
    let blocks = unstretch::block_offset_by_brightness(&strip).unwrap_or((0, 0));
    unstretch::average_from(&strip, blocks)
        .and_then(|picture| shown(&picture.frame()))
        .map(|row| (row, blocks))
}

/// [`exp_bar::hud_row`], by the HUD's exact colors or else as a browser's blur leaves them: which
/// one the picture has isn't known until the area is, since a game drawn a pixel off a Retina
/// window shares its colors across game pixels, and one on the video's grid doesn't.
fn shown(picture: &Frame) -> Option<i32> {
    exp_bar::hud_row(picture).or_else(|| exp_bar::hud_row(&picture.with_blurred_color()))
}

/// The areas a `width` x `height` picture of a game window at `scale` could hold: each size the
/// game draws as drawn, then stretched to fill a larger area, with the same border at the sides
/// and below. A stretched area is an even number of rows tall, as the game's sizes are (1080, 1200,
/// 1440): a picture's shape leaves its height open by a row, and the HUD reads at either.
fn candidates(width: u32, height: u32, scale: u32) -> impl Iterator<Item = Area> {
    let as_drawn = SIZES.into_iter().filter_map(move |(w, h)| {
        let side = width.checked_sub(w * scale)?;
        (side.is_multiple_of(2) && side / 2 <= MAX_BORDER).then_some((side / 2, w, h))
    });
    let stretched = (0..=MAX_BORDER)
        .filter_map(move |side| {
            let across = width.checked_sub(2 * side)?;
            across
                .is_multiple_of(scale)
                .then_some((side, across / scale))
        })
        .flat_map(|(side, w)| {
            SIZES
                .into_iter()
                .filter(|&(_, lines)| lines == NATIVE_HEIGHT)
                .flat_map(move |(picture, _)| {
                    let shaped =
                        (u64::from(w) * u64::from(NATIVE_HEIGHT) / u64::from(picture)) as u32;
                    (shaped.saturating_sub(1)..=shaped + 1)
                        .filter(move |&h| {
                            h > NATIVE_HEIGHT
                                && h.is_multiple_of(2)
                                && unstretch::picture_width(w, h, NATIVE_HEIGHT) == picture
                        })
                        .map(move |h| (side, w, h))
                })
        });
    as_drawn.chain(stretched).filter_map(move |(side, w, h)| {
        Some(Area {
            left: side,
            top: height.checked_sub(side + h * scale)?,
            width: w,
            height: h,
            scale,
            blocks: (0, 0),
        })
    })
}

/// Whether the window's picture has the black bars Full Screen leaves around the game's: below it, or
/// at its sides.
fn barred(window: &Frame) -> bool {
    SCALES.into_iter().any(|scale| {
        window.with_scale(scale).is_some_and(|frame| {
            letterbox::bottom_bar(&frame).is_some_and(|bar| bar > 0)
                || letterbox::between_side_bars(&frame)
        })
    })
}

/// The whole window as the game area, when it's in Full Screen: the HUD shows at the bottom of the
/// picture between its black bars, or of the whole window when it has none.
fn full_screen(window: &Frame) -> Option<Area> {
    SCALES.into_iter().find_map(|scale| {
        let frame = window.with_scale(scale)?;
        let bar = letterbox::bottom_bar(&frame)?;
        let picture = letterbox::inside(&frame, bar)?;
        // The bars are whole game rows, so blocks found inside them start where the window's do.
        hud_row(&picture).map(|(_, blocks)| Area {
            left: 0,
            top: 0,
            width: window.width() / scale,
            height: window.height() / scale,
            scale,
            blocks,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::recognizers::exp_bar::test_support::{Canvas, Hud, stretched};
    use crate::recognizers::exp_bar::{exp_text, test_support::DARK};

    /// A title bar's color, and a border's: a window capture shows Windows 10's resize borders as
    /// black.
    const TITLE: [u8; 3] = [232, 232, 232];
    const BORDER: [u8; 3] = [0, 0, 0];

    /// The game area at `width` x `height` game pixels: the HUD as drawn, or, above 768 lines, the
    /// game's stretch of a 768-line picture of the width it fills.
    fn game(hud: &Hud, width: u32, height: u32) -> Canvas {
        let field = exp_text(1_234_567, 4_321);
        match height > NATIVE_HEIGHT {
            false => hud.draw(width, height, &field, "41"),
            true => {
                let picture = unstretch::picture_width(width, height, NATIVE_HEIGHT);
                stretched(&hud.draw(picture, 768, &field, "41"), width, height)
            }
        }
    }

    /// `canvas` with every pixel a `scale` x `scale` block, as a Retina display shows it.
    fn doubled(canvas: &Canvas, scale: u32) -> Canvas {
        let mut out = Canvas::new(canvas.width * scale, canvas.height * scale);
        for y in 0..out.height {
            for x in 0..out.width {
                out.set(x, y, canvas.get(x / scale, y / scale));
            }
        }
        out
    }

    /// A picture of a whole game window: a title bar `title` pixels tall, borders `side` pixels
    /// at the sides and `bottom` below, around `area` (in captured pixels).
    fn window(area: &Canvas, title: u32, side: u32, bottom: u32) -> Canvas {
        let (width, height) = (area.width + 2 * side, title + area.height + bottom);
        let mut out = Canvas::new(width, height);
        out.fill(0, 0, width, height, BORDER);
        out.fill(0, 0, width, title, TITLE);
        for y in 0..area.height {
            for x in 0..area.width {
                out.set(side + x, title + y, area.get(x, y));
            }
        }
        out
    }

    // Each way a game window can look when shared: Windows 11 (a title bar, a pixel of border or
    // none), Windows 10 (8 pixels of resize border), a Retina Mac (a doubled picture under a
    // 56-pixel title bar), and the larger sizes the game stretches a 768-line picture to fill.
    // Fails if an area is found a pixel off, at the wrong size or scale, or not at all.
    #[test]
    fn finds_the_game_area_under_the_title_bar_and_inside_the_borders() {
        let hud = Hud::new();
        let cases = [
            ((1366, 768), 1, 31, 0, 0),
            ((1366, 768), 1, 31, 8, 8),
            ((1280, 720), 1, 31, 1, 1),
            ((1024, 768), 1, 30, 8, 8),
            ((1366, 768), 2, 56, 0, 0),
            ((1024, 768), 2, 56, 0, 0),
            ((1280, 720), 2, 56, 0, 0),
            ((1920, 1080), 1, 31, 1, 1),
            ((1920, 1200), 1, 31, 0, 0),
            ((1920, 1080), 1, 31, 8, 8),
            ((1920, 1080), 2, 56, 0, 0),
            ((1920, 1200), 2, 56, 0, 0),
        ];
        for ((width, height), scale, title, side, bottom) in cases {
            let area = doubled(&game(&hud, width, height), scale);
            let picture = window(&area, title, side, bottom);
            assert_eq!(
                locate(&picture.frame()),
                Some(Area {
                    left: side,
                    top: title,
                    width,
                    height,
                    scale,
                    blocks: (0, 0)
                }),
                "{width}x{height} at {scale}x, title {title}, borders {side}/{bottom}"
            );
        }
    }

    // Wine can draw the game a point lower than its Mac window puts it, leaving a row of black at
    // the top and cutting a row at the bottom. The game area is still the window's, under its
    // title bar. Fails if only an area with the HUD on its exact row is taken.
    #[test]
    fn finds_a_retina_game_that_wine_drew_a_point_lower() {
        let hud = Hud::new();
        let drawn = game(&hud, 1366, 768);
        let mut lower = Canvas::new(1366, 768);
        lower.fill(0, 0, 1366, 768, BORDER);
        for y in 1..768 {
            for x in 0..1366 {
                lower.set(x, y, drawn.get(x, y - 1));
            }
        }
        let picture = window(&doubled(&lower, 2), 56, 0, 0);
        assert_eq!(
            locate(&picture.frame()),
            Some(Area {
                left: 0,
                top: 56,
                width: 1366,
                height: 768,
                scale: 2,
                blocks: (0, 0)
            })
        );
    }

    // Wine can also draw the game a captured pixel off inside its Retina window, so the game's
    // 2x2 blocks start a pixel past the area's corner. The area is the window's still, with the
    // blocks' start found by brightness. Fails if blocks are averaged from the area's corner, which
    // mixes neighboring game pixels and hides the HUD.
    #[test]
    fn finds_a_retina_game_that_wine_drew_a_pixel_off() {
        let hud = Hud::new();
        let doubled_game = doubled(&game(&hud, 1366, 768), 2);
        let (w, h) = (doubled_game.width, doubled_game.height);
        let mut off = Canvas::new(w, h);
        for y in 1..h {
            for x in 1..w {
                off.set(x, y, doubled_game.get(x - 1, y - 1));
            }
        }
        let picture = window(&off, 56, 0, 0);
        assert_eq!(
            locate(&picture.frame()),
            Some(Area {
                left: 0,
                top: 56,
                width: 1366,
                height: 768,
                scale: 2,
                blocks: (1, 1)
            })
        );
    }

    // A browser shares a Retina window as video, so no 2x2 block is one color. The area is still
    // found at scale 2, as the browser then reads it, not taken for a picture stretched to twice
    // its size at scale 1. Fails if a Retina candidate needs blocks of one color.
    #[test]
    fn finds_a_retina_game_shared_without_blocks_of_one_color() {
        let hud = Hud::new();
        let mut area = doubled(&game(&hud, 1366, 768), 2);
        let width = area.width;
        for (i, value) in area.bgra.iter_mut().enumerate() {
            let (x, y) = ((i / 4) as u32 % width, (i / 4) as u32 / width);
            if i % 4 < 3 && (1..=254).contains(value) {
                *value = if (x + y) % 2 == 0 {
                    *value + 1
                } else {
                    *value - 1
                };
            }
        }
        let picture = window(&area, 56, 0, 0);
        assert_eq!(
            locate(&picture.frame()),
            Some(Area {
                left: 0,
                top: 56,
                width: 1366,
                height: 768,
                scale: 2,
                blocks: (0, 0)
            })
        );
    }

    // A Mac window in Full Screen has no title bar and black bars above and below a picture the
    // game scaled to the display's width. Fails if the bars hide the game, or the window is taken
    // for an ordinary one.
    #[test]
    fn takes_a_full_screen_window_whole() {
        let hud = Hud::new();
        let mut picture = hud.draw(1366, 768, &exp_text(1_234_567, 4_321), "41");
        picture.fill((1366 - 800) / 2, 767, 800, 1, [200, 200, 200]);
        let rgb: Vec<[u8; 3]> = picture
            .bgra
            .as_chunks::<4>()
            .0
            .iter()
            .map(|p| [p[2], p[1], p[0]])
            .collect();
        let scaled = unstretch::stretch(&rgb, 1366, 1512, 850, 0);
        let mut bgra: Vec<u8> = [0, 0, 0, 255].repeat(1512 * 982);
        bgra[66 * 1512 * 4..(66 + 850) * 1512 * 4].copy_from_slice(&scaled);
        let screen = Canvas {
            width: 1512,
            height: 982,
            bgra,
        };
        assert_eq!(
            locate(&doubled(&screen, 2).frame()),
            Some(Area {
                left: 0,
                top: 0,
                width: 1512,
                height: 982,
                scale: 2,
                blocks: (0, 0)
            })
        );
    }

    // The game's 4:3 sizes in Full Screen on a wider Mac display fill its height, between black bars
    // at the sides. The window is the game area whole. Fails if a smaller area stretched to fit
    // inside the bars is taken instead: its HUD passes for one, but nothing in it can be read.
    #[test]
    fn takes_a_full_screen_window_with_bars_at_its_sides_whole() {
        let hud = Hud::new();
        let mut picture = hud.draw(1024, 768, &exp_text(1_234_567, 4_321), "41");
        // The HUD's light bottom line, across the game's whole width.
        picture.fill(0, 767, 1024, 1, [200, 200, 200]);
        let rgb: Vec<[u8; 3]> = picture
            .bgra
            .as_chunks::<4>()
            .0
            .iter()
            .map(|p| [p[2], p[1], p[0]])
            .collect();
        let scaled = Canvas {
            width: 1312,
            height: 982,
            bgra: unstretch::stretch(&rgb, 1024, 1312, 982, 0),
        };
        let mut screen = Canvas::new(1512, 982);
        screen.fill(0, 0, 1512, 982, BORDER);
        for y in 0..982 {
            for x in 0..1312 {
                screen.set(100 + x, y, scaled.get(x, y));
            }
        }
        assert_eq!(
            locate(&doubled(&screen, 2).frame()),
            Some(Area {
                left: 0,
                top: 0,
                width: 1512,
                height: 982,
                scale: 2,
                blocks: (0, 0)
            })
        );
    }

    // Nothing is found without the HUD: the login screen in the game's own window, another
    // program's window, and a whole screen with the game window somewhere on it. Fails if any of
    // them is taken for the game, which would read noise as EXP.
    #[test]
    fn finds_nothing_without_the_hud_at_the_bottom() {
        let hud = Hud::new();
        let mut login = Canvas::new(1366, 768);
        login.fill(400, 300, 566, 200, [90, 120, 200]);
        let mut other = Canvas::new(1200, 800);
        other.fill(0, 0, 1200, 800, [250, 250, 250]);
        other.fill(100, 700, 800, 40, DARK);
        let game_window = window(&game(&hud, 1366, 768), 31, 1, 1);
        let mut screen = Canvas::new(2560, 1440);
        screen.fill(0, 0, 2560, 1440, [20, 90, 140]);
        for y in 0..game_window.height {
            for x in 0..game_window.width {
                screen.set(300 + x, 200 + y, game_window.get(x, y));
            }
        }
        for (name, picture) in [
            ("login screen", window(&login, 31, 1, 1)),
            ("another window", other),
            ("whole screen", screen),
        ] {
            assert_eq!(locate(&picture.frame()), None, "{name}");
        }
    }

    // A share begun at the login screen finds the game once the HUD appears, at the same size.
    // Fails if a picture without the HUD leaves anything behind that stops the later find.
    #[test]
    fn finds_the_game_once_the_hud_appears() {
        let hud = Hud::new();
        let login = window(&Canvas::new(1366, 768), 31, 8, 8);
        assert_eq!(locate(&login.frame()), None);
        let playing = window(&game(&hud, 1366, 768), 31, 8, 8);
        assert_eq!(
            locate(&playing.frame()).map(|a| (a.left, a.top, a.width, a.height)),
            Some((8, 31, 1366, 768))
        );
    }
}
