//! Free Market prices from Cozy Markets, as MesoVibe's price service on mesovibe.com builds them
//! into one file (web/api), and the answers the Prices tab and the price label give from it:
//! search, rows, Biggest moves, an item's detail, its page, and the label for an item tooltip.
//! Each world has its own Free Market, so the file has both, and every answer is for the world the
//! player chose (Windia, Cozy's default, or Zenith). Names come from the game's own item list
//! (engine/data), so a search finds items Cozy doesn't price, with their NPC price. Downloading
//! and keeping the file are each host's own.

use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use mesovibe_engine::game_data::{self, Item};
use mesovibe_engine::recognizers::tooltip::Stats;
use serde::{Deserialize, Serialize};

/// The file format this build reads. A file in another format is left alone: the copy already
/// kept stays in use until an update of MesoVibe can read the new one.
const FORMAT_VERSION: u32 = 1;
/// A file this big isn't the price file (it's under 1 MB), so it isn't parsed.
pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
/// Rows a search shows.
const SEARCH_ROWS: usize = 8;
/// Biggest moves this week: this many up, then this many down.
const MOVERS_EACH: usize = 5;

/// A world's Free Market. Each has its own prices.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum World {
    /// Cozy's default.
    #[default]
    Windia,
    Zenith,
}

// MARK: the file, as the price service builds it (web/api/_lib/prices.js)

#[derive(Deserialize)]
struct FileHead {
    version: u32,
}

#[derive(Deserialize)]
struct PriceFile {
    worlds: FileWorlds,
}

#[derive(Deserialize)]
struct FileWorlds {
    windia: FileWorld,
    zenith: FileWorld,
}

#[derive(Deserialize)]
struct FileWorld {
    /// When Cozy last updated this world's prices, as an ISO time.
    updated_at: String,
    /// The chart's days, oldest first, one for each `history` entry.
    history_days: Vec<String>,
    items: Vec<FileItem>,
    movers: FileMovers,
}

#[derive(Debug, Clone, Deserialize)]
struct FileItem {
    game_id: u32,
    name: String,
    #[serde(default)]
    gender: Option<String>,
    usual: f64,
    #[serde(default)]
    listings: Option<f64>,
    #[serde(default)]
    sales: Option<f64>,
    #[serde(default)]
    url: Option<String>,
    /// The change against the price kept 7 days ago, as a fraction; none until a week is kept.
    #[serde(default)]
    change_7d: Option<f64>,
    #[serde(default)]
    low_7d: Option<f64>,
    #[serde(default)]
    high_7d: Option<f64>,
    /// The usual price on each of `history_days`; none on a day it had none.
    #[serde(default)]
    history: Vec<Option<f64>>,
}

#[derive(Deserialize)]
struct FileMovers {
    up: Vec<FileMover>,
    down: Vec<FileMover>,
}

#[derive(Debug, Clone, Deserialize)]
struct FileMover {
    game_id: u32,
    name: String,
    #[serde(default)]
    gender: Option<String>,
    #[serde(default)]
    price: Option<f64>,
    /// Cozy's own 7-day change, as a fraction.
    #[serde(default)]
    change: Option<f64>,
}

/// A downloaded price file, ready to look things up in.
pub struct Prices {
    windia: WorldPrices,
    zenith: WorldPrices,
}

struct WorldPrices {
    updated_at: String,
    history_days: Vec<String>,
    items: HashMap<u32, FileItem>,
    /// Priced items the game's item list doesn't have (mostly cash-shop items), by their folded
    /// Cozy name, so a search still finds them.
    unlisted: Vec<(String, u32)>,
    /// Names more than one priced item has, such as a men's and a women's version.
    shared: HashSet<String>,
    up: Vec<FileMover>,
    down: Vec<FileMover>,
}

