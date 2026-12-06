// Aura — © 2026 rm-sage. AGPL-3.0-or-later. See LICENSE for full notice.
// SPDX-License-Identifier: AGPL-3.0-or-later

//! `mpv::engine` — Aura's single playback engine: direct-FFI libmpv
//! embedded via `--wid` into an engine-owned host child window.
//!
//! ## Consolidation history (2026-06)
//!
//! This module started life as the render-API rewrite (mpv driven through
//! `mpv_render_context_*` into an engine-owned WGL surface, to fix DWM
//! throttling of the `--wid` child's presentation while Aura was
//! backgrounded). The render path shipped as the default in v0.9.0 but was
//! **consolidated away** in favour of `--wid` embedding on the same FFI
//! foundation, because:
//!
//!   * the render API on this libmpv build is hardcoded to `gl_video` —
//!     `vo=gpu-next` (and with it scRGB/HDR passthrough) is unreachable;
//!     real HDR needed a host DXGI flip swapchain + `WGL_NV_DX_interop2`,
//!     an L-effort HW-gated path that was ultimately not pursued;
//!   * `--wid` + `vo=gpu-next` + d3d11 does correct HDR/Dolby-Vision
//!     passthrough today (`target-colorspace-hint` is honoured by the
//!     d3d11 GPU context). NOTE: the default hwnd swapchain IS eligible
//!     for Win11 Independent-Flip/MPO promotion; when promoted, our PQ
//!     signal is direct-scanned and this QD-OLED's True-Black HDR mode
//!     lifts near-blacks (correct only while DWM composes). This is not
//!     app-fixable — `d3d11-output-mode=composition` breaks `--wid` and an
//!     in-app overlay can't defeat hardware MPO (see the init-opts note);
//!   * dropping the render path also drops `tauri-plugin-libmpv` /
//!     `libmpv-wrapper.dll` (the legacy plugin) entirely — one engine,
//!     one DLL (`libmpv-2.dll`), one event channel.
//!
//! Off-focus frame drops were root-caused to the NVIDIA "Background
//! Application Max Frame Rate" setting capping aura.exe when unfocused
//! (a per-machine driver config, not a DWM/swapchain or render-path
//! issue); with that disabled, off-focus playback holds full frame rate.
//!
//! ## Architecture
//!
//! A dedicated engine thread owns a plain Win32 host child window (black
//! class brush, `HWND_BOTTOM` so the transparent WebView2 stays on top),
//! creates the mpv handle with `wid=<host HWND>` + `vo=gpu-next` +
//! `hwdec=auto`, and then runs a light pump loop: drain mpv events →
//! drain the command channel → resync geometry to the parent's client
//! rect → sleep [`TICK`]. mpv owns rendering/presentation entirely (its
//! child window of the host), so there is no render loop here.
//!
//! `AURA_MPV2` is no longer honoured — the legacy plugin path it selected
//! is gone. Setting it to an off value logs a warning at startup (see
//! [`legacy_env_requested`]).
//!
//! Windows-only — gated at the `mod` declaration in [`super`].

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;
use std::sync::{
    atomic::{AtomicBool, AtomicIsize, Ordering},
    mpsc::{self, Receiver, Sender, TryRecvError},
    Mutex, OnceLock,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{
    GetLastError, ERROR_CLASS_ALREADY_EXISTS, HINSTANCE, HWND, LPARAM, LRESULT,
    RECT, WPARAM,
};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateSolidBrush, EndPaint, EnumDisplaySettingsW, GetMonitorInfoW,
    MonitorFromWindow, DEVMODEW, ENUM_CURRENT_SETTINGS, MONITORINFO, MONITORINFOEXW,
    MONITOR_DEFAULTTONEAREST, PAINTSTRUCT,
};
use windows::Win32::Foundation::COLORREF;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
    GetForegroundWindow, IsIconic, IsWindow, IsWindowVisible,
    MsgWaitForMultipleObjects, PeekMessageW, RegisterClassW, SetWindowPos,
    TranslateMessage, HWND_BOTTOM, MSG, PM_REMOVE, QS_ALLINPUT,
    SWP_DEFERERASE, SWP_NOACTIVATE, SWP_NOCOPYBITS, SWP_NOMOVE, SWP_NOSIZE,
    SWP_NOZORDER, WINDOW_EX_STYLE, WM_PAINT, WNDCLASSW, WS_CHILD, WS_CLIPCHILDREN,
    WS_VISIBLE,
};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};

use super::ffi::{
    mpv_event_end_file, mpv_event_id, mpv_event_log_message, mpv_event_property,
    mpv_format, mpv_handle, Libmpv,
};
use super::glass::{self, GlassCmd, GlassState};

// ===========================================================================
// Public API
// ===========================================================================

/// Type-erased emit callback the engine uses to push events to the
/// frontend. lib.rs's setup provides a closure that calls
/// `app.emit("mpv-event-main", payload)` on the active `AppHandle`. The
/// engine module stays Tauri-agnostic by going through this boxed `Fn`.
pub type EngineEmit = Box<dyn Fn(&str, serde_json::Value) + Send + Sync + 'static>;

/// Typed property value the engine accepts when forwarding
/// `mpv_set_property`. Tauri command handlers pick the variant that
/// matches mpv's documented format for the property — FLAG for booleans
/// like `pause` / `sub-visibility`, DOUBLE for `volume` / `speed` /
/// `audio-delay`, STRING for `aid` / `sid` (mpv accepts "auto" / "no" /
/// numeric strings here), INT64 for the few integer properties Aura
/// touches. Picking the wrong variant returns an mpv error code rather
/// than corrupting state.
pub enum PropValue {
    Flag(bool),
    Int64(i64),
    Double(f64),
    String(String),
}

/// Format hint for [`EngineCommand::GetProperty`], mirroring mpv's
/// `mpv_format` enum. The engine reads via `mpv_get_property` with the
/// matching format and serialises the result to JSON for the reply
/// channel so the Tauri command handler can hand it straight back to JS.
pub enum GetFormat {
    Flag,
    Int64,
    Double,
    String,
}

/// A request submitted to the engine's render thread.
///
/// The render thread owns `*mut mpv_handle` and `*mut mpv_render_context`
/// uniquely — those pointers stay off other threads to avoid a `Sync`
/// fight with raw FFI types. Tauri command handlers submit a typed
/// `EngineCommand` instead and the render thread drains the queue between
/// frames, executing each on the libmpv client API.
///
/// Phase 4 surface:
/// * Typed variants for the hot, special-cased operations (`LoadFile`
///   needs pre/post pause clears, `TogglePause` / `SetVolume` are
///   submitted often enough to justify dedicated dispatch).
/// * Generic `Command` / `SetProperty` / `GetProperty` variants for the
///   long tail — every other command / property site in lib.rs routes
///   through these.
/// * `GetProperty` carries a synchronous reply `Sender` so the calling
///   Tauri command can await the result.
enum EngineCommand {
    Shutdown,
    LoadFile {
        url: String,
        start_seconds: Option<f64>,
        /// Optional forward proxy applied as a PER-FILE `http-proxy` loadfile
        /// option (auto-scoped + reset when the file ends) — the per-playlist
        /// Live TV proxy. Per-file is used over a global set_property because a
        /// runtime global `http-proxy` change doesn't reliably apply to the
        /// next loadfile's stream open.
        http_proxy: Option<String>,
        /// Stream-name HDR labelling (parsed frontend-side). Under the
        /// "passthrough" HDR mode this routes the load to the PQ output
        /// set (Some(true)) or the plain SDR set (anything else) BEFORE
        /// the loadfile — per-content output without mid-playback writes.
        hdr_hint: Option<bool>,
        /// Optional external audio URL for DASH trailers (1080p+ YouTube ships
        /// video-only + audio-only streams). Set as the `audio-files` option
        /// (via FFI string property) BEFORE the loadfile so the new file picks
        /// it up; cleared to empty for every normal load so a stale trailer
        /// audio URL never bleeds into the next stream. NOT passed through the
        /// comma-joined per-file options string — googlevideo URLs can contain
        /// commas, which would corrupt that list.
        audio_url: Option<String>,
    },
    TogglePause,
    SetVolume(f64),
    Command(Vec<String>),
    SetProperty {
        name: String,
        value: PropValue,
    },
    GetProperty {
        name: String,
        format: GetFormat,
        /// One-shot reply channel: `Ok(Value)` on success, `Err(msg)` on
        /// mpv error or a name/format mismatch. The Tauri handler blocks
        /// on `reply.recv()` and forwards either to JS.
        reply: Sender<Result<serde_json::Value, String>>,
    },
    /// "Real glass over video" (mpv/glass.rs). Handled entirely on the engine
    /// thread, which owns the glass state, the cached video rect and the
    /// async sends.
    Glass(GlassCmd),
}

/// Live engine bookkeeping. Held inside [`ENGINE`] for the engine's lifetime.
struct EngineHandle {
    tx: Sender<EngineCommand>,
    join: Option<JoinHandle<()>>,
}

/// Process-global slot for the live engine. `OnceLock<Mutex<Option<_>>>` so
/// [`start`] / [`shutdown_if_running`] can be called from
/// arbitrary call sites without threading a Tauri-managed state through.
static ENGINE: OnceLock<Mutex<Option<EngineHandle>>> = OnceLock::new();

fn engine_slot() -> &'static Mutex<Option<EngineHandle>> {
    ENGINE.get_or_init(|| Mutex::new(None))
}

/// Parent (main window) HWND, published by [`start`] so helpers that need
/// monitor-relative queries can reach it from any thread without holding
/// engine state. 0 = engine never started.
static PARENT_HWND: AtomicIsize = AtomicIsize::new(0);

/// Refresh rate (Hz) of the monitor the main window currently occupies.
///
/// Used by `set_motion_interpolation` to pin mpv's
/// `display-fps-override`: in `--wid` embedded mode mpv doesn't own a
/// top-level window, so its own vsync/display-FPS estimation is
/// unreliable — and `video-sync=display-resample` with a mis-estimated
/// display FPS resamples video to the wrong clock, which manifests as
/// severe, constant frame drops the moment interpolation turns on.
/// `EnumDisplaySettingsW(ENUM_CURRENT_SETTINGS)` on the window's monitor
/// returns the mode's true vertical refresh, sidestepping the estimate.
pub fn parent_display_refresh_hz() -> Option<f64> {
    let raw = PARENT_HWND.load(Ordering::Acquire);
    if raw == 0 {
        return None;
    }
    unsafe {
        let hwnd = HWND(raw as *mut c_void);
        let hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if hmon.is_invalid() {
            return None;
        }
        let mut mi = MONITORINFOEXW::default();
        mi.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if !GetMonitorInfoW(hmon, &mut mi as *mut MONITORINFOEXW as *mut MONITORINFO)
            .as_bool()
        {
            return None;
        }
        let mut dm = DEVMODEW {
            dmSize: std::mem::size_of::<DEVMODEW>() as u16,
            ..Default::default()
        };
        if !EnumDisplaySettingsW(
            PCWSTR(mi.szDevice.as_ptr()),
            ENUM_CURRENT_SETTINGS,
            &mut dm,
        )
        .as_bool()
        {
            return None;
        }
        let hz = dm.dmDisplayFrequency;
        // 23..1000 sanity window — 0/1 mean "hardware default" (unusable),
        // and anything outside the window is a driver-reporting artifact.
        if !(23..=1000).contains(&hz) {
            return None;
        }
        Some(hz as f64)
    }
}

/// Historical env-var gate for the mpv path. It used to select between
/// this engine and the legacy `tauri-plugin-libmpv` `--wid` path; the
/// legacy path was removed in the engine consolidation, so the variable
/// no longer changes anything. Kept only so [`legacy_env_requested`] can
/// warn users whose launch scripts still set `AURA_MPV2=0`.
pub const ENV_VAR: &str = "AURA_MPV2";

/// True when [`ENV_VAR`] is explicitly set to an off value — `0`,
/// `false`, `off`, or `no` (case-insensitive, trimmed). The setup path
/// devlogs a warning in that case: the legacy engine this used to select
/// no longer exists, so the variable is ignored.
pub fn legacy_env_requested() -> bool {
    match std::env::var(ENV_VAR) {
        Ok(raw) => matches!(
            raw.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "off" | "no",
        ),
        Err(_) => false,
    }
}

/// Whether the engine thread is currently running. Tauri command handlers
/// gate on this to decide between the mpv path and the legacy path.
pub fn is_running() -> bool {
    engine_slot()
        .lock()
        .map(|s| s.is_some())
        .unwrap_or(false)
}

/// Spawn the engine — Aura's only playback path. Idempotent: a second
/// call while the engine is already running returns without doing
/// anything.
///
/// `parent_hwnd` is the Tauri main window's HWND, passed as `isize` so it
/// can cross the thread boundary (`HWND` itself is not `Send`). The engine
/// thread re-wraps it. Passing 0 skips the spawn entirely — a defensive
/// fall-through when the main window's HWND can't be resolved at setup
/// time (every playback command then fails with "engine not running"
/// instead of crashing). `emit` is the channel the engine thread uses to
/// push mpv events (property changes, end-of-file, …) back to the
/// frontend through Tauri.
pub fn start(parent_hwnd: isize, emit: EngineEmit) {
    if parent_hwnd == 0 {
        crate::devlog!(
            error, "mpv",
            "parent HWND is 0 — engine not spawned; playback will be unavailable",
        );
        return;
    }
    let mut slot = match engine_slot().lock() {
        Ok(s) => s,
        Err(e) => {
            crate::devlog!(error, "mpv", "engine slot poisoned on start: {e}");
            return;
        }
    };
    if slot.is_some() {
        return;
    }
    crate::devlog!(
        info, "mpv",
        "spawning playback engine — FFI --wid embedding (parent HWND {parent_hwnd:#x})",
    );
    PARENT_HWND.store(parent_hwnd, Ordering::Release);

    let (tx, rx) = mpsc::channel::<EngineCommand>();
    let join = match thread::Builder::new()
        .name("aura-mpv-engine".into())
        .spawn(move || run_engine(rx, parent_hwnd, emit))
    {
        Ok(j) => j,
        Err(e) => {
            crate::devlog!(error, "mpv", "failed to spawn engine thread: {e}");
            return;
        }
    };

    *slot = Some(EngineHandle { tx, join: Some(join) });
}

/// Submit a `LoadFile` command. Returns an error if the engine isn't
/// running (master gate off or pre-startup) or the channel is closed.
pub fn submit_load_file(
    url: String,
    start_seconds: Option<f64>,
    http_proxy: Option<String>,
    hdr_hint: Option<bool>,
    audio_url: Option<String>,
) -> Result<(), String> {
    submit(EngineCommand::LoadFile { url, start_seconds, http_proxy, hdr_hint, audio_url })
}

/// Submit a `TogglePause` command.
pub fn submit_toggle_pause() -> Result<(), String> {
    submit(EngineCommand::TogglePause)
}

/// Submit a `SetVolume` command. Volume is in mpv's `volume` property
/// units (0.0 = mute, 100.0 = unity gain).
pub fn submit_set_volume(volume: f64) -> Result<(), String> {
    submit(EngineCommand::SetVolume(volume))
}

/// Submit an arbitrary mpv `command` — the `args` slice is the same as
/// the C `const char **args` form: positional command name first, then
/// arguments, no trailing NULL (the engine appends it). Use this for the
/// long tail of Aura's command call sites (seek, stop, frame-step,
/// sub-add, af add/remove, change-list, ...).
pub fn submit_command(args: Vec<String>) -> Result<(), String> {
    submit(EngineCommand::Command(args))
}

/// Submit an arbitrary `mpv_set_property` write. Pick the [`PropValue`]
/// variant that matches mpv's documented format for `name` — getting
/// this wrong returns an mpv error rather than corrupting state.
pub fn submit_set_property(name: String, value: PropValue) -> Result<(), String> {
    submit(EngineCommand::SetProperty { name, value })
}

