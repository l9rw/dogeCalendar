# Changelog

[简体中文](./CHANGELOG.zh-CN.md)

## 0.2.3 - 2026-12-13

### Desktop

- Give today keyboard focus when the app starts in month view. Changing months or reopening the panel leaves focus where you put it.
- On macOS 26 and later, clip native glass panels so window shadows follow their rounded corners.
- Move website assets out of the desktop app to reduce installer size.

### Website

- Explore the [redesigned website](https://l9rw.github.io/dogeCalendar/) in English or Chinese and try the interactive calendar from the Windows taskbar or macOS menu bar.
- Watch the new 4K film in light or dark mode to see platform settings and how to add stocks to a watchlist. It plays muted once on the first visit, then returns to the opening frame. You can replay it or watch with sound.

[Full Changelog](https://github.com/l9rw/dogeCalendar/compare/v0.2.2...v0.2.3)

## 0.2.2 - 2026-12-12

### Performance

- Schedule countdown checks around the next reminder and stop polling when none are pending. Recalculate the schedule as soon as an event is added, edited or deleted.
- Share one timer per window and refresh the year summary by the second, minute or day as needed by its template. Pause clock updates and market polling when the panel is hidden.

### Fixes and Improvements

- Open Settings, Online Update and About directly from the native menu, even when Markets is pinned or another page was previously open.
- Hide other auxiliary panels when switching between date details, world clocks and appearance settings to prevent overlapping windows and stale previews.
- Improve text contrast for week numbers, date details and links across light, dark and custom color schemes.
- On macOS, use the app language for the menu bar weekday, tooltip and context menu. Refresh dates and recheck reminders at midnight, on wake and after system clock or time zone changes.
- On older macOS versions, respect custom panel background colors. With Reduce Transparency enabled, lock glass opacity at 100% and restore the saved value when the setting is turned off.

[Full Changelog](https://github.com/l9rw/dogeCalendar/compare/v0.2.1...v0.2.2)

## 0.2.1 - 2026-12-09

### Features

- Add a Markets page to the More menu, with filters for mainland Chinese, Hong Kong and US stocks, major indices and macro indicators.
- Provide gold spot and continuous futures, WTI crude continuous futures, the US 10-year Treasury yield, and USD/CNY and USD/CNH exchange rates alongside stock quotes.
- Manage a locally saved watchlist of up to 30 instruments, add stocks by exchange and symbol, and pin Markets to show it when the main panel reopens.
- Refresh visible quotes on a 30-second schedule, pause polling when the window is hidden, and respect the network preference. Coalesce requests and retain in-memory quotes with cache/error information after failures.
- Show quote-source times, units, percentage changes and delay information, with source definitions available from the page footer.

### Fixes

- Hide date-detail weather cards when the selected date has no usable forecast, instead of showing unavailable or unrelated weather. Keep the optional current-weather header unchanged.

### Data Sources

- Markets uses public reference feeds from Tencent, Sina and Eastmoney. Quotes may be delayed, unavailable or retained from the last trading day; Hong Kong quotes are marked as approximately 15 minutes delayed. This is not a trading-grade real-time feed.
- Only the watchlist is persisted; quotes are cached in memory. Selected symbols are sent to the providers while Markets is open and networking is enabled. Commercial use or redistribution requires separate data-rights verification.

[Full Changelog](https://github.com/l9rw/dogeCalendar/compare/v0.2.0...v0.2.1)

## 0.2.0 - 2026-12-09

### Features

- Customize the visibility and order of lunar dates, countdowns, weather and the almanac in date details, with a side-by-side live preview and settings synchronized across windows.
- Show update download progress and size, distinguish downloading from installation, and cancel a download before installation begins.
- Surface preference-saving and native-service synchronization failures with a retry action instead of silently discarding changes.

### Fixes

- Prevent stale update checks from overwriting newer results after update-channel or network preferences change; respect current preferences in native-menu update actions.
- Keep signed-update failures from falling back to unsigned installation, validate release manifests and download URLs, and clean up cancelled or failed downloads.
- Exclude prereleases from the stable update channel and publish prerelease tags without marking them as the latest stable release.
- Preserve existing settings when storage is unavailable or malformed, and merge edits with the latest saved preferences to avoid overwriting another window's changes.
- Report native storage failures without committing unsaved state, serialize runtime preference updates, and preserve an intentionally empty world-clock list after restart.
- Reject duplicate or unknown world-clock reorder entries while retaining the relative order of unlisted cities.
- Improve focus handoff between settings and date details; restore the previous macOS menu bar icon when its preference cannot be saved.
- Reject outdated weather results after location, language or network changes, and synchronize weather invalidation across windows.
- Revalidate IP-based locations every six hours, retain the previous location on lookup failure, validate coordinates and preserve manually selected place names.
- Apply retry backoff to weather and location failures, including forced refreshes and cache clearing, even when failure state cannot be saved.
- Correct historical holiday breaks and cross-year New Year rest/workday markers, including caching of announcements that span two calendar years.
- Prevent calendar shortcuts from interfering with menus, editing controls and IME composition; add keyboard menu navigation and return to month view when selecting Today.
- Refresh dates when panels reopen or cross midnight, and keep world clocks on the same minute with current timezone offsets across daylight-saving transitions.
- Improve Today-marker and week-number text contrast for other accent colors while preserving the classic white-on-blue palette in light and dark modes.
- Keep settings switch thumbs white on Windows and macOS, independently of the accent text color.
- Require a successful Bark response code in addition to HTTP success, and reject oversized, truncated or invalid push responses.

### Performance

- Install an already downloaded and verified Windows update without downloading the installer again.
- Coalesce duplicate weather and IP-location requests; fetch weather and place names concurrently, with bounded reverse-geocoding caching and short timeouts.
- Reduce repeated lunar calculations in month and year views, and calculate long-range working-day totals without enumerating every date.
- Use monotonic sampling timestamps and elapsed-weighted CPU averages in the runtime measurement script, and build process trees in linear time.

### Release

- Republish v0.2.0 with the classic-palette and switch-thumb corrections, without changing the version number.
- Run frontend and native tests on Windows x86_64 and macOS Apple Silicon before packaging, and publish release notes from the versioned changelog.
- Verify the generated offline lunar recurrence table in CI.
- Update development-tool dependencies to address the Vite and source-map-js security advisories.

[Full Changelog](https://github.com/l9rw/dogeCalendar/compare/v0.1.9...v0.2.0)