impl From<FileWorld> for WorldPrices {
    fn from(world: FileWorld) -> WorldPrices {
        let mut seen = HashSet::new();
        let shared = world
            .items
            .iter()
            .filter(|item| !seen.insert(item.name.as_str()))
            .map(|item| item.name.clone())
            .collect();
        let unlisted = world
            .items
            .iter()
            .filter(|item| game_item(item.game_id).is_none())
            .map(|item| (fold(&item.name), item.game_id))
            .collect();
        WorldPrices {
            updated_at: world.updated_at,
            history_days: world.history_days,
            items: world
                .items
                .into_iter()
                .map(|item| (item.game_id, item))
                .collect(),
            unlisted,
            shared,
            up: world.movers.up,
            down: world.movers.down,
        }
    }
}

impl Prices {
    fn world(&self, world: World) -> &WorldPrices {
        match world {
            World::Windia => &self.windia,
            World::Zenith => &self.zenith,
        }
    }

    /// When Cozy last updated `world`'s prices, as an ISO time.
    pub fn updated_at(&self, world: World) -> &str {
        &self.world(world).updated_at
    }

    /// The priced items the game's item list doesn't have (cash-shop items, mostly), in either
    /// world, by name with their game ids: the tooltip reader tells them apart from listed items
    /// and names them like any item, so they get a price label too.
    pub fn other_names(&self) -> Vec<(String, Vec<u32>)> {
        let mut by_name: std::collections::BTreeMap<String, Vec<u32>> = Default::default();
        for item in [&self.windia, &self.zenith]
            .iter()
            .flat_map(|world| world.items.values())
            .filter(|item| game_item(item.game_id).is_none())
        {
            by_name
                .entry(item.name.clone())
                .or_default()
                .push(item.game_id);
        }
        by_name
            .into_iter()
            .map(|(name, mut ids)| {
                ids.sort_unstable();
                ids.dedup();
                (name, ids)
            })
            .collect()
    }
}

/// Reads a price file. An error, in plain words, for one that isn't a price file this build reads.
pub fn parse(bytes: &[u8]) -> Result<Prices, String> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err("The price file is too big to be the price file.".into());
    }
    let head: FileHead = serde_json::from_slice(bytes)
        .map_err(|e| format!("The price file isn't one MesoVibe can read: {e}"))?;
    if head.version != FORMAT_VERSION {
        return Err(format!(
            "The price file is in format {}; this MesoVibe reads format {FORMAT_VERSION}. An update of MesoVibe reads it.",
            head.version
        ));
    }
    let file: PriceFile = serde_json::from_slice(bytes)
        .map_err(|e| format!("The price file isn't one MesoVibe can read: {e}"))?;
    Ok(Prices {
        windia: file.worlds.windia.into(),
        zenith: file.worlds.zenith.into(),
    })
}

// MARK: answers for the panel

/// One item in a list: search results, Recently checked and Biggest moves.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: u32,
    /// The game's own name for it.
    pub name: String,
    /// "Men's" or "Women's", for an item the game names the same for both.
    pub gender: Option<&'static str>,
    /// The usual Free Market price; none when Cozy has none.
    pub usual: Option<f64>,
    /// The change over the week, as a fraction.
    pub change: Option<f64>,
    /// What an NPC shop pays for one.
    pub npc: Option<u32>,
}

/// A search's rows, best first, and how many items matched in all.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Search {
    pub rows: Vec<Row>,
    pub total: usize,
}

/// Biggest moves this week.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Movers {
    pub up: Vec<Row>,
    pub down: Vec<Row>,
}

/// Everything the item detail shows.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub id: u32,
    pub name: String,
    pub gender: Option<&'static str>,
    pub usual: Option<f64>,
    pub change: Option<f64>,
    pub low_7d: Option<f64>,
    pub high_7d: Option<f64>,
    /// Sales and listings Cozy counted this week.
    pub sales: Option<f64>,
    pub listings: Option<f64>,
    pub npc: Option<u32>,
    /// It can't be traded, so it never has a Free Market price.
    pub untradeable: bool,
    /// The usual price on each of `history_days`, oldest first.
    pub history: Vec<Option<f64>>,
    pub history_days: Vec<String>,
    /// Cozy has a page for it ("Open on Cozy Markets").
    pub page: bool,
}

