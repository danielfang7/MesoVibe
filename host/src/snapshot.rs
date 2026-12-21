//! The "What MesoVibe sees" picture: the rows the engine read, as a PNG for the panel, at most
//! once a second while the panel shows that view. It stays on the player's computer.

use mesovibe_engine::capture::{Backend, Grab};
use mesovibe_engine::runner::{Runner, Tick};
use mesovibe_engine::unstretch;

/// The shortest time between two pictures.
pub const EVERY_MS: u64 = 1_000;

/// Whether the panel shows "What MesoVibe sees", and when it was last sent a picture.
#[derive(Debug, Default)]
pub struct Snapshots {
    watching: bool,
    last_ms: Option<u64>,
}

impl Snapshots {
    /// The panel opened the view (`true`) or left it. Opening it sends a picture at the next tick
    /// that read the bottom rows.
    pub fn watch(&mut self, on: bool) {
        self.watching = on;
        self.last_ms = None;
    }

    /// The picture to send after `tick`, read at `now_ms` on a steady clock, when one is due.
    pub fn after<B: Backend>(
        &mut self,
        runner: &Runner<B>,
        tick: &Tick,
        now_ms: u64,
    ) -> Option<String> {
        let grabbed = tick.exp.is_some() || tick.stale;
        let due = self
            .last_ms
            .is_none_or(|last| now_ms.saturating_sub(last) >= EVERY_MS);
        if !(self.watching && grabbed && due) {
            return None;
        }
        // Only the bottom strip, never a whole frame read for the map's name or the meso total; a
        // tick that read one leaves the picture as it was. While a meso box stays in view every
        // tick reads a whole frame, so the picture waits until it closes.
        let strip = runner.last_strip()?;
        self.last_ms = Some(now_ms);
        snapshot(strip)
    }
}

/// The rows the engine read, at the game's own pixel size, as a PNG data URL: exactly what
/// MesoVibe sees, never more.
pub fn snapshot(grab: &Grab) -> Option<String> {
    let frame = grab.frame()?;
    let picture;
    let frame = if grab.scale > 1 {
        picture = unstretch::unscale(&frame)?;
        picture.frame()
    } else {
        frame
    };
    let (width, top) = (frame.width(), frame.first_row());
    let rows = frame.height() - top;
    let mut rgb = Vec::with_capacity((width * rows * 3) as usize);
    for y in top..frame.height() {
        for x in 0..width {
            rgb.extend_from_slice(&frame.rgb(x, y));
        }
    }
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, width, rows);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&rgb).ok()?;
    }
    Some(format!("data:image/png;base64,{}", crate::base64(&png)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snapshot_is_the_grab_at_the_games_own_size() {
        // A 4x2 game area at backing scale 2, every pixel doubled: an 8x4 grab.
        let mut bgra = Vec::new();
        for y in 0..4u8 {
            for x in 0..8u8 {
                bgra.extend_from_slice(&[x / 2, y / 2, 9, 255]);
            }
        }
        let grab = Grab {
            width: 8,
            height: 4,
            first_row: 0,
            bgra,
            scale: 2,
            fresh: true,
            blurred: false,
        };
        let png = snapshot(&grab).expect("a PNG");
        assert!(png.starts_with("data:image/png;base64,iVBOR"), "{png}");
    }
}
