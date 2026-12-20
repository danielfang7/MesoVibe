//! One captured frame: the game's drawing area only, with the title bar and borders cropped.

use crate::unstretch::NATIVE_HEIGHT;

/// A view of one captured frame as 8-bit BGRA rows, the layout Windows.Graphics.Capture and
/// ScreenCaptureKit deliver. Coordinates are the game's own pixels: (0, 0) is the top-left
/// corner of its drawing area.
///
/// A frame can hold only the bottom rows of the game area ([`Frame::bottom`]): capture backends
/// copy only the rows the readers need off the GPU, and the readers still see the game
/// area's full size.
///
/// A frame can also declare a backing scale ([`Frame::with_scale`]): a Retina Mac shows each game
/// pixel as a 2x2 block of screen pixels, and a capture holds those pixels as they are. Sizes and
/// coordinates are then in captured pixels, and the readers undo the scale first
/// ([`crate::unstretch::unscale`]).
///
/// Above the game's own picture size, a game area is a smaller picture the game scaled up to fill
/// it, 768 lines tall unless the frame declares another height ([`Frame::with_source`]): Full
/// Screen scales the size the player chose, 720 lines at 1280x720.
///
/// A frame from a browser's screen share declares its color blurred ([`Frame::with_blurred_color`]):
/// the share is video, which keeps each pixel's brightness but stores color once per 2x2 block,
/// so thin text and edges take on their neighbours' color. Readers then tell ink from background
/// by brightness ([`crate::color_blur`]) where they would test exact colors.
#[derive(Debug, Clone, Copy)]
pub struct Frame<'a> {
    width: u32,
    height: u32,
    /// The first row `bgra` holds; rows above it weren't read back.
    first_row: u32,
    stride: usize,
    bgra: &'a [u8],
    /// Captured pixels per game pixel, each way: 1, or a Mac display's backing scale.
    scale: u32,
    /// How many lines tall the picture is that the game scales up to fill a taller game area.
    source: u32,
    /// Came through a browser's screen share: brightness exact, color shared by 2x2 blocks.
    blurred: bool,
}

impl<'a> Frame<'a> {
    /// `stride` is the byte length of one row, at least `width * 4`. Returns `None` when the
    /// stride or the buffer is too short for the size.
    pub fn new(width: u32, height: u32, stride: usize, bgra: &'a [u8]) -> Option<Self> {
        Self::bottom(width, height, 0, stride, bgra)
    }

    /// A `width` x `height` game area of which `bgra` holds only the rows from `first_row` down
    /// to the bottom. Returns `None` when `first_row` is past the bottom (an empty frame excepted),
    /// or the stride or the buffer is too short for those rows.
    pub fn bottom(
        width: u32,
        height: u32,
        first_row: u32,
        stride: usize,
        bgra: &'a [u8],
    ) -> Option<Self> {
        let row = width as usize * 4;
        if stride < row || first_row > height {
            return None;
        }
        let needed = match (height - first_row) as usize {
            0 => 0,
            rows => stride * (rows - 1) + row,
        };
        (bgra.len() >= needed).then_some(Frame {
            width,
            height,
            first_row,
            stride,
            bgra,
            scale: 1,
            source: NATIVE_HEIGHT,
            blurred: false,
        })
    }

    /// The same pixels, declared as `scale` captured pixels per game pixel each way. `None` when
    /// `scale` is 0 or the size isn't a whole number of game pixels.
    pub fn with_scale(self, scale: u32) -> Option<Self> {
        (scale > 0 && self.width.is_multiple_of(scale) && self.height.is_multiple_of(scale))
            .then_some(Frame { scale, ..self })
    }

    /// Captured pixels per game pixel, each way: 1 unless the frame declared a backing scale.
    pub fn scale(&self) -> u32 {
        self.scale
    }

    /// The same pixels, declared as a game area that, above `lines` game rows, is a picture
    /// `lines` tall the game scaled up to fill it. Up to `lines` rows, it's the game's own pixels.
    pub fn with_source(self, lines: u32) -> Self {
        Frame {
            source: lines,
            ..self
        }
    }

    /// How many lines tall the picture is that the game scales up to fill a taller game area: 768
    /// unless the frame declared another height.
    pub fn source(&self) -> u32 {
        self.source
    }