/// Cozy's word for an item's version, as the panel shows it. Anything else isn't shown.
fn gender_label(gender: Option<&str>) -> Option<&'static str> {
    match gender?.trim().to_ascii_lowercase().as_str() {
        "m" | "male" | "men" | "mens" | "men's" => Some("Men's"),
        "f" | "w" | "female" | "women" | "womens" | "women's" => Some("Women's"),
        _ => None,
    }
}

/// The game's item, by id.
fn game_item(id: u32) -> Option<&'static Item> {
    let items = game_data::items();
    items
        .binary_search_by_key(&id, |item| item.id)
        .ok()
        .map(|at| &items[at])
}

/// Lowercase, with runs of spaces made one, for matching what the player typed.
fn fold(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Every game item's folded name, in `game_data::items()` order.
fn folded_names() -> &'static [String] {
    static FOLDED: OnceLock<Vec<String>> = OnceLock::new();
    FOLDED.get_or_init(|| {
        game_data::items()
            .iter()
            .map(|item| fold(item.name))
            .collect()
    })
}

/// How well `name` fits `query`, both folded: the whole name, its start, a word's start, or
/// anywhere in it. `None` when it doesn't.
fn fit(name: &str, query: &str) -> Option<u8> {
    if name == query {
        return Some(0);
    }
    if name.starts_with(query) {
        return Some(1);
    }
    let word_start = name
        .match_indices(query)
        .any(|(at, _)| at > 0 && !name.as_bytes()[at - 1].is_ascii_alphanumeric());
    if word_start {
        Some(2)
    } else if name.contains(query) {
        Some(3)
    } else {
        None
    }
}

/// Names the game gives more than one item.
fn game_shared_names() -> &'static HashSet<&'static str> {
    static SHARED: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SHARED.get_or_init(|| {
        let mut seen = HashSet::new();
        game_data::items()
            .iter()
            .filter(|item| !seen.insert(item.name))
            .map(|item| item.name)
            .collect()
    })
}

/// The weekly change shown for an item: the service's own, or Cozy's when the item is one of the
/// week's movers and the service hasn't kept a week of prices yet.
fn change_of(world: &WorldPrices, id: u32) -> Option<f64> {
    world
        .items
        .get(&id)
        .and_then(|item| item.change_7d)
        .or_else(|| {
            world
                .up
                .iter()
                .chain(&world.down)
                .find(|mover| mover.game_id == id)
                .and_then(|mover| mover.change)
        })
}

fn row(prices: Option<&Prices>, world: World, id: u32) -> Option<Row> {
    let game = game_item(id);
    let world = prices.map(|prices| prices.world(world));
    let priced = world.and_then(|world| world.items.get(&id));
    let name = game
        .map(|item| item.name.to_string())
        .or_else(|| priced.map(|item| item.name.clone()))?;
    // "Men's" or "Women's" only tells two items apart, so it shows only where a name is shared.
    let shared = game_shared_names().contains(name.as_str())
        || world.is_some_and(|world| world.shared.contains(&name));
    Some(Row {
        id,
        gender: if shared {
            gender_label(priced.and_then(|item| item.gender.as_deref()))
        } else {
            None
        },
        name,
        usual: priced.map(|item| item.usual),
        change: world.and_then(|world| change_of(world, id)),
        npc: game.and_then(|item| item.sell),
    })
}

/// The items whose names fit `query`, best first: the closest fit, then those with a Free Market
/// price, then the shortest name. Quest items without a price are left out: they can't be sold.
/// Priced items the game's list doesn't have are found by Cozy's name for them.
pub fn search(prices: Option<&Prices>, world: World, query: &str) -> Search {
    let query = fold(query);
    if query.is_empty() {
        return Search {
            rows: Vec::new(),
            total: 0,
        };
    }
    let priced = |id: u32| prices.is_some_and(|prices| prices.world(world).items.contains_key(&id));
    let mut found: Vec<(u8, bool, usize, u32)> = game_data::items()
        .iter()
        .zip(folded_names())
        .filter_map(|(item, name)| {
            let fit = fit(name, &query)?;
            let has_price = priced(item.id);
            (has_price || !item.quest).then_some((fit, !has_price, name.len(), item.id))
        })
        .collect();
    if let Some(prices) = prices {
        found.extend(
            prices
                .world(world)
                .unlisted
                .iter()
                .filter_map(|(name, id)| Some((fit(name, &query)?, false, name.len(), *id))),
        );
    }
    found.sort_unstable();
    Search {
        total: found.len(),
        rows: found
            .iter()
            .take(SEARCH_ROWS)
            .filter_map(|&(.., id)| row(prices, world, id))
            .collect(),
    }
}

