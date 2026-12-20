//! A shared window's picture, as the browser holds it, converted to BGRA here.
//!
//! A browser shares a window as 4:2:0 video: each pixel's brightness, and one color for each 2x2
//! block of pixels, blocks starting at even coordinates. Asked for BGRA, a browser may blend each
//! pixel's color with the neighboring blocks' (Chrome does on a Mac), so the page copies the video's
//! planes as they are and the engine converts them, giving every pixel its own block's color. On a
//! Retina Mac each game pixel is one such block, so the game's colors come back as it drew them,
//! within the level or two video's 8 bits round away.

/// How a picture's planes are stored, as `VideoFrame.format` names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    /// Brightness, then both colors interleaved in one plane at half size each way.
    Nv12,
    /// Brightness, then each color in its own plane at half size each way.
    I420,
}

/// Where a plane starts in a buffer, and the bytes between its rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Plane {
    pub offset: usize,
    pub stride: usize,
}

impl Format {
    /// The format `VideoFrame.format` names, if it's one converted here.
    pub fn parse(name: &str) -> Option<Format> {
        match name {
            "NV12" => Some(Format::Nv12),
            "I420" => Some(Format::I420),
            _ => None,
        }
    }

    /// Where each plane of a `width` x `height` picture goes in one buffer, packed with no gaps,
    /// and the buffer's length. Color planes cover half the columns and rows, rounded up.
    pub fn layout(self, width: u32, height: u32) -> (Vec<Plane>, usize) {
        let (w, h) = (width as usize, height as usize);
        let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
        let luma = Plane {
            offset: 0,
            stride: w,
        };
        match self {
            Format::Nv12 => (
                vec![
                    luma,
                    Plane {
                        offset: w * h,
                        stride: cw * 2,
                    },
                ],
                w * h + cw * 2 * ch,
            ),
            Format::I420 => (
                vec![
                    luma,
                    Plane {
                        offset: w * h,
                        stride: cw,
                    },
                    Plane {
                        offset: w * h + cw * ch,
                        stride: cw,
                    },
                ],
                w * h + 2 * cw * ch,
            ),
        }
    }
}

/// How brightness and color were made from red, green and blue: the matrix's weights for red and
/// blue, and whether values span the full 0-255 or video's 16-235 (16-240 for color).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Matrix {
    kr: f64,
    kb: f64,
    full_range: bool,
}

impl Matrix {
    /// The matrix `VideoColorSpace.matrix` names, if it's one converted here.
    pub fn parse(matrix: &str, full_range: bool) -> Option<Matrix> {
        let (kr, kb) = match matrix {
            "bt709" => (0.2126, 0.0722),
            // The standard-definition matrix, under both its names.
            "bt470bg" | "smpte170m" => (0.299, 0.114),
            _ => return None,
        };
        Some(Matrix { kr, kb, full_range })
    }

    /// The matrix of a frame's color space (`VideoColorSpace`), when converting by it alone gives
    /// the colors the game drew: standard video of sRGB-like colors, BT.709 or BT.601 primaries
    /// and transfer. Wide-gamut or HDR video (Display P3, BT.2020, PQ, HLG) needs color management
    /// this doesn't do, so it's left to the browser's own conversion.
    pub fn of_color_space(
        primaries: &str,
        transfer: &str,
        matrix: &str,
        full_range: bool,
    ) -> Option<Matrix> {
        let primaries = matches!(primaries, "bt709" | "bt470bg" | "smpte170m");
        let transfer = matches!(transfer, "bt709" | "smpte170m" | "iec61966-2-1");
        (primaries && transfer).then_some(())?;
        Matrix::parse(matrix, full_range)
    }

    /// Brightness's scale and zero, and color's scale, from 8-bit values to 0-255 RGB units.
    fn ranges(self) -> (f64, f64, f64) {
        match self.full_range {
            true => (1.0, 0.0, 1.0),
            false => (255.0 / 219.0, 16.0, 255.0 / 224.0),
        }
    }
}