    /// The same pixels, declared as coming through a browser's screen share, whose color is
    /// blurred: each pixel's brightness is exact, its color is shared with its 2x2 block.
    pub fn with_blurred_color(self) -> Self {
        Frame {
            blurred: true,
            ..self
        }
    }

    /// The same pixels, declared blurred when `blurred`: what a frame made from this one's pixels
    /// keeps.
    pub fn with_blur_of(self, blurred: bool) -> Self {
        Frame {
            blurred: self.blurred || blurred,
            ..self
        }
    }

    /// Whether the frame came through a browser's screen share ([`Frame::with_blurred_color`]).
    pub fn blurred_color(&self) -> bool {
        self.blurred
    }

    /// The same frame holding only its bottom `rows` rows (or all it holds, if fewer).
    pub fn bottom_rows(&self, rows: u32) -> Frame<'a> {
        let first_row = self.height.saturating_sub(rows).max(self.first_row);
        let skip = (first_row - self.first_row) as usize * self.stride;
        Frame {
            first_row,
            bgra: &self.bgra[skip.min(self.bgra.len())..],
            ..*self
        }
    }

    /// The frame's top-left `width` x `height` corner (or as much as it has), as a frame of that
    /// size. `None` unless the frame holds its top rows.
    pub fn top_left(&self, width: u32, height: u32) -> Option<Frame<'a>> {
        (self.first_row == 0).then(|| Frame {
            width: width.min(self.width),
            height: height.min(self.height),
            ..*self
        })
    }

    /// The frame without its top `top` rows and bottom `bottom` rows, as a game area of its own:
    /// row `top` becomes row 0. The same pixels, nothing copied. `None` when that leaves no rows,
    /// leaves none of the rows the frame holds, or cuts through the frame's pixel blocks at its
    /// scale (either count not a whole number of blocks).
    pub fn without_rows(&self, top: u32, bottom: u32) -> Option<Frame<'a>> {
        if !top.is_multiple_of(self.scale) || !bottom.is_multiple_of(self.scale) {
            return None;
        }
        let height = self.height.checked_sub(top)?.checked_sub(bottom)?;
        let first = self.first_row.max(top);
        if height == 0 || first - top >= height {
            return None;
        }
        let skip = (first - self.first_row) as usize * self.stride;
        Frame::bottom(
            self.width,
            height,
            first - top,
            self.stride,
            self.bgra.get(skip..)?,
        )?
        .with_scale(self.scale)
        .map(|frame| frame.with_source(self.source).with_blur_of(self.blurred))
    }

    /// The `width` x `height` rectangle whose top-left pixel is (`left`, `top`), as a frame of its
    /// own at scale 1: the same pixels, nothing copied. It holds the rows of the rectangle that
    /// this frame holds. `None` when the rectangle reaches outside the frame or holds none of
    /// those rows.
    pub fn within(&self, left: u32, top: u32, width: u32, height: u32) -> Option<Frame<'a>> {
        let bottom = top.checked_add(height)?;
        if left.checked_add(width)? > self.width || bottom > self.height || height == 0 {
            return None;
        }
        let first = self.first_row.max(top);
        if first >= bottom {
            return None;
        }
        let skip = (first - self.first_row) as usize * self.stride + left as usize * 4;
        Frame::bottom(
            width,
            height,
            first - top,
            self.stride,
            self.bgra.get(skip..)?,
        )
        .map(|frame| frame.with_blur_of(self.blurred))
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    /// The first row the frame holds: 0 unless it was read back as a bottom strip.
    pub fn first_row(&self) -> u32 {
        self.first_row
    }

    /// The pixel at (x, y) as RGB. Panics outside the rows the frame holds; callers check their
    /// regions first.
    pub fn rgb(&self, x: u32, y: u32) -> [u8; 3] {
        let [b, g, r, _] = self.bgra(x, y);
        [r, g, b]
    }

    /// Row `y` as stored: `width` pixels of BGRA. Panics outside the rows the frame holds.
    pub fn row(&self, y: u32) -> &'a [u8] {
        assert!(
            y < self.height && y >= self.first_row,
            "row {y} is outside the frame's rows {}..{}",
            self.first_row,
            self.height
        );
        let i = (y - self.first_row) as usize * self.stride;
        &self.bgra[i..i + self.width as usize * 4]
    }

    /// The pixel at (x, y) as stored, BGRA. Alpha is below 255 only where the window itself is
    /// see-through, like a Mac window's rounded corners. Panics outside the rows the frame holds.
    pub fn bgra(&self, x: u32, y: u32) -> [u8; 4] {
        assert!(
            x < self.width && y < self.height && y >= self.first_row,
            "({x}, {y}) is outside the frame's rows {}..{}",
            self.first_row,
            self.height
        );
        let i = (y - self.first_row) as usize * self.stride + x as usize * 4;
        let p = &self.bgra[i..i + 4];
        [p[0], p[1], p[2], p[3]]
    }
}

