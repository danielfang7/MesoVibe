use super::*;
use mesovibe_engine::recognizers::exp_bar::test_support::GRIND;

/// A shared window the tests play: a game area under a title bar, with borders.
struct Shared {
    size: (u32, u32),
    title: u32,
    border: u32,
    hud: bool,
    /// Captured pixels per game pixel: 2 doubles every pixel, as a Retina display shows the window.
    scale: u32,
    /// Each doubled block's pixels a level above and below the game pixel's, as a browser shares a
    /// Retina window: video runs a pixel's color into its neighbors', so no block is one color.
    blurred: bool,
}

impl Shared {
    fn new(size: (u32, u32)) -> Shared {
        Shared {
            size,
            title: 31,
            border: 1,
            hud: true,
            scale: 1,
            blurred: false,
        }
    }

    /// The window's picture at `step`, at its scale.
    fn picture(&self, step: usize) -> (u32, u32, Vec<u8>) {
        let (width, height, picture) =
            demo::window(step, self.hud, self.size, self.title, self.border);
        let s = self.scale;
        let mut doubled = Vec::with_capacity(picture.len() * (s * s) as usize);
        for y in 0..height * s {
            for x in 0..width * s {
                let i = (((y / s) * width + x / s) * 4) as usize;
                let mut pixel = [picture[i], picture[i + 1], picture[i + 2], picture[i + 3]];
                if self.blurred {
                    for value in &mut pixel[..3] {
                        if (1..=254).contains(value) {
                            *value = if (x + y) % 2 == 0 {
                                *value + 1
                            } else {
                                *value - 1
                            };
                        }
                    }
                }
                doubled.extend_from_slice(&pixel);
            }
        }
        (width * s, height * s, doubled)
    }

    /// One tick at `step`: the page asks what to copy, copies it from the window's picture into
    /// the engine's buffer, and ticks. Returns the tick and the rectangle copied.
    fn tick(&self, engine: &mut Engine, step: usize) -> (Value, Rect) {
        let (width, height, picture) = self.picture(step);
        let [x, y, w, h] = engine.copy_rect(width, height)[..] else {
            panic!("a rectangle is four numbers")
        };
        let rect = Rect {
            x,
            y,
            width: w,
            height: h,
        };
        let buffer = engine.runner.backend_mut().buffer((w * h * 4) as usize);
        for row in 0..h {
            let from = (((y + row) * width + x) * 4) as usize;
            let to = (row * w * 4) as usize;
            buffer[to..to + (w * 4) as usize]
                .copy_from_slice(&picture[from..from + (w * 4) as usize]);
        }
        assert!(engine.set_picture(width, height, x, y, w, h, true));
        let now = step as f64 * 250.0;
        (serde_json::from_str(&engine.tick(now)).unwrap(), rect)
    }
}

// A share of the game window reads the EXP bar as the app does: the area is found under the title
// bar, then each tick copies only the rows the readers ask for, and the digits get confirmed.
// Fails if the area isn't found, the copied rows are the wrong ones, or the strip doesn't read.
#[test]
fn reads_a_confirmed_exp_through_a_shared_window() {
    let mut engine = Engine::new();
    engine.start_share();
    let shared = Shared::new((1366, 768));
    let mut strips = 0;
    let mut last = Value::Null;
    for step in 0..GRIND.len() * 2 {
        let (tick, rect) = shared.tick(&mut engine, step);
        assert_eq!(tick["error"], Value::Null, "tick {step}: {tick}");
        assert!(
            rect.x % 2 == 0 && rect.y % 2 == 0,
            "copied from even coordinates: {rect:?}"
        );
        strips += usize::from(rect.height < 31 + 768 + 1);
        last = tick;
    }
    assert_eq!(last["state"], "Capturing", "{last}");
    assert_eq!(last["area"], json!({"left": 1, "top": 31, "scale": 1}));
    assert_eq!(last["exp"]["confirmed"], true, "{last}");
    assert_eq!(
        last["exp"]["exp"],
        GRIND[(GRIND.len() * 2 - 1) % GRIND.len()]
    );
    assert!(strips > GRIND.len(), "most ticks copied a strip: {strips}");
}

