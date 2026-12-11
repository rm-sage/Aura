// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! Tray icon: exists ONLY while the main window is hidden to the tray (the
//! close-to-tray path in window_logic). There it is the window's only route
//! back, so it is created exactly then and removed the moment the window is
//! restored: no permanent tray clutter while the window is on screen / in the
//! taskbar.
//!
//! Created and removed rather than hidden and re-shown: tray-icon's hide is a
//! `NIM_DELETE`, and so is its Drop, which Tauri runs at exit. With one
//! long-lived hidden icon every exit from a visible window deleted an icon
//! that was already gone, and tray-icon printed "Error removing system tray
//! icon" each time. Now the icon is only ever deleted once.
//!
//! Menu:
//!   • Show Aura: re-shows the window (restores from tray-hide / minimise).
//!   • Quit: clean exit (mirrors clicking X with the toggle off).
//!
//! Left-click on the tray icon also re-shows the window (same as Show Aura).

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::image::Image;
use tauri::{AppHandle, Emitter, Manager, Runtime};

const TRAY_ID: &str = "aura-tray";

/// The tray icon SHOULD exist (the window is hidden to the tray). The deferred
/// removal in [`set_tray_visible`] re-checks it, so a hide-to-tray that lands
/// between a restore and its queued removal keeps its icon.
static TRAY_WANTED: AtomicBool = AtomicBool::new(false);

/// Startup half of the tray: registers the menu handler ONCE. Tauri pushes a
/// tray builder's `on_menu_event` onto the app-wide listener list on every
/// build and never removes it, so building the tray per hide with its own
/// handler would stack a duplicate Show / Quit handler each cycle. The icon
/// itself is built on demand (`set_tray_visible(true)`).
pub fn install<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    app.on_menu_event(|app, event| match event.id.as_ref() {
        "tray-show" => show_main_window(app),
        // Route the quit through the window's CloseRequested handler rather
        // than exiting outright. `app.exit(0)` returns from the event loop
        // immediately and runs NONE of the shutdown work: MPV is never torn
        // down (so libmpv can hold its WASAPI device past process exit -
        // landmine #9), a finished episode's scrobble is never flushed, and
        // the cast session is never stopped.
        // request_quit arms the force-quit flag and issues a normal close, so
        // quitting from the tray gets the same teardown as clicking X with
        // tray mode off.
        "tray-quit" => crate::window_logic::request_quit(app.clone()),
        _ => {}
    });
    Ok(())
}

fn build_tray<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let show = MenuItem::with_id(app, "tray-show", "Show Aura", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)
        .map_err(|e| e.to_string())?;
    let menu = Menu::with_items(app, &[&show, &quit]).map_err(|e| e.to_string())?;

    let icon = tray_icon_image(app)?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("Aura")
        .menu(&menu)
        // show_menu_on_left_click: when false, left-click triggers
        // TrayIconEvent::Click instead of opening the menu; we use that
        // to bring the window back into focus, matching Stremio's behaviour.
        .show_menu_on_left_click(false)
        // Keyed by the tray id, so a rebuild replaces it rather than adding one.
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// The tray icon at the size the notification area draws it (Windows): the
/// icon.ico frame for the taskbar's DPI, so the shell never rescales it. The
/// default window icon is tauri-codegen's pick, the ico's FIRST frame (32 px),
/// which Windows nearest-neighbour scaled down to 16 / 20 / 24 px: the jagged
/// tray icon. Built per hide, so a scale change between hides is picked up.
#[cfg(target_os = "windows")]
fn tray_icon_image<R: Runtime>(app: &AppHandle<R>) -> Result<Image<'static>, String> {
    let px = crate::win32::tray_icon_px();
    if let Some((size, png)) = crate::win32::app_icon_png_tileless(px) {
        match Image::from_bytes(png) {
            Ok(img) => return Ok(img.to_owned()),
            Err(e) => crate::devlog!(warn, "tray", "tray icon frame {} px unreadable: {}", size, e),
        }
    }
    default_icon(app)
}

#[cfg(not(target_os = "windows"))]
fn tray_icon_image<R: Runtime>(app: &AppHandle<R>) -> Result<Image<'static>, String> {
    default_icon(app)
}

fn default_icon<R: Runtime>(app: &AppHandle<R>) -> Result<Image<'static>, String> {
    app.default_window_icon()
        .map(|i| i.clone().to_owned())
        .ok_or_else(|| "no default window icon".to_string())
}

/// Create or remove the tray icon. Created only while the main window is hidden
/// to the tray (its sole route back); removed whenever the window is on screen /
/// in the taskbar so it isn't permanent clutter. Main thread only, like every
/// caller (the close handler, the tray's own events, the single-instance
/// handler, the OAuth landing's main-thread closure).
///
/// The removal is queued rather than done inline: a restore is often driven by
/// the tray's own click or menu event, and dropping the icon destroys the
/// hidden window those events came from. Queued, it runs once that dispatch has
/// fully unwound, and only if no hide-to-tray has asked for the icon since.
pub fn set_tray_visible<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    TRAY_WANTED.store(visible, Ordering::SeqCst);
    if visible {
        if app.tray_by_id(TRAY_ID).is_none() {
            if let Err(e) = build_tray(app) {
                crate::devlog!(warn, "tray", "tray icon could not be created: {}", e);
            }
        }
    } else if app.tray_by_id(TRAY_ID).is_some() {
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            if !TRAY_WANTED.load(Ordering::SeqCst) {
                drop(h.remove_tray_by_id(TRAY_ID));
            }
        });
    }
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_webview_window("main") {
        // ORDER IS LOAD-BEARING: show() first, unminimize() second.
        //
        // The close-to-tray path leaves the window hidden AND minimized, and
        // that is deliberate: ShowWindow(SW_SHOW) on a merely hidden window
        // never animates, which is why the tray restore used to snap in with no
        // transition at all. Windows animates the iconic to restored edge, so
        // the window has to still be iconic when we ask for it.
        //
        // show() re-shows it still minimized (SW_SHOW preserves WS_MINIMIZE),
        // and unminimize() is then the SW_RESTORE that animates. Doing it the
        // other way round breaks it silently: tao applies its whole flag diff
        // in one pass and ends with an unconditional SW_HIDE whenever the new
        // flags lack VISIBLE, so unminimize() on a hidden window would
        // SW_RESTORE and immediately re-hide, leaving a cleared WS_MINIMIZE for
        // the following show() to reveal with no animation. Matches the
        // single-instance handler in lib.rs.
        //
        // The webview is made visible again FIRST (it was parked when the
        // window went to the tray), so the page is already producing its
        // first frame when the restore animation starts.
        crate::window_logic::unpark_main_webview(app);
        // The display scale may have changed while the window sat in the
        // tray: re-pick the window's icon frames for its DPI (cheap, main
        // thread, like this whole path).
        #[cfg(target_os = "windows")]
        if let Ok(h) = w.hwnd() {
            crate::win32::set_window_icons(h.0 as isize, None);
        }
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        // Window is back on screen: the tray icon's job is done; remove it.
        set_tray_visible(app, false);
        // Notify the frontend that the window came back from a hidden
        // (tray) state. App.tsx listens and pokes MPV's render context
        // via refresh_video to clear any vo staleness from the
        // off-screen render period, and lets the stale-heartbeat
        // detector run with a tighter window so a stream that died
        // while we were hidden surfaces the reload prompt promptly
        // instead of waiting 8 s of post-resume silence.
        let _ = app.emit("aura:window-restored-from-tray", ());
    }
}