#[cfg(test)]
mod tests {
    use super::Frame;

    // A browser share's blurred color stays declared on every frame made from it: its bottom rows,
    // a corner, a rectangle, the frame without some rows, and a 1x picture of it. Fails if a reader
    // is handed part of a share as exact color and tests colors the blur changed.
    #[test]
    fn a_blurred_frame_stays_blurred_in_every_part_of_it() {
        let bgra = vec![0u8; 8 * 8 * 4];
        let exact = Frame::new(8, 8, 32, &bgra).unwrap();
        let frame = exact.with_blurred_color();
        assert!(frame.bottom_rows(4).blurred_color());
        assert!(frame.top_left(4, 4).unwrap().blurred_color());
        assert!(frame.within(2, 2, 4, 4).unwrap().blurred_color());
        assert!(frame.without_rows(2, 2).unwrap().blurred_color());
        assert!(!exact.within(2, 2, 4, 4).unwrap().blurred_color());
        let picture = crate::unstretch::Picture::like(&frame, bgra.clone()).unwrap();
        assert!(picture.frame().blurred_color());
        let retina = exact.with_scale(2).unwrap().with_blurred_color();
        assert!(
            crate::unstretch::average(&retina)
                .unwrap()
                .frame()
                .blurred_color()
        );
        assert!(
            !crate::unstretch::average(&exact.with_scale(2).unwrap())
                .unwrap()
                .frame()
                .blurred_color()
        );
    }

    #[test]
    fn rejects_buffers_too_short_for_the_size() {
        assert!(Frame::new(2, 2, 8, &[0; 16]).is_some());
        assert!(Frame::new(2, 2, 8, &[0; 15]).is_none());
        assert!(
            Frame::new(2, 2, 7, &[0; 64]).is_none(),
            "stride below width * 4"
        );
        // Padding after the last row isn't required.
        assert!(Frame::new(2, 2, 12, &[0; 20]).is_some());
        assert!(Frame::new(0, 0, 0, &[]).is_some());
    }

    #[test]
    fn reads_bgra_as_rgb_with_a_padded_stride() {
        let mut bgra = vec![0u8; 12 * 2];
        // Pixel (1, 1): blue 3, green 2, red 1.
        bgra[12 + 4..12 + 8].copy_from_slice(&[3, 2, 1, 255]);
        let frame = Frame::new(2, 2, 12, &bgra).unwrap();
        assert_eq!(frame.rgb(1, 1), [1, 2, 3]);
        assert_eq!(frame.rgb(0, 0), [0, 0, 0]);
    }

    // A rectangle cut out of a frame reads the same pixels at its own coordinates, and holds only
    // the rows the frame held. Fails if the cut is off by a row or column, or reaches outside.
    #[test]
    fn a_rectangle_within_reads_the_same_pixels_from_its_own_corner() {
        // A 4x4 frame whose pixel (x, y) has red 10x + y; only rows 2 and 3 read back.
        let mut bgra = vec![0u8; 16 * 2];
        for y in 2..4u32 {
            for x in 0..4u32 {
                let i = ((y - 2) * 16 + x * 4) as usize;
                bgra[i..i + 4].copy_from_slice(&[0, 0, (10 * x + y) as u8, 255]);
            }
        }
        let frame = Frame::bottom(4, 4, 2, 16, &bgra).unwrap();
        let inner = frame.within(1, 1, 2, 3).unwrap();
        assert_eq!(
            (inner.width(), inner.height(), inner.first_row()),
            (2, 3, 1)
        );
        assert_eq!(inner.rgb(0, 1), [12, 0, 0]);
        assert_eq!(inner.rgb(1, 2), [23, 0, 0]);
        assert!(frame.within(3, 0, 2, 2).is_none(), "past the right edge");
        assert!(frame.within(0, 3, 1, 2).is_none(), "past the bottom");
        assert!(frame.within(0, 0, 4, 2).is_none(), "none of the rows held");
    }