/// Submit a synchronous `mpv_get_property` read. Returns the property's
/// value as JSON or an mpv error message. Blocks the calling thread on
/// the engine's reply channel — keep the call off the Tauri main runtime
/// (use `spawn_blocking` in the Tauri handler).
pub fn submit_get_property(
    name: String,
    format: GetFormat,
) -> Result<serde_json::Value, String> {
    let (reply_tx, reply_rx) = mpsc::channel();
    submit(EngineCommand::GetProperty {
        name,
        format,
        reply: reply_tx,
    })?;
    // Bounded, NOT a bare `recv()`. The engine thread runs every mpv FFI call
    // inline, and some of them block for seconds (a `sub-add` of a remote URL
    // does its HTTPS GET inside `mpv_command`). An unbounded wait meant one
    // slow command parked every caller behind it on a blocking-pool thread
    // with no way out. The deadline is generous - it exists to break a wedge,
    // not to police latency - and the engine's reply send is already
    // `let _ = reply.send(..)`, so a caller that has given up cannot panic it.
    const REPLY_TIMEOUT: Duration = Duration::from_secs(10);
    match reply_rx.recv_timeout(REPLY_TIMEOUT) {
        Ok(r) => r,
        Err(mpsc::RecvTimeoutError::Timeout) => {
            Err(format!("engine did not answer within {REPLY_TIMEOUT:?}"))
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err("engine reply channel closed".into())
        }
    }
}

/// Submit a "Real glass over video" command (see `mpv/glass.rs`). Never
/// blocks on mpv: the engine sends the shader updates with
/// `mpv_command_async`.
pub fn submit_glass(cmd: GlassCmd) -> Result<(), String> {
    submit(EngineCommand::Glass(cmd))
}

/// Shared submit path — locks the slot briefly, sends through the
/// channel, releases. Multiple Tauri command handlers can call this
/// concurrently; the render thread drains them in order between frames.
fn submit(cmd: EngineCommand) -> Result<(), String> {
    let slot = engine_slot()
        .lock()
        .map_err(|e| format!("engine slot poisoned: {e}"))?;
    let Some(h) = slot.as_ref() else {
        return Err("engine not running".to_string());
    };
    h.tx.send(cmd).map_err(|e| format!("engine channel closed: {e}"))
}

/// Tear down the engine if one is running. Safe to call when none was
/// started — used unconditionally from the `CloseRequested` path so the
/// engine thread (and with it mpv's synchronous mute → stop →
/// terminate_destroy teardown — the WASAPI-clean shutdown discipline,
/// landmine #9) completes before the process exits.
pub fn shutdown_if_running() {
    let mut slot = match engine_slot().lock() {
        Ok(s) => s,
        Err(e) => {
            crate::devlog!(error, "mpv", "engine slot poisoned on shutdown: {e}");
            return;
        }
    };
    let Some(EngineHandle { tx, join }) = slot.take() else {
        return;
    };
    drop(slot);

    let _ = tx.send(EngineCommand::Shutdown);
    if let Some(j) = join {
        join_with_message_pump(j);
    }
    crate::devlog!(info, "mpv", "engine shut down");
}