// A share begun at the login screen waits without an error and reads once the HUD shows, through
// to confirmed digits. Fails if no HUD reads as a failure, or the engine stops looking.
#[test]
fn a_share_begun_before_the_hud_shows_reads_once_it_does() {
    let mut engine = Engine::new();
    engine.start_share();
    let mut shared = Shared::new((1366, 768));
    shared.hud = false;
    for step in 0..20 {
        let (tick, rect) = shared.tick(&mut engine, step);
        assert_eq!(
            (&tick["state"], &tick["error"]),
            (&json!("NoGame"), &Value::Null)
        );
        assert_eq!(
            (rect.width, rect.height),
            (1368, 800),
            "the whole picture, to look in"
        );
    }
    shared.hud = true;
    let found = (20..30).find(|&step| shared.tick(&mut engine, step).0["state"] == "Capturing");
    assert!(
        found.is_some_and(|step| step <= 20 + LOOK_EVERY as usize),
        "{found:?}"
    );
    let mut last = Value::Null;
    for step in 30..30 + GRIND.len() * 2 {
        last = shared.tick(&mut engine, step).0;
        assert_eq!(last["error"], Value::Null, "tick {step}: {last}");
    }
    assert_eq!(last["exp"]["confirmed"], true, "{last}");
}

// The player changes the game's size while sharing: the area is found again at the new size in
// the same window, at once when the HUD shows, and with reading paused while it doesn't (a loading
// screen). Fails if the change ends the window (a new session) or reads the old area in the new
// picture.
#[test]
fn a_size_change_finds_the_new_size_in_the_same_window() {
    for hidden in [0, 6] {
        let mut engine = Engine::new();
        engine.start_share();
        let mut shared = Shared::new((1366, 768));
        for step in 0..8 {
            shared.tick(&mut engine, step);
        }
        shared.size = (1280, 720);
        shared.hud = false;
        let mut states = Vec::new();
        for step in 8..8 + hidden + 8 {
            shared.hud = step >= 8 + hidden;
            states.push(shared.tick(&mut engine, step).0);
        }
        for tick in &states {
            assert_ne!(tick["state"], "NoGame", "hidden {hidden}: {tick}");
            assert_eq!(tick["error"], Value::Null, "hidden {hidden}: {tick}");
        }
        for tick in &states[..hidden] {
            assert_eq!(tick["state"], "Paused", "hidden {hidden}: {tick}");
        }
        let last = states.last().unwrap();
        assert_eq!(last["state"], "Capturing", "hidden {hidden}: {last}");
        assert_eq!(last["window"]["width"], 1280, "hidden {hidden}");
    }
}

// A grab for more rows than the page copied (the price label turned on between the copy and the
// tick) hands back what was copied as not fresh, never an error, which would block capture.
#[test]
fn a_grab_for_rows_not_copied_is_stale_not_an_error() {
    let mut share = Share::default();
    share.start();
    let (width, height, picture) = demo::window(0, true, (1366, 768), 31, 1);
    share.buffer(picture.len()).copy_from_slice(&picture);
    assert!(share.set_picture((width, height), Rect::whole((width, height)), true));
    let window = share
        .find()
        .expect("the area is found in the whole picture");
    let strip = Rect {
        x: 1,
        y: 31 + 768 - 50,
        width: 1366,
        height: 50,
    };
    let bytes = (strip.width * strip.height * 4) as usize;
    let mut copied = Vec::with_capacity(bytes);
    for row in 0..strip.height {
        let from = (((strip.y + row) * width + strip.x) * 4) as usize;
        copied.extend_from_slice(&picture[from..from + (strip.width * 4) as usize]);
    }
    share.buffer(bytes).copy_from_slice(&copied);
    assert!(share.set_picture((width, height), strip, true));
    let grab = share.grab(&window, 768).expect("not an error");
    assert!(!grab.fresh);
    assert_eq!((grab.first_row, grab.height), (768 - 50, 768));
    assert!(grab.frame().is_some());
}