/// Rows for these items, in this order, leaving out any neither the game nor the prices have.
pub fn rows(prices: Option<&Prices>, world: World, ids: &[u32]) -> Vec<Row> {
    ids.iter()
        .filter_map(|&id| row(prices, world, id))
        .collect()
}

/// Cozy's biggest moves this week, the game's items only.
pub fn movers(prices: Option<&Prices>, world: World) -> Movers {
    let Some(file) = prices else {
        return Movers {
            up: Vec::new(),
            down: Vec::new(),
        };
    };
    let list = |movers: &[FileMover]| -> Vec<Row> {
        movers
            .iter()
            .filter_map(|mover| {
                let mut row = row(prices, world, mover.game_id).or_else(|| {
                    Some(Row {
                        id: mover.game_id,
                        name: mover.name.clone(),
                        gender: None,
                        usual: None,
                        change: None,
                        npc: None,
                    })
                })?;
                row.usual = row.usual.or(mover.price);
                row.change = mover.change.or(row.change);
                row.gender = row.gender.or(gender_label(mover.gender.as_deref()));
                Some(row)
            })
            .take(MOVERS_EACH)
            .collect()
    };
    let world = file.world(world);
    Movers {
        up: list(&world.up),
        down: list(&world.down),
    }
}

/// One item's detail, or `None` when neither the game nor Cozy has it.
pub fn detail(prices: Option<&Prices>, world: World, id: u32) -> Option<Detail> {
    let base = row(prices, world, id)?;
    let world = prices.map(|prices| prices.world(world));
    let priced = world.and_then(|world| world.items.get(&id));
    Some(Detail {
        id,
        name: base.name,
        gender: base.gender,
        usual: base.usual,
        change: base.change,
        low_7d: priced.and_then(|item| item.low_7d),
        high_7d: priced.and_then(|item| item.high_7d),
        sales: priced.and_then(|item| item.sales),
        listings: priced.and_then(|item| item.listings),
        npc: base.npc,
        untradeable: game_item(id).is_some_and(|item| item.untradeable),
        history: priced.map(|item| item.history.clone()).unwrap_or_default(),
        history_days: world
            .map(|world| world.history_days.clone())
            .unwrap_or_default(),
        page: priced
            .and_then(|item| item.url.as_deref())
            .is_some_and(cozy_page),
    })
}

/// An address on Cozy Markets, made only of characters a link needs. The panel can open only
/// these, so a damaged or altered price file can't send the browser anywhere else.
fn cozy_page(url: &str) -> bool {
    url.starts_with("https://cozy.markets/")
        && url.len() <= 512
        && url
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._~/%?=&+:#".contains(&b))
}

/// The page to open for "Open on Cozy Markets": the item's own, or Cozy's front page for the
/// credit line (`id` none).
pub fn page(prices: Option<&Prices>, world: World, id: Option<u32>) -> Option<String> {
    let Some(id) = id else {
        return Some("https://cozy.markets/".to_string());
    };
    let url = prices?.world(world).items.get(&id)?.url.as_deref()?;
    cozy_page(url).then(|| url.to_string())
}

// MARK: the label over the game

/// Prices this old turn the label's figures muted, with their date; older than `TOO_OLD_MS`
/// there's no label at all.
const STALE_MS: u64 = 12 * 60 * 60 * 1000;
const TOO_OLD_MS: u64 = 7 * 24 * 60 * 60 * 1000;