/// Wait for the engine thread to finish while continuing to pump Win32
/// messages on the calling (main) thread.
///
/// A plain `JoinHandle::join` would block the message loop, which deadlocks
/// the engine's teardown: `DestroyWindow` on a child sends `WM_PARENTNOTIFY`
/// synchronously to the parent window's owning thread (the main thread),
/// and any `SetWindowPos` on a child may route notifications through the
/// parent's thread too. If the main thread is asleep in `join`, those
/// sends never complete and neither side moves. `MsgWaitForMultipleObjects`
/// wakes us up either when the thread finishes OR when a message arrives;
/// in the message-arrived case we drain the queue and loop. Capped at 5 s
/// so a genuinely hung worker can't stall app shutdown indefinitely.
fn join_with_message_pump(j: JoinHandle<()>) {
    use std::os::windows::io::AsRawHandle;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::HANDLE;

    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 0x102;
    const WAIT_FAILED: u32 = 0xFFFF_FFFF;
    const TIMEOUT: Duration = Duration::from_secs(5);

    let raw = j.as_raw_handle();
    let handle = HANDLE(raw);
    let handles = [handle];
    let deadline = Instant::now() + TIMEOUT;

    loop {
        let remaining_ms = deadline
            .saturating_duration_since(Instant::now())
            .as_millis()
            .min(u32::MAX as u128) as u32;
        if remaining_ms == 0 {
            crate::devlog!(
                warn, "mpv",
                "engine join timed out after 5 s — detaching thread",
            );
            std::mem::forget(j);
            return;
        }
        // MsgWaitForMultipleObjects returns WAIT_EVENT(u32) in this windows
        // crate version; compare the inner u32 against the documented
        // sentinels rather than rebinding their names as match patterns.
        let res = unsafe {
            MsgWaitForMultipleObjects(
                Some(&handles),
                false,
                remaining_ms,
                QS_ALLINPUT,
            )
        }
        .0;
        if res == WAIT_OBJECT_0 {
            break;
        }
        if res == WAIT_TIMEOUT {
            crate::devlog!(
                warn, "mpv",
                "engine join timed out — detaching thread",
            );
            std::mem::forget(j);
            return;
        }
        if res == WAIT_FAILED {
            crate::devlog!(
                error, "mpv",
                "MsgWaitForMultipleObjects failed — detaching thread",
            );
            std::mem::forget(j);
            return;
        }
        // Any other wake (typically WAIT_OBJECT_0 + 1 = "messages
        // available") means: pump the queue so the engine thread's
        // cross-thread Win32 sends can complete, then retry the wait.
        unsafe {
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
    if let Err(e) = j.join() {
        crate::devlog!(error, "mpv", "engine thread join panicked: {e:?}");
    }
}

// ===========================================================================
// Render-thread internals
// ===========================================================================

const CLASS_NAME: PCWSTR = w!("AuraMpvEngineWindow");
const WINDOW_NAME: PCWSTR = w!("Aura render-API engine");

/// Title-bar inset for the engine window in windowed mode — matches the
/// custom React-rendered TitleBar height that the existing `--wid` MPV
/// child is also offset under (see `win32::resize_mpv_child_to_parent` call
/// sites in `window_logic.rs`). In native fullscreen the inset is 0 — the
/// title bar is unmounted and the engine occupies the full client area.
const TITLE_BAR_H: i32 = 36;

/// Fallback engine size used only when [`GetClientRect`] on the parent
/// fails at startup (so creation can still succeed and the per-frame resync
/// in [`run_engine`] can recover on the next iteration).
const FALLBACK_W: i32 = 720;
const FALLBACK_H: i32 = 460;

/// Engine pump cadence. mpv owns rendering/presentation entirely under
/// `--wid` embedding, so this loop only drains mpv events, drains the
/// command channel, and resyncs geometry — 5 ms keeps command latency
/// (pause/seek/volume) and event latency (time-pos at ~30 Hz) invisible
/// while costing ~0 CPU. `pin_process_scheduling` holds
/// `timeBeginPeriod(1)` for the process lifetime, so `thread::sleep`
/// granularity here is ~1 ms.
const TICK: Duration = Duration::from_millis(5);
/// Coarse pump cadence while the window is hidden (minimized / tray). Playback
/// is paused there (minimize pauses MPV, or a cast hands off to the device), so
/// there is nothing to present and we only need to stay responsive to commands
/// + mpv events. Drops idle wakeups from ~200/sec to ~7/sec.
const HIDDEN_TICK: Duration = Duration::from_millis(150);
/// Pump cadence while the window is VISIBLE but nothing is loaded (sitting on a
/// menu / Home screen — no file, so no presentation and no frame pacing to do).
/// 33 ms (~30 Hz) keeps geometry tracking and click-to-Play command latency
/// imperceptible while cutting idle wakeups from ~200/sec (TICK) to ~30/sec.
/// Deliberately keyed off file-loaded, NOT pause state: a loaded-but-paused
/// file (and background audio) stays on the fast TICK.
const IDLE_TICK: Duration = Duration::from_millis(33);
/// Minimum spacing between parent-visibility ([`PresentMode`]) detections. The
/// detection issues a DWM round-trip (`DwmGetWindowAttribute`); at the 5 ms
/// playback TICK that was ~190 calls/sec for a value that only changes on
/// minimize / alt-tab. A <=120 ms lag on a transition is imperceptible (it only
/// delays pump coarsening on minimize and un-coarsening on restore).
const MODE_POLL_INTERVAL: Duration = Duration::from_millis(120);

/// "Error while decoding frame" lines, with no first frame since the file
/// opened, after which the load is reported as undecodable. The incident that
/// set it logged one every 4-30 ms (H.264 packets under an HEVC header), so it
/// is reached within a second there; a damaged first GOP or a hardware decoder
/// handing over to software logs a handful.
const UNDECODABLE_ERRORS: u32 = 60;
/// And never sooner than this after the file opened (or a seek), so a burst
/// before the first keyframe has time to resolve into a frame.
const UNDECODABLE_GRACE: Duration = Duration::from_secs(3);

/// Whether the display should be kept awake (set by the frontend via the
/// `set_keep_display_awake` Tauri command when the player is active and
/// unpaused). The render thread reads this each iteration and asserts /
/// releases `SetThreadExecutionState` on transition — see the call in
/// [`run_engine`] and [`crate::win32::set_display_sleep_inhibited`] for why
/// it must be driven from the single render thread.
static DISPLAY_AWAKE_DESIRED: AtomicBool = AtomicBool::new(false);

/// Set by `lib.rs::set_keep_display_awake`. Frontend calls this on every
/// `isPlayerActive && !paused` change. No-op beyond the store; the render
/// loop does the actual SetThreadExecutionState on its own thread.
pub fn set_display_awake_desired(awake: bool) {
    DISPLAY_AWAKE_DESIRED.store(awake, Ordering::Release);
}

/// The pump thread's handle, published once the loop is entered and cleared on
/// teardown. `None` means the engine is not running, so a late wake is a no-op
/// rather than an unpark aimed at a dead thread.
static PUMP_THREAD: Mutex<Option<thread::Thread>> = Mutex::new(None);

/// The engine's host window, so `wake_and_resync` can post it a no-op
/// message: the pump waits in `MsgWaitForMultipleObjects`, which an unpark
/// does not end. 0 while the engine is not running.
static PUMP_HWND: AtomicIsize = AtomicIsize::new(0);

/// Set by [`wake_and_resync`], consumed once per pump iteration. Forces BOTH
/// the parent-visibility re-detect and the geometry pass, which are otherwise
/// rate-limited / edge-triggered and would sleep through a restore.
static FORCE_RESYNC: AtomicBool = AtomicBool::new(false);

/// Whether the last LoadFile carried an HDR hint. A Settings change to
/// passthrough (or a nits change under it) re-pushes the output set while a
/// file may be playing; it reads this so an SDR file keeps the SDR set the
/// per-load routing gave it instead of dropping into the PQ container.
static LAST_LOAD_HDR: AtomicBool = AtomicBool::new(false);

/// See LAST_LOAD_HDR.
pub fn last_load_was_hdr() -> bool {
    LAST_LOAD_HDR.load(Ordering::SeqCst)
}

/// Cut the current pump wait short and force one full resync. Called from the
/// window-event thread when the window goes from minimized back to restored
/// (tray click, taskbar button, Win+D, a second instance raising the first).
///
/// Both halves are needed, and neither is sufficient alone:
///   * While hidden the pump sits on a 150 ms [`HIDDEN_TICK`], so a restore is
///     up to that late servicing the host window's `WM_PAINT` and draining any
///     queued command.
///   * The geometry pass is edge-triggered on a CHANGED rect. Restoring at the
///     SAME size leaves `target_geom == last_geom`, so without the flag it
///     issues no `SetWindowPos` and never re-runs
///     `resize_mpv_child_to_parent`, which is also what re-applies the
///     windowed MPO-poison region. Waking without forcing would be a silent
///     no-op on the common same-size restore.
///
/// Landmine-11 safe: one atomic store plus an unpark. It never touches mpv,
/// never blocks, and hands the engine thread no work. The store happens BEFORE
/// the unpark so a pump that is mid-iteration and about to park still observes
/// it, and `unpark` leaves a token when the thread is not parked yet, so a wake
/// raced against the park is never lost (the next park returns immediately,
/// costing one extra iteration and nothing more).
pub fn wake_and_resync() {
    FORCE_RESYNC.store(true, Ordering::Release);
    if let Ok(guard) = PUMP_THREAD.lock() {
        if let Some(t) = guard.as_ref() {
            t.unpark();
        }
    }
    // The pump's wait is a message wait (see the end of its loop), so a
    // posted WM_NULL is what actually cuts it short.
    let raw = PUMP_HWND.load(Ordering::Acquire);
    if raw != 0 {
        unsafe {
            let _ = windows::Win32::UI::WindowsAndMessaging::PostMessageW(
                Some(HWND(raw as *mut c_void)),
                windows::Win32::UI::WindowsAndMessaging::WM_NULL,
                windows::Win32::Foundation::WPARAM(0),
                windows::Win32::Foundation::LPARAM(0),
            );
        }
    }
}

/// Host-window wndproc. Only `WM_PAINT` is special-cased; everything else
/// (including `WM_SIZE`, `WM_ERASEBKGND`, `WM_WINDOWPOSCHANGED`) goes to
/// the default handler. The engine thread polls the parent's client rect
/// every tick and `SetWindowPos`-es the host when the parent has moved,
/// driving its own resize — the wndproc doesn't need a fast-path because
/// the engine thread is already the source of geometry change.
///
/// * `WM_PAINT` → BeginPaint / EndPaint with no GDI work, return 0. The
///   actual painting is mpv's child window (full host coverage); the host
///   itself only ever shows its black class brush during resize gaps.
///   This handler just validates the paint rect so Windows doesn't
///   immediately re-fire WM_PAINT.
unsafe extern "system" fn engine_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if msg == WM_PAINT {
        let mut ps: PAINTSTRUCT = std::mem::zeroed();
        let _ = BeginPaint(hwnd, &mut ps);
        let _ = EndPaint(hwnd, &ps);
        return LRESULT(0);
    }
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

/// Write the HDR option set for `mode` (see `player::apply_hdr_options`)
/// to the handle as string properties. Used at engine init AND per-load
/// from the pump loop's LoadFile arm — the per-load path engages the PQ
/// output only for HDR-labelled streams, applied BETWEEN files (before
/// the loadfile command), never mid-playback.
unsafe fn apply_hdr_mode_set(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    mode: &str,
    peak_nits: u32,
) {
    let mut opts: indexmap::IndexMap<String, serde_json::Value> =
        indexmap::IndexMap::new();
    crate::player::apply_hdr_options(&mut opts, mode, peak_nits);
    for (name, value) in opts.iter() {
        let value_str = match value {
            serde_json::Value::String(s) => s.clone(),
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::Bool(b) => {
                if *b { "yes".to_string() } else { "no".to_string() }
            }
            // apply_hdr_options only ever emits scalars; skip anything
            // else rather than send a wrong-format value.
            _ => continue,
        };
        if let (Ok(name_c), Ok(value_c)) =
            (CString::new(name.as_str()), CString::new(value_str.as_str()))
        {
            let r = (lib.set_property_string)(handle, name_c.as_ptr(), value_c.as_ptr());
            if r < 0 {
                crate::devlog!(
                    warn, "mpv",
                    "HDR option {name} = {value_str} failed: {}",
                    err_str(lib, r),
                );
            }
        }
    }
}

/// `<null>`-safe NUL-terminated-C-string → owned `String`.
unsafe fn cstr(p: *const c_char) -> String {
    if p.is_null() {
        return "<null>".to_string();
    }
    CStr::from_ptr(p).to_string_lossy().into_owned()
}

unsafe fn err_str(lib: &Libmpv, code: c_int) -> String {
    format!("{code} ({})", cstr((lib.error_string)(code)))
}

/// Run an mpv `command`-style call: `mpv_command(handle, args)`. Args are
/// borrowed `&str`s, internally promoted to NUL-terminated `CString`s and
/// then a `*const c_char` array terminated by a NULL sentinel (libmpv reads
/// past the array bounds otherwise). Returns the mpv error code as a
/// human-readable string on failure.
unsafe fn run_mpv_command(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    args: &[&str],
) -> Result<(), String> {
    let cstrings: Vec<CString> = args
        .iter()
        .map(|s| CString::new(*s))
        .collect::<Result<_, _>>()
        .map_err(|e| format!("argument contained NUL: {e}"))?;
    let mut ptrs: Vec<*const c_char> = cstrings.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(ptr::null());
    let r = (lib.command)(handle, ptrs.as_mut_ptr());
    if r < 0 {
        Err(err_str(lib, r))
    } else {
        Ok(())
    }
}

/// `mpv_command_async(handle, userdata, args)`: queued to mpv's core thread
/// and answered later by an `MPV_EVENT_COMMAND_REPLY` carrying `userdata`
/// (drained, and logged on error, by `drain_mpv_events`). mpv copies the
/// arguments before returning, so the CStrings may drop right after. Used for
/// the glass shader updates, which wait on the VO thread (6 to 9 ms while
/// playing) when sent synchronously (landmine 11). Commands queued this way
/// still run in order with the synchronous ones: both go through the core's
/// one FIFO dispatch queue.
unsafe fn run_mpv_command_async(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    userdata: u64,
    args: &[&str],
) -> Result<(), String> {
    let cstrings: Vec<CString> = args
        .iter()
        .map(|s| CString::new(*s))
        .collect::<Result<_, _>>()
        .map_err(|e| format!("argument contained NUL: {e}"))?;
    let mut ptrs: Vec<*const c_char> = cstrings.iter().map(|c| c.as_ptr()).collect();
    ptrs.push(ptr::null());
    let r = (lib.command_async)(handle, userdata, ptrs.as_mut_ptr());
    if r < 0 {
        Err(err_str(lib, r))
    } else {
        Ok(())
    }
}

/// One glass `change-list` op, async, logged on a submit error.
unsafe fn glass_command(lib: &Libmpv, handle: *mut mpv_handle, args: &[&str]) -> bool {
    match run_mpv_command_async(lib, handle, glass::REPLY_ID, args) {
        Ok(()) => true,
        Err(e) => {
            crate::devlog!(warn, "mpv", "real glass: {} {} failed: {e}", args.first().unwrap_or(&""), args.get(1).unwrap_or(&""));
            false
        }
    }
}

/// Send one full `glsl-shader-opts` set (async).
unsafe fn glass_send_opts(lib: &Libmpv, handle: *mut mpv_handle, opts: &str) -> bool {
    glass_command(lib, handle, &["change-list", "glsl-shader-opts", "add", opts])
}

/// `mpv_set_property("pause", MPV_FORMAT_FLAG, &flag)`. Separate helper
/// because the FLAG-format `data` argument is an `int *` not the C-string
/// form `set_property_string` accepts.
unsafe fn set_pause(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    paused: bool,
) -> Result<(), String> {
    let mut v: c_int = if paused { 1 } else { 0 };
    let r = (lib.set_property)(
        handle,
        b"pause\0".as_ptr() as *const c_char,
        mpv_format::FLAG,
        &mut v as *mut _ as *mut c_void,
    );
    if r < 0 {
        Err(err_str(lib, r))
    } else {
        Ok(())
    }
}

/// `mpv_set_property("volume", MPV_FORMAT_DOUBLE, &v)`. mpv's `volume`
/// property is a `double` in the [0, 100] (or higher) range — 100 is
/// unity gain. Callers should clamp upstream if a hard ceiling is wanted.
unsafe fn set_volume(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    volume: f64,
) -> Result<(), String> {
    let mut v: f64 = volume;
    let r = (lib.set_property)(
        handle,
        b"volume\0".as_ptr() as *const c_char,
        mpv_format::DOUBLE,
        &mut v as *mut _ as *mut c_void,
    );
    if r < 0 {
        Err(err_str(lib, r))
    } else {
        Ok(())
    }
}

/// Generic `mpv_set_property` for the long-tail of property writes
/// outside the hot path. Picks the FFI format based on the [`PropValue`]
/// variant. STRING uses `set_property_string` which takes the value as a
/// NUL-terminated `*const c_char` directly rather than via the
/// `*mut c_void` route (the value isn't mutated either way; the
/// dedicated string entry-point sidesteps the double-pointer convention
/// the FFI version uses for STRING format).
unsafe fn set_property_generic(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    name: &str,
    value: &PropValue,
) -> Result<(), String> {
    let name_c = CString::new(name)
        .map_err(|e| format!("property name contains NUL: {e}"))?;
    let r = match value {
        PropValue::Flag(b) => {
            let mut v: c_int = if *b { 1 } else { 0 };
            (lib.set_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::FLAG,
                &mut v as *mut _ as *mut c_void,
            )
        }
        PropValue::Int64(i) => {
            let mut v: i64 = *i;
            (lib.set_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::INT64,
                &mut v as *mut _ as *mut c_void,
            )
        }
        PropValue::Double(d) => {
            let mut v: f64 = *d;
            (lib.set_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::DOUBLE,
                &mut v as *mut _ as *mut c_void,
            )
        }
        PropValue::String(s) => {
            let v_c = CString::new(s.as_str())
                .map_err(|e| format!("property value contains NUL: {e}"))?;
            (lib.set_property_string)(handle, name_c.as_ptr(), v_c.as_ptr())
        }
    };
    if r < 0 {
        Err(err_str(lib, r))
    } else {
        Ok(())
    }
}

/// Generic `mpv_get_property` for the long-tail of property reads. The
/// return shape mirrors the format choice — `Bool` for FLAG, `Number`
/// for INT64/DOUBLE, `String` for STRING. mpv allocates STRING results
/// on its heap via `mpv_alloc`; the FFI takes ownership and frees via
/// `mpv_free` once the value is copied into a Rust `String`.
unsafe fn get_property_generic(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    name: &str,
    format: GetFormat,
) -> Result<serde_json::Value, String> {
    let name_c = CString::new(name)
        .map_err(|e| format!("property name contains NUL: {e}"))?;
    match format {
        GetFormat::Flag => {
            let mut v: c_int = 0;
            let r = (lib.get_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::FLAG,
                &mut v as *mut _ as *mut c_void,
            );
            if r < 0 {
                Err(err_str(lib, r))
            } else {
                Ok(serde_json::Value::Bool(v != 0))
            }
        }
        GetFormat::Int64 => {
            let mut v: i64 = 0;
            let r = (lib.get_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::INT64,
                &mut v as *mut _ as *mut c_void,
            );
            if r < 0 {
                Err(err_str(lib, r))
            } else {
                Ok(serde_json::Value::Number(serde_json::Number::from(v)))
            }
        }
        GetFormat::Double => {
            let mut v: f64 = 0.0;
            let r = (lib.get_property)(
                handle,
                name_c.as_ptr(),
                mpv_format::DOUBLE,
                &mut v as *mut _ as *mut c_void,
            );
            if r < 0 {
                Err(err_str(lib, r))
            } else {
                Ok(serde_json::Number::from_f64(v)
                    .map(serde_json::Value::Number)
                    .unwrap_or(serde_json::Value::Null))
            }
        }
        GetFormat::String => {
            // `mpv_get_property_string` returns a `char*` mpv heap-owns;
            // the caller must `mpv_free` once the string has been
            // copied into Rust storage. Going through the typed FFI
            // here lets us reuse the existing `get_property_string` /
            // `free` pair without juggling the *mut*mut c_char dance.
            let p = (lib.get_property_string)(handle, name_c.as_ptr());
            if p.is_null() {
                Err(format!("get_property_string('{}') returned NULL", name))
            } else {
                let owned = cstr(p);
                (lib.free)(p as *mut c_void);
                Ok(serde_json::Value::String(owned))
            }
        }
    }
}

/// Render an observed `mpv_event_property` payload as a serde JSON value
/// suitable for the `mpv-event-main` Tauri event the bridge in lib.rs
/// consumes. Returns `Null` when the property couldn't be retrieved (mpv
/// signals this with `format == NONE` or `data == NULL`); the bridge
/// already has a guard that drops null updates so the property's
/// last-known value isn't clobbered.
unsafe fn property_value_to_json(prop: &mpv_event_property) -> serde_json::Value {
    if prop.data.is_null() {
        return serde_json::Value::Null;
    }
    let fmt = prop.format.0;
    if fmt == mpv_format::FLAG.0 {
        let v = *(prop.data as *const c_int);
        serde_json::Value::Bool(v != 0)
    } else if fmt == mpv_format::INT64.0 {
        let v = *(prop.data as *const i64);
        serde_json::Value::Number(serde_json::Number::from(v))
    } else if fmt == mpv_format::DOUBLE.0 {
        let v = *(prop.data as *const f64);
        serde_json::Number::from_f64(v)
            .map(serde_json::Value::Number)
            .unwrap_or(serde_json::Value::Null)
    } else if fmt == mpv_format::STRING.0 {
        // For STRING format `data` points to a `*const c_char` — read the
        // outer pointer first, then the C string itself.
        let ptr = *(prop.data as *const *const c_char);
        if ptr.is_null() {
            serde_json::Value::Null
        } else {
            serde_json::Value::String(cstr(ptr))
        }
    } else {
        serde_json::Value::Null
    }
}

/// Map an `mpv_end_file_reason` enum value to the string the legacy
/// `tauri-plugin-libmpv` plugin emitted. The lib.rs observer bridge
/// already accepts either a string OR the raw int, but matching the
/// legacy string form keeps the bridge's fast path active and the
/// devlog messages identical between engines.
fn end_file_reason_to_str(reason: c_int) -> &'static str {
    match reason {
        0 => "eof",
        2 => "stop",
        3 => "quit",
        4 => "error",
        5 => "redirect",
        _ => "unknown",
    }
}

/// Drain queued mpv events without blocking. Three handlings:
///
/// * `LOG_MESSAGE` → DevConsole.
/// * `PROPERTY_CHANGE` → emit `{name, data}` so the lib.rs observer
///   bridge translates it into `playback-update`.
/// * `END_FILE` → emit `{name: "end-file", data: {reason, error}}` so the
///   bridge fires `playback-end`.
/// * `SHUTDOWN` → logged, drain stops.
///
/// Other events (start-file / file-loaded / seek / playback-restart, …)
/// aren't consumed by the bridge today, so they're discarded silently —
/// Phase 4 can extend this when a setter or observer needs them.
/// Drain pending mpv events. Returns `true` if a `VIDEO_RECONFIG` was seen
/// — mpv's VO (re)created/resized its `--wid` child window, which is the
/// reliable signal that the geometry pump must re-run `resize_mpv_child_to_parent`
/// (to size the child AND re-apply the windowed MPO-poison region on the new
/// child). Without this, the region only landed on the next host-geometry
/// change (e.g. a fullscreen toggle), so initial-playback windowed blacks
/// stayed raised until the user toggled fullscreen.
/// Per-tick summary of the events drained, so the pump loop can gate the
/// cache-state poll against load/seek critical sections (CLAUDE.md landmines
/// #3/#4). SEEK / PLAYBACK_RESTART cover ALL seek sources — including AniSkip's
/// Lua-issued seeks, the original `get_property`-during-seek crash trigger.
#[derive(Default)]
struct EventTick {
    video_reconfig: bool,
    started: bool,
    loaded: bool,
    seek: bool,
    restart: bool,
    ended: bool,
    /// The demuxer said something that means "this stream is damaged". Set from
    /// the LOG_MESSAGE arm. Only ever ENRICHES a jump the pump detected on its
    /// own: mpv rewords its log strings between builds, so text must never be
    /// the thing that fires UI.
    corrupt_hint: Option<&'static str>,
    /// mpv's own codec-agnostic "Error while decoding frame" lines (prefix
    /// `vd`) seen this drain. Counted per load by the pump to spot a file
    /// whose packets do not decode at all (see `UNDECODABLE_ERRORS`).
    vd_errors: u32,
    /// Latest `time-pos` seen this drain, so the pump can spot a discontinuity
    /// without a `get_property` (which must never run during a state
    /// transition; see the landmines in CLAUDE.md).
    time_pos: Option<f64>,
    /// Latest `pause` / `speed` from the observed set (the glass fade needs
    /// to know whether PTS advances, and how fast).
    paused: Option<bool>,
    speed: Option<f64>,
    /// An async glass command mpv answered with an error (its code).
    glass_reply_err: Option<c_int>,
}

unsafe fn drain_mpv_events(lib: &Libmpv, handle: *mut mpv_handle, emit: &EngineEmit) -> EventTick {
    let mut t = EventTick::default();
    loop {
        let ev = (lib.wait_event)(handle, 0.0);
        if ev.is_null() {
            break;
        }
        let id = (*ev).event_id;
        if id == mpv_event_id::NONE {
            break;
        }
        if id == mpv_event_id::VIDEO_RECONFIG {
            t.video_reconfig = true;
            continue;
        }
        // Load/seek lifecycle - tracked to gate the cache-state poll below
        // away from the loadfile/seek critical sections. FILE_LOADED is ALSO
        // forwarded (see below); the other three stay internal.
        if id == mpv_event_id::START_FILE { t.started = true; continue; }
        // FILE_LOADED is the ONLY moment the frontend can know that a position
        // it receives belongs to the file it just asked for. Everything on the
        // property channel is anonymous - `{name, data}` with no file identity
        // - and `loadfile` is asynchronous, so the OUTGOING file keeps emitting
        // perfectly valid `time-pos` at ~30 Hz for as long as it takes mpv to
        // tear it down (measured: 21 ms). React's "new load" window opens even
        // earlier, at notifyNewLoad(), which runs BEFORE `load_video` is
        // invoked - so the frontend cannot solve this alone and neither can a
        // gate keyed on the LoadFile command arriving here.
        //
        // The bug that earned this event: an episode advance whose stream
        // 404'd got auto-retried at the PREVIOUS episode's playhead (1341 s of
        // a 1476 s file), dumping the viewer on the end card of an episode
        // they had not watched. See the frontend's `positionOwnedRef`.
        //
        // START_FILE deliberately NOT used as the signal: mpv generates
        // PROPERTY_CHANGE events only once its queued core events are drained,
        // so a stale `time-pos` can legitimately arrive AFTER START_FILE - and
        // START_FILE also fires for files that never open at all.
        if id == mpv_event_id::FILE_LOADED {
            t.loaded = true;
            emit("file-loaded", serde_json::Value::Null);
            continue;
        }
        if id == mpv_event_id::SEEK { t.seek = true; continue; }
        // Replies to `mpv_command_async` (only the glass updates use it). The
        // result node is owned by mpv and freed on the next wait_event; all
        // we keep is a failure code to log.
        if id == mpv_event_id::COMMAND_REPLY {
            if (*ev).reply_userdata == glass::REPLY_ID && (*ev).error < 0 {
                t.glass_reply_err = Some((*ev).error);
            }
            continue;
        }
        if id == mpv_event_id::PLAYBACK_RESTART { t.restart = true; continue; }
        if id == mpv_event_id::LOG_MESSAGE {
            let m = (*ev).data as *const mpv_event_log_message;
            if !m.is_null() {
                let text = cstr((*m).text);
                let body = text.trim_end();
                // Drop a couple of ultra-high-frequency, zero-signal
                // decoder/filter notes that otherwise flood the DevConsole
                // (one per access unit on HDR / Dolby Vision content). Both
                // are benign: a redundant DV RPU is simply skipped by the
                // decoder, and `mpv_src_default_in` is mpv re-negotiating its
                // filter graph on an on-the-fly frame-property change.
                // Everything else still forwards at debug.
                const MPV_LOG_NOISE: [&str; 2] = [
                    "Multiple Dolby Vision RPUs found in one AU",
                    "mpv_src_default_in:",
                ];
                if !MPV_LOG_NOISE.iter().any(|n| body.contains(n)) {
                    // Damage markers. A corrupt container makes mpv resync to
                    // the next intact point and adopt whatever timestamp it
                    // finds there, which silently teleports the viewer (a real
                    // report: a broken MKV jumped 5m37s and read as an Aura
                    // bug). These are recorded as a HINT with a short life; the
                    // pump decides, off the position discontinuity, whether
                    // anything actually happened.
                    const DAMAGE: [(&str, &str); 4] = [
                        ("Corrupt file detected",   "corrupt-container"),
                        ("Invalid EBML length",     "corrupt-container"),
                        ("Invalid audio PTS",       "timestamp-reset"),
                        ("timestamp reset",         "timestamp-reset"),
                    ];
                    let hit = DAMAGE.iter().find(|(needle, _)| body.contains(needle));
                    if let Some((_, kind)) = hit {
                        t.corrupt_hint = Some(kind);
                    }
                    if cstr((*m).prefix).trim() == "vd" && body.contains("Error while decoding frame") {
                        t.vd_errors = t.vd_errors.saturating_add(1);
                    }
                    // mpv names the file it opens (`Playing: <url>`,
                    // `Failed to open <url>.`), and these lines reach the
                    // DevConsole export, so any URL is redacted the way
                    // Aura's own lines are. Borrowed when there is none.
                    let logged = crate::stremio::redact_urls_in_text(body);
                    // Damage lines go out at WARN so they are visible in the
                    // DevConsole's default filter. Everything else stays at
                    // debug, which is where this whole channel used to sit
                    // regardless of mpv's own severity.
                    if hit.is_some() {
                        crate::devlog!(
                            warn, "mpv",
                            "mpv/{} {}",
                            cstr((*m).prefix).trim(),
                            logged,
                        );
                    } else {
                        crate::devlog!(
                            debug, "mpv",
                            "mpv/{} {}",
                            cstr((*m).prefix).trim(),
                            logged,
                        );
                    }
                }
            }
        } else if id == mpv_event_id::PROPERTY_CHANGE {
            let p = (*ev).data as *const mpv_event_property;
            if !p.is_null() && !(*p).name.is_null() {
                let name = cstr((*p).name);
                let data = property_value_to_json(&*p);
                // Devlog the two drop counters separately — the lib.rs
                // observer bridge doesn't consume them and silent-
                // discards them from the `mpv-event-main` channel.
                // Distinguishing VO drops (frame-drop-count) from
                // decoder drops (decoder-frame-drop-count) tells us
                // WHERE in the pipeline the loss happens:
                //   * VO drops without decoder drops → presentation
                //     timing issue (NVIDIA "Background Application Max
                //     Frame Rate" cap when unfocused, DWM throttling,
                //     swap-interval mismatch, render-loop pacing drift).
                //   * Decoder drops → CPU starvation / process power
                //     throttling. Win11 EcoQoS is the canonical cause
                //     post-2021; pin_process_scheduling now opts out.
                //   * Both → both. mpv usually drops at the decoder
                //     first when CPU-bound.
                // Only logs on change (mpv fires PROPERTY_CHANGE on
                // transitions), so no spam.
                // Debug level: during a sustained drop storm these fire
                // on every increment — at info they flooded the ring
                // buffer + stderr + the Tauri event channel (an overhead
                // amplifier exactly when the system is already behind).
                // The Performance Monitor reads them through
                // perf_monitor::note_drops.
                if name == "frame-drop-count" {
                    crate::perf_monitor::note_drops(false, data.as_i64());
                    crate::devlog!(
                        debug, "mpv",
                        "frame-drop-count → {data} (VO)",
                    );
                } else if name == "decoder-frame-drop-count" {
                    crate::perf_monitor::note_drops(true, data.as_i64());
                    crate::devlog!(
                        debug, "mpv",
                        "decoder-frame-drop-count → {data} (decoder)",
                    );
                }
                // Latest position, for the pump's discontinuity check. Read
                // from the event we already have rather than a get_property,
                // which must never be issued during a state transition.
                if name == "time-pos" {
                    if let Some(v) = data.as_f64() { t.time_pos = Some(v); }
                } else if name == "pause" {
                    if let Some(v) = data.as_bool() { t.paused = Some(v); }
                } else if name == "speed" {
                    if let Some(v) = data.as_f64() { t.speed = Some(v); }
                }
                emit(&name, data);
            }
        } else if id == mpv_event_id::END_FILE {
            let e = (*ev).data as *const mpv_event_end_file;
            if !e.is_null() {
                let mut payload = serde_json::Map::new();
                payload.insert(
                    "reason".into(),
                    serde_json::Value::String(
                        end_file_reason_to_str((*e).reason.0).to_string(),
                    ),
                );
                payload.insert(
                    "error".into(),
                    serde_json::Value::Number(serde_json::Number::from((*e).error as i64)),
                );
                emit("end-file", serde_json::Value::Object(payload));
            }
            t.ended = true;
        } else if id == mpv_event_id::SHUTDOWN {
            crate::devlog!(warn, "mpv", "mpv emitted SHUTDOWN");
            break;
        }
    }
    t
}

/// Three-state visibility classification of the parent window. Under
/// `--wid` embedding mpv owns presentation, so the mode never changes
/// playback itself: it sets the pump's tick tier and the 1 ms timer
/// re-assert, and transitions are devlogged, which remains the easiest way
/// to correlate off-focus frame-drop reports with the window state they
/// happened in.
///
/// * [`Foreground`] — the parent IS `GetForegroundWindow()` AND visible.
/// * [`VisibleBackground`] — visible but NOT foreground (Aura on monitor
///   2, or alongside a foreground app).
/// * [`Hidden`] — minimised, DWM-cloaked (different virtual desktop /
///   UWP shell-ghost), or otherwise not visible.
#[derive(Copy, Clone, PartialEq, Eq, Debug)]
pub enum PresentMode {
    Foreground,
    VisibleBackground,
    Hidden,
}

impl PresentMode {
    /// Human-readable label for devlog messages.
    fn label(self) -> &'static str {
        match self {
            PresentMode::Foreground => "foreground",
            PresentMode::VisibleBackground => "visible-background",
            PresentMode::Hidden => "hidden",
        }
    }
}

