<p align="center"><img src="app/icons/128x128@2x.png" alt="MesoVibe" width="96" height="96"></p>

# MesoVibe [![CI](https://github.com/danielfang7/MesoVibe/actions/workflows/ci.yml/badge.svg)](https://github.com/danielfang7/MesoVibe/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/danielfang7/MesoVibe)](https://github.com/danielfang7/MesoVibe/releases/latest)

MesoVibe is a free, open-source companion for MapleStory Classic World. It reads the game window the way a stream viewer sees it and shows your EXP per hour, time to level, the mesos you pick up and what shops pay for your loot, what you spend on potions, your sessions map by map and your chat, in a panel beside the game or a small overlay on it.

A session pauses on its own after a minute with no EXP, from your last kill, and your next kill picks it up again. Leave the map and gain no EXP for a minute, and it ends from when you left, so a session you forgot to end doesn't count the time after it. You can turn this off in Settings.

MesoVibe opens in a bright Light look made to sit beside the game. Settings > Display has a Dark look for late nights; the price label keeps the game tooltip's navy in both.

## Download

Get the installer from the [latest release](https://github.com/danielfang7/MesoVibe/releases/latest). It has everything MesoVibe needs, and MesoVibe updates itself after that.

- **macOS** 12.3 or later, Apple silicon: open `MesoVibe.dmg` and drag MesoVibe to Applications.
- **Windows** 10 (1903) or later: run `MesoVibe-Setup.exe`. It isn't code-signed yet, so Windows may warn first: choose "More info", then "Run anyway".

Every release lists its files' checksums in `SHA256SUMS`. Step-by-step setup for both, including the Mac's Screen Recording permission, and a guide to each feature are in the [Docs](https://mesovibe.com/docs/).

## Fair play

MesoVibe only looks at the game window, through the operating system's screen capture. It never sends input to the game, never reads or writes the game's memory or files, never injects code, and never touches its network traffic. Changes that would do any of these are not accepted.

MesoVibe reads your HP and MP numbers and your quick slots to count the potions you drink, and never drinks one for you.

With "Prices next to item tooltips" on, MesoVibe reads the name in the game's item tooltip when you point at an item in your inventory, equipment window, an NPC shop or storage, and shows its Free Market price just under the tooltip in a window of its own that clicks go through. That includes the cash items Cozy Markets prices; a copy the game marks "Untradable" says so. Cozy Markets' price is for a plain copy, so on a scrolled equip, or one with stats above or below the item's base, the label mutes the price and says which. MesoVibe starts from letter shapes drawn from Liberation Sans, a free font close to the game's, so it can name many items from the first tooltip. It learns the game's own letters on your computer from the bundled item list and the items you point at, and while a name is still being learned the label says so. If a name stays unread, the Prices tab lists what it could be: picking one there teaches MesoVibe that name. Nothing is sent anywhere.

A few times a day MesoVibe downloads Free Market prices from mesovibe.com, one file built from [Cozy Markets](https://cozy.markets) prices. The request carries nothing about you or the game; the server sees your IP address, as any website does. Cozy Markets isn't part of MesoVibe and doesn't endorse it.

MesoVibe is not affiliated with or endorsed by Nexon. MapleStory is a trademark of Nexon.

## Project layout

- [engine](engine/) - screen capture and the recognizers that read the game's EXP bar, HP and MP numbers, chat, map name and the meso total in the inventory, shop and storage windows and the quick slots (a pickup-notice reader is in the code but not used at present), plus the bundled item and map data in [engine/data](engine/data/)
- [app](app/) - the Tauri desktop app: windows, tray, settings, session storage and updates
- [ui](ui/) - the panel, the mini-HUD and the chat overlay
- [sdk](sdk/) - the plugin API, `@mesovibe/sdk`
- [plugins](plugins/) - first-party plugins, starting with the Session Tracker
- [tools](tools/) - capture helpers for developing recognizers, and the icon generator
- [scripts](scripts/) - build checks, tests and release scripts
- [web](web/) - the project website at mesovibe.com: static files with no build step, deployed by Vercel from `main` (the Vercel project's Root Directory is `web`; headers and the price job's schedule are in [web/vercel.json](web/vercel.json)). [web/api](web/api/) is the price service: every 6 hours it fetches Free Market prices from [Cozy Markets](https://cozy.markets), keeps the last good copy if anything looks wrong, and serves one price file at `/api/prices`. The Cozy key stays on the server.

## Building from source

This is only needed to work on MesoVibe itself. You need Rust stable ([rustup](https://rustup.rs)), Node 24 and pnpm 12. On Windows, also the Visual Studio Build Tools with the C++ workload.

```sh
pnpm install
pnpm build
pnpm tauri dev
```

`pnpm tauri build` makes a release build. Releases are signed and published as described in [docs/RELEASING.md](docs/RELEASING.md).

### License

MesoVibe is licensed under the BSD 2-clause license. See [LICENSE](LICENSE).

The tooltip reader's starting letter shapes in [engine/data](engine/data/) are drawn from Liberation Sans Bold, licensed under the [SIL Open Font License 1.1](engine/data/LiberationSans-OFL.txt). Nothing in them comes from the game.

The game pictures in [web/img](web/img/), the game window, an item tooltip and the map name in the panel's screenshots, are from MapleStory Classic World and belong to Nexon; that license doesn't cover them. They're on the website only to show what MesoVibe reads and shows, with names and chat blurred.

### Game data

Item and map names, inventory tabs and NPC sell prices come from [OSMS Data Explorer](https://osmsdataexplorer.com), licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). MesoVibe ships a trimmed copy in [engine/data](engine/data/), so it never downloads game data while you play. The HP Meat restores and the MP Lemon restores come from the same data; what Orange, White and Blue Potions restore, and every counted potion's shop price, were checked in the game. MapleStory names and other game content are © Nexon.

## Contribute and develop

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for how to build, test and submit changes. To report a security issue, see [SECURITY.md](.github/SECURITY.md).