/// Each stored value's share of red, green and blue, in 65536ths, so converting a pixel takes a few
/// table reads and adds.
struct Tables {
    y: [i32; 256],
    r_cr: [i32; 256],
    g_cb: [i32; 256],
    g_cr: [i32; 256],
    b_cb: [i32; 256],
}

impl Tables {
    fn new(m: Matrix) -> Tables {
        let (y_scale, y_zero, c_scale) = m.ranges();
        let kg = 1.0 - m.kr - m.kb;
        let fixed = |v: f64| (v * 65536.0).round() as i32;
        let chroma = |weight: f64| -> [i32; 256] {
            std::array::from_fn(|v| fixed((v as f64 - 128.0) * c_scale * weight))
        };
        Tables {
            // Half a step added here, once, so the shift after the sums rounds to the nearest.
            y: std::array::from_fn(|v| fixed((v as f64 - y_zero) * y_scale + 0.5)),
            r_cr: chroma(2.0 * (1.0 - m.kr)),
            g_cb: chroma(2.0 * m.kb * (1.0 - m.kb) / kg),
            g_cr: chroma(2.0 * m.kr * (1.0 - m.kr) / kg),
            b_cb: chroma(2.0 * (1.0 - m.kb)),
        }
    }

    fn bgra(&self, y: u8, cb: u8, cr: u8) -> [u8; 4] {
        let y = self.y[usize::from(y)];
        let (cb, cr) = (usize::from(cb), usize::from(cr));
        let to_8bit = |v: i32| (v >> 16).clamp(0, 255) as u8;
        [
            to_8bit(y + self.b_cb[cb]),
            to_8bit(y - self.g_cb[cb] - self.g_cr[cr]),
            to_8bit(y + self.r_cr[cr]),
            255,
        ]
    }
}

/// Converts a `width` x `height` picture's planes, laid out as [`Format::layout`] says, to BGRA rows
/// of `width * 4` bytes in `out`: each pixel its own brightness and its block's color. False, with
/// nothing written, when `planes` or `out` is too short.
pub fn to_bgra(
    format: Format,
    matrix: Matrix,
    width: u32,
    height: u32,
    planes: &[u8],
    out: &mut [u8],
) -> bool {
    let (layout, len) = format.layout(width, height);
    let (w, h) = (width as usize, height as usize);
    if planes.len() < len || out.len() < w * h * 4 || w == 0 {
        return false;
    }
    let tables = Tables::new(matrix);
    let plane_row = |plane: Plane, row: usize| &planes[plane.offset + row * plane.stride..];
    for (y, pixels) in out.chunks_exact_mut(w * 4).take(h).enumerate() {
        let luma = &plane_row(layout[0], y)[..w];
        let pixels = pixels
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(luma)
            .enumerate();
        match format {
            Format::Nv12 => {
                let colors = plane_row(layout[1], y / 2);
                for (x, (pixel, &l)) in pixels {
                    let i = x / 2 * 2;
                    *pixel = tables.bgra(l, colors[i], colors[i + 1]);
                }
            }
            Format::I420 => {
                let (blue, red) = (plane_row(layout[1], y / 2), plane_row(layout[2], y / 2));
                for (x, (pixel, &l)) in pixels {
                    *pixel = tables.bgra(l, blue[x / 2], red[x / 2]);
                }
            }
        }
    }
    true
}