/// What the price label says for the item the player points at.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelView {
    /// The item's name, for the browser version's pop-out: over the game, the label sits under the
    /// tooltip that says it.
    pub name: String,
    /// The usual Free Market price, or none: then `npc` stands in, with "No Free Market price".
    pub usual: Option<f64>,
    pub change: Option<f64>,
    pub npc: Option<u32>,
    /// The world's name, for the credit row ("Windia · Cozy Markets").
    pub world: &'static str,
    /// When the prices were updated, in epoch milliseconds, once they're old: the figures turn
    /// muted and the credit row says "from Nov 23".
    pub old_since_ms: Option<u64>,
    /// This copy can't be traded (the game's "Untradable" notice): the price is what tradable
    /// copies sell for, so it's muted and says so.
    pub untradable: bool,
    /// This copy is scrolled or has stats off the item's base: the price is what plain copies
    /// sell for, so it's muted and says how this one differs.
    pub stats: Stats,
}

/// The label for the items a tooltip names (one, or a few the game names alike), from prices
/// downloaded at least `now_ms - TOO_OLD_MS`: `None` when there's nothing honest to show (no
/// price and no NPC price, prices too old or never downloaded, or several of the items priced,
/// which would be a guess).
pub fn label(prices: Option<&Prices>, world: World, ids: &[u32], now_ms: u64) -> Option<LabelView> {
    let file = prices?;
    let updated = utc_ms(&file.world(world).updated_at)?;
    let age = now_ms.saturating_sub(updated);
    if age > TOO_OLD_MS {
        return None;
    }
    let rows: Vec<Row> = ids
        .iter()
        .filter_map(|&id| row(prices, world, id))
        .collect();
    let priced: Vec<&Row> = rows.iter().filter(|r| r.usual.is_some()).collect();
    let (name, usual, change, npc) = match priced.as_slice() {
        [one] => (&one.name, one.usual, one.change, one.npc),
        [] => {
            // No Free Market price: what an NPC shop pays, when every item named so pays the same.
            let first = rows.first()?;
            let npc = first.npc?;
            if rows.iter().any(|r| r.npc != Some(npc)) {
                return None;
            }
            (&first.name, None, None, Some(npc))
        }
        _ => return None,
    };
    Some(LabelView {
        name: name.clone(),
        usual,
        change,
        npc,
        world: match world {
            World::Windia => "Windia",
            World::Zenith => "Zenith",
        },
        old_since_ms: (age >= STALE_MS).then_some(updated),
        untradable: false,
        stats: Stats::Plain,
    })
}

/// Epoch milliseconds for a UTC time written `2026-11-25T18:08:59.000Z` (the price file's form).
fn utc_ms(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let num = |r: std::ops::Range<usize>| text.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let millis = match b[19] {
        b'.' => {
            let end = text[20..]
                .find(|c: char| !c.is_ascii_digit())
                .map_or(text.len(), |i| 20 + i);
            let frac = &text[20..end];
            let ms: i64 = format!("{:0<3}", &frac[..frac.len().min(3)]).parse().ok()?;
            if &text[end..] != "Z" {
                return None;
            }
            ms
        }
        b'Z' if b.len() == 20 => 0,
        _ => return None,
    };
    // Days since 1970-01-01, by the civil-from-days algorithm run backwards.
    let (y, m) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000 + millis).ok()
}

