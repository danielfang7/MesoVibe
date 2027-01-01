use super::*;
use mesovibe_engine::recognizers::exp_bar::test_support::GRIND;

/// How the page copies a picture into the engine.
#[derive(Debug, Clone, Copy)]
enum Via {
    /// As BGRA, its colors made as the color says.
    Bgra(Color),
    /// As the video's planes, held in this format with colors made by this matrix (video range).
    Planes(yuv::Format, &'static str),
}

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
    /// The game drawn a captured pixel right of and below the area's corner, as Wine can draw it
    /// inside its Mac window: its blocks start at (1, 1), and its last column and row are cut.
    off: bool,
    via: Via,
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
            off: false,
            via: Via::Bgra(Color::Pixels),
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
        let (width, height) = (width * s, height * s);
        if self.off {
            // The area's pixels moved one right and one down, its first column and row black.
            let (left, top) = (self.border * s, self.title * s);
            let (right, bottom) = (width - self.border * s, height - self.border * s);
            for y in (top..bottom).rev() {
                for x in (left..right).rev() {
                    let to = ((y * width + x) * 4) as usize;
                    let pixel = match x > left && y > top {
                        true => {
                            let from = (((y - 1) * width + x - 1) * 4) as usize;
                            [doubled[from], doubled[from + 1], doubled[from + 2], 255]
                        }
                        false => [0, 0, 0, 255],
                    };
                    doubled[to..to + 4].copy_from_slice(&pixel);
                }
            }
        }
        (width, height, doubled)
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
        match self.via {
            Via::Bgra(color) => {
                let buffer = engine
                    .host
                    .runner_mut()
                    .backend_mut()
                    .buffer((w * h * 4) as usize);
                for row in 0..h {
                    let from = (((y + row) * width + x) * 4) as usize;
                    let to = (row * w * 4) as usize;
                    buffer[to..to + (w * 4) as usize]
                        .copy_from_slice(&picture[from..from + (w * 4) as usize]);
                }
                assert!(engine.set_picture(width, height, x, y, w, h, true, color));
            }
            Via::Planes(format, matrix) => {
                let name = match format {
                    yuv::Format::Nv12 => "NV12",
                    yuv::Format::I420 => "I420",
                };
                let space = json!({
                    "primaries": matrix,
                    "transfer": matrix,
                    "matrix": matrix,
                    "fullRange": false,
                });
                let plan = engine.planes_buffer(name, &space.to_string(), w, h);
                assert!(!plan.is_empty(), "the engine converts {name} {matrix}");
                let video = yuv::Matrix::parse(matrix, false).unwrap();
                let whole = yuv::from_bgra(format, video, width, height, &picture);
                let (room, layout) = engine
                    .host
                    .runner_mut()
                    .backend_mut()
                    .planes(format, video, w, h);
                crop(format, (width, height), &whole, rect, room, &layout);
                assert!(engine.set_planes(width, height, x, y, w, h, true));
            }
        }
        let now = step as f64 * 250.0;
        (serde_json::from_str(&engine.tick(now, now)).unwrap(), rect)
    }
}

/// Copies `rect` of a `width` x `height` picture's planes, laid out whole, into `room` laid out as
/// `layout`, as `VideoFrame.copyTo` copies a part of a frame. `rect` starts at even coordinates.
fn crop(
    format: yuv::Format,
    (width, height): (u32, u32),
    whole: &[u8],
    rect: Rect,
    room: &mut [u8],
    layout: &[yuv::Plane],
) {
    let (from, _) = format.layout(width, height);
    for (plane, (from, to)) in from.iter().zip(layout).enumerate() {
        // Brightness has a byte per pixel; color a byte (I420) or two (NV12) per 2x2 block.
        let (bytes, per) = match (plane, format) {
            (0, _) => (1, 1),
            (_, yuv::Format::Nv12) => (2, 2),
            (_, yuv::Format::I420) => (1, 2),
        };
        let across = (rect.width.div_ceil(per) * bytes) as usize;
        for row in 0..rect.height.div_ceil(per) as usize {
            let start = from.offset
                + (rect.y / per) as usize * from.stride
                + row * from.stride
                + (rect.x / per * bytes) as usize;
            let into = to.offset + row * to.stride;
            room[into..into + across].copy_from_slice(&whole[start..start + across]);
        }
    }
}

