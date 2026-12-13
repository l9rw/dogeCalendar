import { mountCalendar } from "./calendar.js";

const $ = (selector) => document.querySelector(selector);
const root = document.documentElement;
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const themeKey = "dogeCalendar-landing-theme";
const languageKey = "dogeCalendar-landing-language";
const themeToggles = document.querySelectorAll(".theme-toggle");
const languageToggle = $("#language");
const motion = matchMedia("(prefers-reduced-motion: reduce)");
const touchScreen = matchMedia("(pointer: coarse)");
const hero = $(".hero");
const banner = $("#banner video");
const introKey = "dogeCalendar-landing-intro-played";
const bannerToggle = $("#banner-toggle");
const calendar = mountCalendar($("#panel"));
const film = $("#film");
const video = $("#film video");
const filmDownload = $("#film a[download]");
const demo = $("#demo");
const enlarged = $("#enlarged");
const desktop = $("#desktop");
const tabs = [...document.querySelectorAll('[role="tab"]')];
let english = false;
let bannerVisible = false;
let wantsPlayback = !motion.matches && !read(introKey);
let skipUHD = false;
let measuredWidth = 0;
let videoPixels = 0;
const bannerPlayer = createPlayer(banner);
const filmPlayer = createPlayer(video);

function read(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function save(key, value) {
  try { localStorage.setItem(key, value); } catch { /* Keep the selection for this visit. */ }
}

// Preserve playback, including rapid theme changes while a source is loading.
function createPlayer(player) {
  const frame = player.parentElement.querySelector("canvas");
  let resumeAt = null;
  // A failed decoder can set paused before the error event. Keep the user's intent.
  let playRequested = false;
  player.addEventListener("play", () => { playRequested = true; });
  player.addEventListener("pause", () => {
    if (!player.error) playRequested = false;
  });

  player.onloadedmetadata = () => {
    if (resumeAt !== null) player.currentTime = resumeAt;
    resumeAt = null;
  };
  player.onseeked = player.onloadeddata = () => {
    if (!player.seeking && resumeAt === null) frame.classList.remove("hold");
  };
  function reset() {
    frame.classList.remove("hold");
    frame.width = 0;
    resumeAt = null;
    playRequested = false;
  }
  player.onerror = () => {
    // A browser can accept H.264 yet fail to decode a UHD stream.
    if (!skipUHD && player.src.includes("-4k")) {
      skipUHD = true;
      syncMedia();
    } else if (player === banner) {
      // Return to the static landing page even if playback failed mid-shot.
      banner.removeAttribute("src");
      banner.load();
      showFirstFrame();
    } else {
      reset();
    }
  };

  function setSource(src, poster) {
    if (player.getAttribute("src") === src) return;
    const playing = player.error ? playRequested : !player.paused;
    if (player.preload !== "none" && player.readyState >= HTMLMediaElement.HAVE_METADATA && resumeAt === null) {
      resumeAt = player.currentTime;
      if (player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && !player.seeking) {
        frame.width = player.videoWidth;
        frame.height = player.videoHeight;
        const context = frame.getContext("2d");
        if (context) {
          context.drawImage(player, 0, 0);
          frame.classList.add("hold");
        }
      }
    }
    const subtitles = player.textTracks[0].mode;
    const speed = player.playbackRate;
    player.poster = poster;
    player.src = src;
    player.textTracks[0].mode = subtitles;
    player.playbackRate = speed;
    if (playing) play(player);
  }
  return { setSource, reset };
}

function play(player) {
  const source = player.src;
  player.play().catch(error => {
    // A source change or an offscreen pause can interrupt a pending play().
    if (source !== player.src || error.name === "AbortError") return;
    if (error.name === "NotSupportedError" && source.includes("-4k")) return;
    if (player === banner) {
      wantsPlayback = false;
      updateBannerButton();
    }
  });
}

function updateBannerButton() {
  const paused = banner.paused;
  const label = english ? (paused ? "Play banner" : "Pause banner") : (paused ? "播放短片" : "暂停短片");
  bannerToggle.classList.toggle("playing", !paused);
  bannerToggle.setAttribute("aria-label", label);
  bannerToggle.title = label;
}

function syncMedia() {
  const suffix = root.dataset.theme === "dark" ? "-dark" : "";
  // On phones, toolbar changes can alter viewport height mid-shot. Re-evaluate
  // quality on rotation or a real width change without reloading on every scroll.
  const width = banner.clientWidth * devicePixelRatio;
  if (!touchScreen.matches || width !== measuredWidth) {
    measuredWidth = width;
    videoPixels = Math.min(width, banner.clientHeight * devicePixelRatio * 16 / 9);
  }
  const saveData = navigator.connection?.saveData;
  const useUHD = videoPixels > 1920 && !skipUHD && !saveData;
  // Keep cached byte ranges from the original encode out of the repaired videos.
  const file = suffix + ".mp4?v=2";
  const movie = "./dogeCalendar" + (useUHD ? "-4k" : "") + file;
  const preview = videoPixels <= 1600 || saveData ? "./banner" + file : movie;
  filmDownload.href = movie;
  filmPlayer.setSource(movie, "./poster" + suffix + ".jpg");

  const visible = bannerVisible && !document.hidden && !film.open && !enlarged.open;
  if (!visible || !wantsPlayback) banner.pause();
  if (visible || !banner.poster) bannerPlayer.setSource(preview, "./banner" + suffix + ".webp");
  if (visible && wantsPlayback && banner.paused) {
    banner.preload = "metadata";
    play(banner);
  }
}

function showFirstFrame() {
  wantsPlayback = false;
  banner.pause();
  bannerPlayer.reset();
  banner.preload = "none";
  banner.currentTime = 0;
  banner.textTracks[0].mode = "disabled";
  hero.classList.add("at-start");
  updateBannerButton();
}

banner.onplaying = () => {
  if (hero.classList.contains("at-start")) {
    save(introKey, "1");
    hero.classList.remove("at-start");
    banner.textTracks[0].mode = english ? "showing" : "disabled";
  }
};
banner.onended = showFirstFrame;
banner.onplay = banner.onpause = updateBannerButton;
bannerToggle.onclick = () => {
  wantsPlayback = banner.paused;
  syncMedia();
};
motion.addEventListener("change", () => {
  if (motion.matches) showFirstFrame();
});
document.addEventListener("visibilitychange", syncMedia);
let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(syncMedia, 160);
});
new IntersectionObserver(([entry]) => {
  bannerVisible = entry.isIntersecting;
  syncMedia();
}).observe(banner);