/// A sample price file for tests, here and in the hosts' own price tests.
#[cfg(any(test, feature = "test-support"))]
pub mod test_support {
    /// Real game items: Ilbi Throwing Stars and Work Gloves are priced; Red Potion has only an NPC
    /// price here. The numbers are made up.
    pub fn sample_file() -> String {
        let item = |id: u32, name: &str, usual: f64, change: Option<f64>| {
            serde_json::json!({
                "game_id": id, "item_id": id, "name": name, "gender": null, "usual": usual,
                "basis": "listed", "window": "week", "listings": 40, "sales": 12,
                "url": format!("https://cozy.markets/items/{id}"),
                "change_7d": change, "low_7d": usual * 0.9, "high_7d": usual,
                "history": [usual * 0.8, null, usual],
            })
        };
        let gendered = |mut item: serde_json::Value, gender: &str| {
            item["gender"] = gender.into();
            item
        };
        let world = |scale: f64| {
            serde_json::json!({
                "updated_at": "2026-11-25T18:08:59.000Z",
                "next_update_at": "2026-11-26T00:00:00.000Z",
                "history_days": ["2026-11-23", "2026-11-24", "2026-11-25"],
                "items": [
                    item(2070006, "Ilbi Throwing Stars", 21_000_000.0 * scale, Some(0.08)),
                    item(1082000, "Work Gloves", 1_500_000.0 * scale, None),
                    gendered(item(1060008, "Red Cloth Pants", 1_000.0 * scale, None), "men"),
                    gendered(item(1061009, "Red Cloth Pants", 1_750.0 * scale, None), "women"),
                    gendered(item(1050000, "Beige Plain Robe", 2_500.0 * scale, None), "men"),
                    item(9_999_999, "Sparkly Cash Hat", 300_000.0 * scale, None),
                ],
                "movers": {
                    "up": [{ "game_id": 1082000, "item_id": 1, "name": "Work Gloves", "gender": null, "price": 1_500_000.0 * scale, "change": 0.25, "url": "u" }],
                    "down": [{ "game_id": 2070006, "item_id": 2, "name": "Ilbi Throwing Stars", "gender": null, "price": 21_000_000.0 * scale, "change": -0.03, "url": "u" }],
                },
            })
        };
        serde_json::json!({
            "version": 1,
            "source": "Cozy Markets",
            "built_at": "2026-11-25T18:15:00.000Z",
            "worlds": { "windia": world(1.0), "zenith": world(0.5) },
        })
        .to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::test_support::sample_file;
    use super::*;

    const HOUR: u64 = 60 * 60 * 1000;
    const MINUTE: u64 = 60 * 1000;
    /// 2026-11-25T00:00:00Z.
    const DAY_START: u64 = 1_795_564_800_000;

    fn sample() -> Prices {
        parse(sample_file().as_bytes()).expect("the sample parses")
    }

    // The service's file reads into both worlds. Fails if a world is mixed up with the other, a
    // field is lost, or the change isn't the service's.
    #[test]
    fn a_price_file_reads_into_both_worlds() {
        let prices = sample();
        let ilbi = detail(Some(&prices), World::Windia, 2070006).expect("Ilbi");
        assert_eq!(ilbi.usual, Some(21_000_000.0));
        assert_eq!(ilbi.change, Some(0.08));
        assert_eq!(
            ilbi.history,
            vec![Some(16_800_000.0), None, Some(21_000_000.0)]
        );
        assert_eq!(ilbi.history_days.len(), 3);
        assert_eq!((ilbi.sales, ilbi.listings), (Some(12.0), Some(40.0)));
        assert!(ilbi.page);
        let zenith = detail(Some(&prices), World::Zenith, 2070006).expect("Ilbi on Zenith");
        assert_eq!(zenith.usual, Some(10_500_000.0));
    }

    // A file in another format, or one that isn't JSON, is refused with words to show, so the
    // copy kept stays in use. Fails if a newer format is read as this one.
    #[test]
    fn a_file_in_another_format_is_refused() {
        let newer = sample_file().replacen("\"version\":1", "\"version\":2", 1);
        let words = parse(newer.as_bytes()).err().expect("refused");
        assert!(words.contains("format 2"), "{words}");
        assert!(parse(b"<html>").is_err());
        assert!(parse(b"{\"version\":1}").is_err(), "no worlds");
    }

    // Search finds the game's items by name, closest first, priced before unpriced, with NPC
    // prices for items Cozy doesn't list. Fails if a word in the middle isn't found, the order
    // drifts, or a quest item without a price shows up.
    #[test]
    fn search_finds_game_items_closest_first() {
        let prices = sample();
        let found = search(Some(&prices), World::Windia, "  WORK   gloves ");
        assert_eq!(found.rows[0].name, "Work Gloves");
        assert_eq!(found.rows[0].usual, Some(1_500_000.0));
        let stars = search(Some(&prices), World::Windia, "throwing");
        assert!(stars.total > 1, "every kind of throwing star");
        assert_eq!(
            stars.rows[0].name, "Ilbi Throwing Stars",
            "the priced one first"
        );
        let potion = search(Some(&prices), World::Windia, "red potion");
        assert_eq!(potion.rows[0].name, "Red Potion");
        assert_eq!(potion.rows[0].usual, None, "Cozy doesn't price it here");
        assert!(potion.rows[0].npc.is_some(), "an NPC price instead");
        assert!(search(Some(&prices), World::Windia, "  ").rows.is_empty());
        let no_prices = search(None, World::Windia, "work gloves");
        assert_eq!(
            no_prices.rows[0].usual, None,
            "still found before any download"
        );
        for row in &search(Some(&prices), World::Windia, "e").rows {
            let item = game_item(row.id).unwrap();
            assert!(
                !item.quest || row.usual.is_some(),
                "{} is a quest item",
                row.name
            );
        }
        assert!(search(Some(&prices), World::Windia, "e").rows.len() <= SEARCH_ROWS);
    }

    // Biggest moves use Cozy's weekly change, and an item that's a mover shows that change in
    // its row while the service hasn't kept a week yet. Fails if the movers lose their change or
    // the two lists disagree.
    #[test]
    fn movers_carry_cozys_weekly_change() {
        let prices = sample();
        let moves = movers(Some(&prices), World::Windia);
        assert_eq!(moves.up[0].name, "Work Gloves");
        assert_eq!(moves.up[0].change, Some(0.25));
        assert_eq!(moves.down[0].change, Some(-0.03));
        let gloves = rows(Some(&prices), World::Windia, &[1082000]);
        assert_eq!(
            gloves[0].change,
            Some(0.25),
            "no week kept yet: Cozy's change"
        );
        assert!(movers(None, World::Windia).up.is_empty());
    }

    // Only Cozy pages open from the panel. Fails if a changed price file could open any other
    // address.
    #[test]
    fn only_cozy_pages_open() {
        assert!(cozy_page("https://cozy.markets/items/2070006?world=zenith"));
        assert!(!cozy_page("https://cozy.markets.evil.example/x"));
        assert!(!cozy_page("http://cozy.markets/items/1"));
        assert!(!cozy_page("https://cozy.markets/a b"));
        assert!(!cozy_page("https://cozy.markets/\"onclick"));
        let prices = sample();
        assert_eq!(
            page(Some(&prices), World::Windia, Some(2070006)).as_deref(),
            Some("https://cozy.markets/items/2070006")
        );
        assert_eq!(page(Some(&prices), World::Windia, Some(2000000)), None);
        assert_eq!(
            page(None, World::Windia, None).as_deref(),
            Some("https://cozy.markets/")
        );
    }

    // An item the game's list doesn't have (a cash-shop item, say) is still found by Cozy's name.
    // Fails if search covers only the game's list.
    #[test]
    fn search_finds_priced_items_the_game_list_lacks() {
        let prices = sample();
        let found = search(Some(&prices), World::Windia, "sparkly");
        assert_eq!(found.total, 1);
        assert_eq!(found.rows[0].name, "Sparkly Cash Hat");
        assert_eq!(
            (found.rows[0].usual, found.rows[0].npc),
            (Some(300_000.0), None)
        );
        assert!(search(None, World::Windia, "sparkly").rows.is_empty());
    }

    // "Men's" and "Women's" tell apart items that share a name, and stay off items that don't.
    // Fails if every gendered item is labelled, or a pair isn't.
    #[test]
    fn gender_shows_only_where_a_name_is_shared() {
        let prices = sample();
        let pants = search(Some(&prices), World::Windia, "red cloth pants");
        let labels: Vec<_> = pants.rows.iter().map(|row| row.gender).collect();
        assert_eq!(labels, vec![Some("Men's"), Some("Women's")]);
        let robe = search(Some(&prices), World::Windia, "beige plain robe");
        assert_eq!(robe.rows[0].gender, None);
    }

    #[test]
    fn genders_read_in_cozys_words() {
        assert_eq!(gender_label(Some("male")), Some("Men's"));
        assert_eq!(gender_label(Some("F")), Some("Women's"));
        assert_eq!(gender_label(Some("both")), None);
        assert_eq!(gender_label(None), None);
    }

    // The label page picks the word for a copy that isn't plain by these names (ui/src/ipc.ts).
    // Fails if a rename on one side leaves a scrolled copy's price looking like a plain one's.
    #[test]
    fn the_label_names_a_copys_stats_as_the_page_reads_them() {
        let names: Vec<serde_json::Value> = [
            Stats::Plain,
            Stats::Scrolled,
            Stats::Above,
            Stats::Below,
            Stats::Mixed,
        ]
        .iter()
        .map(|s| serde_json::to_value(s).unwrap())
        .collect();
        assert_eq!(names, ["plain", "scrolled", "above", "below", "mixed"]);
    }

    // The label shows the usual price and the week's move with the world, and dates old prices;
    // with no market price it shows what an NPC pays; too-old prices, no prices, or several
    // priced items named alike show nothing. Fails if the label could show a guess or a price too
    // old to trust.
    #[test]
    fn the_label_says_the_price_or_honestly_nothing() {
        let file = sample();
        let updated = utc_ms("2026-11-25T18:08:59.000Z").unwrap();
        let fresh = label(Some(&file), World::Windia, &[2070006], updated + HOUR).unwrap();
        assert_eq!(
            (fresh.usual, fresh.change, fresh.world, fresh.old_since_ms),
            (Some(21_000_000.0), Some(0.08), "Windia", None)
        );
        assert_eq!(fresh.name, "Ilbi Throwing Stars");
        let zenith = label(Some(&file), World::Zenith, &[2070006], updated + HOUR).unwrap();
        assert_eq!((zenith.usual, zenith.world), (Some(10_500_000.0), "Zenith"));
        let old = label(Some(&file), World::Windia, &[2070006], updated + 13 * HOUR).unwrap();
        assert_eq!(old.old_since_ms, Some(updated));
        assert_eq!(
            label(
                Some(&file),
                World::Windia,
                &[2070006],
                updated + 8 * 24 * HOUR
            ),
            None,
            "a week old"
        );
        assert_eq!(
            label(None, World::Windia, &[2070006], updated),
            None,
            "never downloaded"
        );
        // Red Potion: no Free Market price, an NPC price.
        let npc = label(Some(&file), World::Windia, &[2000000], updated).unwrap();
        assert_eq!(
            (npc.usual, npc.npc),
            (None, game_item(2000000).and_then(|i| i.sell))
        );
        assert!(npc.npc.is_some());
        assert_eq!(npc.name, "Red Potion");
        // Two items named alike, both priced: which one is a guess.
        assert_eq!(
            label(Some(&file), World::Windia, &[1060008, 1061009], updated),
            None
        );
        // Of two named alike, one priced: that one.
        let one = label(Some(&file), World::Windia, &[1082000, 2000000], updated).unwrap();
        assert_eq!(one.usual, Some(1_500_000.0));
    }

    // The price file's times read as epoch milliseconds, and anything else doesn't. Fails if
    // the label's age is worked out wrong.
    #[test]
    fn price_file_times_read_as_epoch_milliseconds() {
        assert_eq!(utc_ms("2026-11-25T00:00:00.000Z"), Some(DAY_START));
        assert_eq!(utc_ms("2026-11-25T00:00:00Z"), Some(DAY_START));
        assert_eq!(
            utc_ms("2026-11-25T18:08:59.5Z"),
            Some(DAY_START + 18 * HOUR + 8 * MINUTE + 59_500)
        );
        assert_eq!(utc_ms("1970-01-01T00:00:00.000Z"), Some(0));
        for bad in [
            "",
            "2026-11-25",
            "2026-13-25T00:00:00Z",
            "2026-11-25T00:00:00+01:00",
            "yesterday",
        ] {
            assert_eq!(utc_ms(bad), None, "{bad}");
        }
    }

    // The cash-shop items the price file prices but the game's item list doesn't have, with their
    // ids, for the tooltip reader to name. Fails if a listed item, a duplicate or a missing id gets in.
    #[test]
    fn other_names_are_the_priced_items_the_item_list_lacks() {
        assert_eq!(
            sample().other_names(),
            vec![("Sparkly Cash Hat".to_string(), vec![9_999_999])]
        );
    }
}
