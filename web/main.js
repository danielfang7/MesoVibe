// The home page's few behaviors. Each block stands alone, so one failing can't stop the others.

// Which kind of device this is. Phones and tablets can't run MesoVibe, so they get a note instead
// of downloads. iPads report a Mac platform; more than one touch point tells them apart.
const MV_DEVICE = (function () {
  const data = navigator.userAgentData;
  const platform = (data && data.platform) || navigator.platform || "";
  const agent = navigator.userAgent || "";
  const touchMac = /mac/i.test(platform) && navigator.maxTouchPoints > 1;
  const handheld = (data && data.mobile) || /iPhone|iPad|iPod|Android/i.test(agent) || touchMac;
  if (handheld) return "handheld";
  if (/mac/i.test(platform)) return "mac";
  return "other";
})();

// Sets up each download area for this device. It runs as soon as the hero's area exists, so a Mac
// visitor never sees the buttons swap; the closing area further down is set up when the page has
// loaded. Without this script (and on Windows, Linux or a Chromebook) Windows stays first, since
// most players are on Windows.
(function () {
  function setUp(area) {
    if (area.dataset.ready) return;
    area.dataset.ready = "true";
    if (MV_DEVICE === "handheld") {
      const note = document.getElementById("phone-note");
      const choice = area.querySelector(".download-choice");
      if (note && choice) choice.replaceWith(note.content.cloneNode(true));
      // Sharing a window needs a computer too; the phone note says so.
      const browser = area.querySelector(".browser-option");
      if (browser) browser.remove();
      return;
    }
    if (MV_DEVICE !== "mac") return;
    const mac = area.querySelector('.download-choice [data-os="mac"]');
    const windows = area.querySelector('.download-choice [data-os="windows"]');
    if (!mac || !windows) return;
    mac.className = "button";
    windows.className = "text-link";
    const row = mac.parentNode;
    row.prepend(windows);
    row.prepend(mac);
  }
  function setUpAll() {
    document.querySelectorAll("[data-download]").forEach(setUp);
  }
  setUpAll();
  document.addEventListener("DOMContentLoaded", setUpAll);
})();

// Once a download starts, its area shows the next steps for that computer, including what to do
// when Windows warns about a new app or a Mac asks for Screen Recording. The download itself goes
// ahead as a normal link.
(function () {
  document.addEventListener("click", function (event) {
    const link = event.target.closest && event.target.closest("[data-download] a[data-os]");
    if (!link || event.defaultPrevented || event.button !== 0) return;
    const area = link.closest("[data-download]");
    const steps = document.getElementById("steps-" + link.dataset.os);
    if (!area || !steps) return;
    setTimeout(function () {
      area.replaceChildren(steps.content.cloneNode(true));
      const heading = area.querySelector("h3");
      if (heading) heading.focus();
    }, 0);
  });
})();

// The phone note's button: shares the site's address where the phone offers a share sheet, and
// copies it otherwise. If copying is refused, the button shows the address to copy by hand.
(function () {
  function siteAddress() {
    const canonical = document.querySelector('link[rel="canonical"]');
    return (canonical && canonical.href) || location.href;
  }
  function setUp(button) {
    if (navigator.share) button.textContent = "Share link";
  }
  document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll("[data-copy-link]").forEach(setUp);
  });
  document.querySelectorAll("[data-copy-link]").forEach(setUp);

  document.addEventListener("click", function (event) {
    const button = event.target.closest && event.target.closest("[data-copy-link]");
    if (!button) return;
    const address = siteAddress();
    const status = button.parentNode.querySelector("[data-copy-status]");
    if (navigator.share) {
      navigator.share({ url: address }).catch(function () {}); // Closing the sheet is fine.
      return;
    }
    const label = button.textContent;
    const copied = navigator.clipboard ? navigator.clipboard.writeText(address) : Promise.reject();
    copied.then(
      function () {
        button.textContent = "Link copied";
        if (status) status.textContent = "Link copied";
        setTimeout(function () {
          button.textContent = label;
          if (status) status.textContent = "";
        }, 2000);
      },
      function () {
        button.textContent = address.replace(/^https?:\/\//, "").replace(/\/$/, "");
      }
    );
  });
})();

// The facts line: the page carries the version and date written in at the last release, and asks
// /api/release (the same update file every installed MesoVibe checks) whether a newer one is out.
// Any failure, a slow answer or odd data leaves the written-in values as they are.
(function () {
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  // In UTC, so the date matches the one written into the page wherever the visitor is.
  function shortDate(date) {
    const text = MONTHS[date.getUTCMonth()] + " " + date.getUTCDate();
    return date.getUTCFullYear() === new Date().getUTCFullYear() ? text : text + ", " + date.getUTCFullYear();
  }

  document.addEventListener("DOMContentLoaded", function () {
    const version = document.querySelector("[data-release-version]");
    const when = document.querySelector("[data-release-date]");
    if (!version || !when || location.protocol === "file:") return;
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(3000) : undefined;
    fetch("/api/release", { signal })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(function (release) {
        if (!release || !/^\d+\.\d+\.\d+$/.test(release.version)) return;
        const date = new Date(release.date);
        if (Number.isNaN(date.getTime())) return;
        version.textContent = release.version;
        when.dateTime = date.toISOString().slice(0, 10);
        when.textContent = shortDate(date);
      })
      .catch(function () {});
  });
})();

// The hero clip: it loads and plays only while it's on screen and the visitor hasn't asked for less
// motion, and pauses when scrolled away. Its button says what a press does, Pause or Play, and the
// visitor's choice holds when the clip scrolls back into view. Without scripts the clip's first
// frame shows as a still.
(function () {
  document.addEventListener("DOMContentLoaded", function () {
    const video = document.querySelector("[data-clip] video");
    if (!video) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "clip-pause";
    video.parentNode.appendChild(button);
    let stopped = calm.matches;
    let visible = false;

    function update() {
      button.textContent = stopped ? "Play" : "Pause";
      if (!stopped && visible) {
        if (video.preload === "none") video.preload = "auto";
        video.play().catch(function () {});
      } else {
        video.pause();
      }
    }
    button.addEventListener("click", function () {
      stopped = !stopped;
      update();
    });
    new IntersectionObserver(function (entries) {
      visible = entries[0].isIntersecting;
      update();
    }).observe(video);
    update();
  });
})();

// A link to a question ("See everything it reads", "Why?") opens its answer, so it never lands on
// a closed one: on a click, for a visitor arriving with the link, and on Back or Forward to it.
(function () {
  function open(hash) {
    let id;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch {
      return; // A broken address such as #%E0 names no question.
    }
    const target = id && document.getElementById(id);
    if (target && target.tagName === "DETAILS") target.open = true;
  }
  document.addEventListener("click", function (event) {
    const link = event.target.closest && event.target.closest('a[href^="#"]');
    if (link) open(link.getAttribute("href"));
  });
  window.addEventListener("hashchange", function () {
    open(location.hash);
  });
  document.addEventListener("DOMContentLoaded", function () {
    open(location.hash);
  });
})();