// A Retina Mac shares its window with every game pixel doubled under a 56-pixel title bar, and as
// video, so no block is one color. The area is found at scale 2, the strips are copied at that
// scale, and the engine reads them averaged back to the game's own 1366x768. Fails if a strip's
// rows or offsets are worked out at the wrong scale, or the blocks are read as the app reads a
// Retina capture, which needs each one a single color.
#[test]
fn reads_a_retina_window_through_doubled_strips() {
    let mut engine = Engine::new();
    engine.start_share();
    let mut shared = Shared::new((1366, 768));
    (shared.title, shared.border, shared.scale, shared.blurred) = (28, 0, 2, true);
    let mut last = Value::Null;
    let mut strips = 0;
    for step in 0..GRIND.len() * 2 {
        let (tick, rect) = shared.tick(&mut engine, step);
        assert_eq!(tick["error"], Value::Null, "tick {step}: {tick}");
        strips += usize::from(rect.height < 2 * (28 + 768));
        last = tick;
    }
    assert_eq!(
        last["window"],
        json!({"width": 1366, "height": 768, "scale": 1, "minimized": false})
    );
    assert_eq!(last["area"], json!({"left": 0, "top": 56, "scale": 2}));
    assert_eq!(last["exp"]["confirmed"], true, "{last}");
    assert!(strips > GRIND.len(), "most ticks copied a strip: {strips}");
}

// Ending the share ends the window (the session ends), and the next share is another window.
// Fails if an ended share leaves the window behind, which would keep reading paused for good.
#[test]
fn ending_a_share_ends_the_window_and_the_next_is_another() {
    let mut engine = Engine::new();
    engine.start_share();
    let shared = Shared::new((1366, 768));
    for step in 0..4 {
        shared.tick(&mut engine, step);
    }
    let first = engine.runner.backend_mut().find().map(|w| w.id);
    assert!(first.is_some());
    engine.end_share();
    let ended: Value = serde_json::from_str(&engine.tick(5_000.0)).unwrap();
    assert_eq!(ended["state"], "NoGame", "{ended}");
    engine.start_share();
    for step in 4..8 {
        shared.tick(&mut engine, step);
    }
    let next = engine.runner.backend_mut().find().map(|w| w.id);
    assert!(next.is_some() && next != first, "{first:?} then {next:?}");
}

/// A share whose area was found in the whole demo picture, and that picture.
fn found_share() -> (Share, GameWindow, (u32, u32, Vec<u8>)) {
    let mut share = Share::default();
    share.start();
    let (width, height, picture) = demo::window(0, true, (1366, 768), 31, 1);
    share.buffer(picture.len()).copy_from_slice(&picture);
    assert!(share.set_picture((width, height), Rect::whole((width, height)), true));
    let window = share
        .find()
        .expect("the area is found in the whole picture");
    (share, window, (width, height, picture))
}

// A copy that failed after the page made room for it (the buffer now shorter than the copy before
// it), or one that doesn't cover the area, hands back nothing, not fresh, never a panic: a panic
// stops the engine in the browser for good. Fails if the old copy's size is trusted.
#[test]
fn a_copy_that_failed_or_misses_the_area_reads_nothing() {
    let (mut share, window, (width, height, picture)) = found_share();
    share.grab(&window, 60).unwrap();
    let strip = share.copy_rect((width, height), Some(60));
    share.buffer((strip.width * strip.height * 4) as usize);
    let grab = share.grab(&window, 60).expect("not an error");
    assert!(!grab.fresh);
    assert_eq!(grab.first_row, grab.height, "no rows");

    let narrow = Rect {
        x: 100,
        y: 31 + 768 - 60,
        width: 500,
        height: 60,
    };
    let mut copied = Vec::new();
    for row in 0..narrow.height {
        let from = (((narrow.y + row) * width + narrow.x) * 4) as usize;
        copied.extend_from_slice(&picture[from..from + (narrow.width * 4) as usize]);
    }
    share.buffer(copied.len()).copy_from_slice(&copied);
    assert!(share.set_picture((width, height), narrow, true));
    let grab = share.grab(&window, 60).expect("not an error");
    assert!(!grab.fresh);
    assert_eq!(grab.first_row, grab.height, "no rows");
}

// The page says it copied a part outside the picture, or more than the buffer holds: refused, and
// nothing kept. Fails if a bad copy is taken, which would later read past the buffer.
#[test]
fn a_copy_that_does_not_fit_is_refused() {
    let mut share = Share::default();
    share.start();
    share.buffer(100);
    let outside = Rect {
        x: 150,
        y: 0,
        width: 100,
        height: 1,
    };
    assert!(
        !share.set_picture((200, 100), outside, true),
        "past the right edge"
    );
    assert!(
        !share.set_picture((200, 100), Rect::whole((200, 100)), true),
        "buffer too short"
    );
    assert!(share.find().is_none());
}