/// Determine the [`PresentMode`] from the parent window's current
/// foreground / visibility state. Order matters: a foreground window IS
/// always visible, so we check that first; only fall through to the
/// non-foreground checks when foreground fails.
unsafe fn detect_present_mode(parent: HWND) -> PresentMode {
    if !is_parent_actually_visible(parent) {
        return PresentMode::Hidden;
    }
    if is_parent_foreground(parent) {
        return PresentMode::Foreground;
    }
    PresentMode::VisibleBackground
}

/// True when the parent IS the OS-level foreground window. Used in
/// combination with [`is_parent_actually_visible`] to derive the
/// three-state [`PresentMode`].
unsafe fn is_parent_foreground(parent: HWND) -> bool {
    let fg = GetForegroundWindow();
    !fg.is_invalid() && fg == parent
}

/// True when our parent window is **actually visible** on screen — not
/// minimised, not DWM-cloaked (a different virtual desktop, or a UWP-
/// style ghost), AND the `WS_VISIBLE` style bit is set.
///
/// This is intentionally NOT the same predicate as
/// `GetForegroundWindow() == parent`. The earlier dual-mode loop used
/// foreground detection and treated *every* not-foreground case as
/// "DWM is throttling us; switch to timer-paced render mode" — but
/// DWM doesn't throttle visible-on-another-monitor windows. A user
/// who has Aura playing a stream on monitor 2 while working on
/// monitor 1 expects full-quality playback; the legacy detection
/// dropped them into timer-paced + framedrop+report_swap mode that
/// was actively dropping ~16% of frames OR (with framedrop=no)
/// accumulating decoded-but-undisplayed frames until refocus, which
/// caused the catch-up burst the user reported.
///
/// Real DWM throttling only applies to:
///   * Minimised windows (`IsIconic`).
///   * DWM-cloaked windows (different virtual desktop, hidden by
///     window-management policy, etc.).
///   * Hidden windows (`!IsWindowVisible`).
///
/// For all of those, swap-chain present is throttled to ~1 Hz or
/// suspended entirely. For the visible-but-not-foreground case, DWM
/// composites normally — vsync-blocked SwapBuffers behaves exactly
/// as it does for the foreground window.
unsafe fn is_parent_actually_visible(parent: HWND) -> bool {
    if !IsWindowVisible(parent).as_bool() {
        return false;
    }
    if IsIconic(parent).as_bool() {
        return false;
    }
    // DWMWA_CLOAKED returns a BOOL/DWORD (0 = not cloaked, nonzero =
    // cloaked for a documented reason: virtual desktop, UWP shell-
    // ghost, etc.). Treat any cloaking as "not visible" so we fall
    // back to the lightweight render path in those cases.
    let mut cloaked: u32 = 0;
    let r = DwmGetWindowAttribute(
        parent,
        DWMWA_CLOAKED,
        &mut cloaked as *mut _ as *mut c_void,
        std::mem::size_of::<u32>() as u32,
    );
    if r.is_ok() && cloaked != 0 {
        return false;
    }
    true
}

/// Compute the host child's target geometry from its parent's client
/// rect: full client width, full client height minus the title-bar inset
/// (which is 0 in fullscreen, [`TITLE_BAR_H`] windowed). On failure or a
/// degenerate rect, falls back to a small visible default so the engine
/// can still come up and the per-tick resync can correct on the next
/// iteration once the parent settles.
///
/// NOTE: the render-engine era subtracted a 1px "FSO break" from the
/// fullscreen height so the WGL surface never exactly covered the
/// monitor (Win11 DWM promotes output-sized swapchains to Independent
/// Flip / MPO, which dropped the WebView2 overlay out of composition).
/// That inset is GONE here on purpose: mpv's own DXGI swapchain opts out
/// of the promotion (`SetFullscreenState(FALSE)`), which is why the
/// original legacy `--wid` child never had the problem — and this host
/// window carries no swapchain of its own, only mpv's child does.
unsafe fn parent_client_inset(parent: HWND) -> (i32, i32, i32, i32) {
    let in_fs = crate::win32::is_in_native_fullscreen();
    let y_off = if in_fs { 0 } else { TITLE_BAR_H };
    let mut rc = RECT::default();
    if GetClientRect(parent, &mut rc).is_ok()
        && rc.right > rc.left
        && rc.bottom > rc.top
    {
        let w = rc.right - rc.left;
        let h = (rc.bottom - rc.top - y_off).max(1);
        return (0, y_off, w, h);
    }
    (0, y_off, FALLBACK_W, FALLBACK_H)
}

/// Property writes that move or rescale the video inside mpv's window (the
/// glass's cached `osd-dimensions` go stale). An explicit list: a broad
/// `video-` prefix would also catch `video-sync` (the interpolation toggle)
/// and cost two needless renderer resets.
fn glass_moves_video(name: &str) -> bool {
    matches!(
        name,
        "panscan"
            | "video-zoom"
            | "video-pan-x"
            | "video-pan-y"
            | "video-align-x"
            | "video-align-y"
            | "video-scale-x"
            | "video-scale-y"
            | "video-aspect-override"
            | "video-unscaled"
            | "video-rotate"
            | "video-crop"
            | "keepaspect"
            | "video-margin-ratio-left"
            | "video-margin-ratio-right"
            | "video-margin-ratio-top"
            | "video-margin-ratio-bottom"
    )
}

/// Property writes that can change the output transfer the glass decodes
/// (the HDR option sets, `player::apply_hdr_options`).
fn glass_changes_target(name: &str) -> bool {
    name.starts_with("target-") || name == "tone-mapping" || name == "hdr-compute-peak"
}

/// Apply one `player_glass` command on the engine thread.
unsafe fn glass_apply(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    g: &mut GlassState,
    cmd: GlassCmd,
    playing: Option<(f64, f64)>,
) {
    let now = Instant::now();
    match cmd {
        GlassCmd::Enable(Some(path)) => g.enable(path),
        GlassCmd::Enable(None) => {
            let was_on = g.path.is_some();
            if g.last_active {
                glass_send_opts(lib, handle, &glass::off_opts());
            }
            if let Some(p) = g.disable() {
                glass_command(lib, handle, &["change-list", "glsl-shaders", "remove", &p]);
            }
            g.on_sent(String::new(), false, now);
            if was_on {
                crate::devlog!(info, "mpv", "real glass: disabled");
            }
        }
        GlassCmd::Update { rects, dpr, visible, style } => {
            g.update(rects, dpr, visible, style, now, playing)
        }
        GlassCmd::Clear => g.clear(),
        GlassCmd::EnsureLast => {
            if let (true, Some(p)) = (g.enabled(), g.path.clone()) {
                if g.in_list {
                    glass_command(lib, handle, &["change-list", "glsl-shaders", "remove", &p]);
                }
                let ok = glass_command(lib, handle, &["change-list", "glsl-shaders", "append", &p]);
                g.set_in_list(ok);
            }
        }
    }
}

/// One pump tick of the glass: keep the shader in the list, refresh the
/// cached video rect and output transfer when invalidated, check once that
/// the composite pass runs, and send the parameters when the wanted state
/// changed (one async `change-list glsl-shader-opts add`, deduplicated).
/// Costs a few flag checks on a tick where nothing changed.
unsafe fn glass_service(
    lib: &Libmpv,
    handle: *mut mpv_handle,
    g: &mut GlassState,
    ctx: glass::Ctx,
    readable: bool,
    emit: &EngineEmit,
) {
    let now = Instant::now();
    let mut touched = false;

    if g.enabled() && !g.in_list {
        if let Some(p) = g.path.clone() {
            if glass_command(lib, handle, &["change-list", "glsl-shaders", "append", &p]) {
                g.set_in_list(true);
            } else {
                g.give_up();
            }
            touched = true;
        }
    }

    if readable && (g.needs_area() || g.needs_target()) && g.read_allowed(now) {
        touched = true;
        if g.needs_area() {
            let d = |k: &str| {
                get_property_generic(lib, handle, &format!("osd-dimensions/{k}"), GetFormat::Double)
                    .ok()
                    .and_then(|v| v.as_f64())
            };
            let area = match (d("w"), d("h"), d("ml"), d("mt"), d("mr"), d("mb")) {
                (Some(w), Some(h), Some(ml), Some(mt), Some(mr), Some(mb)) => {
                    glass::VideoArea::from_osd(w, h, ml, mt, mr, mb)
                }
                _ => None,
            };
            g.set_area(area, now);
        }
        if g.needs_target() {
            // STRING, never node (landmine 3). Unreadable: fall back on what
            // the per-load HDR routing chose.
            let t = get_property_generic(lib, handle, "video-target-params/gamma", GetFormat::String)
                .ok()
                .and_then(|v| v.as_str().map(glass::Target::from_gamma))
                .unwrap_or_else(|| {
                    let snap = crate::settings::snapshot();
                    let pq = last_load_was_hdr() && crate::player::resolve_hdr_mode(&snap) == "passthrough";
                    glass::Target { pq, gamma: 2.4 }
                });
            g.set_target(t);
        }
    }

    if readable && g.verify_due(now) {
        touched = true;
        match get_property_generic(lib, handle, "vo-passes", GetFormat::String) {
            Ok(v) => {
                let found = v.as_str().is_some_and(|s| s.contains(glass::COMPOSITE_PASS));
                match g.verify_result(found, now) {
                    glass::Verify::Ok => {
                        crate::devlog!(info, "mpv", "real glass: composite pass is running");
                    }
                    glass::Verify::Retry => {
                        crate::devlog!(info, "mpv", "real glass: composite pass not in vo-passes yet; checking again");
                    }
                    glass::Verify::Fail => {
                        crate::devlog!(
                            warn, "mpv",
                            "real glass: the shader does not run on this GPU (no composite pass in vo-passes); \
                             turned off, player surfaces keep their normal fill",
                        );
                        glass_send_opts(lib, handle, &glass::off_opts());
                        if let (true, Some(p)) = (g.in_list, g.path.clone()) {
                            glass_command(lib, handle, &["change-list", "glsl-shaders", "remove", &p]);
                        }
                        g.in_list = false;
                        g.on_sent(String::new(), false, now);
                    }
                }
            }
            Err(_) => g.verify_defer(now),
        }
    }

    if g.should_eval(now) {
        touched = true;
        let (s, active) = match g.desired(now, &ctx) {
            Some(p) => (p.opts(), true),
            None => (glass::off_opts(), false),
        };
        // Off after off (or after nothing) is no change: the shader's own
        // default is n = 0.
        let same = s == g.last_sent || (!active && !g.last_active);
        if !same && glass_send_opts(lib, handle, &s) {
            g.on_sent(s, active, now);
        }
    }

    if touched {
        if let Some(state) = g.state_json(ctx.inset) {
            emit("glass-state", state);
        }
    }
}

