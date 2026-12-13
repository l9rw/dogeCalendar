use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Emitter, Listener, Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(windows)]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(windows)]
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

#[cfg(target_os = "macos")]
use chrono::{Datelike, Local};
#[cfg(target_os = "macos")]
use domain::MenuBarStyle;
#[cfg(target_os = "macos")]
use std::sync::atomic::AtomicU64;
#[cfg(windows)]
use std::sync::atomic::AtomicU64;
#[cfg(target_os = "macos")]
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::{Effect, EffectsBuilder},
};

#[cfg(target_os = "macos")]
static PANEL_FOCUS_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(target_os = "macos")]
static MAIN_PANEL_FOCUSED: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
static WINDOWS_FOCUS_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static WINDOWS_LAYOUT_PENDING: AtomicBool = AtomicBool::new(false);
// Mirrors the persisted `taskbar_clock_takeover_enabled` flag so the mouse
// hook and clock tracking can read it without locking the store mutex. When
// false the hook passes clicks to the OS clock and the hover overlay clears.
#[cfg(windows)]
static TAKEOVER_ENABLED: AtomicBool = AtomicBool::new(true);

// A held accelerator toggles once, including platforms with key-repeat events.
static GLOBAL_SHORTCUT_HELD: AtomicBool = AtomicBool::new(false);
const PANEL_LABELS: [&str; 4] = ["main", "detail", "clock", "appearance"];

#[cfg(windows)]
mod clock_hover;
mod commands;
#[cfg(windows)]
mod date_format;
mod domain;
#[cfg(target_os = "macos")]
mod macos_time;
mod providers;
mod services;
mod state;
mod wake_shortcut;
#[cfg(windows)]
mod taskbar_clock;

use state::AppState;

use domain::GlobalShortcutConfig;

#[cfg(windows)]
use std::sync::{Mutex, OnceLock};
#[cfg(windows)]
use tauri_plugin_opener::OpenerExt;

#[cfg(windows)]
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
    Graphics::Gdi::ScreenToClient,
    UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetAncestor, GetClassNameW, GetCursorPos, GetMessageW,
        GetParent, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WindowFromPoint,
        GA_ROOT, HC_ACTION, MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_LBUTTONDOWN, WM_RBUTTONDOWN,
    },
};

#[cfg(windows)]
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
#[cfg(windows)]
static SYSTEM_CLOCK_POINT: Mutex<POINT> = Mutex::new(POINT { x: 0, y: 0 });
#[cfg(windows)]
static SYSTEM_CLOCK_ACTIVE: Mutex<Option<(POINT, std::thread::JoinHandle<bool>)>> =
    Mutex::new(None);

#[cfg(windows)]
struct WindowsStartupLock(usize);

#[cfg(windows)]
impl WindowsStartupLock {
    fn acquire() -> windows::core::Result<Self> {
        use windows::Win32::{
            Foundation::{CloseHandle, WAIT_ABANDONED, WAIT_OBJECT_0},
            System::Threading::{CreateMutexW, WaitForSingleObject, INFINITE},
        };
        unsafe {
            let mutex = CreateMutexW(None, false, windows::core::w!("Local\\dogeCalendar.Startup"))?;
            let wait = WaitForSingleObject(mutex, INFINITE);
            if wait != WAIT_OBJECT_0 && wait != WAIT_ABANDONED {
                let error = windows::core::Error::from_win32();
                let _ = CloseHandle(mutex);
                return Err(error);
            }
            Ok(Self(mutex.0 as usize))
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsStartupLock {
    fn drop(&mut self) {
        unsafe {
            let mutex = windows::Win32::Foundation::HANDLE(self.0 as *mut _);
            let _ = windows::Win32::System::Threading::ReleaseMutex(mutex);
            let _ = windows::Win32::Foundation::CloseHandle(mutex);
        }
    }
}

#[cfg(windows)]
fn close_system_clock(clock_point: POINT, opened: std::thread::JoinHandle<bool>) {
    // The menu action may still be opening the native panel when the next click arrives.
    if opened.join().unwrap_or(false) {
        if let Err(error) = taskbar_clock::open_system_clock(clock_point) {
            eprintln!("calendar: failed to close system clock: {error}");
        }
    }
}

#[cfg(windows)]
fn class_name(hwnd: HWND) -> String {
    let mut buffer = [0u16; 128];
    let length = unsafe { GetClassNameW(hwnd, &mut buffer) };
    String::from_utf16_lossy(&buffer[..length as usize])
}

#[cfg(windows)]
fn is_taskbar_clock(point: POINT) -> bool {
    let hwnd = unsafe { WindowFromPoint(point) };
    if hwnd.is_invalid() {
        return false;
    }

    let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
    if root.is_invalid() || !taskbar_clock::is_taskbar_class(&class_name(root)) {
        return false;
    }

    let mut current = hwnd;
    for _ in 0..8 {
        let name = class_name(current);
        if matches!(name.as_str(), "TrayClockWClass" | "ClockButton") {
            return true;
        }
        current = unsafe { GetParent(current) }.unwrap_or_default();
        if current.is_invalid() {
            break;
        }
    }

    taskbar_clock::contains(root, point)
}

#[cfg(windows)]
unsafe extern "system" fn mouse_hook(code: i32, message: WPARAM, data: LPARAM) -> LRESULT {
    // Takeover disabled: never intercept the clock, let the OS handle it.
    let takeover = TAKEOVER_ENABLED.load(Ordering::Relaxed);
    if code == HC_ACTION as i32
        && takeover
        && (message.0 == WM_LBUTTONDOWN as usize || message.0 == WM_RBUTTONDOWN as usize)
    {
        let mouse = *(data.0 as *const MSLLHOOKSTRUCT);
        if is_taskbar_clock(mouse.pt) {
            if let Some(app) = APP_HANDLE.get() {
                let event = if message.0 == WM_LBUTTONDOWN as usize {
                    "taskbar-calendar-click"
                } else {
                    "taskbar-calendar-context"
                };
                let _ = app.emit(
                    event,
                    serde_json::json!({ "x": mouse.pt.x, "y": mouse.pt.y }),
                );
            }
            return LRESULT(1);
        }
    }
    CallNextHookEx(None, code, message, data)
}

#[cfg(windows)]
fn start_mouse_hook(app: tauri::AppHandle) {
    let main_hwnd = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map(|hwnd| hwnd.0 as usize);
    let _ = APP_HANDLE.set(app);
    taskbar_clock::start_tracking();
    std::thread::spawn(move || {
        let hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), None, 0) };
        if let Err(error) = &hook {
            eprintln!("calendar: failed to install taskbar mouse hook: {error}");
        }
        if let Some(hwnd) = main_hwnd {
            clock_hover::start(HWND(hwnd as *mut _));
        }
        let mut message = MSG::default();
        while unsafe { GetMessageW(&mut message, None, 0, 0) }.0 > 0 {
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        if let Ok(hook) = hook {
            let _ = unsafe { UnhookWindowsHookEx(hook) };
        }
    });
}

#[cfg(windows)]
fn work_area_anchor(x: i32, y: i32) -> (i32, i32) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    let monitor = unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe {
        let _ = GetMonitorInfoW(monitor, &mut info);
    }
    (info.rcWork.right, info.rcWork.bottom)
}

#[cfg(not(windows))]
fn work_area_anchor(x: i32, y: i32) -> (i32, i32) {
    (x, y)
}

#[cfg(windows)]
fn windows_calendar_size(config: &tauri::Config, scale: f64) -> Option<tauri::PhysicalSize<u32>> {
    let main = config
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")?;
    Some(tauri::LogicalSize::new(main.width, main.height).to_physical(scale))
}

#[cfg(windows)]
fn windows_calendar_position(
    size: tauri::PhysicalSize<u32>,
    work_area: &tauri::PhysicalRect<i32, u32>,
) -> tauri::PhysicalPosition<i32> {
    let left = work_area.position.x;
    let top = work_area.position.y;
    tauri::PhysicalPosition::new(
        (left + work_area.size.width as i32 - size.width as i32 - 8).max(left),
        (top + work_area.size.height as i32 - size.height as i32 - 4).max(top),
    )
}

