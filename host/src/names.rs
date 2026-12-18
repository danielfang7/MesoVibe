//! Pictures of game text MesoVibe can't read as words, kept by the key the engine gives each
//! name's exact shape (a map's `map_key`), so Past sessions can show a map's name long after it
//! was on screen. Each host keeps them on the device its own way, from what [`NamePictures::saved`]
//! gives; nothing leaves it.
//!
//! What's saved is bounded: past [`MAX_BYTES`] the pictures seen longest ago go first, and their
//! rows show "Name not available" until the name is seen again.

use std::collections::BTreeMap;

use mesovibe_engine::recognizers::NamePicture;
use serde::{Deserialize, Serialize};

use crate::chat::coverage_png;

/// The most the pictures may take when saved, as JSON.
pub const MAX_BYTES: usize = 4 * 1024 * 1024;

/// One name's picture, as the panel draws it: a PNG data URL, white with the text as alpha.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub width: u32,
    pub height: u32,
    pub png: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    #[serde(flatten)]
    picture: Picture,
    /// When the name was last on screen, in milliseconds since the epoch.
    seen_ms: u64,
}

/// The pictures as saved.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Saved {
    version: u32,
    names: BTreeMap<String, Kept>,
}

/// The pictures kept, by name key.
#[derive(Debug, Default)]
pub struct NamePictures {
    names: BTreeMap<String, Kept>,
}

impl From<Saved> for NamePictures {
    fn from(saved: Saved) -> NamePictures {
        NamePictures { names: saved.names }
    }
}

impl NamePictures {
    /// Keeps the picture of a name on screen at `now_ms`: true when it's new, and the pictures
    /// should be saved. A name already kept is only marked seen, and saved with the next new one.
    pub fn remember(
        &mut self,
        key: &str,
        picture: &NamePicture,
        now_ms: u64,
    ) -> Result<bool, String> {
        if let Some(kept) = self.names.get_mut(key) {
            kept.seen_ms = now_ms;
            return Ok(false);
        }
        let png = coverage_png(picture.width, picture.height, &picture.coverage)
            .ok_or("the picture couldn't be encoded")?;
        let kept = Kept {
            picture: Picture {
                width: picture.width,
                height: picture.height,
                png,
            },
            seen_ms: now_ms,
        };
        self.names.insert(key.to_string(), kept);
        Ok(true)
    }

    /// The pictures as JSON to save, within [`MAX_BYTES`]: the ones seen longest ago are dropped
    /// first, here as well as in what's saved.
    pub fn saved(&mut self) -> Result<Vec<u8>, String> {
        loop {
            let saved = Saved {
                version: 1,
                names: std::mem::take(&mut self.names),
            };
            let bytes = serde_json::to_vec(&saved).map_err(|e| e.to_string())?;
            self.names = saved.names;
            if bytes.len() <= MAX_BYTES || self.names.len() <= 1 {
                return Ok(bytes);
            }
            let oldest = self
                .names
                .iter()
                .min_by_key(|(_, kept)| kept.seen_ms)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                self.names.remove(&oldest);
            }
        }
    }

    /// The pictures kept for `keys`; a key with none is left out.
    pub fn pictures(&self, keys: &[String]) -> BTreeMap<String, Picture> {
        keys.iter()
            .filter_map(|key| Some((key.clone(), self.names.get(key)?.picture.clone())))
            .collect()
    }
}