/// Engine-thread body. Sets everything up, runs the pump loop until
/// `Shutdown` is received (or the window is closed externally), then
/// tears down mpv synchronously (mute → stop → terminate_destroy — the
/// WASAPI-release discipline, CLAUDE.md landmine #9).
fn run_engine(rx: Receiver<EngineCommand>, parent_hwnd: isize, emit: EngineEmit) {
    crate::devlog!(info, "mpv", "engine thread started");

    unsafe {
        // -- Win32 host child window under the Tauri main HWND --
        // mpv's `--wid` child parents into this host, which lives as a
        // WS_CHILD of the Tauri main window — exactly where the legacy
        // plugin's mpv child sat. Z-order is pushed to HWND_BOTTOM right
        // after creation so the transparent WebView2 stays on top and
        // continues to receive all input. WS_CLIPCHILDREN keeps the
        // host's black background brush from painting over mpv's child
        // during WM_ERASEBKGND.
        let parent = HWND(parent_hwnd as *mut c_void);
        if !IsWindow(Some(parent)).as_bool() {
            crate::devlog!(
                error, "mpv",
                "parent HWND {parent_hwnd:#x} is not a valid window",
            );
            return;
        }

        let hmodule = match GetModuleHandleW(PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                crate::devlog!(error, "mpv", "GetModuleHandleW failed: {e}");
                return;
            }
        };
        let hinstance = HINSTANCE(hmodule.0);

        // Background brush filled with black. DefWindowProc uses this for
        // WM_ERASEBKGND, so any GDI fill that happens in a resize gap
        // before mpv's child repaints shows black — matching mpv's
        // letterbox / idle colour, perceptually invisible against video
        // content.
        //
        // The brush is leaked for process lifetime — one allocation per
        // process, matches the once-per-process RegisterClassW semantics.
        let black_brush = CreateSolidBrush(COLORREF(0));
        let wc = WNDCLASSW {
            lpfnWndProc: Some(engine_wndproc),
            hInstance: hinstance,
            lpszClassName: CLASS_NAME,
            hbrBackground: black_brush,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            let e = GetLastError();
            if e != ERROR_CLASS_ALREADY_EXISTS {
                crate::devlog!(error, "mpv", "RegisterClassW failed: {e:?}");
                return;
            }
        }

        let (init_x, init_y, init_w, init_h) = parent_client_inset(parent);
        let hwnd = match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            CLASS_NAME,
            WINDOW_NAME,
            WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN,
            init_x,
            init_y,
            init_w,
            init_h,
            Some(parent),
            None,
            Some(hinstance),
            None,
        ) {
            Ok(h) => h,
            Err(e) => {
                crate::devlog!(error, "mpv", "CreateWindowExW failed: {e}");
                return;
            }
        };
        // Push to the bottom of the child z-order immediately so the
        // (transparent) WebView2 sits above the engine and continues to
        // receive keyboard / mouse messages. SWP_NOMOVE | SWP_NOSIZE keep
        // the geometry we just set.
        if let Err(e) = SetWindowPos(
            hwnd,
            Some(HWND_BOTTOM),
            0, 0, 0, 0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        ) {
            crate::devlog!(warn, "mpv", "SetWindowPos(HWND_BOTTOM) failed: {e}");
        }
        crate::devlog!(
            info, "mpv",
            "engine host window created at ({init_x},{init_y}) {init_w}x{init_h}",
        );

        // -- mpv handle, embedded via wid --
        let lib = match Libmpv::load() {
            Ok(l) => l,
            Err(e) => {
                crate::devlog!(error, "mpv", "Libmpv::load failed: {e}");
                let _ = DestroyWindow(hwnd);
                return;
            }
        };
        crate::devlog!(
            info, "mpv",
            "libmpv-2.dll loaded — client API version {:#x}",
            (lib.client_api_version)(),
        );

        let handle = (lib.create)();
        if handle.is_null() {
            crate::devlog!(error, "mpv", "mpv_create returned NULL");
            let _ = DestroyWindow(hwnd);
            return;
        }

        // `wid` BEFORE mpv_initialize — pre-init writes go through mpv's
        // option path, and `wid` is init-only. mpv creates its own child
        // window inside the host, sized to the host's client area, and
        // owns the d3d11 swapchain + presentation from there on.
        {
            let mut wid: i64 = hwnd.0 as i64;
            let r = (lib.set_property)(
                handle,
                b"wid\0".as_ptr() as *const c_char,
                mpv_format::INT64,
                &mut wid as *mut _ as *mut c_void,
            );
            if r < 0 {
                crate::devlog!(
                    error, "mpv",
                    "set wid={wid:#x} failed: {} — no video surface; aborting engine",
                    err_str(&lib, r),
                );
                (lib.terminate_destroy)(handle);
                let _ = DestroyWindow(hwnd);
                return;
            }
        }

        // `vo=gpu-next` — the libplacebo-based renderer the legacy path
        // always used, and the whole point of the consolidation: under a
        // real window (vs `vo=libmpv`) it drives the d3d11 GPU context,
        // which honours `target-colorspace-hint` for true HDR/DV
        // passthrough. (The d3d11 swapchain IS Independent-Flip/MPO-
        // eligible; that promotion is the source of the QD-OLED scanout
        // black-lift and is not app-fixable — see the INIT_OPTS note.)
        (lib.set_property_string)(
            handle,
            b"vo\0".as_ptr() as *const c_char,
            b"gpu-next\0".as_ptr() as *const c_char,
        );

        // -- Initial playback options --
        // The full `player::init_mpv` option set the legacy plugin path
        // used, carried over verbatim now that this engine IS the `--wid`
        // path. Without `hwdec=auto` mpv defaults to software decode,
        // which means 4K HEVC 10-bit playback bottlenecks the CPU and
        // produces a steady VO drop pattern even in focused/visible
        // mode. With hwdec=auto, NVDEC / D3D11VA / DXVA take over and
        // the GPU handles the decode. The cache tuning matches the
        // legacy path's "no 1-second stall on stream start" behaviour
        // (cache-pause-initial=no, big demuxer-max-bytes, etc.) and
        // the libavformat reconnect flags keep playback alive through
        // transient HTTP errors from debrid hosts.
        //
        // Each value is a literal C string set BEFORE mpv_initialize
        // so the option goes through mpv's "option" path rather than
        // the runtime property path — same approach the legacy
        // `MpvConfig.initial_options` plumbing used internally.
        // Failures are devlog'd at `warn` but never fatal: mpv may
        // reject an unknown option on a future libmpv version without
        // breaking the rest of init.
        const INIT_OPTS: &[(&[u8], &[u8])] = &[
            // GPU decode — the actual fix for the focused 4K HEVC drops.
            (b"hwdec\0", b"auto\0"),
            (b"keepaspect\0", b"yes\0"),
            (b"background\0", b"none\0"),
            // Force a 10-bit DXGI swapchain. mpv creates the swapchain
            // 10-bit (R10G10B10A2) on a >8bpc HDR output, but libplacebo
            // re-picks the format when it wraps the swapchain, and the
            // default 'auto' path was DOWNGRADING it to 8-bit R8G8B8A8
            // (aura-mpv.log: "Attempting to reconfigure swap chain format:
            // R10G10B10A2_UNORM -> R8G8B8A8_UNORM"). libplacebo only
            // selects the PQ HDR10 colorspace (G2084) on a 10-bit format —
            // an 8-bit surface falls back to G22_NONE_P2020 (SDR gamma in a
            // BT.2020 container), which is exactly the blown-highlights
            // failure. `rgb10_a2` pins color_bits=10/alpha_bits=2 so the
            // HDR10 path stays eligible. The mpv child window is opaque
            // (below the WebView2), so dropping to 2-bit alpha is a no-op
            // for us; 10-bit also reduces banding in SDR dark gradients.
            (b"d3d11-output-format\0", b"rgb10_a2\0"),
            // NOTE — `d3d11-output-mode=composition` was tried here to stop
            // Independent-Flip/MPO promotion (the source of the QD-OLED's
            // raised-black-in-direct-scanout behaviour). It is INCOMPATIBLE
            // with `--wid`: composition mode calls
            // CreateSwapChainForComposition with window=NULL and needs the
            // embedder to create/size a DirectComposition visual, which a
            // bare child-window embed does not. mpv's d3d11 ctx then fails
            // ("Failed to get height and width!") and falls back to the
            // winvk (Vulkan) context with an 8-bit SDR sRGB swapchain — HDR
            // breaks entirely. Do NOT re-add it without owning the DComp
            // visual. The raised-black scanout behaviour is the panel's own
            // near-black EOTF in its True-Black HDR mode (masked only when
            // DWM composes) and is not app-fixable; see CLAUDE.md / the HDR
            // memory for the full dead-end analysis.
            // 50% initial volume — comfortable headphone-safe default;
            // matches the PlaybackState bridge's assumed initial value
            // (mpv's own default of 100 is too loud for first play).
            (b"volume\0", b"50\0"),
            // Allow soft boost past 100% (up to 150%, ~+3.5 dB) for quiet
            // sources. Default STAYS 50 (above), so nothing is loud until the
            // user deliberately drags the slider over 100. mpv's own default
            // volume-max is 100; 200 would clip hard, so 150 is the ceiling.
            (b"volume-max\0", b"150\0"),
            // Subtitle styling baseline — `apply_subtitle_style`
            // re-asserts the user's persisted values on every
            // load_video; these are just sane first-paint defaults.
            (b"sub-pos\0", b"95\0"),
            (b"sub-font-size\0", b"45\0"),
            (b"sub-border-size\0", b"3\0"),
            (b"sub-shadow-offset\0", b"2\0"),
            (b"sub-color\0", b"#FFFFFFFF\0"),
            // Keep the last frame around at EOF so EOS Spotlight /
            // Replay can scrub backwards without reloading.
            (b"keep-open\0", b"yes\0"),
            (b"keep-open-pause\0", b"yes\0"),
            // Streaming cache — 768 MiB forward / 128 MiB back; start
            // playback immediately rather than waiting for the cache
            // to pre-fill; re-buffer when the queue falls below 4 s.
            // Kept in sync with the legacy --wid path (player.rs); the byte
            // ceiling only caps the worst case (readahead-secs is the usual
            // binding constraint) — still ~75-90 s forward at 80 Mbps. Was
            // 1.5 GiB/256 MiB; bump both back up if 4K-remux underruns return.
            (b"cache\0", b"yes\0"),
            (b"cache-pause-initial\0", b"no\0"),
            (b"cache-secs\0", b"180\0"),
            (b"demuxer-readahead-secs\0", b"120\0"),
            (b"demuxer-max-bytes\0", b"805306368\0"),
            (b"demuxer-max-back-bytes\0", b"134217728\0"),
            (b"cache-pause-wait\0", b"4.0\0"),
            (b"cache-pause\0", b"yes\0"),
            (b"network-timeout\0", b"60\0"),
            // libavformat HTTP resilience. THE NAMESPACE MATTERS and the two
            // below are NOT interchangeable:
            //
            //   * `stream-lavf-o` is the AVDictionary mpv hands to
            //     `avio_open2` in stream/stream_lavf.c `open_f()`. For a
            //     progressive http(s) stream mpv opens the socket ITSELF and
            //     installs its own AVIOContext as `avfc->pb`, so this is the
            //     ONLY namespace the http protocol handler ever sees.
            //   * `demuxer-lavf-o` is the dict passed to
            //     `avformat_open_input`. FFmpeg's `init_input()` early-returns
            //     when `pb` is already set, so for a progressive stream these
            //     options never reach the protocol at all (aura-mpv.log fills
            //     with `[lavf] Could not set AVOption reconnect='1'`). It IS
            //     the correct lever for HLS/DASH, which `demux_lavf.c` marks
            //     `no_stream = true` so lavf owns the socket. Kept for Live TV,
            //     but note its reach is limited to the manifest open: FFmpeg's
            //     hls.c rebuilds per-segment options from a small whitelist
            //     that does not carry the reconnect_* keys, so segment fetches
            //     are not covered by it.
            //
            // mpv sets `reconnect=1` + `reconnect_delay_max=7` itself just
            // before merging `--stream-lavf-o`, so ours win (and note 4 would
            // have been a REGRESSION against mpv's own default).
            //
            // `reconnect_on_http_error=5xx` is the load-bearing addition.
            // FFmpeg defaults it to NULL, which makes EVERY http status
            // terminal after a single attempt: `http_should_reconnect()`
            // returns 0 unless the status group is listed. A 502/503 from an
            // origin that is restarting (gateway up, app not yet) therefore
            // killed the stream permanently ~270 ms in. 4xx is deliberately
            // NOT listed: a 404 on a signed proxy token means that URL is
            // genuinely gone and retrying it is pointless, so it belongs on
            // the app-level re-resolve path instead (the VOD auto-retry in
            // src/app/useStreamRecovery.ts).
            // (If a second group is ever wanted, mpv's KEYVALUELIST parser
            // accepts a quoted value, so the comma is not the obstacle here;
            // the semantics are.)
            //
            // Known interaction, deliberate: plain `http://` streams go through
            // Aura's own bridge, which answers ANY upstream failure with a
            // blanket 502 (`streaming.rs`). Those are now retryable, so a dead
            // http stream takes up to the backoff window to surface instead of
            // failing instantly. That is the wanted trade: re-requesting the
            // bridge url re-runs the upstream fetch, so the retries are real
            // attempts at a recovering origin, and the delay sits inside the
            // frontend's existing BUFFER_STALL_MS + BROKEN_STALE_MS window, so
            // the recovery modal still appears at roughly the same moment.
            //
            // `reconnect_delay_max=30` gives the schedule 0, 1, 3, 7, 15
            // (five attempts over ~26 s). Chosen to stay UNDER the frontend's
            // BUFFER_STALL_MS + BROKEN_STALE_MS window so a late reconnect
            // still lands before the recovery modal appears; raise both
            // together or not at all. The sleep is interruptible via mpv's
            // `mp_cancel` hook, so it cannot wedge shutdown or a new loadfile.
            //
            // Do NOT add `reconnect_at_eof`: on a VOD body with a known
            // Content-Length that retries the GENUINE end of file forever and
            // breaks real EOF detection. It exists for endless/live streams.
            (
                b"stream-lavf-o\0",
                b"reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_on_http_error=5xx,reconnect_delay_max=30\0",
            ),
            (
                b"demuxer-lavf-o\0",
                b"reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_on_http_error=5xx,reconnect_delay_max=30\0",
            ),
        ];
        for (name, value) in INIT_OPTS {
            let r = (lib.set_property_string)(
                handle,
                name.as_ptr() as *const c_char,
                value.as_ptr() as *const c_char,
            );
            if r < 0 {
                crate::devlog!(
                    warn, "mpv",
                    "init option {} = {} failed: {}",
                    String::from_utf8_lossy(&name[..name.len().saturating_sub(1)]),
                    String::from_utf8_lossy(&value[..value.len().saturating_sub(1)]),
                    err_str(&lib, r),
                );
            }
        }

        // -- Audio passthrough (settings-gated, default OFF) --
        // CRITICAL: never enable by default — `audio-exclusive=yes` puts
        // WASAPI into exclusive mode (locks the output device system-wide
        // until Aura exits cleanly; a crash leaves it locked until
        // reboot), and `audio-spdif` implies the same exclusivity. Only
        // users who explicitly opted in via Settings get bitstream
        // passthrough. Mirrors the legacy `player::init_mpv` block.
        let snap = crate::settings::snapshot();
        if snap.audio_passthrough {
            let r = (lib.set_property_string)(
                handle,
                b"audio-exclusive\0".as_ptr() as *const c_char,
                b"yes\0".as_ptr() as *const c_char,
            );
            if r < 0 {
                crate::devlog!(warn, "mpv", "audio-exclusive=yes failed: {}", err_str(&lib, r));
            }
            let r = (lib.set_property_string)(
                handle,
                b"audio-spdif\0".as_ptr() as *const c_char,
                b"ac3,dts,dts-hd,eac3,truehd\0".as_ptr() as *const c_char,
            );
            if r < 0 {
                crate::devlog!(warn, "mpv", "audio-spdif failed: {}", err_str(&lib, r));
            }
            crate::devlog!(info, "mpv", "audio passthrough enabled (user setting)");
        }

        // -- Loudness normalization at init (settings-gated) --
        // Install the @loudnorm filter (a frame-local `dynaudnorm`, NOT the
        // EBU R128 `loudnorm` — the latter resets its gating window on every
        // seek and blasts a few seconds of unleveled audio after an OP/ED
        // skip; see set_audio_loudnorm) into the initial `af` option so it is
        // part of the audio chain from the very first frame of the very
        // first loadfile. The old flow (frontend re-adding it via `af add`
        // ~1.5 s after each load) raced slow stream opens: the filter landed
        // in the af property but the already-built audio chain didn't always
        // pick it up until a seek forced a rebuild — the "volume is wrong
        // until I seek once" symptom. Skipped under audio passthrough
        // (bitstream bypasses the filter graph; the UI enforces the same
        // exclusivity). Keep this string in sync with set_audio_loudnorm.
        if snap.loudness_normalization && !snap.audio_passthrough {
            let r = (lib.set_property_string)(
                handle,
                b"af\0".as_ptr() as *const c_char,
                b"@loudnorm:dynaudnorm=f=200:g=15\0".as_ptr() as *const c_char,
            );
            if r < 0 {
                crate::devlog!(warn, "mpv", "init af=@loudnorm failed: {}", err_str(&lib, r));
            } else {
                crate::devlog!(info, "mpv", "loudness normalization installed at init");
            }
        }

        // -- Diagnostic log file --
        // mpv writes its own verbose log to %USERPROFILE%\aura-mpv.log
        // (rotated to .old past 50 MB by the helper). The last few lines
        // usually pinpoint a STATUS_ACCESS_VIOLATION — the render-engine
        // era lost this surface (it only had request_log_messages →
        // DevConsole); restored here for crash forensics parity with the
        // legacy path. See CLAUDE.md "Conventions".
        if let Some(log_path) = crate::player::mpv_log_file_path() {
            if let Ok(path_c) = CString::new(log_path.clone()) {
                let r = (lib.set_property_string)(
                    handle,
                    b"log-file\0".as_ptr() as *const c_char,
                    path_c.as_ptr(),
                );
                if r < 0 {
                    crate::devlog!(warn, "mpv", "log-file failed: {}", err_str(&lib, r));
                } else {
                    crate::devlog!(info, "mpv", "mpv log: {log_path}");
                }
            }
            let _ = (lib.set_property_string)(
                handle,
                b"msg-level\0".as_ptr() as *const c_char,
                b"all=v\0".as_ptr() as *const c_char,
            );
        }

        // -- HDR mode at init --
        // Apply the user's persisted HDR mode at instance creation so
        // the first frame already honours the setting.
        //
        // "passthrough" is PER-CONTENT: the PQ output path (forced PQ
        // swapchain + mpv tone-mapping to the panel's real peak) only
        // makes sense for HDR sources — SDR rendered into a PQ
        // container sits at the 203-nit reference, visibly dimmer and
        // flatter than the Windows SDR-brightness level every other
        // window gets. So under passthrough the engine starts on the
        // plain SDR output and flips per LOAD based on the stream's
        // HDR labelling (see the LoadFile arm in the pump loop) — the
        // switch happens BETWEEN files only, never mid-playback (the
        // documented blow-out hazard).
        {
            let mode = crate::player::resolve_hdr_mode(&snap);
            let effective = if mode == "passthrough" { "sdr" } else { mode };
            apply_hdr_mode_set(&lib, handle, effective, snap.hdr_target_peak_nits);
            crate::devlog!(
                info, "mpv",
                "HDR mode '{mode}' (initial output set: '{effective}') applied at engine init",
            );
        }

        let ir = (lib.initialize)(handle);
        if ir < 0 {
            crate::devlog!(
                error, "mpv",
                "mpv_initialize failed: {}", err_str(&lib, ir),
            );
            (lib.terminate_destroy)(handle);
            let _ = DestroyWindow(hwnd);
            return;
        }
        (lib.request_log_messages)(handle, b"info\0".as_ptr() as *const c_char);

        // -- Observe properties (Phase 3) --
        // Trimmed working set per CLAUDE.md landmine #4: pause / time-pos
        // / duration / volume / speed were the only properties safe to
        // observe through the legacy wrapper's event channel. Direct FFI
        // MAY relax this — the wrapper was the fragile part, not libmpv
        // itself — but we start with that exact set so the existing
        // observer bridge in lib.rs (which folds these five into
        // `playback-update`) keeps working unchanged. `frame-drop-count`
        // is added on top as INT64 telemetry for the off-focus-drop
        // verification deferred from Phase 2.4 — it isn't consumed by the
        // bridge today, but emitting it lets us log/inspect drop deltas
        // around focus transitions.
        for (name, fmt) in [
            (b"pause\0".as_slice(), mpv_format::FLAG),
            (b"time-pos\0".as_slice(), mpv_format::DOUBLE),
            (b"duration\0".as_slice(), mpv_format::DOUBLE),
            (b"volume\0".as_slice(), mpv_format::DOUBLE),
            (b"speed\0".as_slice(), mpv_format::DOUBLE),
            // `frame-drop-count` — VO-level drops (the renderer
            // decided a decoded frame couldn't be shown in time).
            (b"frame-drop-count\0".as_slice(), mpv_format::INT64),
            // `decoder-frame-drop-count` — drops at the decoder layer
            // (decoder fell behind audio clock and skipped a frame
            // before it ever reached the renderer). Distinguishing the
            // two is critical for diagnosing off-focus drops: VO drops
            // mean a presentation timing issue; decoder drops mean the
            // CPU is being throttled / starved.
            (b"decoder-frame-drop-count\0".as_slice(), mpv_format::INT64),
        ] {
            let r = (lib.observe_property)(handle, 0, name.as_ptr() as *const c_char, fmt);
            if r < 0 {
                crate::devlog!(
                    warn, "mpv",
                    "observe_property('{}') failed: {}",
                    String::from_utf8_lossy(&name[..name.len() - 1]),
                    err_str(&lib, r),
                );
            }
        }

        // -- Visibility telemetry --
        // PresentMode drives the pump's tick tier, not presentation (mpv
        // owns that under --wid); see the enum doc. Devlog'd on transitions.
        let mut mode = detect_present_mode(parent);
        crate::devlog!(
            info, "mpv",
            "engine ready — parent visibility: {}",
            mode.label(),
        );

        // -- Pump loop --
        // mpv renders and presents entirely on its own threads under
        // `--wid`; this loop only:
        //   1. services the host window's message queue,
        //   2. drains the engine command channel,
        //   3. drains mpv's event queue into the Tauri bridge,
        //   4. tracks the parent's client rect / fullscreen state and
        //      resizes the host (plus mpv's inner child) on change,
        //   5. publishes visibility telemetry + display-sleep inhibit.
        let mut shutting_down = false;
        let mut last_geom = (init_x, init_y, init_w, init_h);
        // Tracks the last display-sleep-inhibit state we asserted, so we
        // only call SetThreadExecutionState on an actual transition (not
        // every frame). Starts false = not inhibited.
        let mut display_awake_applied = false;
        // Tracks whether we currently hold the 1 ms multimedia timer
        // resolution. We assert it exactly while a file is loaded (the 5 ms
        // TICK needs ~1 ms sleep granularity to pace mpv off-focus) and
        // release it when nothing is loaded, so an idle Home / tray Aura
        // returns to the OS-default ~15 ms timer and lets the CPU idle deeper.
        // Starts false = not held (replaces the old process-lifetime hold).
        let mut timer_res_applied = false;
        // Throttles parent-visibility detection to MODE_POLL_INTERVAL (see the
        // const) instead of once per tick. Initialised to "now" so the first
        // iteration trusts the pre-loop `mode` value and doesn't re-poll.
        let mut last_mode_poll = Instant::now();
        // -- Cache-state poll gating (CLAUDE.md landmines #3/#4) --
        // A real buffering %/readahead read needs a get_property poll, which is
        // SAFE only OUTSIDE the loadfile + seek critical sections. We never
        // observe cache properties (landmine #4) and never poll during a
        // transition (landmine #3): gate on file-loaded, no seek in flight, a
        // settle window after the last transition, and a low cadence. SEEK /
        // PLAYBACK_RESTART events (tracked in EventTick) cover every seek source
        // including AniSkip's Lua seeks — the exact original crash trigger.
        let mut playback_ready = false;
        let mut seeking = false;
        // Last `seeking` value pushed to the frontend, so the loading/buffering
        // overlay can surface during a (slow) seek — emitted on transition only.
        let mut seeking_emitted = false;
        let mut last_transition = Instant::now();
        let mut last_cache_poll = Instant::now();
        // Rising-edge latch for the demuxer-EOF log line, and a once-per-run
        // guard so an unreadable property warns instead of silently disabling
        // truncated-stream detection. Both reset on START_FILE below.
        let mut last_demux_eof = false;
        let mut eof_read_failed = false;
        // ── Stream-anomaly detection ──
        // Last observed position and the wall time we saw it, so an unexplained
        // forward jump can be told apart from normal playback. A corrupt
        // container makes mpv resync to the next intact point and adopt that
        // point's timestamp, teleporting the viewer with no error anywhere in
        // the UI. Position, not log text, is the trigger: mpv rewords its
        // messages between builds, and a silent 5-minute skip is the thing that
        // actually needs reporting.
        // Set and read ONLY on a clean tick (see the update site): any seek,
        // load or EOF clears it so a jump the player asked for is never
        // measured as one it did not.
        let mut last_pos: Option<(f64, Instant)> = None;
        // A damage line seen recently, used only to LABEL a jump we already
        // detected. Short-lived so it can never explain an unrelated later one.
        let mut damage_hint: Option<(&'static str, Instant)> = None;
        // Per-load "opens but never decodes" state (see the pump below).
        let mut undecodable_errors: u32 = 0;
        let mut first_frame = false;
        let mut undecodable_reported = false;
        // One report per load. A badly mastered file can trip the demuxer over
        // and over, and a toast per resync would be worse than silence.
        let mut anomaly_reported = false;
        // "Real glass over video" (mpv/glass.rs): the shader state, plus the
        // pause / position / speed the hide fade needs, folded in from the
        // observed properties each drain (never a get_property).
        let mut glass_st = GlassState::default();
        let mut cur_paused = true;
        let mut cur_time: Option<f64> = None;
        let mut cur_speed = 1.0_f64;
        const CACHE_POLL_INTERVAL: Duration = Duration::from_millis(500);
        const CACHE_SETTLE: Duration = Duration::from_millis(700);
        // A forced resync (see `wake_and_resync`) stays armed for at most this
        // long. The wake can land a frame or two before the restored window has
        // a non-degenerate client rect, and a forced pass is only safe once it
        // has, so a single shot could miss. Bounded so a rect that never
        // recovers cannot pin the force on and turn the visibility poll into a
        // per-tick DWM round-trip, which is exactly what MODE_POLL_INTERVAL
        // exists to avoid.
        const FORCE_RESYNC_GRACE: Duration = Duration::from_millis(500);
        let mut force_until: Option<Instant> = None;
        // Publish the pump thread so `wake_and_resync` can unpark it. Cleared
        // in teardown below.
        if let Ok(mut g) = PUMP_THREAD.lock() {
            *g = Some(thread::current());
        }
        PUMP_HWND.store(hwnd.0 as isize, Ordering::Release);
        loop {
            let tick_start = Instant::now();

            // Restore resync, armed by `wake_and_resync` from the window-event
            // thread. Forces the visibility re-detect and the geometry pass
            // below, both of which would otherwise skip a same-size restore.
            // The AcqRel swap pairs with the Release store in the setter.
            if FORCE_RESYNC.swap(false, Ordering::AcqRel) {
                force_until = Some(tick_start + FORCE_RESYNC_GRACE);
            }
            let forced = force_until.is_some_and(|t| tick_start < t);
            if !forced {
                force_until = None;
            }

            // Keep the monitor awake while the frontend says playback is
            // active + unpaused. Applied here (the render thread) because
            // SetThreadExecutionState's ES_CONTINUOUS state is per-thread —
            // see crate::win32::set_display_sleep_inhibited. Transition-only.
            let want_awake = DISPLAY_AWAKE_DESIRED.load(Ordering::Acquire);
            if want_awake != display_awake_applied {
                crate::win32::set_display_sleep_inhibited(want_awake);
                display_awake_applied = want_awake;
                crate::devlog!(
                    debug, "mpv",
                    "display sleep inhibit → {want_awake}",
                );
            }

            // Pump win32 messages.
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            if !IsWindow(Some(hwnd)).as_bool() {
                crate::devlog!(warn, "mpv", "engine window closed externally — ending");
                break;
            }
            if !IsWindow(Some(parent)).as_bool() {
                crate::devlog!(
                    warn, "mpv",
                    "parent window destroyed — engine ending",
                );
                break;
            }
            // Drain every queued command this tick so a burst (e.g. a
            // volume slider drag) doesn't accumulate one-per-frame latency.
            // Shutdown wins immediately — anything after it would race the
            // teardown sequence.
            loop {
                match rx.try_recv() {
                    Ok(EngineCommand::Shutdown) | Err(TryRecvError::Disconnected) => {
                        shutting_down = true;
                        break;
                    }
                    Ok(EngineCommand::LoadFile { url, start_seconds, http_proxy, hdr_hint, audio_url }) => {
                        // New file → not ready for cache polling until FILE_LOADED;
                        // arm the settle window.
                        playback_ready = false;
                        seeking = false;
                        last_transition = Instant::now();
                        LAST_LOAD_HDR.store(hdr_hint == Some(true), Ordering::SeqCst);
                        // New video rect and possibly a new output transfer
                        // (the per-load HDR set below): re-read both.
                        glass_st.mark_area_dirty(Instant::now());
                        glass_st.mark_target_dirty(Instant::now());
                        // Per-load HDR routing (passthrough mode only):
                        // the PQ output set engages only for HDR-labelled
                        // streams; everything else gets the plain SDR
                        // output so it composites at the Windows SDR
                        // brightness like every other window. Applied
                        // HERE — between files, before the loadfile —
                        // never mid-playback (the documented blow-out
                        // hazard).
                        {
                            let snap = crate::settings::snapshot();
                            let mode = crate::player::resolve_hdr_mode(&snap);
                            if mode == "passthrough" {
                                let effective = if hdr_hint == Some(true) {
                                    "passthrough"
                                } else {
                                    "sdr"
                                };
                                apply_hdr_mode_set(
                                    &lib, handle, effective,
                                    snap.hdr_target_peak_nits,
                                );
                                crate::devlog!(
                                    info, "mpv",
                                    "per-load HDR output set: '{effective}' (hint={hdr_hint:?})",
                                );
                            }
                        }
                        // External audio (DASH trailers): mux the separate audio
                        // stream BEFORE the loadfile so the new file picks it up
                        // (what mpv's own ytdl_hook does for 1080p+ YouTube).
                        // `audio-files` is a CLI-LIST option — libmpv rejects a
                        // plain `set_property` on it with "invalid parameter",
                        // exactly like `glsl-shaders` (see cinema.rs / landmine
                        // #8). The protocol is `change-list <name> <op> <value>`:
                        //   • clr    → always first, so a stale trailer audio URL
                        //              never bleeds into the next (normal) load
                        //   • append → add the single external URL as ONE item
                        //              with NO separator-splitting or escaping —
                        //              safe for a googlevideo URL full of special
                        //              chars (commas, ';', etc.). `set` would
                        //              split on the list separator; `append` won't.
                        if let Err(e) = run_mpv_command(&lib, handle, &["change-list", "audio-files", "clr", ""]) {
                            crate::devlog!(warn, "mpv", "clear audio-files failed: {e}");
                        }
                        if let Some(au) = audio_url.as_deref().filter(|s| !s.is_empty()) {
                            match run_mpv_command(&lib, handle, &["change-list", "audio-files", "append", au]) {
                                Ok(()) => crate::devlog!(info, "mpv", "external audio-files set for this load"),
                                Err(e) => crate::devlog!(warn, "mpv", "append audio-files failed: {e}"),
                            }
                        }
                        // Pre-loadfile pause clear: an inherited pause flag
                        // from a previous file would carry over otherwise
                        // and require a manual click to start playback.
                        if let Err(e) = set_pause(&lib, handle, false) {
                            crate::devlog!(
                                warn, "mpv",
                                "set_pause(false) pre-loadfile failed: {e}",
                            );
                        }
                        // Per-file options (comma-joined): start + http-proxy.
                        // NOTE: values must not contain a comma (the option-list
                        // separator) — fine for `start=` and a normal proxy URL.
                        let mut opts: Vec<String> = Vec::new();
                        if let Some(t) = start_seconds.filter(|v| v.is_finite() && *v > 0.0) {
                            opts.push(format!("start={:.3}", t.min(86_400.0 * 7.0)));
                        }
                        if let Some(px) = http_proxy.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            opts.push(format!("http-proxy={px}"));
                        }
                        let opts_str = opts.join(",");
                        let mut args_v: Vec<&str> = vec!["loadfile", &url, "replace"];
                        if !opts_str.is_empty() {
                            // Positional 3 ("0") is the file-index — required
                            // when supplying a 4th-positional options string.
                            args_v.push("0");
                            args_v.push(&opts_str);
                        }
                        // Redacted log — never print the proxy URL (it can
                        // carry user:pass). Just note start + whether proxied.
                        let proxied = opts.iter().any(|o| o.starts_with("http-proxy="));
                        let start_log = start_seconds
                            .filter(|v| v.is_finite() && *v > 0.0)
                            .map(|t| format!(" start={:.1}", t))
                            .unwrap_or_default();
                        match run_mpv_command(&lib, handle, &args_v) {
                            Ok(()) => crate::devlog!(
                                info, "mpv",
                                "loadfile accepted: {}{start_log}{}",
                                crate::stremio::redact_sensitive_url(&url),
                                if proxied { " [via proxy]" } else { "" },
                            ),
                            Err(e) => crate::devlog!(
                                warn, "mpv", "loadfile failed: {e}",
                            ),
                        }
                        // Belt-and-suspenders: some libmpv builds reset the
                        // pause flag during demuxer init, so clear again.
                        if let Err(e) = set_pause(&lib, handle, false) {
                            crate::devlog!(
                                warn, "mpv",
                                "set_pause(false) post-loadfile failed: {e}",
                            );
                        }
                    }
                    Ok(EngineCommand::TogglePause) => {
                        if let Err(e) = run_mpv_command(&lib, handle, &["cycle", "pause"]) {
                            crate::devlog!(warn, "mpv", "cycle pause failed: {e}");
                        }
                    }
                    Ok(EngineCommand::SetVolume(v)) => {
                        if let Err(e) = set_volume(&lib, handle, v) {
                            crate::devlog!(warn, "mpv", "set volume failed: {e}");
                        }
                    }
                    Ok(EngineCommand::Command(args)) => {
                        // A seek issued via the command channel arms the poll
                        // gate immediately (the SEEK event also fires, but this
                        // covers the window before the next drain).
                        // `frame-back-step` is a real backward seek and `stop`
                        // tears the file down, but neither is named "seek", so
                        // the old literal match left them exposed for one pump
                        // tick: the SEEK / END_FILE events also arm the gate,
                        // but only from the next drain, and the core may not
                        // have queued them when mpv_command returns. A cache
                        // poll landing in that window reads a property inside
                        // libmpv's seek critical section (landmine 3b).
                        // Forward `frame-step` is deliberately NOT listed: it
                        // does not seek, and since only restart/ended/started
                        // clear this flag, arming on it risks pinning the gate.
                        if matches!(
                            args.first().map(|s| s.as_str()),
                            Some("seek") | Some("revert-seek") | Some("frame-back-step") | Some("stop")
                        ) {
                            seeking = true;
                            last_transition = Instant::now();
                        }
                        let borrowed: Vec<&str> =
                            args.iter().map(String::as_str).collect();
                        // A `window` screenshot renders WITH the user shaders,
                        // so live glass would be baked into the PNG. n=0 goes
                        // out first (async, but the core runs it before this
                        // synchronous command: one FIFO queue, and
                        // video_screenshot re-reads the options), and the
                        // last state is restored right after. No extra wait
                        // on the engine thread beyond the screenshot itself.
                        let glass_shot = borrowed.first() == Some(&"screenshot-to-file")
                            && glass_st.last_active;
                        if glass_shot {
                            glass_send_opts(&lib, handle, &glass::off_opts());
                        }
                        // The upscaler picker (cinema.rs) rebuilds the list
                        // with `clr` / `set`, which drops the glass shader:
                        // the glass pass below re-appends it.
                        if borrowed.len() >= 3
                            && borrowed[0] == "change-list"
                            && borrowed[1] == "glsl-shaders"
                            && matches!(borrowed[2], "clr" | "set")
                        {
                            glass_st.in_list = false;
                        }
                        let cmd_result = run_mpv_command(&lib, handle, &borrowed);
                        if glass_shot {
                            let restore = glass_st.last_sent.clone();
                            glass_send_opts(&lib, handle, &restore);
                        }
                        if let Err(e) = cmd_result {
                            // An arg can be a URL (a plain-http `sub-add`),
                            // so it is redacted like every logged URL.
                            let shown: Vec<_> = borrowed
                                .iter()
                                .map(|a| crate::stremio::redact_urls_in_text(a))
                                .collect();
                            crate::devlog!(
                                warn, "mpv",
                                "command {:?} failed: {e}", shown,
                            );
                        }
                    }
                    Ok(EngineCommand::SetProperty { name, value }) => {
                        // Writes that move the video inside the window, or
                        // change the output transfer, invalidate the glass's
                        // cached video rect / target (re-read, gated).
                        if glass_moves_video(&name) {
                            glass_st.mark_area_recheck(Instant::now());
                        }
                        if glass_changes_target(&name) {
                            glass_st.mark_target_dirty(Instant::now());
                        }
                        if let Err(e) =
                            set_property_generic(&lib, handle, &name, &value)
                        {
                            crate::devlog!(
                                warn, "mpv",
                                "set_property('{name}') failed: {e}",
                            );
                        }
                    }
                    Ok(EngineCommand::GetProperty { name, format, reply }) => {
                        let result =
                            get_property_generic(&lib, handle, &name, format);
                        // Drop the reply Result if the caller has gone
                        // away — the channel close is the natural signal
                        // and we don't want to leak a warning for it.
                        let _ = reply.send(result);
                    }
                    Ok(EngineCommand::Glass(cmd)) => {
                        let playing = if cur_paused {
                            None
                        } else {
                            cur_time.map(|t| (t, cur_speed))
                        };
                        glass_apply(&lib, handle, &mut glass_st, cmd, playing);
                    }
                    Err(TryRecvError::Empty) => break,
                }
            }
            if shutting_down {
                break;
            }

            // Visibility-transition telemetry. Foreground →
            // VisibleBackground happens on alt-tab to another monitor;
            // VisibleBackground → Hidden on minimise / virtual-desktop
            // switch; etc. Nothing is applied to mpv — this exists so
            // off-focus playback reports can be correlated with the
            // window state in DevConsole.
            // `forced` short-circuits the rate limit. A wake landing less than
            // MODE_POLL_INTERVAL after the last poll would otherwise skip the
            // re-detect, leave `mode` on Hidden, and pick HIDDEN_TICK again for
            // another 150 ms. `mode` also gates the cache poll and the 1 ms
            // timer re-assert, so flipping it promptly is what un-coarsens the
            // pump on restore.
            if forced || last_mode_poll.elapsed() >= MODE_POLL_INTERVAL {
                last_mode_poll = Instant::now();
                let now_mode = detect_present_mode(parent);
                if now_mode != mode {
                    mode = now_mode;
                    crate::devlog!(
                        info, "mpv",
                        "parent visibility → {}",
                        mode.label(),
                    );
                }
            }

            // Geometry resync — poll the PARENT's client rect + fullscreen
            // state every tick; on change, SetWindowPos the host to match
            // (same-thread → our wndproc runs inline, cheap and
            // deadlock-free) and then snap mpv's inner child to the host's
            // new client area. mpv's `--wid` child does NOT track its
            // parent's size on this build (the documented reason
            // `win32::resize_mpv_child_to_parent` exists), so the inner
            // resize is required; it's a no-op while no video is loaded
            // (mpv hasn't created the child yet — when it does, it sizes
            // to the host's CURRENT client area, which this loop keeps
            // correct, so first-frame geometry is right by construction).
            //
            // `SWP_NOCOPYBITS | SWP_DEFERERASE` suppresses GDI's bitblt
            // copy + WM_ERASEBKGND fill — both produce visible artifacts
            // when mpv is about to repaint the surface anyway.
            let in_fs = crate::win32::is_in_native_fullscreen();
            let y_off = if in_fs { 0 } else { TITLE_BAR_H };
            let mut parent_rc = RECT::default();
            // Never while minimized: the iconic client rect is 160x28, and
            // following it shrank the host (and mpv's child) to 160x1, which
            // restore then had to undo. Holding last_geom keeps the full-size
            // surface for the restore animation, like the webview.
            let rect_ok = !IsIconic(parent).as_bool()
                && GetClientRect(parent, &mut parent_rc).is_ok()
                && parent_rc.right > parent_rc.left
                && parent_rc.bottom > parent_rc.top;
            let (target_w, target_h) = if rect_ok {
                let pw = parent_rc.right - parent_rc.left;
                let ph = (parent_rc.bottom - parent_rc.top - y_off).max(1);
                (pw, ph)
            } else {
                (last_geom.2, last_geom.3)
            };
            let target_geom = (0, y_off, target_w, target_h);
            // `forced && rect_ok` is the restore case this exists for: coming
            // back at the SAME size leaves target_geom == last_geom, so the
            // pass below (host SetWindowPos, then the child resize that also
            // re-applies the windowed MPO-poison region) would never run. The
            // rect_ok half is load-bearing: never drive the child from a
            // degenerate rect, which is the documented dead-vo symptom.
            if target_geom != last_geom || (forced && rect_ok) {
                // Consume the force window only on a pass that actually
                // measured the parent. The branch can also be entered while
                // forced with a degenerate rect (y_off alone changed, e.g. a
                // fullscreen toggle), and that pass ran on the fallback size,
                // so it neither is nor should be logged as the restore resync.
                // Leaving the window armed lets the next iteration retry once
                // the rect is real, still bounded by FORCE_RESYNC_GRACE.
                if forced && rect_ok {
                    force_until = None;
                    crate::devlog!(
                        debug, "mpv",
                        "forced geometry resync after restore ({}x{})",
                        target_geom.2, target_geom.3,
                    );
                }
                // A real resize or fullscreen switch (not the reconfig
                // sentinel, not a same-size forced pass): the glass lags the
                // geometry by a frame or more, so it goes off until the
                // window holds still, then the video rect is re-read.
                if last_geom.0 != i32::MIN && target_geom != last_geom {
                    glass_st.suspend(Instant::now());
                }
                if let Err(e) = SetWindowPos(
                    hwnd,
                    None,
                    target_geom.0,
                    target_geom.1,
                    target_geom.2,
                    target_geom.3,
                    SWP_NOZORDER
                        | SWP_NOACTIVATE
                        | SWP_NOCOPYBITS
                        | SWP_DEFERERASE,
                ) {
                    crate::devlog!(warn, "mpv", "host SetWindowPos failed: {e}");
                }
                last_geom = target_geom;
                // Inner child fills the host exactly (y_offset 0 — the
                // title-bar inset is already the host's own position).
                crate::win32::resize_mpv_child_to_parent(hwnd.0 as isize, 0);
            }

            // VIDEO_RECONFIG = mpv (re)created/resized its --wid child (first
            // frame, resolution change, track switch). Force the next pump
            // iteration to re-run the child resize so it (a) sizes the new
            // child and (b) re-applies the windowed MPO-poison region onto
            // it — without this the region only landed on a host-geometry
            // change (e.g. a fullscreen toggle), leaving initial-playback
            // windowed blacks raised. Sentinel guarantees target_geom differs.
            let tick = drain_mpv_events(&lib, handle, &emit);
            if tick.video_reconfig {
                last_geom = (i32::MIN, i32::MIN, i32::MIN, i32::MIN);
                glass_st.mark_area_dirty(Instant::now());
                glass_st.mark_target_dirty(Instant::now());
            }
            if tick.started {
                glass_st.mark_area_dirty(Instant::now());
                glass_st.mark_target_dirty(Instant::now());
            }
            if let Some(p) = tick.paused { cur_paused = p; }
            if let Some(sp) = tick.speed { cur_speed = sp; }
            if let Some(t) = tick.time_pos { cur_time = Some(t); }
            if tick.started { cur_time = None; }
            if let Some(code) = tick.glass_reply_err {
                crate::devlog!(warn, "mpv", "real glass: mpv rejected a shader update: {}", err_str(&lib, code));
            }
            // Fold the load/seek lifecycle into the cache-poll gate.
            if tick.started { playback_ready = false; seeking = false; last_transition = Instant::now(); }
            if tick.loaded  { playback_ready = true;  last_transition = Instant::now(); }
            if tick.seek    { seeking = true;  last_transition = Instant::now(); }
            if tick.restart { seeking = false; last_transition = Instant::now(); }
            // EOF resets ALL transition state together — a seek that ends in EOF
            // never emits PLAYBACK_RESTART, so without clearing `seeking` here the
            // poll gate would stay locked until the next load.
            if tick.ended   { playback_ready = false; seeking = false; last_transition = Instant::now(); }
            if tick.started { last_pos = None; damage_hint = None; anomaly_reported = false; }
            // ── A file that opens but never decodes ──
            //
            // Seen live: a day-old AIOStreams url answered the header read
            // from one release (HEVC + EAC3) and the packet reads from another
            // (H.264 + FLAC). mpv opened it, then every packet failed to
            // decode, and the frontend showed "Loading" for as long as the
            // demuxer kept reading: no detector fires without a first frame,
            // an end-file, or a stalled buffer. PLAYBACK_RESTART is the
            // first-frame signal (thumb.rs relies on the same), so a load
            // that piles up decode errors past FILE_LOADED with no restart is
            // reported ONCE. A few errors before the first keyframe, or a
            // hardware decoder handing over to software, stay far below the
            // bar. Counting log lines only adds to a frame-level fact the pump
            // already has (no restart), never fires UI on wording alone.
            if tick.started { undecodable_errors = 0; first_frame = false; undecodable_reported = false; }
            if tick.restart { first_frame = true; }
            if playback_ready && !first_frame && !undecodable_reported {
                undecodable_errors = undecodable_errors.saturating_add(tick.vd_errors);
                if undecodable_errors >= UNDECODABLE_ERRORS
                    && last_transition.elapsed() >= UNDECODABLE_GRACE
                {
                    undecodable_reported = true;
                    crate::devlog!(
                        warn, "mpv",
                        "{} decode errors and no frame since the file opened: the stream does not decode",
                        undecodable_errors,
                    );
                    emit("undecodable", serde_json::Value::Null);
                }
            }
            // Per-load reset for the truncation telemetry: a fresh file has not
            // hit EOF, and the unreadable-property warning is worth repeating
            // once per load rather than once per process.
            if tick.started { last_demux_eof = false; eof_read_failed = false; }
            if let Some(kind) = tick.corrupt_hint { damage_hint = Some((kind, Instant::now())); }

            // ── Unexplained position jump ──
            //
            // Every DELIBERATE move through the timeline raises SEEK first
            // (mpv fires it for its own commands, the AniSkip Lua seek, and
            // anything the frontend issues), so requiring a clean tick with no
            // seek and no load transition leaves only movement the player did
            // not ask for. The allowance scales with wall time and speed so
            // fast-forward and a stalled pump both stay quiet.
            if let Some(now_pos) = tick.time_pos {
                let clean = playback_ready
                    && !seeking
                    && !tick.seek && !tick.restart && !tick.started && !tick.loaded && !tick.ended
                    && last_transition.elapsed() >= CACHE_SETTLE;
                // A NON-CLEAN TICK DESTROYS THE BASELINE. This is not an
                // optimisation, it is the correctness rule, and leaving it out
                // made every deliberate seek longer than the allowance report
                // itself as stream damage.
                //
                // The mechanism: `clean` is false for the whole seek and for
                // CACHE_SETTLE after it, and the old update rule
                // (`if clean || last_pos.is_none()`) therefore held the
                // PRE-seek position across the entire seek. The first clean
                // tick afterwards then compared a pre-seek 60.0 against a
                // post-seek 149.0 and, seeing no SEEK event in THAT tick,
                // called an 89-second AniSkip OP jump an unexplained one. Every
                // Bleach episode skipped its opening and then apologised for a
                // damaged file; a manual scrub past ~10 s did the same.
                //
                // Clearing here means the next clean tick re-baselines from the
                // post-seek position instead of measuring across the seek.
                // Detection is untouched: a demuxer resync from real damage
                // raises no SEEK, so it still lands inside a clean run.
                if !clean {
                    last_pos = None;
                }
                if let (Some((prev_pos, prev_at)), true) = (last_pos, clean) {
                    let wall = prev_at.elapsed().as_secs_f64();
                    // 4x wall time absorbs speed-up and any pump hitch; the
                    // +2 s floor and 10 s minimum keep normal playback silent.
                    let allowance = (wall * 4.0 + 2.0).max(10.0);
                    let delta = now_pos - prev_pos;
                    if !anomaly_reported && delta.abs() > allowance {
                        anomaly_reported = true;
                        let kind = damage_hint
                            .filter(|(_, at)| at.elapsed() < Duration::from_secs(10))
                            .map(|(k, _)| k)
                            .unwrap_or("timestamp-jump");
                        crate::devlog!(
                            warn, "mpv",
                            "stream anomaly: {kind}, position moved {delta:+.1}s                              ({prev_pos:.1} -> {now_pos:.1}) with no seek",
                        );
                        let mut m = serde_json::Map::new();
                        m.insert("kind".into(), serde_json::Value::String(kind.into()));
                        m.insert("from".into(), serde_json::json!(prev_pos));
                        m.insert("to".into(), serde_json::json!(now_pos));
                        m.insert("delta".into(), serde_json::json!(delta));
                        emit("stream-anomaly", serde_json::Value::Object(m));
                    }
                }
                // Only a clean tick may set the baseline. Seeding from a
                // non-clean one (the old `|| last_pos.is_none()`) re-armed it
                // mid-seek off a time-pos mpv had not yet moved, which is the
                // same stale reading under a new timestamp.
                if clean {
                    last_pos = Some((now_pos, Instant::now()));
                }
            }

            // Surface seek lifecycle to the frontend (transition-only) so the
            // loading overlay can show during a slow/buffering seek. The frontend
            // debounces this so instant seeks don't flash the overlay.
            if seeking != seeking_emitted {
                seeking_emitted = seeking;
                let mut sm = serde_json::Map::new();
                sm.insert("seeking".into(), serde_json::Value::Bool(seeking));
                emit("seek-state", serde_json::Value::Object(sm));
            }

            // An in-sync watch-party member keeps PLAYING while hidden (the
            // window-event handler exempts it from pause-on-minimise), so for
            // such a member "Hidden" is NOT idle: it must keep the fast tick, the
            // 1 ms timer, and the cache poll so its control-apply latency and
            // per-member buffer telemetry stay tight. Read once per tick.
            let party_alive = crate::window_logic::party_keep_alive();

            // -- Gated cache-state poll -- (see the gating-state comment above).
            // Numeric formats ONLY (never NODE — landmine #4); never while a
            // load/seek is in flight or within the settle window (landmine #3).
            // Runs while visible OR while a kept-alive party member plays hidden.
            if playback_ready
                && !seeking
                && (mode != PresentMode::Hidden || party_alive)
                && last_transition.elapsed() >= CACHE_SETTLE
                && last_cache_poll.elapsed() >= CACHE_POLL_INTERVAL
            {
                last_cache_poll = Instant::now();
                let paused_for_cache = get_property_generic(&lib, handle, "paused-for-cache", GetFormat::Flag)
                    .ok().and_then(|v| v.as_bool()).unwrap_or(false);
                // Readahead buffered ahead of the playhead, seconds. The "amount
                // cached in the demuxer" surfaced to the loading overlay + party.
                let cache_seconds = get_property_generic(&lib, handle, "demuxer-cache-duration", GetFormat::Double)
                    .ok().and_then(|v| v.as_f64()).filter(|v| v.is_finite() && *v >= 0.0);
                // The canonical mpv buffering % — only meaningful while stalled.
                let cache_pct = if paused_for_cache {
                    get_property_generic(&lib, handle, "cache-buffering-state", GetFormat::Double)
                        .ok().and_then(|v| v.as_f64()).filter(|v| v.is_finite())
                } else {
                    None
                };
                // -- Truncated-stream telemetry (2026-08-19) --
                // mpv's stream layer collapses EVERY I/O error into plain EOF
                // (`stream.c`: `if (res <= 0) { s->eof = 1; return 0; }`), so
                // an origin that drops the body mid-transfer is reported to
                // the demuxer as a clean end-of-file and LATCHES the cached
                // range as `eof=1`. From that moment `find_cache_seek_range()`
                // accepts ANY pts, every seek resolves in-cache, and mpv never
                // issues another HTTP request for that load: the stream cannot
                // recover even if the origin comes back. Nothing else in the
                // poll can see it, because `demux.c` forces `idle` true and
                // `underrun` false once eof is set, so `paused-for-cache`
                // stays false and `cache_pct` is never even sampled.
                //
                // The one discriminator is the PAIR below: demuxer EOF while
                // the cached range ends far short of the container duration.
                // A real EOF has `cache_end ~= duration`. The frontend does
                // the comparison (it owns `duration`); we just ship both.
                // `demuxer-cache-state` must be read WHOLE, as a string.
                //
                // It is a CONF_TYPE_NODE property whose handler
                // (`mp_property_demuxer_cache_state` in mpv's player/command.c)
                // implements only M_PROPERTY_GET_TYPE and M_PROPERTY_GET, and
                // returns M_PROPERTY_NOT_IMPLEMENTED for everything else.
                // Sub-path access ("demuxer-cache-state/eof") is dispatched as
                // M_PROPERTY_KEY_ACTION, so it CANNOT work on any mpv build -
                // unlike `video-params/*` and `audio-params/*`, which do
                // implement KEY_ACTION and are why the sub-path idiom looks
                // safe elsewhere in this codebase. A sub-path read here fails
                // silently and the whole detector degrades to "never
                // truncated", which is exactly the class of bug it exists to
                // catch.
                //
                // STRING, never NODE (landmine 4): mpv prints a CONF_TYPE_NODE
                // property as JSON for a string get, so one read yields the
                // whole map and we parse `eof` out of it. The payload is a few
                // hundred bytes and this runs at CACHE_POLL_INTERVAL, so the
                // parse is nothing next to the FFI call itself.
                let cache_state_json = get_property_generic(&lib, handle, "demuxer-cache-state", GetFormat::String)
                    .map_err(|e| {
                        // Warn ONCE per load. A silently unreadable property
                        // here means no truncated stream is ever detected, and
                        // that must be visible in the DevConsole rather than
                        // looking like "this never happens".
                        if !eof_read_failed {
                            eof_read_failed = true;
                            crate::devlog!(
                                warn, "mpv",
                                "demuxer-cache-state unreadable ({e}) - truncated-stream detection is INACTIVE",
                            );
                        }
                    })
                    .ok();
                let cache_state = cache_state_json
                    .as_ref()
                    .and_then(|v| v.as_str())
                    .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok());
                let eof_opt = cache_state
                    .as_ref()
                    .and_then(|v| v.get("eof"))
                    .and_then(|v| v.as_bool());
                // The read succeeding is not enough: an unparseable payload or
                // a renamed/absent `eof` key degrades the detector to "never
                // truncated" just as completely as a failed read, and that is
                // precisely the silent failure this feature exists to remove.
                // Same once-per-load guard, so a future libmpv that reshapes
                // the map is loud instead of quiet.
                if eof_opt.is_none() && cache_state_json.is_some() && !eof_read_failed {
                    eof_read_failed = true;
                    crate::devlog!(
                        warn, "mpv",
                        "demuxer-cache-state has no usable `eof` field - truncated-stream detection is INACTIVE",
                    );
                }
                let demux_eof = eof_opt.unwrap_or(false);
                // Absolute timestamp of the last cached packet. Taken from
                // the SAME snapshot as `eof` so the pair can never disagree
                // across a poll boundary; `demuxer-cache-time` is the
                // documented top-level equivalent and covers the case where
                // the map read or parse failed.
                let cache_end = cache_state
                    .as_ref()
                    .and_then(|v| v.get("cache-end"))
                    .and_then(|v| v.as_f64())
                    .or_else(|| {
                        get_property_generic(&lib, handle, "demuxer-cache-time", GetFormat::Double)
                            .ok().and_then(|v| v.as_f64())
                    })
                    .filter(|v| v.is_finite() && *v >= 0.0);

                // The Performance Monitor's video figures, read HERE because the
                // engine thread cannot race its own seek. All but the frame rate
                // and the buffer ceiling are already in the snapshot above; those
                // two extra reads happen only while the window is open. The live
                // cache-secs, not the setting: a cloud merge or import changes
                // the setting without applying it to the engine.
                if crate::perf_monitor::is_active() {
                    let double = |name: &str| {
                        get_property_generic(&lib, handle, name, GetFormat::Double)
                            .ok().and_then(|v| v.as_f64())
                    };
                    let field = |k: &str| cache_state.as_ref().and_then(|v| v.get(k)).and_then(|v| v.as_f64());
                    crate::perf_monitor::publish_video(
                        double("estimated-vf-fps"),
                        field("raw-input-rate"),
                        cache_seconds,
                        double("cache-secs"),
                        field("total-bytes"),
                    );
                }

                let mut m = serde_json::Map::new();
                m.insert("paused_for_cache".into(), serde_json::Value::Bool(paused_for_cache));
                m.insert("demux_eof".into(), serde_json::Value::Bool(demux_eof));
                if let Some(s) = cache_seconds {
                    if let Some(n) = serde_json::Number::from_f64(s) {
                        m.insert("cache_seconds".into(), serde_json::Value::Number(n));
                    }
                }
                if let Some(e) = cache_end {
                    if let Some(n) = serde_json::Number::from_f64(e) {
                        m.insert("cache_end".into(), serde_json::Value::Number(n));
                    }
                }
                if let Some(p) = cache_pct {
                    if let Some(n) = serde_json::Number::from_f64(p.clamp(0.0, 100.0)) {
                        m.insert("cache_pct".into(), serde_json::Value::Number(n));
                    }
                }
                // Log the rising edge only. This is the single line that makes
                // the next occurrence diagnosable without a 60 MB mpv log.
                if demux_eof && !last_demux_eof {
                    crate::devlog!(
                        info, "mpv",
                        "demuxer hit EOF at cache_end={:.1}s",
                        cache_end.unwrap_or(-1.0),
                    );
                }
                last_demux_eof = demux_eof;
                emit("cache-state", serde_json::Value::Object(m));
            }

            // -- Real glass over video (mpv/glass.rs) --
            // Reads (osd-dimensions, video-target-params, vo-passes) are gated
            // like the cache poll above (landmine 3): a file with a first
            // frame, no seek in flight, past the settle window, window shown.
            {
                let readable = playback_ready
                    && first_frame
                    && !seeking
                    && mode != PresentMode::Hidden
                    && last_transition.elapsed() >= CACHE_SETTLE;
                let ctx = glass::Ctx { file_ready: playback_ready && first_frame, inset: y_off as f64 };
                glass_service(&lib, handle, &mut glass_st, ctx, readable, &emit);
            }

            // Hold 1 ms multimedia timer resolution only while we are actively
            // pacing a visible file (the 5 ms TICK below needs ~1 ms sleep
            // granularity). Release it in every coarse-tick state and let the
            // CPU reach deeper idle C-states:
            //   * no file loaded (idle Home / menu): IDLE_TICK 33 ms — nothing
            //     to pace.
            //   * minimized / occluded (Hidden): HIDDEN_TICK 150 ms, and minimize
            //     pauses local playback (the cast path uses a separate ffmpeg/HTTP
            //     media server, not the multimedia timer), so nothing is pacing —
            //     EXCEPT a kept-alive party member, which keeps decoding while
            //     hidden and so keeps the 1 ms timer.
            // Transition-only. `mode` lags up to MODE_POLL_INTERVAL, which only
            // delays the release/re-assert by that much — imperceptible.
            let want_timer_res = playback_ready && (mode != PresentMode::Hidden || party_alive);
            if want_timer_res != timer_res_applied {
                crate::win32::set_high_timer_resolution(want_timer_res);
                timer_res_applied = want_timer_res;
            }

            // Steady pump cadence, three tiers:
            //   * Hidden (minimized / tray): coarse HIDDEN_TICK — playback is
            //     paused and nothing is presented, so don't wake 200x/sec.
            //   * Visible but no file loaded (idle Home / menu): IDLE_TICK —
            //     no presentation or frame pacing, just geometry + command
            //     responsiveness, so ~30/sec is plenty.
            //   * Visible with a file loaded (playing OR paused): the fast TICK
            //     for invisible command/seek/event latency and frame pacing.
            // Commands + mpv events are drained every iteration above, so
            // restore / click-to-Play stays responsive (latency only grows to
            // the active tier's tick).
            // A kept-alive party member playing while hidden takes the fast TICK
            // (not HIDDEN_TICK) so the leader's pause/seek/control frames apply
            // with ~5 ms latency instead of up to 150 ms (tighter party sync).
            let tick_target = if mode == PresentMode::Hidden && !party_alive {
                HIDDEN_TICK
            } else if !playback_ready {
                IDLE_TICK
            } else {
                TICK
            };
            let elapsed = tick_start.elapsed();
            if elapsed < tick_target {
                // A MESSAGE wait, not park_timeout or sleep. The host window
                // is a child of Aura's main window but belongs to THIS thread,
                // and Windows sends a child synchronous messages while it
                // restores or shows the parent (paint, erase, position),
                // blocking the main thread until this thread answers. Parked
                // on a 150 ms HIDDEN_TICK, it answered each one up to a tick
                // late, which stalled the restore: the OS animation started
                // with no restored frame and flew the minimized window's
                // 160x28 caption instead, and a tray restore took about a
                // second. This wakes as soon as a message arrives (the loop's
                // PeekMessage drain then answers it), and `wake_and_resync`
                // posts WM_NULL to end it early. Otherwise the same timed
                // wait, so frame pacing at the 5 ms TICK is unchanged.
                let ms = (tick_target - elapsed).as_millis().clamp(1, u32::MAX as u128) as u32;
                let _ = MsgWaitForMultipleObjects(None, false, ms, QS_ALLINPUT);
            }
        }

        // -- Teardown --
        // WASAPI-release discipline (CLAUDE.md landmine #9), formerly
        // `window_logic::shutdown_mpv_sync` on the legacy plugin: mute
        // first so in-flight audio buffers don't squeak through the
        // device-close path, `stop` to unlink the demuxer and release the
        // AO, then `mpv_terminate_destroy` — all synchronous on this
        // thread, and the CloseRequested handler joins this thread before
        // `app.exit()`, so the audio device is guaranteed back with the
        // OS mixer before the process dies.
        // Release the 1 ms timer resolution if we were still holding it (engine
        // torn down mid-playback), so a balance isn't left outstanding.
        if timer_res_applied {
            crate::win32::set_high_timer_resolution(false);
        }
        let _ = set_property_generic(&lib, handle, "mute", &PropValue::Flag(true));
        let _ = run_mpv_command(&lib, handle, &["stop"]);
        (lib.terminate_destroy)(handle);
        let _ = DestroyWindow(hwnd);

        // Drop the pump handle so a late `wake_and_resync` is a no-op rather
        // than an unpark aimed at a thread on its way out.
        if let Ok(mut g) = PUMP_THREAD.lock() {
            *g = None;
        }
        PUMP_HWND.store(0, Ordering::Release);
        FORCE_RESYNC.store(false, Ordering::Release);
        crate::devlog!(info, "mpv", "engine torn down cleanly");
    }
}
