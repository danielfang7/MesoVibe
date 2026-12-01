// The panel's and the mini-HUD's look, put on the page before it's first drawn, from what the panel
// or the mini-HUD last saved in this browser storage, so a player in Dark never sees a bright flash
// as a window opens. The settings file holds the real choice: the panel corrects this from it as soon
// as it has its settings, and the mini-HUD asks the app. Anything but "dark" is the Light look.
// A plain script, not a module, so it runs before the stylesheet and the page's own code.
(function () {
  var look = "light";
  try {
    if (window.localStorage.getItem("mesovibe.look") === "dark") look = "dark";
  } catch (error) {
    // Storage turned off or unreadable: Light until the settings arrive.
  }
  document.documentElement.setAttribute("data-look", look);
})();