// Each tick hands over what the app's engine loop gives its panel and keeps: the panel's status,
// the game events stamped with the wall clock, and the EXP bar's shapes once learned, offered until
// kept. An engine restored from those shapes reads from its first frames. Fails if the browser's
// panel would get less than the app's, or kept shapes didn't carry over to the next visit.
#[test]
fn hands_over_the_panels_status_events_and_shapes_to_keep() {
    let mut engine = Engine::new();
    engine.start_share();
    let shared = Shared::new((1366, 768));
    let mut kept: Option<String> = None;
    let mut offers = 0;
    let mut events = 0;
    let mut last = Value::Null;
    for step in 0..GRIND.len() * 2 {
        let (tick, _) = shared.tick(&mut engine, step);
        let host = &tick["host"];
        assert_eq!(host["status"]["atMs"], json!(step as u64 * 250), "{host}");
        for stamped in host["events"].as_array().unwrap() {
            assert_eq!(stamped["atMs"], json!(step as u64 * 250));
            assert!(stamped["event"]["type"].is_string(), "{stamped}");
            events += 1;
        }
        for keep in host["keep"].as_array().unwrap() {
            if keep["reader"] == "expBar" {
                offers += 1;
                kept = keep["text"].as_str().map(str::to_string);
                engine.kept("expBar", kept.clone());
            }
        }
        last = tick;
    }
    assert_eq!(last["host"]["status"]["state"], "capturing", "{last}");
    assert_eq!(last["host"]["status"]["calibration"], "confirmed", "{last}");
    assert!(events > 0, "the EXP changes came as stamped events");
    let kept = kept.expect("the EXP bar's shapes were handed over to keep");
    assert!(
        offers <= GRIND.len(),
        "offered again only when they changed: {offers}"
    );

    let mut restored = Engine::restored(&json!({ "expBar": kept }).to_string());
    restored.start_share();
    let confirmed =
        (0..8).find(|&step| shared.tick(&mut restored, step).0["exp"]["confirmed"] == true);
    assert!(
        confirmed.is_some(),
        "a restored engine reads the shapes it kept at once"
    );
}