#[cfg(windows)]
fn restore_windows_calendar_layout(
    window: &tauri::WebviewWindow,
    point: Option<(i32, i32)>,
) -> tauri::Result<()> {
    let monitor = match point {
        Some((x, y)) => window.monitor_from_point(x as f64, y as f64)?,
        None => window.current_monitor()?,
    }
    .or(window.primary_monitor()?);

    if point.is_some() {
        if let Some(monitor) = &monitor {
            // Moving first lets Windows adopt the destination DPI before sizing.
            window.set_position(windows_calendar_position(
                window.outer_size()?,
                monitor.work_area(),
            ))?;
        }
    }

    let Some(size) = windows_calendar_size(window.app_handle().config(), window.scale_factor()?)
    else {
        return Ok(());
    };
    let current = window.inner_size()?;
    if point.is_none() && (current == size || current.width == 0 || current.height == 0) {
        return Ok(());
    }
    // RDP can leave the old physical bounds in place after the WebView adopts a
    // new DPI. Reassert the configured logical size, not the stale client size.
    if current != size {
        window.set_size(size)?;
    }
    if let Some(monitor) = monitor {
        let position = windows_calendar_position(window.outer_size()?, monitor.work_area());
        if window.outer_position()? != position {
            window.set_position(position)?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn schedule_windows_calendar_layout(app: &tauri::AppHandle) {
    if WINDOWS_LAYOUT_PENDING.swap(true, Ordering::Relaxed) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let handle = app.clone();
        // run_on_main_thread executes inline when already on the UI thread.
        // Dispatch from a worker so Tao finishes WM_DPICHANGED before we resize.
        if let Err(error) = app.run_on_main_thread(move || {
            if let Some(window) = handle.get_webview_window("main") {
                if let Err(error) = restore_windows_calendar_layout(&window, None) {
                    eprintln!("calendar: failed to restore Windows layout: {error}");
                }
            }
            WINDOWS_LAYOUT_PENDING.store(false, Ordering::Relaxed);
        }) {
            WINDOWS_LAYOUT_PENDING.store(false, Ordering::Relaxed);
            eprintln!("calendar: failed to schedule Windows layout: {error}");
        }
    });
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum OpenTarget {
    Home,
    Settings,
    Update,
    About,
}

impl OpenTarget {
    fn from_menu(id: &str) -> Option<Self> {
        match id {
            "open-calendar" => Some(Self::Home),
            "settings" => Some(Self::Settings),
            "online-update" => Some(Self::Update),
            "about" => Some(Self::About),
            _ => None,
        }
    }
}

fn show_calendar_at(app: &tauri::AppHandle, x: i32, y: i32, target: OpenTarget) {
    if let Some(window) = app.get_webview_window("main") {
        #[cfg(windows)]
        if let Err(error) = restore_windows_calendar_layout(&window, Some((x, y))) {
            eprintln!("calendar: failed to prepare Windows layout: {error}");
        }
        #[cfg(not(windows))]
        {
            let size = window.outer_size().unwrap_or_default();
            let (anchor_x, anchor_y) = work_area_anchor(x, y);
            let pos = tauri::PhysicalPosition::new(
                anchor_x - size.width as i32 - 8,
                anchor_y - size.height as i32 - 4,
            );
            let _ = window.set_position(pos);
        }
        if window.show().is_ok() {
            calendar_opened(app, target);
        }
        let _ = window.set_focus();
    }
}

fn hide_panel(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.hide()?;
    // A non-key AppKit child can disappear without a focus or DOM visibility event.
    let _ = window.emit_to(window.label(), "panel-hidden", ());
    Ok(())
}

fn calendar_opened(app: &tauri::AppHandle, target: OpenTarget) {
    // Native menus can switch pages while the previous preview is still visible.
    for label in other_aux_panels("main") {
        if let Some(window) = app.get_webview_window(label) {
            if window.is_visible().unwrap_or(false) {
                let _ = hide_panel(&window);
            }
        }
    }
    let _ = app.emit_to("main", "calendar-opened", target);
}

fn hide_main_panel(app: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    MAIN_PANEL_FOCUSED.store(false, Ordering::Relaxed);
    for label in PANEL_LABELS {
        if let Some(window) = app.get_webview_window(label) {
            let _ = hide_panel(&window);
        }
    }
}

fn toggle_calendar_at(app: &tauri::AppHandle, x: i32, y: i32) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            hide_main_panel(app);
        } else {
            show_calendar_at(app, x, y, OpenTarget::Home);
        }
    }
}

#[cfg(windows)]
fn show_windows_context_menu(app: &tauri::AppHandle, x: i32, y: i32) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    hide_main_panel(app);
    let size = window.outer_size()?;
    let (anchor_x, anchor_y) = work_area_anchor(x, y);
    window.set_position(tauri::PhysicalPosition::new(
        anchor_x - size.width as i32 - 8,
        anchor_y - size.height as i32 - 4,
    ))?;
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "system-clock", "打开系统时间", true, None::<&str>)?,
            &MenuItem::with_id(app, "system-date-time", "调整系统时间", true, None::<&str>)?,
            &MenuItem::with_id(app, "system-notifications", "通知设置", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "open-calendar", "打开日历", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?,
            &MenuItem::with_id(app, "online-update", "在线更新", true, None::<&str>)?,
            &MenuItem::with_id(app, "about", "关于", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?,
        ],
    )?;
    *SYSTEM_CLOCK_POINT
        .lock()
        .expect("clock point mutex poisoned") = POINT { x, y };
    let mut point = POINT { x, y };
    if !unsafe { ScreenToClient(window.hwnd()?, &mut point) }.as_bool() {
        return window.popup_menu(&menu);
    }
    let scale = window.scale_factor()?;
    window.popup_menu_at(
        &menu,
        tauri::LogicalPosition::new(point.x as f64 / scale, point.y as f64 / scale),
    )
}

#[cfg(windows)]
fn build_windows_fallback_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    // Standalone tray icon that lets users reach the calendar even when the
    // taskbar-clock interception is unavailable or flaky. It coexists with the
    // mouse hook; left-click toggles the panel at the cursor, right-click opens
    // the same native menu used by the taskbar entry.
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open-calendar", "打开日历", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?,
            &MenuItem::with_id(app, "online-update", "在线更新", true, None::<&str>)?,
            &MenuItem::with_id(app, "about", "关于", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?,
        ],
    )?;
    let icon = app.default_window_icon().cloned();
    let mut builder = TrayIconBuilder::with_id("calendar-fallback-tray")
        .tooltip("日历")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle().clone();
                let runner = app.clone();
                let _ = runner.run_on_main_thread(move || {
                    let mut cursor = POINT::default();
                    let (x, y) = if unsafe { GetCursorPos(&mut cursor) }.is_ok() {
                        (cursor.x, cursor.y)
                    } else {
                        (0, 0)
                    };
                    toggle_calendar_at(&app, x, y);
                });
            }
        });
    if let Some(icon) = icon {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

#[cfg(windows)]
fn apply_windows_fallback_tray(app: &tauri::AppHandle, state: &AppState) -> Result<(), String> {
    let enabled = state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .fallback_tray_enabled;
    if let Some(tray) = app.tray_by_id("calendar-fallback-tray") {
        // set_visible surfaces a creation/display error instead of swallowing it;
        // a missing tray would otherwise leave the app with no mouse entry.
        tray.set_visible(enabled)
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    if enabled {
        build_windows_fallback_tray(app).map_err(|error| error.to_string())?;
    }
    Ok(())
}

/// True when no Windows entry would remain reachable. The takeover flag is
/// trusted (the hook itself cannot be probed from an IPC handler), but the
/// fallback tray is only counted when it is actually built and visible, and
/// the global shortcut only when a live registration has been published.
#[cfg(windows)]
fn no_entry_available(takeover: bool, fallback: bool, shortcut: bool) -> bool {
    !takeover && !fallback && !shortcut
}

#[cfg(windows)]
#[derive(Copy, Clone)]
enum EntryTarget {
    Takeover,
    Fallback,
    Shortcut,
}

/// Whether applying `new_enabled` to `target` would leave the panel with no
/// reachable entry. `takeover`/`fallback`/`shortcut` are the *current effective*
/// availability of each entry. Enabling is always allowed; disabling a target
/// is refused only when neither of the other two entries is actually available,
/// so a dead shortcut (registration error) or a tray that failed to build does
/// not count as a surviving entry.
#[cfg(windows)]
fn refuses_entry_change(
    takeover: bool,
    fallback: bool,
    shortcut: bool,
    target: EntryTarget,
    new_enabled: bool,
) -> bool {
    if new_enabled {
        return false;
    }
    let (t, f, s) = match target {
        EntryTarget::Takeover => (false, fallback, shortcut),
        EntryTarget::Fallback => (takeover, false, shortcut),
        EntryTarget::Shortcut => (takeover, fallback, false),
    };
    no_entry_available(t, f, s)
}

/// Snapshot of which Windows entries are *effectively* available right now:
/// takeover (by flag), fallback tray (built + visible), and the global
/// shortcut (live published registration). Used by the entry guards and
/// the focus-loss handler so dismissal never strands a panel with no entry.
#[cfg(windows)]
fn effective_entries(app: &tauri::AppHandle, state: &AppState) -> (bool, bool, bool) {
    let (takeover_flag, fallback_flag, _) = read_entry_flags(state);
    // The tray icon's visibility is always toggled in lockstep with the
    // persisted flag (apply_windows_fallback_tray calls set_visible(enabled)),
    // so the tray counts as available when the flag is on and the icon was
    // actually built. Tauri's TrayIcon exposes no is_visible() accessor.
    let fallback = fallback_flag
        && app.tray_by_id("calendar-fallback-tray").is_some();
    let shortcut = state.wake_shortcut.active() != 0;
    (takeover_flag, fallback, shortcut)
}

#[cfg(windows)]
fn read_entry_flags(state: &AppState) -> (bool, bool, bool) {
    let data = state.store.data.lock().expect("store mutex poisoned");
    (
        data.taskbar_clock_takeover_enabled,
        data.fallback_tray_enabled,
        data.global_shortcut_enabled,
    )
}

#[cfg(windows)]
#[tauri::command]
fn fallback_tray_get(state: tauri::State<'_, AppState>) -> bool {
    state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .fallback_tray_enabled
}

#[cfg(windows)]
#[tauri::command]
fn fallback_tray_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    let _entry_change = state.wake_shortcut.begin()?;
    // Refuse to hide the last actually-available entry. The takeover flag and
    // the live shortcut registration are checked here so a dead shortcut or a tray
    // that failed to build is not counted as a usable fallback.
    let (takeover, fallback, shortcut) = effective_entries(&app, &state);
    if refuses_entry_change(takeover, fallback, shortcut, EntryTarget::Fallback, enabled) {
        return Err("至少保留一个入口：任务栏时钟接管、托盘或全局快捷键".into());
    }
    let previous = state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .fallback_tray_enabled;
    // Persist via a transaction so a write failure (UnsafeToWrite / disk error)
    // is reported instead of silently leaving the flag set in memory only.
    state
        .store
        .transaction(|data| {
            data.fallback_tray_enabled = enabled;
            Ok(())
        })
        .map_err(|error| format!("无法保存设置：{error}"))?;
    if let Err(error) = apply_windows_fallback_tray(&app, &state) {
        // The tray did not actually appear; roll the persisted flag back so it
        // does not advertise an entry that does not exist.
        let _ = state.store.transaction(|data| {
            data.fallback_tray_enabled = previous;
            Ok(())
        });
        return Err(format!("托盘创建失败：{error}"));
    }
    Ok(enabled)
}

#[cfg(windows)]
#[tauri::command]
fn taskbar_clock_takeover_get(state: tauri::State<'_, AppState>) -> bool {
    state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .taskbar_clock_takeover_enabled
}

#[cfg(windows)]
#[tauri::command]
fn taskbar_clock_takeover_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> Result<bool, String> {
    let _entry_change = state.wake_shortcut.begin()?;
    let (takeover, fallback, shortcut) = effective_entries(&app, &state);
    if refuses_entry_change(takeover, fallback, shortcut, EntryTarget::Takeover, enabled) {
        return Err("至少保留一个入口：任务栏时钟接管、托盘或全局快捷键".into());
    }
    match state.store.transaction(|data| {
        data.taskbar_clock_takeover_enabled = enabled;
        Ok(())
    }) {
        Ok(()) => {
            // The hook reads this static on every click; tracking and the hover
            // overlay consult it on their next poll, so the effect applies
            // without a restart. Only update it after the persist succeeded.
            TAKEOVER_ENABLED.store(enabled, Ordering::Relaxed);
            Ok(enabled)
        }
        Err(error) => Err(format!("无法保存设置：{error}")),
    }
}

struct WakeRegistration<'a>(&'a tauri::AppHandle);

