# Changelog

[简体中文](./CHANGELOG.zh-CN.md)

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