function applyTheme(theme) {
  const dark = theme === "dark" || (theme !== "light" && systemTheme.matches);
  root.dataset.theme = dark ? "dark" : "light";
  $('meta[name="theme-color"]').content = dark ? "#111215" : "#ffffff";
  const next = english ? (dark ? "Light mode" : "Dark mode") : (dark ? "切换浅色模式" : "切换深色模式");
  for (const toggle of themeToggles) {
    toggle.setAttribute("aria-label", next);
    toggle.title = next;
  }
  syncMedia();
}

// Preserve the initial Chinese copy for crawlers and for switching back from English.
const translations = [];
function translateAll(selector, key, englishText) {
  for (const el of document.querySelectorAll(selector)) {
    translations.push([el, key, el[key], englishText(el)]);
  }
}
translateAll("[data-en]", "textContent", el => el.dataset.en);
translateAll("[data-label]", "ariaLabel", el => el.dataset.label);
const title = "dogeCalendar – Open-source calendar for Windows and macOS";
translateAll("title", "textContent", () => title);
translateAll('meta[property="og:title"],meta[name="twitter:title"]', "content", () => title);
translateAll('meta[property="og:locale"]', "content", () => "en_US");
translateAll('meta[property="og:image:alt"],meta[name="twitter:image:alt"]', "content",
  () => "Cover of the dogeCalendar desktop calendar film");