impl wake_shortcut::Registration for WakeRegistration<'_> {
    fn register(&self, key: tauri_plugin_global_shortcut::Shortcut) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.0.global_shortcut().register(key).map_err(|e| e.to_string())
    }

    fn unregister(&self, key: tauri_plugin_global_shortcut::Shortcut) -> Result<(), String> {
        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        self.0.global_shortcut().unregister(key).map_err(|e| e.to_string())
    }
}

/// Apply the persisted global-shortcut preference at startup and store the
/// resulting registration error so the UI can report a conflict.
fn configure_global_shortcut(app: &tauri::AppHandle, state: &AppState) {
    use wake_shortcut::Registration;
    let (enabled, value) = {
        let data = state.store.data.lock().expect("store mutex poisoned");
        (data.global_shortcut_enabled, data.global_shortcut.clone())
    };
    let error = if enabled {
        wake_shortcut::validate(&value).and_then(|key| {
            WakeRegistration(app).register(key).map_err(|e| format!("conflict:{e}"))?;
            state.wake_shortcut.publish(key.id());
            Ok(())
        }).err()
    } else {
        None
    };
    *state
        .global_shortcut_error
        .lock()
        .expect("global shortcut error mutex poisoned") = error;
}

#[tauri::command]
fn global_shortcut_get(state: tauri::State<'_, AppState>) -> GlobalShortcutConfig {
    let (enabled, shortcut) = {
        let data = state.store.data.lock().expect("store mutex poisoned");
        (data.global_shortcut_enabled, data.global_shortcut.clone())
    };
    let error = state
        .global_shortcut_error
        .lock()
        .expect("global shortcut error mutex poisoned")
        .clone();
    GlobalShortcutConfig {
        enabled,
        shortcut,
        error,
    }
}

#[tauri::command]
fn global_shortcut_recording(state: tauri::State<'_, AppState>, enabled: bool) {
    state.wake_shortcut.set_recording(enabled);
}

#[tauri::command]
async fn global_shortcut_set(
    app: tauri::AppHandle,
    enabled: bool,
    shortcut: Option<String>,
) -> Result<GlobalShortcutConfig, String> {
    // Plugin operations wait for the GUI thread. Do not hold a mutex that the
    // GUI/event handler needs, nor run these operations on an async executor.
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _entry_change = state.wake_shortcut.begin()?;
        #[cfg(windows)]
        {
            let (takeover, fallback, live) = effective_entries(&app, &state);
            if refuses_entry_change(takeover, fallback, live, EntryTarget::Shortcut, enabled) {
                return Err("lastEntry".into());
            }
        }
        let explicit_binding = shortcut.is_some();
        let value = shortcut.unwrap_or_else(|| {
            state.store.data.lock().expect("store mutex poisoned").global_shortcut.clone()
        });
        let next = if enabled || explicit_binding {
            Some(wake_shortcut::validate(&value)?)
        } else {
            None
        };
        let previous = {
            let data = state.store.data.lock().expect("store mutex poisoned");
            wake_shortcut::validate(&data.global_shortcut).ok()
                .filter(|key| key.id() == state.wake_shortcut.active())
        };
        let result = wake_shortcut::change(&WakeRegistration(&app), &state.wake_shortcut,
            previous, next, enabled, || state.store.transaction(|data| {
                data.global_shortcut_enabled = enabled;
                data.global_shortcut = value.clone();
                Ok(())
            }));
        match result {
            Ok(error) => {
                GLOBAL_SHORTCUT_HELD.store(false, Ordering::Relaxed);
                *state.global_shortcut_error.lock().expect("shortcut error mutex poisoned") = error.clone();
                Ok(GlobalShortcutConfig { enabled, shortcut: value, error })
            }
            Err(error) => {
                if state.wake_shortcut.active() == 0 {
                    *state.global_shortcut_error.lock().expect("shortcut error mutex poisoned") = Some(error.clone());
                }
                Err(error)
            }
        }
    }).await.map_err(|e| format!("registration:{e}"))?
}