/// The planes a browser hands over for a BGRA picture, laid out as [`Format::layout`] says: each
/// pixel's brightness, and each 2x2 block's color averaged, all rounded to 8 bits. For the tests
/// and the demo, which play a share without the game.
#[cfg(any(test, feature = "demo"))]
pub fn from_bgra(format: Format, matrix: Matrix, width: u32, height: u32, bgra: &[u8]) -> Vec<u8> {
    let (layout, len) = format.layout(width, height);
    let (w, h) = (width as usize, height as usize);
    let (y_scale, y_zero, c_scale) = matrix.ranges();
    let kg = 1.0 - matrix.kr - matrix.kb;
    let to_8bit = |v: f64| v.round().clamp(0.0, 255.0) as u8;
    // Brightness, and the two colors, in 0-255 RGB units around 0.
    let ycc = |x: usize, y: usize| {
        let p = &bgra[(y * w + x) * 4..];
        let (b, g, r) = (f64::from(p[0]), f64::from(p[1]), f64::from(p[2]));
        let luma = matrix.kr * r + kg * g + matrix.kb * b;
        [
            luma,
            (b - luma) / (2.0 * (1.0 - matrix.kb)),
            (r - luma) / (2.0 * (1.0 - matrix.kr)),
        ]
    };
    let mut planes = vec![0u8; len];
    for cy in 0..h.div_ceil(2) {
        for cx in 0..w.div_ceil(2) {
            let (mut blue, mut red, mut count) = (0.0, 0.0, 0.0);
            for (x, y) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                let (x, y) = (2 * cx + x, 2 * cy + y);
                if x < w && y < h {
                    let [luma, b, r] = ycc(x, y);
                    planes[y * w + x] = to_8bit(luma / y_scale + y_zero);
                    (blue, red, count) = (blue + b, red + r, count + 1.0);
                }
            }
            let (cb, cr) = (
                to_8bit(blue / count / c_scale + 128.0),
                to_8bit(red / count / c_scale + 128.0),
            );
            match format {
                Format::Nv12 => {
                    let at = layout[1].offset + cy * layout[1].stride + cx * 2;
                    planes[at] = cb;
                    planes[at + 1] = cr;
                }
                Format::I420 => {
                    planes[layout[1].offset + cy * layout[1].stride + cx] = cb;
                    planes[layout[2].offset + cy * layout[2].stride + cx] = cr;
                }
            }
        }
    }
    planes
}

#[cfg(test)]
mod tests {
    use super::*;

    const MATRICES: [(&str, bool); 4] = [
        ("bt709", false),
        ("smpte170m", false),
        ("bt709", true),
        ("bt470bg", false),
    ];

    /// A picture of 2x2 blocks, each one color, as a Retina picture doubles game pixels: every mix
    /// of six levels of red, green and blue, then the HUD's own near-white and light blue.
    fn doubled(width: u32, height: u32) -> Vec<u8> {
        const LEVELS: [u8; 6] = [0, 37, 128, 250, 252, 255];
        let colors: Vec<[u8; 3]> = (0..216)
            .map(|i| [LEVELS[i % 6], LEVELS[i / 6 % 6], LEVELS[i / 36]])
            .chain([[0xfa, 0xf9, 0xf8], [255, 0xc0, 0x90]])
            .collect();
        let mut bgra = Vec::new();
        for y in 0..height {
            for x in 0..width {
                let block = ((y / 2) * width.div_ceil(2) + x / 2) as usize;
                let [b, g, r] = colors[block % colors.len()];
                bgra.extend_from_slice(&[b, g, r, 255]);
            }
        }
        bgra
    }

    // Planes of a picture whose 2x2 blocks are each one color convert back to those colors, within
    // the rounding of 8-bit video, for each format and matrix. Fails if a plane's place, a block's
    // color, a matrix weight or the video range is wrong.
    #[test]
    fn blocks_of_one_color_come_back_as_they_were() {
        let (width, height) = (64, 34);
        let picture = doubled(width, height);
        for format in [Format::Nv12, Format::I420] {
            for (name, full) in MATRICES {
                let matrix = Matrix::parse(name, full).unwrap();
                let planes = from_bgra(format, matrix, width, height, &picture);
                let mut out = vec![0; picture.len()];
                assert!(to_bgra(format, matrix, width, height, &planes, &mut out));
                let worst = picture
                    .iter()
                    .zip(&out)
                    .map(|(a, b)| a.abs_diff(*b))
                    .max()
                    .unwrap();
                assert!(worst <= 2, "{format:?} {name} full {full}: off by {worst}");
            }
        }
    }