translateAll('meta[name="description"],meta[property="og:description"],meta[name="twitter:description"]', "content",
  () => "Open dogeCalendar from the Windows taskbar or Mac menu bar. Check lunar dates and holidays offline, set countdowns and follow your watchlist online.");

function applyLanguage(language) {
  english = language === "en";
  root.lang = english ? "en" : "zh-CN";
  for (const [el, key, zh, en] of translations) el[key] = english ? en : zh;
  languageToggle.lang = english ? "zh-CN" : "en";
  languageToggle.setAttribute("aria-label", english ? "切换为中文" : "Switch to English");
  applyTheme(root.dataset.theme);
  if (film.open) video.textTracks[0].mode = english ? "showing" : "disabled";
  banner.textTracks[0].mode = english && !hero.classList.contains("at-start") ? "showing" : "disabled";
  updateBannerButton();
  calendar.update({ language });
}

applyLanguage(read(languageKey) === "en" ? "en" : "zh");
languageToggle.onclick = () => {
  const language = english ? "zh" : "en";
  applyLanguage(language);
  save(languageKey, language);
};

function toggleTheme() {
  const theme = root.dataset.theme === "light" ? "dark" : "light";
  applyTheme(theme);
  save(themeKey, theme);
}
for (const toggle of themeToggles) toggle.onclick = toggleTheme;

systemTheme.addEventListener("change", () => applyTheme(read(themeKey)));
window.addEventListener("storage", ({ key, newValue }) => {
  if (key === introKey && newValue && hero.classList.contains("at-start")) {
    wantsPlayback = false;
    syncMedia();
  }
  if (!key || key === themeKey) applyTheme(read(themeKey));
  if (!key || key === languageKey) applyLanguage(read(languageKey) === "en" ? "en" : "zh");
});

$(".watch").onclick = () => {
  film.showModal();
  syncMedia();
  video.preload = "metadata";
  video.textTracks[0].mode = english ? "showing" : "disabled";
  play(video);
};
film.onclose = () => {
  filmPlayer.reset();
  video.pause();
  video.preload = "none";
  video.currentTime = 0;
  syncMedia();
};

function showCalendar(open) {
  $("#panel").hidden = !open;
  for (const trigger of desktop.querySelectorAll(".trigger")) {
    trigger.setAttribute("aria-expanded", String(open));
  }
  if (!open) calendar.reset();
}

function selectTab(tab) {
  for (const item of tabs) {
    item.tabIndex = item === tab ? 0 : -1;
    item.setAttribute("aria-selected", String(item === tab));
  }
  const platform = tab.id.slice(4);
  desktop.dataset.platform = platform;
  desktop.setAttribute("aria-labelledby", tab.id);
  $(".hint span:first-child").hidden = platform === "macos";
  $(".hint span:nth-child(2)").hidden = platform === "windows";
  calendar.update({ platform });
  showCalendar(true);
}

for (const tab of tabs) {
  tab.onclick = () => selectTab(tab);
  tab.onkeydown = event => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[1] : tabs.find(other => other !== tab);
    selectTab(next);
    next.focus();
  };
}

desktop.onclick = event => {
  if (event.target.closest(".trigger")) showCalendar($("#panel").hidden);
  else if (!event.target.closest(".calendar")) showCalendar(false);
};

$(".expand").onclick = () => {
  enlarged.append(demo);
  enlarged.showModal();
  syncMedia();
  $("#demo .close").focus();
};
enlarged.onclose = () => {
  $("#preview").append(demo);
  syncMedia();
  $(".expand").focus({ preventScroll: true });
};

for (const dialog of [film, enlarged]) {
  dialog.onclick = event => {
    if (event.target.closest(".close") || event.target === dialog) dialog.close();
  };
}