#[cfg(target_os = "macos")]
fn configure_macos_panel(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use objc2_app_kit::{NSPopUpMenuWindowLevel, NSWindow, NSWindowCollectionBehavior};
    use objc2_foundation::NSProcessInfo;

    const PANEL_RADIUS: f64 = 16.0;

    if macos_glass_available() {
        use objc2::MainThreadMarker;
        use objc2_app_kit::{NSAutoresizingMaskOptions, NSGlassEffectView, NSGlassEffectViewStyle};

        let ns_window = window.ns_window()? as *mut NSWindow;
        unsafe {
            let native = &*ns_window;
            if let Some(content) = native.contentView() {
                let glass = NSGlassEffectView::new(
                    MainThreadMarker::new().expect("panel requires main thread"),
                );
                glass.setFrame(content.frame());
                glass.setAutoresizingMask(
                    NSAutoresizingMaskOptions::ViewWidthSizable
                        | NSAutoresizingMaskOptions::ViewHeightSizable,
                );
                glass.setCornerRadius(PANEL_RADIUS);
                glass.setStyle(NSGlassEffectViewStyle::Regular);
                glass.setContentView(Some(&content));
                native.setContentView(Some(&glass));
                // Clip the backing layer so the key window's shadow follows the glass corners.
                glass.setWantsLayer(true);
                if let Some(layer) = glass.layer() {
                    layer.setCornerRadius(PANEL_RADIUS);
                    layer.setMasksToBounds(true);
                }
            }
        }
    } else {
        window.set_effects(
            EffectsBuilder::new()
                .effect(Effect::Menu)
                .radius(PANEL_RADIUS)
                .build(),
        )?;
    }
    window.set_shadow(true)?;
    let ns_window = window.ns_window()? as *mut NSWindow;
    // The window is created by Tauri; AppKit settings make it behave as a transient menu panel.
    unsafe {
        // Full-screen apps cover floating windows; menu popups must sit above them.
        (*ns_window).setLevel(NSPopUpMenuWindowLevel);
        // Focus-loss handling below dismisses the panel without AppKit hiding it
        // during the activation change from the full-screen application.
        (*ns_window).setHidesOnDeactivate(false);
        // FullScreenAuxiliary only joins our own app's full-screen windows. On
        // macOS 13+, a floating overlay must explicitly join other apps' Spaces.
        let fullscreen_behavior = if NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion
            >= 13
        {
            NSWindowCollectionBehavior::CanJoinAllApplications
        } else {
            NSWindowCollectionBehavior::FullScreenAuxiliary
        };
        (*ns_window).setCollectionBehavior(
            NSWindowCollectionBehavior::CanJoinAllSpaces
                | NSWindowCollectionBehavior::Transient
                | fullscreen_behavior,
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_glass_available() -> bool {
    use objc2_foundation::NSProcessInfo;

    NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
        >= 26
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn macos_glass_enabled() -> bool {
    macos_glass_available()
}

#[cfg(target_os = "macos")]
fn menu_bar_icon() -> tauri::image::Image<'static> {
    // Draw at 2x the 22pt status-item size to keep the edges sharp on Retina displays.
    let mut pixels = vec![0; 44 * 44 * 4];
    for y in 0..44 {
        for x in 0..44 {
            let outline = (x == 2 || x == 41) && (7..=41).contains(&y)
                || (y == 7 || y == 41 || y == 18) && (2..=41).contains(&x);
            let ring = (y <= 12) && ((10..=13).contains(&x) || (30..=33).contains(&x));
            let date = (23..=35).contains(&y) && ((10..=17).contains(&x) || (26..=33).contains(&x));
            if outline || ring || date {
                let index = (y * 44 + x) * 4;
                pixels[index + 3] = 255;
            }
        }
    }
    tauri::image::Image::new_owned(pixels, 44, 44)
}

#[cfg(target_os = "macos")]
fn menu_bar_date_icon(style: MenuBarStyle, weekdays: &[String; 7]) -> tauri::image::Image<'static> {
    use objc2::{runtime::AnyObject, AnyThread};
    use objc2_app_kit::{
        NSAttributedStringNSStringDrawing, NSBezierPath, NSBitmapImageRep, NSColor,
        NSDeviceRGBColorSpace, NSFont, NSFontAttributeName, NSForegroundColorAttributeName,
        NSGraphicsContext,
    };
    use objc2_foundation::{NSAttributedString, NSAttributedStringKey, NSDictionary, NSString};

    let today = Local::now();
    const SIZE: usize = 44;
    let rep = unsafe {
        NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
            NSBitmapImageRep::alloc(), std::ptr::null_mut(), SIZE as isize, SIZE as isize, 8, 4, true, false,
            NSDeviceRGBColorSpace, 0, 0,
        )
    }.expect("failed to create menu bar image");
    let bytes_per_row = rep.bytesPerRow() as usize;
    unsafe { std::slice::from_raw_parts_mut(rep.bitmapData(), bytes_per_row * SIZE) }.fill(0);
    let context = NSGraphicsContext::graphicsContextWithBitmapImageRep(&rep)
        .expect("failed to create menu bar drawing context");
    NSGraphicsContext::saveGraphicsState_class();
    NSGraphicsContext::setCurrentContext(Some(&context));
    NSColor::whiteColor().setFill();
    NSBezierPath::fillRect(objc2_foundation::NSRect::new(
        objc2_foundation::NSPoint::new(1.0, 1.0),
        objc2_foundation::NSSize::new(42.0, 42.0),
    ));

    let draw_line = |text: &str, font_size: f64, bottom: f64| {
        let font = NSFont::boldSystemFontOfSize(font_size);
        let color = NSColor::blackColor();
        let keys: [&NSAttributedStringKey; 2] =
            unsafe { [NSFontAttributeName, NSForegroundColorAttributeName] };
        let values: [&AnyObject; 2] = [font.as_ref(), color.as_ref()];
        let attributes = NSDictionary::from_slices(&keys, &values);
        let string = NSString::from_str(text);
        let line = unsafe {
            NSAttributedString::initWithString_attributes(
                NSAttributedString::alloc(),
                &string,
                Some(&attributes),
            )
        };
        let size = line.size();
        line.drawAtPoint(objc2_foundation::NSPoint::new(
            (SIZE as f64 - size.width) / 2.0,
            bottom,
        ));
    };

    match style {
        MenuBarStyle::Date => draw_line(&today.day().to_string(), 32.0, 2.0),
        MenuBarStyle::WeekdayDate => {
            let weekday = &weekdays[today.weekday().num_days_from_sunday() as usize];
            draw_line(weekday, if weekday.is_ascii() { 15.0 } else { 18.0 }, 22.0);
            draw_line(&today.day().to_string(), 22.0, 0.0);
        }
        MenuBarStyle::Calendar => unreachable!(),
    }

    NSGraphicsContext::restoreGraphicsState_class();
    let mut pixels = vec![0; SIZE * SIZE * 4];
    let bitmap = rep.bitmapData();
    for row in 0..SIZE {
        let source =
            unsafe { std::slice::from_raw_parts(bitmap.add(row * bytes_per_row), SIZE * 4) };
        pixels[row * SIZE * 4..(row + 1) * SIZE * 4].copy_from_slice(source);
    }
    tauri::image::Image::new_owned(pixels, SIZE as u32, SIZE as u32)
}

#[cfg(target_os = "macos")]
fn enlarge_menu_bar_icon(tray: &tauri::tray::TrayIcon) -> tauri::Result<()> {
    use objc2::MainThreadMarker;
    use objc2_foundation::NSSize;

    // tray-icon sets NSImage to 18pt on every update; display the 44px bitmap at 2x.
    tray.with_inner_tray_icon(|inner| {
        let Some(item) = inner.ns_status_item() else {
            return;
        };
        let Some(button) =
            item.button(MainThreadMarker::new().expect("menu bar requires main thread"))
        else {
            return;
        };
        if let Some(image) = button.image() {
            image.setSize(NSSize::new(22.0, 22.0));
        }
    })
}

#[cfg(target_os = "macos")]
fn update_menu_bar_icon(app: &tauri::AppHandle, style: MenuBarStyle) -> Result<(), String> {
    let tray = app
        .tray_by_id("calendar-menu-bar")
        .ok_or("菜单栏图标不可用")?;
    let icon = if style == MenuBarStyle::Calendar {
        menu_bar_icon()
    } else {
        let menu = app.state::<MacMenuBar>();
        let weekdays = menu.weekdays.lock().map_err(|e| e.to_string())?.clone();
        menu_bar_date_icon(style, &weekdays)
    };
    tray.set_icon_with_as_template(Some(icon), style == MenuBarStyle::Calendar)
        .map_err(|error| error.to_string())?;
    enlarge_menu_bar_icon(&tray).map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
struct MacMenuBar {
    menu: Menu<tauri::Wry>,
    weekdays: std::sync::Mutex<[String; 7]>,
}

#[cfg(target_os = "macos")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MenuBarLabels {
    tooltip: String,
    open_calendar: String,
    settings: String,
    online_update: String,
    about: String,
    quit: String,
    weekdays: [String; 7],
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn menu_bar_labels_set(
    app: tauri::AppHandle,
    bar: tauri::State<'_, MacMenuBar>,
    state: tauri::State<'_, AppState>,
    labels: MenuBarLabels,
) -> Result<(), String> {
    // Keep the original menu and its event handlers, including while detached.
    for (id, text) in [
        ("open-calendar", labels.open_calendar),
        ("settings", labels.settings),
        ("online-update", labels.online_update),
        ("about", labels.about),
        ("quit", labels.quit),
    ] {
        let item = bar.menu.get(id).ok_or("missing menu item")?;
        item.as_menuitem()
            .ok_or("unexpected menu item")?
            .set_text(text)
            .map_err(|error| error.to_string())?;
    }
    app.tray_by_id("calendar-menu-bar")
        .ok_or("missing menu bar")?
        .set_tooltip(Some(labels.tooltip))
        .map_err(|error| error.to_string())?;
    *bar.weekdays.lock().map_err(|e| e.to_string())? = labels.weekdays;
    let style = menu_bar_style_get(state);
    if style == MenuBarStyle::WeekdayDate {
        update_menu_bar_icon(&app, style)?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn macos_time_changed(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    state.countdown_schedule.clock_changed();
    let _ = app.emit("system-time-changed", ());
    let style = menu_bar_style_get(state);
    if style != MenuBarStyle::Calendar {
        if let Err(error) = update_menu_bar_icon(app, style) {
            eprintln!("calendar tray: failed to refresh date: {error}");
        }
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn menu_bar_style_get(state: tauri::State<'_, AppState>) -> MenuBarStyle {
    state
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .menu_bar_style
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn menu_bar_style_set(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    style: MenuBarStyle,
) -> Result<(), String> {
    let previous = state.store.data.lock().map_err(|error| error.to_string())?.menu_bar_style;
    update_menu_bar_icon(&app, style)?;
    if let Err(error) = state.store.transaction(|data| { data.menu_bar_style = style; Ok(()) }) {
        let _ = update_menu_bar_icon(&app, previous);
        return Err(error);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn show_calendar_below_tray(app: &tauri::AppHandle, target: OpenTarget) {
    let Some(window) = app.get_webview_window("main") else {
        #[cfg(debug_assertions)]
        eprintln!("calendar tray: main window missing");
        return;
    };
    let Some(tray) = app.tray_by_id("calendar-menu-bar") else {
        return;
    };
    // Use the status item's own screen and AppKit coordinates on every display.
    let Ok(Some((tray_frame, visible_frame))) = tray.with_inner_tray_icon(|inner| {
        let item = inner.ns_status_item()?;
        let button = item.button(objc2::MainThreadMarker::new()?)?;
        let status_window = button.window()?;
        let screen = status_window.screen()?;
        let frame = status_window.frame();
        let visible = screen.visibleFrame();
        Some((
            (frame.origin.x, frame.origin.y, frame.size.width),
            (
                visible.origin.x,
                visible.origin.y,
                visible.size.width,
                visible.size.height,
            ),
        ))
    }) else {
        #[cfg(debug_assertions)]
        eprintln!("calendar tray: failed to read status item screen");
        return;
    };
    MAIN_PANEL_FOCUSED.store(false, Ordering::Relaxed);
    PANEL_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed);
    // A key window in an inactive app still requires a click before its webview
    // receives input. Activate the accessory app when opening the calendar.
    match window.ns_window() {
        Ok(ns_window) => unsafe {
            use objc2::MainThreadMarker;
            use objc2_app_kit::NSApplication;
            use objc2_foundation::NSPoint;

            let panel = &*(ns_window as *mut objc2_app_kit::NSWindow);
            let size = panel.frame().size;
            const SAFE_MARGIN: f64 = 12.0;
            let left = visible_frame.0 + SAFE_MARGIN;
            let bottom = visible_frame.1 + size.height + SAFE_MARGIN;
            let x = (tray_frame.0 + (tray_frame.2 - size.width) / 2.0).clamp(
                left,
                (visible_frame.0 + visible_frame.2 - size.width - SAFE_MARGIN).max(left),
            );
            let y = (tray_frame.1 - 6.0).clamp(
                bottom,
                (visible_frame.1 + visible_frame.3 - SAFE_MARGIN).max(bottom),
            );
            panel.setFrameTopLeftPoint(NSPoint::new(x, y));
            panel.orderFrontRegardless();
            #[allow(deprecated)]
            NSApplication::sharedApplication(
                MainThreadMarker::new().expect("menu bar requires main thread"),
            )
            .activateIgnoringOtherApps(true);
            panel.makeKeyAndOrderFront(None);
            // Reopening from the menu while already key sends no new Focused(true).
            if panel.isKeyWindow() {
                MAIN_PANEL_FOCUSED.store(true, Ordering::Relaxed);
            }
            calendar_opened(app, target);
            #[cfg(debug_assertions)]
            eprintln!("calendar tray: show at AppKit ({x}, {y}), screen={visible_frame:?}");
        },
        Err(error) => eprintln!("calendar tray: failed to get native panel: {error}"),
    }
}

#[cfg(target_os = "macos")]
fn toggle_calendar_below_tray(app: &tauri::AppHandle) {
    PANEL_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window("main") {
        let on_active_space = window
            .ns_window()
            .map(|ns_window| unsafe {
                (*(ns_window as *mut objc2_app_kit::NSWindow)).isOnActiveSpace()
            })
            .unwrap_or(false);
        let visible = window.is_visible().unwrap_or(false);
        #[cfg(debug_assertions)]
        let focused = window.is_focused().unwrap_or(false);
        #[cfg(debug_assertions)]
        eprintln!(
            "calendar tray: toggle visible={visible}, active_space={on_active_space}, focused={focused}"
        );
        if visible && on_active_space {
            hide_main_panel(app);
        } else {
            show_calendar_below_tray(app, OpenTarget::Home);
        }
    }
}

#[cfg(target_os = "macos")]
fn setup_macos_menu_bar(app: &mut tauri::App) -> tauri::Result<()> {
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    if let Some(window) = app.get_webview_window("main") {
        configure_macos_panel(&window)?;
    }

    let style = app
        .state::<AppState>()
        .store
        .data
        .lock()
        .expect("store mutex poisoned")
        .menu_bar_style;
    // The main WebView supplies localized labels once it has loaded preferences.
    let weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"].map(String::from);
    let icon = if style == MenuBarStyle::Calendar {
        menu_bar_icon()
    } else {
        menu_bar_date_icon(style, &weekdays)
    };
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open-calendar", "打开日历", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?,
            &MenuItem::with_id(app, "online-update", "在线更新", true, None::<&str>)?,
            &MenuItem::with_id(app, "about", "关于", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?,
        ],
    )?;
    app.manage(MacMenuBar {
        menu: menu.clone(),
        weekdays: std::sync::Mutex::new(weekdays),
    });
    let tray = TrayIconBuilder::with_id("calendar-menu-bar")
        .icon(icon)
        .icon_as_template(style == MenuBarStyle::Calendar)
        .tooltip("日历")
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "quit" {
                app.exit(0);
                return;
            }
            if let Some(target) = OpenTarget::from_menu(event.id().as_ref()) {
                show_calendar_below_tray(app, target);
            }
        })
        .on_tray_icon_event(move |tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state,
                ..
            } = event
            {
                #[cfg(debug_assertions)]
                eprintln!("calendar tray: {button:?} {button_state:?}");
                // Full-screen menu bars can retreat before mouse-up reaches the status item.
                if button_state == MouseButtonState::Down {
                    let app = tray.app_handle();
                    match button {
                        MouseButton::Left => toggle_calendar_below_tray(app),
                        MouseButton::Right => {
                            // A permanently attached NSMenu intercepts left clicks on the status item.
                            // Attach it only while displaying the native right-click menu.
                            if let Err(error) = tray.set_menu(Some(menu.clone())) {
                                eprintln!("calendar tray: failed to attach menu: {error}");
                                return;
                            }
                            if let Err(error) = tray.with_inner_tray_icon(|inner| inner.show_menu())
                            {
                                eprintln!("calendar tray: failed to show menu: {error}");
                            }
                            if let Err(error) = tray.set_menu(None::<Menu<tauri::Wry>>) {
                                eprintln!("calendar tray: failed to detach menu: {error}");
                            }
                        }
                        _ => {}
                    }
                }
            }
        });

    let tray = tray.build(app)?;
    enlarge_menu_bar_icon(&tray)?;
    macos_time::observe(app.handle());
    Ok(())
}

#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Hide the calendar and all auxiliary panels. Used by the Escape key so the
/// gesture collapses every window at once instead of only the focused one.
#[tauri::command]
fn hide_calendar(app: tauri::AppHandle) {
    hide_main_panel(&app);
}

#[tauri::command]
fn show_update_panel(app: tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("日历窗口不可用")?;
    #[cfg(windows)]
    restore_windows_calendar_layout(&window, None).map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    calendar_opened(&app, OpenTarget::Update);
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(())
}

const PANEL_GAP: f64 = 12.0;

fn appearance_panel_layout(
    main_pos: tauri::LogicalPosition<f64>,
    main_size: tauri::LogicalSize<f64>,
    bounds: (f64, f64, f64, f64),
) -> Option<(tauri::LogicalPosition<f64>, tauri::LogicalPosition<f64>, f64)> {
    let (left, top, right, bottom) = bounds;
    let gap = PANEL_GAP;
    let width = (right - left - main_size.width - gap).clamp(320.0, 380.0);
    let y = main_pos.y.clamp(top, (bottom - main_size.height).max(top));
    let mut main_x = main_pos.x;
    let mut x = if main_x - width - gap >= left {
        main_x - width - gap
    } else if main_x + main_size.width + gap + width <= right {
        main_x + main_size.width + gap
    } else if right - left >= main_size.width + gap + width {
        // Keep the preview unobscured on narrow work areas by shifting the pair.
        main_x = right - main_size.width;
        main_x - width - gap
    } else if main_pos.y - main_size.height - gap >= top {
        return Some((
            main_pos,
            tauri::LogicalPosition::new(main_x, main_pos.y - main_size.height - gap),
            width,
        ));
    } else if main_pos.y + main_size.height * 2.0 + gap <= bottom {
        return Some((
            main_pos,
            tauri::LogicalPosition::new(main_x, main_pos.y + main_size.height + gap),
            width,
        ));
    } else {
        return None;
    };
    x = x.clamp(left, (right - width).max(left));
    Some((
        tauri::LogicalPosition::new(main_x, y),
        tauri::LogicalPosition::new(x, y),
        width,
    ))
}

fn adjacent_panel_layout(
    main_pos: tauri::LogicalPosition<f64>,
    main_size: tauri::LogicalSize<f64>,
    width: f64,
    bounds: (f64, f64, f64, f64),
    preview: bool,
) -> (tauri::LogicalPosition<f64>, tauri::LogicalPosition<f64>) {
    let (left, top, right, bottom) = bounds;
    let y = main_pos.y.clamp(top, (bottom - main_size.height).max(top));
    if preview {
        // Use opposite work-area edges on narrow screens rather than resizing either UI.
        let max_x = (right - main_size.width).max(left);
        let x = main_pos.x.clamp((left + width + PANEL_GAP).min(max_x), max_x);
        return (
            tauri::LogicalPosition::new(x, y),
            tauri::LogicalPosition::new((x - width - PANEL_GAP).max(left), y),
        );
    }
    let x = if main_pos.x - width - PANEL_GAP >= left {
        main_pos.x - width - PANEL_GAP
    } else {
        main_pos.x + main_size.width + PANEL_GAP
    };
    (
        main_pos,
        tauri::LogicalPosition::new(x.clamp(left, (right - width).max(left)), y),
    )
}

fn other_aux_panels(label: &str) -> impl Iterator<Item = &'static str> + '_ {
    PANEL_LABELS
        .into_iter()
        .filter(move |&other| other != "main" && other != label)
}

#[tauri::command]
async fn open_aux_panel(
    app: tauri::AppHandle,
    panel: String,
    date: Option<String>,
    preview: Option<bool>,
) -> Result<(), String> {
    let (label, title, mut width) = match panel.as_str() {
        "detail" => ("detail", "日期详情", 350.0),
        "clock" => ("clock", "世界时间", 520.0),
        "appearance" => ("appearance", "外观", 380.0),
        _ => return Err("未知面板".into()),
    };
    let preview = label == "detail" && preview == Some(true);
    let main = app.get_webview_window("main").ok_or("日历窗口不可用")?;
    // Serialize the hide/create/show sequence across quick successive IPC requests.
    static OPEN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _opening = OPEN.lock().await;
    if !main.is_visible().map_err(|error| error.to_string())? {
        return Ok(());
    }
    let scale = main.scale_factor().map_err(|error| error.to_string())?;
    let main_pos = main
        .outer_position()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale);
    let main_size = main
        .outer_size()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale);
    let height = main
        .inner_size()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale)
        .height;
    let (left, top, right, bottom) =
        if let Some(monitor) = main.current_monitor().map_err(|error| error.to_string())? {
            let (position, size) = if preview || label == "appearance" || cfg!(target_os = "macos") {
                (monitor.work_area().position, monitor.work_area().size)
            } else {
                (*monitor.position(), *monitor.size())
            };
            #[cfg(target_os = "macos")]
            let scale = monitor.scale_factor();
            let pos = position.to_logical::<f64>(scale);
            let size = size.to_logical::<f64>(scale);
            (pos.x, pos.y, pos.x + size.width, pos.y + size.height)
        } else {
            (
                main_pos.x,
                main_pos.y,
                main_pos.x + main_size.width,
                main_pos.y + main_size.height,
            )
        };
    let main_size = tauri::LogicalSize::new(main_size.width, height);
    let (main_target, panel_pos) = if label == "appearance" {
        let (main_target, panel_pos, panel_width) = appearance_panel_layout(
            main_pos,
            main_size,
            (left, top, right, bottom),
        )
        .ok_or("屏幕空间不足，无法并排预览外观")?;
        width = panel_width;
        (main_target, panel_pos)
    } else {
        adjacent_panel_layout(main_pos, main_size, width, (left, top, right, bottom), preview)
    };
    if main_target != main_pos {
        main.set_position(main_target).map_err(|error| error.to_string())?;
    }
    for other in other_aux_panels(label) {
        if let Some(window) = app.get_webview_window(other) {
            if window.is_visible().map_err(|error| error.to_string())? {
                // A non-key detail panel needs the main calendar to retain focus.
                if (preview || (cfg!(target_os = "macos") && label == "detail"))
                    && window.is_focused().unwrap_or(false)
                {
                    main.set_focus().map_err(|error| error.to_string())?;
                }
                hide_panel(&window).map_err(|error| error.to_string())?;
            }
        }
    }
    if let Some(window) = app.get_webview_window(label) {
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|error| error.to_string())?;
        window
            .set_position(panel_pos)
            .map_err(|error| error.to_string())?;
        if !window.is_visible().map_err(|error| error.to_string())? {
            #[cfg(target_os = "macos")]
            show_macos_aux_panel(window, false).await?;
            #[cfg(not(target_os = "macos"))]
            {
                window.show().map_err(|error| error.to_string())?;
                // Showing a reused Windows window can activate it; keep the editor key.
                let focus_target = if preview { &main } else { &window };
                focus_target.set_focus().map_err(|error| error.to_string())?;
            }
        } else if label == "appearance" {
            #[cfg(target_os = "macos")]
            show_macos_aux_panel(window, false).await?;
            #[cfg(not(target_os = "macos"))]
            window.set_focus().map_err(|error| error.to_string())?;
        }
        if label == "detail" {
            if let Some(date) = date {
                // The date also refreshes visible-only data in a reused, non-key macOS panel.
                app.emit_to(label, "detail-date-changed", date)
                    .map_err(|error| error.to_string())?;
            }
        }
        let _ = app.emit_to(label, "panel-opened", ());
        return Ok(());
    }
    let url = if label == "detail" {
        format!("?panel=detail&date={}", date.unwrap_or_default())
    } else {
        format!("?panel={label}")
    };
    let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(width, height)
        .position(panel_pos.x, panel_pos.y)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(label == "appearance")
        .shadow(label != "appearance")
        .skip_taskbar(true)
        .accept_first_mouse(true)
        .visible(!cfg!(target_os = "macos"))
        .focused(!preview && (!cfg!(target_os = "macos") || label != "detail"))
        .build()
        .map_err(|error| error.to_string())?;
    #[cfg(target_os = "macos")]
    {
        show_macos_aux_panel(window, true).await?;
        let _ = app.emit_to(label, "panel-opened", ());
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !preview {
            window.set_focus().map_err(|error| error.to_string())?;
        }
        let _ = app.emit_to(label, "panel-opened", ());
        Ok(())
    }
}