    // Each pixel keeps its own brightness and takes its own block's one color, never a neighboring
    // block's. Fails if colors blend across blocks, as a browser's own conversion may.
    #[test]
    fn a_pixel_takes_its_own_blocks_color() {
        // A bluish and a gray pixel share the first block; the second block is red.
        let (width, height) = (4, 2);
        let mut picture = Vec::new();
        for _ in 0..height {
            for x in 0..width {
                picture.extend_from_slice(match x {
                    0 => &[200, 60, 60, 255],
                    1 => &[100, 100, 100, 255],
                    _ => &[40, 40, 220, 255],
                });
            }
        }
        let matrix = Matrix::parse("bt709", false).unwrap();
        let planes = from_bgra(Format::Nv12, matrix, width, height, &picture);
        let mut out = vec![0; picture.len()];
        assert!(to_bgra(
            Format::Nv12,
            matrix,
            width,
            height,
            &planes,
            &mut out
        ));
        let pixel = |x: usize, y: usize| -> [i32; 3] {
            std::array::from_fn(|c| i32::from(out[(y * 4 + x) * 4 + c]))
        };
        for y in 0..2 {
            assert_eq!(pixel(2, y), pixel(3, y), "the red block stays one color");
            let (bluish, gray) = (pixel(0, y), pixel(1, y));
            assert!(
                bluish[1] < gray[1],
                "each keeps its brightness: {bluish:?} {gray:?}"
            );
            // One color: the same gaps between blue, green and red.
            for c in [0, 1] {
                let gap = (bluish[c] - bluish[2]) - (gray[c] - gray[2]);
                assert!(gap.abs() <= 2, "{bluish:?} {gray:?}");
            }
        }
    }

    // Odd sizes round the color planes up, as a browser lays them out, and every pixel converts.
    // Fails if the last column or row reads past its plane.
    #[test]
    fn odd_sizes_round_the_color_planes_up() {
        let (layout, len) = Format::I420.layout(5, 3);
        assert_eq!(
            layout[1],
            Plane {
                offset: 15,
                stride: 3
            }
        );
        assert_eq!(
            layout[2],
            Plane {
                offset: 21,
                stride: 3
            }
        );
        assert_eq!(len, 27);
        let (layout, len) = Format::Nv12.layout(5, 3);
        assert_eq!(
            layout[1],
            Plane {
                offset: 15,
                stride: 6
            }
        );
        assert_eq!(len, 27);
        let picture = doubled(5, 3);
        let matrix = Matrix::parse("smpte170m", false).unwrap();
        for format in [Format::Nv12, Format::I420] {
            let planes = from_bgra(format, matrix, 5, 3, &picture);
            let mut out = vec![0; picture.len()];
            assert!(to_bgra(format, matrix, 5, 3, &planes, &mut out));
            assert!(picture.iter().zip(&out).all(|(a, b)| a.abs_diff(*b) <= 2));
        }
    }

    // Formats and color spaces not converted here are refused, and so are buffers too short for
    // the picture, so the page copies BGRA instead of handing over planes the engine misreads.
    // Fails if wide-gamut or HDR video (Display P3, BT.2020, PQ) is converted as if it were sRGB.
    #[test]
    fn refuses_what_it_cannot_convert() {
        assert_eq!(Format::parse("BGRA"), None);
        assert_eq!(Format::parse("I420A"), None);
        assert_eq!(Matrix::parse("rgb", false), None);
        assert_eq!(Matrix::parse("bt2020-ncl", false), None);
        let space = Matrix::of_color_space;
        assert!(space("bt709", "bt709", "bt709", false).is_some());
        assert!(space("smpte170m", "smpte170m", "smpte170m", false).is_some());
        assert!(space("bt709", "iec61966-2-1", "bt709", true).is_some());
        assert!(
            space("smpte432", "bt709", "bt709", false).is_none(),
            "Display P3"
        );
        assert!(space("bt709", "pq", "bt709", false).is_none(), "HDR");
        assert!(space("bt2020", "hlg", "bt709", false).is_none(), "BT.2020");
        let matrix = Matrix::parse("bt709", false).unwrap();
        let (_, len) = Format::Nv12.layout(4, 4);
        let mut out = vec![0; 4 * 4 * 4];
        assert!(!to_bgra(
            Format::Nv12,
            matrix,
            4,
            4,
            &vec![0; len - 1],
            &mut out
        ));
        assert!(!to_bgra(
            Format::Nv12,
            matrix,
            4,
            4,
            &vec![0; len],
            &mut out[..60]
        ));
    }
}
