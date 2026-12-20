//! Synthetic game windows: the engine's invented HUD (no game pixels) at the bottom of a window
//! with a title bar and borders, as a share shows it. For the tests here, the Node test, and the
//! test page's demo mode, which runs the whole pipeline without the game. Built only with the
//! `demo` feature, never into a build players get.

use mesovibe_engine::recognizers::exp_bar::exp_text;
use mesovibe_engine::recognizers::exp_bar::test_support::{GRIND, Hud, NEEDED_41, pct_of};
use wasm_bindgen::prelude::wasm_bindgen;

use crate::yuv;

/// A title bar's color; borders are black, as a window capture shows Windows 10's.
const TITLE: [u8; 4] = [232, 232, 232, 255];
const BORDER: [u8; 4] = [0, 0, 0, 255];

/// A picture of a window with a `width` x `height` game area under a title bar `title` pixels
/// tall, with `border` pixels at the sides and below. The HUD shows the `step`th EXP of a level
/// 41 grind (wrapping), or nothing for `hud` false, as at the login screen. Returns the picture's
/// size and its BGRA rows.
pub fn window(
    step: usize,
    hud: bool,
    (width, height): (u32, u32),
    title: u32,
    border: u32,
) -> (u32, u32, Vec<u8>) {
    let exp = GRIND[step % GRIND.len()];
    let field = exp_text(exp, pct_of(exp, NEEDED_41));
    let game = match hud {
        true => Hud::new().draw(width, height, &field, "41"),
        false => mesovibe_engine::recognizers::exp_bar::test_support::Canvas::new(width, height),
    };
    let (outer_width, outer_height) = (width + 2 * border, title + height + border);
    let mut bgra = BORDER.repeat((outer_width * outer_height) as usize);
    bgra[..(outer_width * title * 4) as usize]
        .copy_from_slice(&TITLE.repeat((outer_width * title) as usize));
    let row = (width * 4) as usize;
    for y in 0..height {
        let to = (((title + y) * outer_width + border) * 4) as usize;
        let from = (y * width * 4) as usize;
        bgra[to..to + row].copy_from_slice(&game.bgra[from..from + row]);
    }
    (outer_width, outer_height, bgra)
}

/// [`window`] with each pixel a `scale` x `scale` block, as a Retina display shows a window.
pub fn scaled_window(
    step: usize,
    hud: bool,
    size: (u32, u32),
    title: u32,
    border: u32,
    scale: u32,
) -> (u32, u32, Vec<u8>) {
    let (width, height, picture) = window(step, hud, size, title, border);
    let mut scaled = Vec::with_capacity(picture.len() * (scale * scale) as usize);
    for row in picture.chunks_exact(width as usize * 4) {
        let wide: Vec<u8> = row
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|pixel| pixel.repeat(scale as usize))
            .collect();
        for _ in 0..scale {
            scaled.extend_from_slice(&wide);
        }
    }
    (width * scale, height * scale, scaled)
}

/// [`scaled_window`]'s BGRA rows, for the Node test; [`demo_size`] gives the picture's size.
#[wasm_bindgen]
pub fn demo_window(
    step: u32,
    hud: bool,
    width: u32,
    height: u32,
    title: u32,
    border: u32,
    scale: u32,
) -> Vec<u8> {
    scaled_window(step as usize, hud, (width, height), title, border, scale).2
}

/// [`scaled_window`] as a browser shares it, as video: NV12 planes laid out as
/// [`yuv::Format::layout`] says, with BT.709 colors over video range, as Chrome hands over a
/// Mac's window. For the page's demo.
#[wasm_bindgen]
pub fn demo_planes(
    step: u32,
    hud: bool,
    width: u32,
    height: u32,
    title: u32,
    border: u32,
    scale: u32,
) -> Vec<u8> {
    let (width, height, bgra) =
        scaled_window(step as usize, hud, (width, height), title, border, scale);
    let matrix = yuv::Matrix::parse("bt709", false).expect("a matrix converted here");
    yuv::from_bgra(yuv::Format::Nv12, matrix, width, height, &bgra)
}

/// The size of a [`demo_window`]'s picture, as `[width, height]`.
#[wasm_bindgen]
pub fn demo_size(width: u32, height: u32, title: u32, border: u32, scale: u32) -> Vec<u32> {
    vec![
        (width + 2 * border) * scale,
        (title + height + border) * scale,
    ]
}