#[cfg(target_os = "macos")]
async fn show_macos_aux_panel(
    window: tauri::WebviewWindow,
    newly_created: bool,
) -> Result<(), String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let app = window.app_handle().clone();
    let main = app.get_webview_window("main").ok_or("日历窗口不可用")?;
    app.run_on_main_thread(move || {
        let result = (|| -> tauri::Result<()> {
            if newly_created {
                configure_macos_panel(&window)?;
            }
            if newly_created && window.label() == "appearance" {
                let native = window.ns_window()? as *mut objc2_app_kit::NSWindow;
                let parent = main.ns_window()? as *mut objc2_app_kit::NSWindow;
                unsafe {
                    // The editor follows the preview into full-screen Spaces but can be key.
                    (*parent).addChildWindow_ordered(
                        &*native,
                        objc2_app_kit::NSWindowOrderingMode::Above,
                    );
                }
            }
            if window.label() == "detail" {
                let native = window.ns_window()? as *mut objc2_app_kit::NSWindow;
                let parent = main.ns_window()? as *mut objc2_app_kit::NSWindow;
                unsafe {
                    if newly_created {
                        // Follow the main panel into the full-screen Space it joined.
                        (*parent).addChildWindow_ordered(
                            &*native,
                            objc2_app_kit::NSWindowOrderingMode::Above,
                        );
                    }
                    // The main panel may have closed during asynchronous WebView creation.
                    if main.is_visible()? {
                        // show() makes the window key; keep the calendar interactive.
                        (*native).orderFrontRegardless();
                    }
                }
            } else if main.is_visible()? {
                window.show()?;
                window.set_focus()?;
            }
            Ok(())
        })()
        .map_err(|error| error.to_string());
        let _ = sender.send(result);
    })
    .map_err(|error| error.to_string())?;
    receiver.await.map_err(|error| error.to_string())?
}

