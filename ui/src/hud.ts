// The app's mini-HUD window: the card (hudcard.ts) over a corner of the game, for when the panel
// has no room beside the game window. The host places it, keeps it click-through and never lets it
// take the keyboard (app/src/dock.rs).
import { HudCard } from "./hudcard.js";
import { connectHud } from "./ipc.js";
import { applyLook } from "./look.js";

async function boot(): Promise<void> {
  const host = await connectHud();
  const card = new HudCard();
  card.mount(document.getElementById("hud") as HTMLElement);
  // The look /look.js started with may be out of date; the app has the player's choice. A change
  // heard while that answer is on its way is newer than the answer, so it wins. The card keeps
  // what it's told for the next time it opens, for a player who never opens the panel.
  let heard = false;
  void host.onLook((look) => {
    heard = true;
    applyLook(look, true);
  });
  void host.look().then((look) => {
    if (!heard) applyLook(look, true);
  });
  void host.onStatus((status) => card.heardStatus(status));
  void host.onSummary((summary) => card.heardSummary(summary));
  card.heardSummary(await host.latestSummary());
}

void boot();