// The Prices tab's answers come from the price file the page hands over, through the same code as
// the app's. Fails if the file isn't kept, a lookup ignores the world, or a file this build can't
// read replaces the one that works.
#[test]
fn answers_the_prices_tab_from_the_file_the_page_hands_over() {
    use mesovibe_host::prices::test_support::sample_file;
    let parse = |text: String| serde_json::from_str::<Value>(&text).unwrap();
    let mut engine = Engine::new();
    let unpriced = parse(engine.price_search("Ilbi Throwing", "windia"));
    assert_eq!(
        unpriced["rows"][0]["usual"],
        Value::Null,
        "names before prices: {unpriced}"
    );

    let answer = parse(engine.set_prices(sample_file().as_bytes()));
    assert_eq!(answer["updated"]["windia"], "2026-11-25T18:08:59.000Z");
    let windia = parse(engine.price_search("Ilbi Throwing", "windia"));
    assert_eq!(windia["rows"][0]["usual"], json!(21_000_000.0), "{windia}");
    let zenith = parse(engine.price_rows(vec![2070006], "zenith"));
    assert_eq!(zenith[0]["usual"], json!(10_500_000.0), "{zenith}");
    assert_eq!(parse(engine.price_item(2070006, "windia"))["id"], 2070006);
    assert_eq!(parse(engine.price_item(1, "windia")), Value::Null);
    assert!(
        !parse(engine.price_movers("windia"))["up"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        engine
            .price_page(Some(2070006), "windia")
            .is_some_and(|url| url.contains("cozy.markets"))
    );

    let refused = parse(engine.set_prices(br#"{"version": 9}"#));
    assert!(
        refused["error"]
            .as_str()
            .is_some_and(|e| e.contains("format 9")),
        "{refused}"
    );
    let still = parse(engine.price_search("Ilbi Throwing", "windia"));
    assert_eq!(
        still["rows"][0]["usual"],
        json!(21_000_000.0),
        "the file that works stays"
    );
}

// The tooltip reader runs only while the player wants the item they point at in Prices; the
// panel's status says so. Fails if the setting doesn't switch it, or the status doesn't follow.
#[test]
fn the_price_setting_switches_the_tooltip_reader() {
    let mut engine = Engine::new();
    engine.start_share();
    let shared = Shared::new((1366, 768));
    shared.tick(&mut engine, 0);
    let (tick, _) = shared.tick(&mut engine, 1);
    assert_eq!(
        tick["host"]["status"]["tooltips"], "learning",
        "on by default: {}",
        tick["host"]
    );
    assert!(tick["host"].get("pointed").is_some());
    assert_eq!(tick["host"]["label"], Value::Null, "no item pointed at");
    engine.set_price_settings(false, "zenith");
    shared.tick(&mut engine, 2);
    let (tick, _) = shared.tick(&mut engine, 3);
    assert_eq!(tick["host"]["status"]["tooltips"], Value::Null);
}

// The pop-out is told what the price label says for as long as the player points at an item: also on
// ticks that didn't look for the tooltip, and no longer once it's gone. Fails if the price blinks
// off between looks, stays after the tooltip, or comes without the item's name.
#[test]
fn the_pop_out_is_told_the_label_while_the_player_points() {
    use mesovibe_host::prices::{parse, test_support::sample_file};
    let file = parse(sample_file().as_bytes()).unwrap();
    // An hour after the sample file's prices were updated.
    let at_ms = 1_795_633_739_000;
    let view = prices::label(Some(&file), World::Windia, &[2070006], at_ms);
    assert!(view.is_some());
    let show = Decision::Show {
        rect: mesovibe_engine::glyph::Rect {
            x: 400,
            y: 150,
            width: 288,
            height: 113,
        },
        view,
        learning: None,
    };
    let shown = label_after(None, show);
    let told = json!(shown);
    assert_eq!(told["name"], "Ilbi Throwing Stars", "{told}");
    assert_eq!(told["usual"], json!(21_000_000.0), "{told}");
    assert_eq!(label_after(shown.clone(), Decision::Stay), shown);
    assert_eq!(label_after(shown, Decision::Hide), None);
    assert_eq!(label_after(None, Decision::Stay), None);
}

// "What MesoVibe sees" gets the rows the engine read while the panel shows it, once a second at
// most, and nothing once it's left. Fails if pictures come unasked, every tick, or after leaving.
#[test]
fn the_picture_comes_while_watched_and_once_a_second() {
    let mut engine = Engine::new();
    engine.start_share();
    let shared = Shared::new((1366, 768));
    let pictures = |engine: &mut Engine, steps: std::ops::Range<usize>| -> Vec<usize> {
        steps
            .filter(|&step| {
                let (tick, _) = shared.tick(engine, step);
                match &tick["host"]["snapshot"] {
                    Value::Null => false,
                    Value::String(png) => {
                        assert!(png.starts_with("data:image/png;base64,"), "{png}");
                        true
                    }
                    other => panic!("a picture or null: {other}"),
                }
            })
            .collect()
    };
    assert!(
        pictures(&mut engine, 0..8).is_empty(),
        "none while unwatched"
    );
    engine.watch(true);
    let watched = pictures(&mut engine, 8..20);
    assert_eq!(watched.first(), Some(&8), "the first at once: {watched:?}");
    assert!(
        watched.windows(2).all(|pair| pair[1] - pair[0] >= 4),
        "a second apart at 4 ticks a second: {watched:?}"
    );
    assert!(watched.len() >= 3, "{watched:?}");
    engine.watch(false);
    assert!(pictures(&mut engine, 20..28).is_empty(), "none once left");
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
        assert!(
            rect.width % 2 == 0 && rect.height % 2 == 0,
            "to even ones, so color blocks are copied whole: {rect:?}"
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
    assert!(share.set_picture(
        (width, height),
        Rect::whole((width, height)),
        true,
        Color::Pixels
    ));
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
    assert!(share.set_picture((width, height), strip, true, Color::Pixels));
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
    shared.via = Via::Bgra(Color::Blended);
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
    let first = engine.host.runner_mut().backend_mut().find().map(|w| w.id);
    assert!(first.is_some());
    engine.end_share();
    let ended: Value = serde_json::from_str(&engine.tick(5_000.0, 5_000.0)).unwrap();
    assert_eq!(ended["state"], "NoGame", "{ended}");
    engine.start_share();
    for step in 4..8 {
        shared.tick(&mut engine, step);
    }
    let next = engine.host.runner_mut().backend_mut().find().map(|w| w.id);
    assert!(next.is_some() && next != first, "{first:?} then {next:?}");
}

/// A share whose area was found in the whole demo picture, and that picture.
fn found_share() -> (Share, GameWindow, (u32, u32, Vec<u8>)) {
    let mut share = Share::default();
    share.start();
    let (width, height, picture) = demo::window(0, true, (1366, 768), 31, 1);
    share.buffer(picture.len()).copy_from_slice(&picture);
    assert!(share.set_picture(
        (width, height),
        Rect::whole((width, height)),
        true,
        Color::Pixels
    ));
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
    assert!(share.set_picture((width, height), narrow, true, Color::Pixels));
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
        !share.set_picture((200, 100), outside, true, Color::Pixels),
        "past the right edge"
    );
    assert!(
        !share.set_picture((200, 100), Rect::whole((200, 100)), true, Color::Pixels),
        "buffer too short"
    );
    assert!(share.find().is_none());
}

// A Retina Mac shares its window as video, every game pixel one 2x2 block of it at even offsets
// under the 56-pixel title bar. Copied as the video's planes and converted here, each game pixel
// gets its own color back, so the engine reads the area as exact, as the app reads a Retina
// capture. Fails if a plane is copied or converted wrong, or the colors are still read as blurred.
#[test]
fn a_retina_share_copied_as_planes_reads_exact_colors() {
    let mut engine = Engine::new();
    engine.start_share();
    let mut shared = Shared::new((1366, 768));
    (shared.title, shared.border, shared.scale) = (28, 0, 2);
    shared.via = Via::Planes(yuv::Format::Nv12, "bt709");
    let steps = GRIND.len() * 2;
    let mut last = Value::Null;
    for step in 0..steps {
        last = shared.tick(&mut engine, step).0;
        assert_eq!(last["error"], Value::Null, "tick {step}: {last}");
    }
    assert_eq!(last["area"], json!({"left": 0, "top": 56, "scale": 2}));
    assert_eq!(last["exact_color"], true, "{last}");
    assert_eq!(last["exp"]["confirmed"], true, "{last}");

    let share = engine.host.runner_mut().backend_mut();
    let window = share.find().unwrap();
    let grab = share.grab(&window, 768).unwrap();
    assert!(!grab.blurred);
    let game = demo::window(steps - 1, true, (1366, 768), 0, 0).2;
    let from = (grab.first_row * 1366 * 4) as usize;
    assert!(
        grab.bgra.len() > 1366 * 4 * 20,
        "the strip's rows came back"
    );
    let worst = grab
        .bgra
        .iter()
        .zip(&game[from..])
        .map(|(a, b)| a.abs_diff(*b))
        .max();
    assert!(
        worst <= Some(2),
        "each game pixel's own color: off by {worst:?}"
    );
}

// Wine can draw the game a pixel off inside its Mac window, so the game's 2x2 blocks start one
// pixel past the area's corner, off the video's own grid. The area is still found, each game
// pixel averaged from its own block, and read, its colors as blurred: through video each block's
// color is shared with its neighbors'. The picture is handed over exact here, as converted video,
// since the test HUD's invented colors don't survive video's blur the way the game's do. Fails if
// blocks are taken from the area's corner, which reads nothing, or if colors are called exact by
// where the area is rather than where the game's blocks are.
#[test]
fn a_retina_share_drawn_a_pixel_off_reads_from_its_own_blocks() {
    let mut engine = Engine::new();
    engine.start_share();
    let mut shared = Shared::new((1366, 768));
    (shared.title, shared.border, shared.scale, shared.off) = (28, 0, 2, true);
    shared.via = Via::Bgra(Color::Blocks);
    let steps = GRIND.len() * 2;
    let mut last = Value::Null;
    for step in 0..steps {
        last = shared.tick(&mut engine, step).0;
        assert_eq!(last["error"], Value::Null, "tick {step}: {last}");
    }
    assert_eq!(last["area"], json!({"left": 0, "top": 56, "scale": 2}));
    assert_eq!(last["exact_color"], false, "{last}");
    assert_eq!(last["exp"]["confirmed"], true, "{last}");
}

// Windows shares the window as video at 1x, the game area at odd offsets under a one-pixel
// border, so each 2x2 block of color spans parts of four game pixels. Strips copied as planes come
// back exactly as the video holds them, and are read as blurred. Fails if an odd-placed strip's
// planes are misplaced, or shared colors are taken as exact.
#[test]
fn a_share_at_1x_copied_as_planes_reads_as_blurred() {
    let mut engine = Engine::new();
    engine.start_share();
    let mut shared = Shared::new((1366, 768));
    // Found in an exact picture first: the invented HUD's one-pixel brackets lose their green to
    // the shared color, where the game's own survive it.
    shared.tick(&mut engine, 0);
    shared.via = Via::Planes(yuv::Format::I420, "smpte170m");
    let (tick, rect) = shared.tick(&mut engine, 1);
    assert_eq!(tick["area"], json!({"left": 1, "top": 31, "scale": 1}));
    assert_eq!(tick["exact_color"], false, "{tick}");
    assert!(rect.height < 800, "a strip: {rect:?}");

    let share = engine.host.runner_mut().backend_mut();
    let window = share.find().unwrap();
    let grab = share.grab(&window, 768).unwrap();
    assert!(grab.blurred);
    let (width, height, picture) = shared.picture(1);
    let video = yuv::Matrix::parse("smpte170m", false).unwrap();
    let planes = yuv::from_bgra(yuv::Format::I420, video, width, height, &picture);
    let mut whole = vec![0; picture.len()];
    assert!(yuv::to_bgra(
        yuv::Format::I420,
        video,
        width,
        height,
        &planes,
        &mut whole
    ));
    let row = 1366 * 4;
    assert!(grab.bgra.len() >= row * 20, "the strip's rows came back");
    for (i, got) in grab.bgra.chunks_exact(row).enumerate() {
        let y = (31 + grab.first_row) as usize + i;
        let from = (y * width as usize + 1) * 4;
        assert_eq!(got, &whole[from..from + row], "game row {}", y - 31);
    }
}

// Each game pixel has its own color when the browser held every pixel's; never when it converted
// video itself; and for video converted here, only when every game pixel covers whole 2x2 blocks.
// Fails if a Retina picture at odd offsets, or a 1x one, is read as exact.
#[test]
fn colors_are_exact_only_where_game_pixels_cover_whole_blocks() {
    let area = |left, top, scale, blocks| Area {
        left,
        top,
        width: 1366,
        height: 768,
        scale,
        blocks,
    };
    let mut share = Share::default();
    for (color, area, blurred) in [
        (Color::Pixels, area(1, 31, 1, (0, 0)), false),
        (Color::Blended, area(0, 56, 2, (0, 0)), true),
        (Color::Blocks, area(0, 56, 2, (0, 0)), false),
        (Color::Blocks, area(1, 56, 2, (0, 0)), true),
        (Color::Blocks, area(0, 57, 2, (0, 0)), true),
        (Color::Blocks, area(0, 30, 1, (0, 0)), true),
        // The game's blocks a pixel off the area's corner: off the video's grid, or back on it.
        (Color::Blocks, area(0, 56, 2, (1, 1)), true),
        (Color::Blocks, area(0, 56, 2, (0, 1)), true),
        (Color::Blocks, area(1, 57, 2, (1, 1)), false),
    ] {
        share.color = color;
        assert_eq!(share.blurred(area), blurred, "{color:?} {area:?}");
    }
}

// The engine converts only the formats and color spaces it knows, and only planes it made room
// for at the size the page says it copied: anything else is refused, so the page copies BGRA
// instead of the engine misreading every row. Fails if Display P3 or HDR video, or a color space
// missing its range, is converted as sRGB.
#[test]
fn planes_it_cannot_convert_are_refused() {
    let mut engine = Engine::new();
    let space = |primaries: &str, transfer: &str, matrix: &str, full: Value| {
        json!({"primaries": primaries, "transfer": transfer, "matrix": matrix, "fullRange": full})
            .to_string()
    };
    let video = space("bt709", "bt709", "bt709", json!(false));
    for (format, space) in [
        ("BGRA", video.clone()),
        ("NV12", space("bt709", "bt709", "rgb", json!(false))),
        ("NV12", space("bt709", "bt709", "bt709", Value::Null)),
        ("NV12", space("smpte432", "bt709", "bt709", json!(false))),
        ("NV12", space("bt2020", "pq", "bt2020-ncl", json!(false))),
        ("NV12", "not json".to_string()),
    ] {
        assert!(
            engine.planes_buffer(format, &space, 10, 10).is_empty(),
            "{format} {space}"
        );
    }
    let plan = engine.planes_buffer("I420", &video, 10, 10);
    assert_eq!(plan[1..], [150, 0, 10, 100, 5, 125, 5]);

    let mut share = Share::default();
    share.start();
    let matrix = yuv::Matrix::parse("bt709", false).unwrap();
    share.planes(yuv::Format::Nv12, matrix, 100, 50);
    assert!(
        !share.set_planes((200, 100), rect(0, 0, 100, 60), true),
        "another size"
    );
    assert!(
        !share.set_planes((200, 100), rect(0, 0, 100, 50), true),
        "no room made"
    );
    share.planes(yuv::Format::Nv12, matrix, 100, 50);
    assert!(share.set_planes((200, 100), rect(0, 0, 100, 50), true));
}