#[tauri::command]
fn open_detail_settings(
    app: tauri::AppHandle,
    view: String,
    date: Option<String>,
) -> Result<(), String> {
    match view.as_str() {
        "modules" => (),
        "countdown" if date.as_deref().is_some_and(|day| {
            chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
        }) => (),
        _ => return Err("Invalid settings destination".into()),
    }
    let main = app.get_webview_window("main").ok_or("Calendar window unavailable")?;
    // Focus the editor first. Layout changes preview in the same detail window;
    // only the countdown form takes over without a preview.
    main.set_focus().map_err(|error| error.to_string())?;
    app.emit_to(
        "main",
        "detail-settings-requested",
        serde_json::json!({ "view": view, "date": date }),
    ).map_err(|error| error.to_string())?;
    if view == "countdown" {
        if let Some(detail) = app.get_webview_window("detail") {
            hide_panel(&detail).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
fn close_aux_panel(app: tauri::AppHandle, panel: String) -> Result<(), String> {
    if panel == "main" || !PANEL_LABELS.contains(&panel.as_str()) {
        return Err("未知面板".into());
    }
    if let Some(window) = app.get_webview_window(&panel) {
        if panel == "appearance" || window.is_focused().unwrap_or(false) {
            if let Some(main) = app.get_webview_window("main") {
                if main.is_visible().map_err(|error| error.to_string())? {
                    main.set_focus().map_err(|error| error.to_string())?;
                }
            }
        }
        hide_panel(&window).map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Serialize plugin initialization: a concurrent launch must not see its
    // instance mutex before the first process has created the IPC window.
    #[cfg(windows)]
    let startup_lock = WindowsStartupLock::acquire().expect("failed to lock Windows startup");
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
        if args.iter().any(|arg| arg == "--autostart") {
            return;
        }
        let panel = app.clone();
        let _ = app.run_on_main_thread(move || {
            let mut cursor = POINT::default();
            let _ = unsafe { GetCursorPos(&mut cursor) };
            show_calendar_at(&panel, cursor.x, cursor.y, OpenTarget::Home);
        });
    }));
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    use tauri_plugin_global_shortcut::ShortcutState;
                    // Probes and retired registrations must never toggle panels.
                    // This callback runs under the plugin's shortcut-map mutex.
                    if app.state::<AppState>().wake_shortcut.active() != event.id {
                        return;
                    }
                    let state = app.state::<AppState>();
                    if state.wake_shortcut.recording() {
                        // Registered keys may never reach the WebView. Record
                        // on release so saving cannot turn key-repeat into a toggle.
                        if event.state == ShortcutState::Released {
                            GLOBAL_SHORTCUT_HELD.store(false, Ordering::Relaxed);
                            let _ = app.emit_to("main", "global-shortcut-recorded", _shortcut.into_string());
                        }
                        return;
                    }
                    // Only act on the press edge; ignore release and OS key-repeat.
                    if event.state != ShortcutState::Pressed {
                        GLOBAL_SHORTCUT_HELD.store(false, Ordering::Relaxed);
                        return;
                    }
                    if GLOBAL_SHORTCUT_HELD.swap(true, Ordering::Relaxed) {
                        return;
                    }
                    let runner = app.clone();
                    let panel = app.clone();
                    // Toggle on the main thread: macOS reuses the menu-bar anchor
                    // / Space semantics; Windows anchors at the cursor work area.
                    let _ = runner.run_on_main_thread(move || {
                        #[cfg(target_os = "macos")]
                        toggle_calendar_below_tray(&panel);
                        #[cfg(windows)]
                        {
                            let mut cursor = POINT::default();
                            let (x, y) = if unsafe { GetCursorPos(&mut cursor) }.is_ok() {
                                (cursor.x, cursor.y)
                            } else {
                                (0, 0)
                            };
                            toggle_calendar_at(&panel, x, y);
                        }
                        #[cfg(not(any(target_os = "macos", windows)))]
                        {
                            let _ = &panel;
                        }
                    });
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            date_format::taskbar_date_format_get,
            #[cfg(windows)]
            date_format::taskbar_date_format_preview,
            #[cfg(windows)]
            date_format::taskbar_date_format_set,
            #[cfg(windows)]
            date_format::taskbar_time_format_get,
            #[cfg(windows)]
            date_format::taskbar_time_format_preview,
            #[cfg(windows)]
            date_format::taskbar_time_format_set,
            #[cfg(target_os = "macos")]
            menu_bar_style_get,
            #[cfg(target_os = "macos")]
            menu_bar_style_set,
            #[cfg(target_os = "macos")]
            menu_bar_labels_set,
            #[cfg(target_os = "macos")]
            macos_glass_enabled,
            quit_app,
            show_update_panel,
            commands::update::check_for_updates,
            commands::update::install_update,
            commands::update::cancel_update,
            commands::autostart::autostart_get,
            commands::autostart::autostart_set,
            commands::runtime::runtime_preferences_get,
            commands::runtime::runtime_preferences_set,
            commands::runtime::storage_health_get,
            commands::countdown::countdown_list,
            commands::countdown::countdown_save,
            commands::countdown::countdown_delete,
            commands::countdown::countdown_calendar,
            commands::countdown::countdown_clear_expired,
            commands::countdown::notification_config_get,
            commands::countdown::notification_config_save,
            commands::countdown::notification_test,
            global_shortcut_get,
            global_shortcut_set,
            global_shortcut_recording,
            #[cfg(windows)]
            fallback_tray_get,
            #[cfg(windows)]
            fallback_tray_set,
            #[cfg(windows)]
            taskbar_clock_takeover_get,
            #[cfg(windows)]
            taskbar_clock_takeover_set,
            open_aux_panel,
            open_detail_settings,
            close_aux_panel,
            hide_calendar,
            commands::world_time::world_time_list_cities,
            commands::world_time::world_time_search,
            commands::world_time::world_time_clocks,
            commands::world_time::world_time_use_24_hour,
            commands::world_time::world_time_set_use_24_hour,
            commands::world_time::world_time_add,
            commands::world_time::world_time_remove,
            commands::world_time::world_time_reorder,
            commands::location::location_get,
            commands::location::location_search,
            commands::location::location_set_manual,
            commands::location::location_clear,
            commands::weather::weather_get,
            commands::weather::weather_clear_cache,
            commands::markets::market_presets,
            commands::markets::market_watchlist,
            commands::markets::market_add,
            commands::markets::market_remove,
            commands::markets::market_quotes,
        ])
        .setup(move |app| {
            #[cfg(windows)]
            drop(startup_lock);
            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("calendar-desktop"));
            app.manage(AppState::new(dir));
            app.manage(commands::update::UpdateRuntime::default());
            let countdown_store = app.state::<AppState>().store.clone();
            commands::countdown::start_scheduler(app.handle().clone(), countdown_store);

            // Register the persisted global wake shortcut (default on). A
            // registration conflict is captured into state rather than failing
            // startup; the UI reports it via global_shortcut_get.
            configure_global_shortcut(app.handle(), app.state::<AppState>().inner());

            #[cfg(target_os = "macos")]
            setup_macos_menu_bar(app)?;

            #[cfg(windows)]
            {
                app.on_menu_event(|app, event| {
                    match event.id().as_ref() {
                        "system-clock" => {
                            let point = *SYSTEM_CLOCK_POINT
                                .lock()
                                .expect("clock point mutex poisoned");
                            let opened = std::thread::spawn(move || {
                                if let Err(error) = taskbar_clock::open_system_clock(point) {
                                    eprintln!("calendar: failed to open system clock: {error}");
                                    false
                                } else {
                                    true
                                }
                            });
                            *SYSTEM_CLOCK_ACTIVE
                                .lock()
                                .expect("system clock mutex poisoned") = Some((point, opened));
                            return;
                        }
                        "system-date-time" | "system-notifications" => {
                            let url = if event.id().as_ref() == "system-date-time" {
                                "ms-settings:dateandtime"
                            } else {
                                "ms-settings:notifications"
                            };
                            if let Err(error) = app.opener().open_url(url, None::<&str>) {
                                eprintln!("calendar: failed to open {url}: {error}");
                            }
                            return;
                        }
                        _ => {}
                    }
                    if event.id().as_ref() == "quit" {
                        app.exit(0);
                        return;
                    }
                    let Some(target) = OpenTarget::from_menu(event.id().as_ref()) else {
                        return;
                    };
                    // Anchor the panel to the monitor the cursor is on instead of
                    // reusing its last position, so opening from the taskbar or the
                    // fallback-tray menu lands on the active display's work area.
                    let mut cursor = POINT::default();
                    let (x, y) = if unsafe { GetCursorPos(&mut cursor) }.is_ok() {
                        (cursor.x, cursor.y)
                    } else {
                        (0, 0)
                    };
                    show_calendar_at(app, x, y, target);
                });
                // Initialize the takeover flag before starting the hook thread:
                // the mouse hook reads TAKEOVER_ENABLED on its first click, and a
                // late store could otherwise let a disabled-takeover run briefly
                // intercept the clock. Bind the State guard before reading it so
                // the borrow is not tied to a dropped temporary (E0716).
                //
                // start_mouse_hook is deferred to after the taskbar-calendar-click
                // / context listeners below, so the hook never emits before a
                // handler is registered.
                {
                    let state = app.state::<AppState>();
                    let takeover = state
                        .store
                        .data
                        .lock()
                        .expect("store mutex poisoned")
                        .taskbar_clock_takeover_enabled;
                    TAKEOVER_ENABLED.store(takeover, Ordering::Relaxed);
                }
                let state = app.state::<AppState>();
                if let Err(error) = apply_windows_fallback_tray(app.handle(), &state) {
                    eprintln!("calendar: fallback tray unavailable: {error}");
                }
                // The autostart plugin relaunches with `--autostart`; in that
                // case keep the panel hidden so a login launch does not pop a
                // window over the user's session. The fallback tray and the
                // global shortcut still provide reliable entry. The only
                // exception is when no entry is actually available at all: then
                // the panel must stay visible or the app becomes unreachable.
                let launched_at_login = std::env::args().any(|arg| arg == "--autostart");
                let (takeover, fallback, shortcut) = effective_entries(app.handle(), &state);
                let no_entry = no_entry_available(takeover, fallback, shortcut);
                if !launched_at_login || no_entry {
                    let mut cursor = POINT::default();
                    if unsafe { GetCursorPos(&mut cursor) }.is_ok() {
                        show_calendar_at(app.handle(), cursor.x, cursor.y, OpenTarget::Home);
                    } else {
                        show_calendar_at(app.handle(), 0, 0, OpenTarget::Home);
                    }
                }
            }

            let handle = app.handle().clone();
            app.listen("taskbar-calendar-click", move |event| {
                let Ok(position) = serde_json::from_str::<serde_json::Value>(event.payload())
                else {
                    return;
                };
                let Some(x) = position.get("x").and_then(|value| value.as_i64()) else {
                    return;
                };
                let Some(y) = position.get("y").and_then(|value| value.as_i64()) else {
                    return;
                };
                #[cfg(windows)]
                if let Some((clock_point, opened)) = SYSTEM_CLOCK_ACTIVE
                    .lock()
                    .expect("system clock mutex poisoned")
                    .take()
                {
                    let app = handle.clone();
                    std::thread::spawn(move || {
                        close_system_clock(clock_point, opened);
                        let panel = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            toggle_calendar_at(&panel, x as i32, y as i32)
                        });
                    });
                    return;
                }
                #[cfg(windows)]
                {
                    // Rust listeners run on the emitter's thread; do not wait
                    // for window operations inside the low-level mouse hook.
                    let panel = handle.clone();
                    let _ = handle.run_on_main_thread(move || toggle_calendar_at(&panel, x as i32, y as i32));
                }
                #[cfg(not(windows))]
                toggle_calendar_at(&handle, x as i32, y as i32);
            });

            let handle = app.handle().clone();
            app.listen("taskbar-calendar-context", move |event| {
                let Ok(position) = serde_json::from_str::<serde_json::Value>(event.payload())
                else {
                    return;
                };
                let Some(x) = position.get("x").and_then(|value| value.as_i64()) else {
                    return;
                };
                let Some(y) = position.get("y").and_then(|value| value.as_i64()) else {
                    return;
                };
                #[cfg(windows)]
                {
                    let system_clock = SYSTEM_CLOCK_ACTIVE
                        .lock()
                        .expect("system clock mutex poisoned")
                        .take();
                    let app = handle.clone();
                    std::thread::spawn(move || {
                        if let Some((clock_point, opened)) = system_clock {
                            close_system_clock(clock_point, opened);
                        }
                        if let Err(error) = show_windows_context_menu(&app, x as i32, y as i32) {
                            eprintln!("calendar: failed to show native context menu: {error}");
                        }
                    });
                }
                #[cfg(not(windows))]
                show_calendar_at(&handle, x as i32, y as i32, OpenTarget::Home);
            });

            // The mouse hook is started after the taskbar-calendar-click /
            // context listeners above so emitted clicks always have a handler.
            // The takeover flag was already initialized earlier in setup; the
            // panel visibility was handled by the autostart / no-entry check.
            #[cfg(windows)]
            {
                start_mouse_hook(app.handle().clone());
            }

            #[cfg(debug_assertions)]
            {
                let window = app
                    .get_webview_window("main")
                    .expect("main window not found");
                window.set_title("dogeCalendar")?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    if window.label() == "main" {
                        hide_main_panel(window.app_handle());
                    } else if PANEL_LABELS.contains(&window.label()) {
                        let _ = close_aux_panel(window.app_handle().clone(), window.label().into());
                    } else {
                        let _ = window.hide();
                    }
                }
                #[cfg(target_os = "macos")]
                tauri::WindowEvent::Focused(true) => {
                    PANEL_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed);
                    if window.label() == "main" {
                        MAIN_PANEL_FOCUSED.store(true, Ordering::Relaxed);
                    }
                }
                #[cfg(windows)]
                tauri::WindowEvent::Focused(true) => {
                    WINDOWS_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed);
                    if window.label() == "main" {
                        schedule_windows_calendar_layout(window.app_handle());
                    }
                }
                #[cfg(windows)]
                tauri::WindowEvent::ScaleFactorChanged { .. } | tauri::WindowEvent::Resized(_)
                    if window.label() == "main" =>
                {
                    schedule_windows_calendar_layout(window.app_handle());
                }
                tauri::WindowEvent::Focused(false) => {
                    #[cfg(target_os = "macos")]
                    {
                        #[cfg(debug_assertions)]
                        eprintln!("calendar tray: {} lost focus", window.label());
                        let generation = PANEL_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
                        let window = window.clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                            let app = window.app_handle().clone();
                            let _ = app.run_on_main_thread(move || {
                                if PANEL_FOCUS_GENERATION.load(Ordering::Relaxed) != generation {
                                    return;
                                }
                                let panel_focused =
                                    PANEL_LABELS.iter().any(|label| {
                                        window
                                            .app_handle()
                                            .get_webview_window(label)
                                            .is_some_and(|aux| aux.is_focused().unwrap_or(false))
                                    });
                                // Moving between our panels is not dismissal.
                                if !panel_focused && MAIN_PANEL_FOCUSED.load(Ordering::Relaxed) {
                                    hide_main_panel(window.app_handle());
                                }
                            });
                        });
                    }
                    #[cfg(windows)]
                    {
                        let generation =
                            WINDOWS_FOCUS_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
                        let app = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
                            let panel_app = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                if WINDOWS_FOCUS_GENERATION.load(Ordering::Relaxed) != generation {
                                    return;
                                }
                                let panel_focused =
                                    PANEL_LABELS.iter().any(|label| {
                                        panel_app.get_webview_window(label).is_some_and(|panel| {
                                            panel.is_focused().unwrap_or(false)
                                        })
                                    });
                                if !panel_focused {
                                    // Do not strand the panel: if no entry is
                                    // actually available (takeover off, tray
                                    // missing/hidden, shortcut in error), keep
                                    // the window visible so it stays reachable.
                                    let state = panel_app.state::<AppState>();
                                    let (takeover, fallback, shortcut) =
                                        effective_entries(&panel_app, &state);
                                    if !no_entry_available(takeover, fallback, shortcut) {
                                        hide_main_panel(&panel_app);
                                    }
                                }
                            });
                        });
                    }
                    #[cfg(all(not(target_os = "macos"), not(windows)))]
                    {
                        let aux_visible = PANEL_LABELS[1..].iter().any(|label| {
                            window
                                .app_handle()
                                .get_webview_window(label)
                                .is_some_and(|aux| aux.is_visible().unwrap_or(false))
                        });
                        if window.label() != "main" || !aux_visible {
                            if window.label() == "main" {
                                hide_main_panel(window.app_handle());
                            } else {
                                let _ = close_aux_panel(window.app_handle().clone(), window.label().into());
                            }
                        }
                    }
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod panel_layout_tests {
    use super::{adjacent_panel_layout, appearance_panel_layout, other_aux_panels, OpenTarget, PANEL_LABELS};
    use tauri::{LogicalPosition, LogicalSize};

    #[test]
    fn native_menu_has_one_destination_per_open() {
        for (id, payload) in [
            ("open-calendar", "home"),
            ("settings", "settings"),
            ("online-update", "update"),
            ("about", "about"),
        ] {
            let target = OpenTarget::from_menu(id).unwrap();
            assert_eq!(serde_json::to_value(target).unwrap(), payload);
        }
        assert!(OpenTarget::from_menu("quit").is_none());
    }

    #[test]
    fn every_aux_panel_replaces_its_siblings_and_preserves_the_main_window() {
        assert_eq!(other_aux_panels("main").collect::<Vec<_>>(), ["detail", "clock", "appearance"]);
        assert_eq!(other_aux_panels("detail").collect::<Vec<_>>(), ["clock", "appearance"]);
        assert_eq!(other_aux_panels("clock").collect::<Vec<_>>(), ["detail", "appearance"]);
        assert_eq!(other_aux_panels("appearance").collect::<Vec<_>>(), ["detail", "clock"]);
    }

    #[test]
    fn detail_preview_stays_left_without_moving_an_already_fitting_editor() {
        let editor = LogicalPosition::new(1492.0, 526.0);
        let size = LogicalSize::new(420.0, 510.0);
        let bounds = (0.0, 0.0, 1920.0, 1040.0);
        assert_eq!(
            adjacent_panel_layout(editor, size, 350.0, bounds, true),
            (editor, LogicalPosition::new(1130.0, 526.0)),
        );
    }

    #[test]
    fn only_preview_shifts_the_editor_on_a_left_edge_monitor() {
        let editor = LogicalPosition::new(-1912.0, -100.0);
        let size = LogicalSize::new(420.0, 510.0);
        let bounds = (-1920.0, -200.0, -1000.0, 840.0);
        assert_eq!(
            adjacent_panel_layout(editor, size, 350.0, bounds, true),
            (LogicalPosition::new(-1558.0, -100.0), LogicalPosition::new(-1920.0, -100.0)),
        );
        assert_eq!(
            adjacent_panel_layout(editor, size, 350.0, bounds, false),
            (editor, LogicalPosition::new(-1480.0, -100.0)),
        );
    }

    #[test]
    fn narrow_work_areas_reduce_the_gap_before_overlapping_the_detail_preview() {
        let editor = LogicalPosition::new(50.0, 135.0);
        for (width, editor_x) in [(775.0, 355.0), (600.0, 180.0)] {
            assert_eq!(
                adjacent_panel_layout(editor, LogicalSize::new(420.0, 510.0), 350.0, (0.0, 40.0, width, 640.0), true),
                (LogicalPosition::new(editor_x, 130.0), LogicalPosition::new(0.0, 130.0)),
            );
        }
    }

    #[test]
    fn appearance_opens_beside_the_preview_and_uses_the_work_area() {
        let main = LogicalPosition::new(1492.0, 526.0);
        let (preview, panel, width) = appearance_panel_layout(
            main,
            LogicalSize::new(420.0, 510.0),
            (0.0, 0.0, 1920.0, 1040.0),
        )
        .unwrap();
        assert_eq!(preview, main);
        assert_eq!(width, 380.0);
        assert_eq!(panel, LogicalPosition::new(1100.0, 526.0));
        assert!(panel.x + width < preview.x);
    }

    #[test]
    fn appearance_uses_the_right_side_when_main_is_at_the_left_edge() {
        let main = LogicalPosition::new(-1912.0, -100.0);
        let (preview, panel, width) = appearance_panel_layout(
            main,
            LogicalSize::new(420.0, 510.0),
            (-1920.0, -200.0, 0.0, 840.0),
        )
        .unwrap();
        assert_eq!(preview, main);
        assert_eq!(panel, LogicalPosition::new(-1480.0, -100.0));
        assert_eq!(width, 380.0);
    }

    #[test]
    fn narrow_work_areas_shrink_the_editor_without_covering_the_calendar() {
        let (preview, panel, width) = appearance_panel_layout(
            LogicalPosition::new(200.0, 90.0),
            LogicalSize::new(420.0, 510.0),
            (0.0, 0.0, 800.0, 600.0),
        )
        .unwrap();
        assert_eq!(preview, LogicalPosition::new(380.0, 90.0));
        assert_eq!(panel, LogicalPosition::new(0.0, 90.0));
        assert_eq!(width, 368.0);
        assert_eq!(panel.x + width + 12.0, preview.x);
    }

    #[test]
    fn portrait_work_areas_can_keep_the_editor_above_the_calendar() {
        let main = LogicalPosition::new(60.0, 680.0);
        let (preview, panel, width) = appearance_panel_layout(
            main,
            LogicalSize::new(420.0, 510.0),
            (0.0, 0.0, 600.0, 1200.0),
        )
        .unwrap();
        assert_eq!(preview, main);
        assert_eq!(width, 320.0);
        assert_eq!(panel, LogicalPosition::new(60.0, 158.0));
        assert!(panel.y + 510.0 < main.y);
    }

    #[test]
    fn insufficient_work_area_never_opens_the_editor_over_the_preview() {
        assert!(appearance_panel_layout(
            LogicalPosition::new(10.0, 10.0),
            LogicalSize::new(420.0, 510.0),
            (0.0, 0.0, 600.0, 600.0),
        )
        .is_none());
    }

    #[test]
    fn panel_lifecycle_and_webview_permissions_include_appearance() {
        assert!(PANEL_LABELS.contains(&"appearance"));
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        for label in PANEL_LABELS {
            assert!(capability["windows"].as_array().unwrap().iter().any(|value| value == label));
        }
    }
}

