// The Docs page (docs/index.html) keeps every page in one file. This script shows one page at a
// time, picked by the address's #, and builds what depends on it: "On this page", the Previous and
// Next links, the Windows and macOS toggle, the menu on narrow screens and the search box.
// Without it, every page shows one after another and the sidebar links jump to them.

// Set before the page draws, so it never flashes every page at once.
document.documentElement.classList.add("js");

let started = false;

function start() {
  if (started) return;
  started = true;
  const pages = Array.from(document.querySelectorAll(".doc-page"));
  if (pages.length === 0) return;
  const nav = document.getElementById("docs-nav");
  const navLinks = Array.from(nav.querySelectorAll(".nav-group a"));
  const toc = document.querySelector(".docs-toc");
  const tocList = toc.querySelector(".toc-list");
  const pager = document.querySelector(".pager");
  const subbarGroup = document.querySelector(".subbar-group");
  const subbarTitle = document.querySelector(".subbar-title");
  const menuToggle = document.querySelector(".menu-toggle");
  const backdrop = document.querySelector(".nav-backdrop");
  let current = null;

  // iPads report a Mac platform; a touch screen tells them apart.
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  const isMac = /mac/i.test(platform) && navigator.maxTouchPoints <= 1;

  /** The sidebar's name for a page, which is shorter than its heading. */
  function navName(page) {
    const link = navLinks.find((a) => a.getAttribute("href") === "#" + page.id);
    return link ? link.textContent.trim() : page.querySelector("h1").textContent.trim();
  }

  // Each heading gets a link to itself. Its words are kept first, for the lists built from them.
  for (const heading of document.querySelectorAll(".doc-page h2[id], .doc-page h3[id]")) {
    heading.dataset.title = heading.textContent.trim();
    const link = document.createElement("a");
    link.className = "anchor";
    link.href = "#" + heading.id;
    link.setAttribute("aria-label", "Link to " + heading.dataset.title);
    link.textContent = "#";
    heading.append(link);
  }

  // MARK: Windows and macOS

  const tabGroups = Array.from(document.querySelectorAll(".os-tabs"));

  /** Shows one computer's steps in every toggle on the page. */
  function selectTab(name) {
    for (const group of tabGroups) {
      for (const button of group.querySelectorAll('[role="tab"]')) {
        const on = button.dataset.tab === name;
        button.setAttribute("aria-selected", String(on));
        button.tabIndex = on ? 0 : -1;
      }
      for (const panel of group.querySelectorAll(".tab-panel")) panel.hidden = panel.dataset.tab !== name;
    }
    if (current) buildToc(current);
  }

  // Arrow keys, Home and End move between the tabs (the WAI-ARIA tabs pattern).
  for (const group of tabGroups) {
    const buttons = Array.from(group.querySelectorAll('[role="tab"]'));
    buttons.forEach(function (button, i) {
      button.addEventListener("click", () => selectTab(button.dataset.tab));
      button.addEventListener("keydown", function (event) {
        const next = {
          ArrowRight: buttons[(i + 1) % buttons.length],
          ArrowLeft: buttons[(i - 1 + buttons.length) % buttons.length],
          Home: buttons[0],
          End: buttons[buttons.length - 1],
        }[event.key];
        if (!next) return;
        event.preventDefault();
        selectTab(next.dataset.tab);
        next.focus();
      });
    });
  }
  selectTab(isMac ? "mac" : "windows");

  // MARK: On this page

  let tocItems = [];

  function buildToc(page) {
    // Headings in the hidden computer's steps aren't on the page right now.
    const headings = Array.from(page.querySelectorAll("h2[id]")).filter((h) => !h.closest("[hidden]"));
    tocList.replaceChildren();
    tocItems = headings.map(function (heading) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = "#" + heading.id;
      link.textContent = heading.dataset.title;
      item.append(link);
      tocList.append(item);
      return { link, heading };
    });
    toc.hidden = tocItems.length === 0;
    spy();
  }

  /** Marks the heading the reader is at: the last one scrolled past the top bar. */
  function spy() {
    if (tocItems.length === 0) return;
    const line = (parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0) + 8;
    let active = tocItems[0];
    for (const item of tocItems) if (item.heading.getBoundingClientRect().top <= line) active = item;
    // At the bottom of the page the last heading may never reach the line.
    const root = document.documentElement;
    if (window.innerHeight + window.scrollY >= root.scrollHeight - 2) active = tocItems[tocItems.length - 1];
    for (const item of tocItems) item.link.classList.toggle("active", item === active);
  }

  let ticking = false;
  window.addEventListener(
    "scroll",
    function () {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(function () {
        ticking = false;
        spy();
      });
    },
    { passive: true },
  );

  // MARK: Previous and Next

  function pagerLink(page, label, kind) {
    const link = document.createElement("a");
    link.className = kind;
    link.href = "#" + page.id;
    const small = document.createElement("span");
    small.className = "pager-label";
    small.textContent = label;
    const title = document.createElement("span");
    title.className = "pager-title";
    title.textContent = navName(page);
    link.append(small, title);
    return link;
  }

  function buildPager(page) {
    const i = pages.indexOf(page);
    pager.replaceChildren();
    if (pages[i - 1]) pager.append(pagerLink(pages[i - 1], "Previous", "prev"));
    if (pages[i + 1]) pager.append(pagerLink(pages[i + 1], "Next", "next"));
    pager.hidden = false;
  }

  // MARK: The menu on narrow screens

  function openNav() {
    document.body.classList.add("nav-open");
    menuToggle.setAttribute("aria-expanded", "true");
    backdrop.hidden = false;
    const here = nav.querySelector('[aria-current="page"]') || nav.querySelector("a");
    here.focus({ preventScroll: true });
  }

  function closeNav() {
    if (!document.body.classList.contains("nav-open")) return;
    document.body.classList.remove("nav-open");
    menuToggle.setAttribute("aria-expanded", "false");
    backdrop.hidden = true;
  }

  menuToggle.addEventListener("click", function () {
    if (document.body.classList.contains("nav-open")) closeNav();
    else openNav();
  });
  backdrop.addEventListener("click", closeNav);
  for (const link of nav.querySelectorAll("a")) link.addEventListener("click", closeNav);
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && document.body.classList.contains("nav-open")) {
      closeNav();
      menuToggle.focus();
    }
  });

  // MARK: Showing a page

  function show(page) {
    if (page !== current) {
      for (const other of pages) other.classList.toggle("current", other === page);
      current = page;
      for (const link of navLinks) {
        if (link.getAttribute("href") === "#" + page.id) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      }
      document.title = navName(page) + " · MesoVibe Docs";
      subbarGroup.textContent = page.dataset.group;
      subbarTitle.textContent = navName(page);
      buildPager(page);
    }
    buildToc(page);
  }

  /** Shows the page the address names, or the page holding the heading or question it names. */
  function route() {
    let id = "";
    try {
      id = decodeURIComponent(location.hash.slice(1));
    } catch {
      id = ""; // A broken address such as #%E0 names nothing.
    }
    // The "Skip to content" link names the main column, not a page: keep the page that's showing,
    // and its address, instead of falling back to the first page.
    if (id === "main" && current) {
      history.replaceState(null, "", "#" + current.id);
      document.getElementById("main").focus({ preventScroll: true });
      return;
    }
    let target = id ? document.getElementById(id) : null;
    let page = target ? target.closest(".doc-page") : null;
    if (!page) {
      page = pages[0];
      target = null;
    }
    const panel = target && target.closest(".tab-panel");
    if (panel) selectTab(panel.dataset.tab);
    show(page);
    closeNav();
    if (target && target.tagName === "DETAILS") target.open = true;
    if (target && target !== page) target.scrollIntoView();
    else window.scrollTo(0, 0);
  }

  /** Goes to a #address, even the one already in the address bar. */
  function go(hash) {
    if (location.hash === hash) route();
    else location.hash = hash;
  }

  // MARK: Search

  const dialog = document.getElementById("search");
  const input = dialog.querySelector(".search-input");
  const list = dialog.querySelector(".search-results");
  const empty = dialog.querySelector(".search-empty");
  const opener = document.querySelector(".search-open");
  opener.querySelector(".search-key").textContent = isMac ? "⌘K" : "Ctrl K";
  let entries = null;
  let results = [];
  let active = 0;

  /** An element's words, without the "#" links added to headings. */
  function wordsOf(element) {
    if (!element.querySelector(".anchor")) return element.textContent;
    const copy = element.cloneNode(true);
    for (const anchor of copy.querySelectorAll(".anchor")) anchor.remove();
    return copy.textContent;
  }

  /** The words under a heading, up to the next heading of the same or a higher level. */
  function sectionText(heading) {
    const level = Number(heading.tagName[1]);
    const parts = [];
    for (let el = heading.nextElementSibling; el; el = el.nextElementSibling) {
      if (/^H[1-6]$/.test(el.tagName) && Number(el.tagName[1]) <= level) break;
      parts.push(wordsOf(el));
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }

  function buildIndex() {
    entries = [];
    for (const page of pages) {
      const name = navName(page);
      const lede = page.querySelector(".doc-lede");
      entries.push({ hash: "#" + page.id, title: name, crumb: page.dataset.group, text: lede ? lede.textContent.trim() : "", rank: 2 });
      for (const heading of page.querySelectorAll("h2[id], h3[id]")) {
        const panel = heading.closest(".tab-panel");
        const crumb = panel ? name + " · " + panel.dataset.label : name;
        entries.push({ hash: "#" + heading.id, title: heading.dataset.title, crumb, text: sectionText(heading), rank: 1 });
      }
      for (const question of page.querySelectorAll("details[id]")) {
        const answer = question.querySelector(".answer");
        entries.push({
          hash: "#" + question.id,
          title: question.querySelector("summary").textContent.trim(),
          crumb: name,
          text: answer ? answer.textContent.replace(/\s+/g, " ").trim() : "",
          rank: 1,
        });
      }
    }
    for (const entry of entries) {
      entry.titleLow = entry.title.toLowerCase();
      entry.textLow = entry.text.toLowerCase();
    }
  }

  /** Every entry holding all the words, the ones with them in the title first. */
  function find(words) {
    if (words.length === 0) return entries.filter((e) => e.rank === 2);
    const found = [];
    for (const entry of entries) {
      if (!words.every((w) => entry.titleLow.includes(w) || entry.textLow.includes(w))) continue;
      let score = entry.rank;
      for (const w of words) {
        if (entry.titleLow.includes(w)) score += 10;
        if (entry.titleLow.startsWith(w)) score += 5;
      }
      found.push({ entry, score });
    }
    found.sort((a, b) => b.score - a.score);
    return found.slice(0, 10).map((f) => f.entry);
  }

  /** A stretch of the text around the first word found. */
  function snippet(text, words) {
    const low = text.toLowerCase();
    let at = -1;
    for (const w of words) {
      const i = low.indexOf(w);
      if (i !== -1 && (at === -1 || i < at)) at = i;
    }
    if (at === -1) return text.slice(0, 140);
    const start = Math.max(0, at - 40);
    return (start > 0 ? "…" : "") + text.slice(start, start + 140);
  }

  /** Puts the text in the element with each word found marked, as text nodes, never parsed HTML. */
  function marked(element, text, words) {
    if (words.length === 0) {
      element.textContent = text;
      return;
    }
    const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    for (const part of text.split(new RegExp("(" + escaped.join("|") + ")", "gi"))) {
      if (!part) continue;
      if (words.includes(part.toLowerCase())) {
        const mark = document.createElement("mark");
        mark.textContent = part;
        element.append(mark);
      } else {
        element.append(document.createTextNode(part));
      }
    }
  }

  function span(className) {
    const element = document.createElement("span");
    element.className = className;
    return element;
  }

  function setActive(i) {
    active = i;
    const options = list.querySelectorAll('[role="option"]');
    options.forEach((option, j) => option.setAttribute("aria-selected", String(j === i)));
    if (options[i]) {
      input.setAttribute("aria-activedescendant", options[i].id);
      options[i].scrollIntoView({ block: "nearest" });
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }

  function render() {
    const words = input.value.toLowerCase().split(/\s+/).filter(Boolean);
    results = find(words);
    list.replaceChildren();
    results.forEach(function (entry, i) {
      const item = document.createElement("li");
      item.setAttribute("role", "presentation");
      const link = document.createElement("a");
      link.href = entry.hash;
      link.id = "result-" + i;
      link.setAttribute("role", "option");
      link.tabIndex = -1;
      const crumb = span("result-crumb");
      crumb.textContent = entry.crumb;
      const title = span("result-title");
      marked(title, entry.title, words);
      const text = span("result-text");
      marked(text, snippet(entry.text, words), words);
      link.append(crumb, title, text);
      link.addEventListener("mousemove", () => {
        if (active !== i) setActive(i);
      });
      link.addEventListener("click", function (event) {
        event.preventDefault();
        closeSearch();
        go(entry.hash);
      });
      item.append(link);
      list.append(item);
    });
    empty.hidden = results.length > 0;
    setActive(0);
  }

  function openSearch() {
    if (!entries) buildIndex();
    if (dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    input.value = "";
    render();
    input.focus();
  }

  function closeSearch() {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }

  opener.addEventListener("click", openSearch);
  input.addEventListener("input", render);
  input.addEventListener("keydown", function (event) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(Math.min(active + 1, results.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(Math.max(active - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = results[active];
      if (!entry) return;
      closeSearch();
      go(entry.hash);
    }
  });
  // A click outside the box lands on the dialog itself.
  dialog.addEventListener("click", function (event) {
    if (event.target === dialog) closeSearch();
  });
  document.addEventListener("keydown", function (event) {
    const typing = event.target.closest && event.target.closest("input, textarea, select, [contenteditable]");
    const shortcut = (event.key === "k" && (event.metaKey || event.ctrlKey)) || (event.key === "/" && !typing);
    if (!shortcut) return;
    event.preventDefault();
    openSearch();
  });

  window.addEventListener("hashchange", route);
  route();
}

// It starts once the whole page has arrived (DOMContentLoaded). The browser can draw its first frame
// a moment before that, so where it announces that frame (pagereveal), the page is picked there
// instead: the first frame, and the fade in from the home page, then show it, not an empty column.
// Only once the search box, the last thing on the page, is in: before that, pages may be missing.
window.addEventListener("pagereveal", function () {
  if (document.querySelector("#search .search-empty")) start();
});
document.addEventListener("DOMContentLoaded", start);