    #[test]
    fn a_bottom_strip_keeps_the_game_areas_coordinates() {
        // A 2x100 game area of which only rows 98 and 99 were read back.
        let mut bgra = vec![0u8; 8 * 2];
        bgra[8 + 4..8 + 8].copy_from_slice(&[3, 2, 1, 255]);
        let frame = Frame::bottom(2, 100, 98, 8, &bgra).unwrap();
        assert_eq!(
            (frame.width(), frame.height(), frame.first_row()),
            (2, 100, 98)
        );
        assert_eq!(frame.rgb(1, 99), [1, 2, 3]);
        assert_eq!(frame.rgb(0, 98), [0, 0, 0]);
        assert!(
            Frame::bottom(2, 100, 97, 8, &bgra).is_none(),
            "3 rows need 24 bytes"
        );
        assert!(Frame::bottom(2, 100, 101, 8, &bgra).is_none());
    }

    #[test]
    fn a_frame_declares_its_backing_scale_in_whole_game_pixels() {
        let bgra = vec![0u8; 4 * 4 * 2];
        let frame = Frame::bottom(4, 6, 4, 16, &bgra).unwrap();
        assert_eq!(frame.scale(), 1);
        assert_eq!(frame.with_scale(2).map(|f| f.scale()), Some(2));
        assert!(frame.with_scale(0).is_none());
        assert!(
            frame.with_scale(4).is_none(),
            "6 rows aren't whole 4x4 blocks"
        );
    }

    #[test]
    fn a_frame_narrows_to_its_bottom_rows() {
        let mut bgra = vec![0u8; 8 * 4];
        bgra[8 * 3..8 * 3 + 4].copy_from_slice(&[3, 2, 1, 255]);
        let frame = Frame::new(2, 4, 8, &bgra).unwrap().with_scale(2).unwrap();
        let bottom = frame.bottom_rows(2);
        assert_eq!(
            (bottom.first_row(), bottom.height(), bottom.scale()),
            (2, 4, 2)
        );
        assert_eq!(bottom.rgb(0, 3), [1, 2, 3]);
        assert_eq!(frame.bottom_rows(9).first_row(), 0, "all it holds");
        let strip = Frame::bottom(2, 4, 3, 8, &bgra[24..]).unwrap();
        assert_eq!(strip.bottom_rows(2).first_row(), 3);
    }

    // Cutting rows off both ends keeps the pixels where they are and renumbers the rows from the
    // new top. Fails if a held row moves, the held rows are miscounted, or a cut that leaves
    // nothing (or splits a 2x2 block) is allowed.
    #[test]
    fn a_frame_without_rows_at_both_ends_is_a_smaller_game_area() {
        // A 1x10 game area holding rows 4..10, each pixel's blue its row number.
        let bgra: Vec<u8> = (4..10u8).flat_map(|y| [y, 0, 0, 255]).collect();
        let frame = Frame::bottom(1, 10, 4, 4, &bgra).unwrap();
        let cut = frame.without_rows(2, 3).unwrap();
        assert_eq!((cut.height(), cut.first_row()), (5, 2));
        assert_eq!(cut.bgra(0, 2)[0], 4);
        assert_eq!(cut.bgra(0, 4)[0], 6, "the cut area's bottom row is row 6");
        // Cutting more than the rows above the held ones skips into them.
        let deep = frame.without_rows(5, 1).unwrap();
        assert_eq!(
            (deep.height(), deep.first_row(), deep.bgra(0, 0)[0]),
            (4, 0, 5)
        );
        assert!(frame.without_rows(5, 5).is_none(), "no rows left");
        assert!(
            frame.without_rows(0, 6).is_none(),
            "none of the held rows left"
        );
        let blocks = Frame::bottom(2, 8, 4, 8, &[0; 32])
            .and_then(|f| f.with_scale(2))
            .unwrap();
        assert!(blocks.without_rows(2, 2).is_some());
        assert!(blocks.without_rows(1, 2).is_none(), "splits a 2x2 block");
        assert!(
            blocks.without_rows(1, 1).is_none(),
            "an even height, but every block cut in half"
        );
    }

    #[test]
    #[should_panic(expected = "outside the frame's rows 98..100")]
    fn rows_above_a_bottom_strip_are_not_there() {
        let bgra = vec![0u8; 8 * 2];
        Frame::bottom(2, 100, 98, 8, &bgra).unwrap().rgb(0, 97);
    }
}