#[cfg(all(windows, test))]
mod tests {
    use super::{
        no_entry_available, refuses_entry_change, windows_calendar_position,
        windows_calendar_size, EntryTarget,
    };

    #[test]
    fn calendar_size_preserves_configured_logical_dimensions_across_dpi_changes() {
        let config: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        for (scale, width, height) in [
            (1.0, 420, 510),
            (1.25, 525, 638),
            (1.5, 630, 765),
            (2.0, 840, 1020),
            (1.0, 420, 510),
        ] {
            assert_eq!(
                windows_calendar_size(&config, scale),
                Some(tauri::PhysicalSize::new(width, height)),
            );
        }
    }

    #[test]
    fn calendar_size_uses_config_instead_of_stale_window_bounds() {
        let mut config: tauri::Config = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let main = config
            .app
            .windows
            .iter_mut()
            .find(|window| window.label == "main")
            .unwrap();
        main.width = 440.0;
        main.height = 530.0;
        assert_eq!(
            windows_calendar_size(&config, 1.25),
            Some(tauri::PhysicalSize::new(550, 663)),
        );
        config.app.windows.clear();
        assert_eq!(windows_calendar_size(&config, 1.25), None);
    }

    #[test]
    fn calendar_position_uses_resized_bounds_and_the_target_work_area() {
        let work_area = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(-1920, -200),
            size: tauri::PhysicalSize::new(1920, 1040),
        };
        for size in [
            tauri::PhysicalSize::new(420, 510),
            tauri::PhysicalSize::new(525, 638),
        ] {
            let position = windows_calendar_position(size, &work_area);
            assert_eq!(position.x + size.width as i32, -8);
            assert_eq!(position.y + size.height as i32, 836);
        }
    }

    #[test]
    fn calendar_position_keeps_the_origin_visible_in_a_small_remote_work_area() {
        let work_area = tauri::PhysicalRect {
            position: tauri::PhysicalPosition::new(1920, 40),
            size: tauri::PhysicalSize::new(800, 600),
        };
        assert_eq!(
            windows_calendar_position(tauri::PhysicalSize::new(840, 1020), &work_area),
            work_area.position,
        );
    }

    #[test]
    fn no_entry_available_only_when_all_three_off() {
        // Any single live entry keeps the panel reachable.
        assert!(no_entry_available(false, false, false));
        assert!(!no_entry_available(true, false, false));
        assert!(!no_entry_available(false, true, false));
        assert!(!no_entry_available(false, false, true));
        assert!(!no_entry_available(true, true, true));
        // Two-off combinations: as long as one remains, the panel is reachable.
        assert!(!no_entry_available(false, true, true));
        assert!(!no_entry_available(true, false, true));
        assert!(!no_entry_available(true, true, false));
    }

    #[test]
    fn disabling_takeover_rejected_only_when_others_unavailable() {
        // The takeover flag (unverifiable hook) is not a surviving entry once it
        // is being turned off; only a real tray or shortcut keeps the panel open.
        assert!(refuses_entry_change(false, false, false, EntryTarget::Takeover, false));
        assert!(!refuses_entry_change(false, true, false, EntryTarget::Takeover, false));
        assert!(!refuses_entry_change(false, false, true, EntryTarget::Takeover, false));
        assert!(!refuses_entry_change(false, true, true, EntryTarget::Takeover, false));
    }

    #[test]
    fn disabling_fallback_rejected_when_others_dead() {
        // Takeover off + shortcut in error (shortcut=false): refusing to hide
        // the last actually-working tray even though it is the target.
        assert!(refuses_entry_change(false, true, false, EntryTarget::Fallback, false));
        assert!(refuses_entry_change(false, false, false, EntryTarget::Fallback, false));
        // A surviving takeover or shortcut allows hiding the tray.
        assert!(!refuses_entry_change(true, true, false, EntryTarget::Fallback, false));
        assert!(!refuses_entry_change(false, true, true, EntryTarget::Fallback, false));
    }

    #[test]
    fn disabling_shortcut_rejected_when_others_dead() {
        // Takeover off + tray failed to build (fallback=false): the shortcut is
        // the only live entry, so disabling it must be refused.
        assert!(refuses_entry_change(false, false, true, EntryTarget::Shortcut, false));
        assert!(refuses_entry_change(false, false, false, EntryTarget::Shortcut, false));
        assert!(!refuses_entry_change(true, false, true, EntryTarget::Shortcut, false));
        assert!(!refuses_entry_change(false, true, true, EntryTarget::Shortcut, false));
    }

    #[test]
    fn enabling_a_target_is_never_refused() {
        assert!(!refuses_entry_change(false, false, false, EntryTarget::Takeover, true));
        assert!(!refuses_entry_change(false, false, false, EntryTarget::Fallback, true));
        assert!(!refuses_entry_change(false, false, false, EntryTarget::Shortcut, true));
    }
}

#[cfg(all(test, windows))]
mod windows_startup_tests {
    use super::WindowsStartupLock;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn concurrent_startup_waits_until_instance_ipc_is_ready() {
        let first = WindowsStartupLock::acquire().unwrap();
        let (started_tx, started_rx) = mpsc::channel();
        let (acquired_tx, acquired_rx) = mpsc::channel();
        let second = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let _lock = WindowsStartupLock::acquire().unwrap();
            acquired_tx.send(()).unwrap();
        });
        started_rx.recv().unwrap();
        assert!(matches!(
            acquired_rx.recv_timeout(Duration::from_millis(100)),
            Err(mpsc::RecvTimeoutError::Timeout)
        ));
        drop(first);
        acquired_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        second.join().unwrap();
        // Releasing a completed startup must allow a later launch.
        let _next = WindowsStartupLock::acquire().unwrap();
    }
}
