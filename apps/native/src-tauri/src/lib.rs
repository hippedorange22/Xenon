use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[cfg(windows)]
mod cursor_guard;
#[cfg(windows)]
mod edge_swipe;
#[cfg(windows)]
mod focus_guard;
mod monitor;
mod prefs;
mod tray;

/// Injected into every page the kiosk webview loads (the splash and, after it
/// hands over, the loopback dashboard). In a Tauri webview a `target="_blank"`
/// link — and `window.open()` — spawns a new *webview* window instead of the OS
/// browser, and both bypass the Rust `on_navigation` hook below. This funnels
/// those external opens into a top-level navigation so the hook can catch the
/// URL and redirect it to the default browser, keeping the kiosk on the
/// dashboard. Internal/loopback and relative links are left untouched.
const EXTERNAL_LINK_SHIM: &str = r#"
(function () {
  // Let the shared dashboard know it is running inside the native shell (used to
  // hide the "install the native app" promo that the browser/iCUE surfaces show).
  try { window.__XENON_NATIVE__ = true; } catch (e) {}
  // What this shell build understands, so the dashboard never sends a signal an
  // older shell would misread (an unknown xenon-home path used to mean "go home",
  // which collapsed the kiosk to the desktop strip on load). Runtime-only caps
  // (shellVersion) are merged in by the second init script built
  // in setup() — keep this literal so old-shell semantics stay greppable.
  try { window.__XENON_NATIVE_CAPS__ = { homeGestureToggle: true, rdpToggle: true }; } catch (e) {}
  function isExternal(u) {
    try {
      var url = new URL(u, location.href);
      if (url.protocol === 'mailto:' || url.protocol === 'tel:') return true;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
      var h = url.hostname;
      // tauri.localhost is the app's own origin on Windows (bundled assets).
      return h !== '127.0.0.1' && h !== 'localhost' && h !== '::1' && h !== '[::1]' && h !== 'tauri.localhost';
    } catch (e) { return false; }
  }
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var t = (a.target || '').toLowerCase();
    if ((t === '_blank' || t === '_new') && isExternal(a.href)) {
      e.preventDefault();
      e.stopPropagation();
      window.location.href = a.href;
    }
  }, true);
  var nativeOpen = window.open;
  window.open = function (u) {
    if (isExternal(u)) { window.location.href = u; return null; }
    return nativeOpen.apply(window, arguments);
  };
  document.addEventListener('keydown', function (e) {
    if (e.key === 'F11') {
      e.preventDefault();
      window.location.href = 'xenon-fullscreen:toggle';
    }
  });
})();
"#;

/// Self-heal for a missing backend: the kiosk is only a shell for the local
/// dashboard, so if nothing answers on 127.0.0.1:3030 shortly after launch the
/// splash would spin forever (reported in the wild as "stuck on waiting for the
/// Xenon service"). Nudge the widget's per-logon scheduled task ("Xenon Edge
/// Widget", registered by the widget installer) once, best-effort — it covers a
/// backend that crashed or whose logon start never fired. The probe MUST come
/// first: the task's start-hidden.vbs kills whatever listens on 3030 before
/// starting node, so nudging while a healthy server runs would restart it.
/// If the task does not exist (widget never installed) this is a no-op and the
/// splash's own hint tells the user what to install.
#[cfg(windows)]
fn spawn_backend_nudge(port: u16) {
    std::thread::spawn(move || {
        use std::net::{SocketAddr, TcpStream};
        use std::time::Duration;
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        // ~8–16s of grace so a normally-starting backend is never interfered with.
        for _ in 0..4 {
            if TcpStream::connect_timeout(&addr, Duration::from_secs(2)).is_ok() {
                return; // backend is up — nothing to heal
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        if port == 3030 {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let _ = std::process::Command::new("schtasks")
                .args(["/Run", "/TN", "Xenon Edge Widget"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        }
    });
}

/// Entry point shared by the desktop `main.rs` (and a future mobile target).
///
/// The window itself — borderless, full-screen kiosk pointed at the bundled
/// splash — is built in `setup()` (so it can carry the navigation hook and link
/// shim above). The splash waits for the local backend service and then
/// navigates the same webview to
/// `http://127.0.0.1:3030/`, so the native window renders the exact same
/// dashboard as the browser and the iCUE iframe (single source of UI). Keeping
/// one live webview also means the SSE/WebSocket streams stay open, so the
/// presence-aware features (wake word, FPS) behave just like an open browser tab.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        // Only one kiosk instance may own the Edge. A second launch re-focuses
        // the existing window instead of opening a duplicate.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        // Open external links (setup guides, sign-in pages, the author credit) in
        // the user's default browser instead of trapping them in the kiosk.
        .plugin(tauri_plugin_opener::init());

    // Autostart support (desktop only). There is no updater in this build.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ));
    }

    builder
        .setup(|app| {
            let port = std::env::var("XENON_PORT")
                .ok()
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(3030);
            // Build the kiosk window in Rust (rather than declaratively in
            // tauri.conf.json) so it can carry an initialization script and a
            // navigation hook: external links open in the OS browser while the
            // webview itself never leaves the splash/dashboard. Props mirror the
            // former config window (borderless, full-screen, 2560×720 Edge size).
            let nav_handle = app.handle().clone();
            // Runtime-only capabilities merged over the shim's literal caps: the
            // shell's own version. serde-encoding keeps the injection a safe JS
            // literal.
            let caps_js = format!(
                "try{{window.__XENON_NATIVE_CAPS__=Object.assign(window.__XENON_NATIVE_CAPS__||{{}},{});}}catch(e){{}}",
                serde_json::json!({
                    "shellVersion": app.package_info().version.to_string(),
                })
            );
            let port_js = format!("try{{window.__XENON_PORT__={};}}catch(e){{}}", port);
            let init_script = format!("{EXTERNAL_LINK_SHIM}\n{caps_js}\n{port_js}");
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Xenon Personal Build")
                .inner_size(2560.0, 720.0)
                .min_inner_size(640.0, 240.0)
                .resizable(true)
                .decorations(false)
                .fullscreen(true)
                .always_on_top(false)
                .visible(true)
                .focused(true)
                .center()
                .transparent(false)
                // The kiosk lives on the Edge and is controlled from the system
                // tray (show/hide/restart/exit), so keep it out of the main
                // taskbar and Alt-Tab — it runs quietly in the background.
                .skip_taskbar(true)
                .initialization_script(&init_script)
                .on_navigation(move |url| {
                    let scheme = url.scheme();
                    // Updates do not exist in this build; swallow the old signal.
                    if scheme == "xenon-update" {
                        return false;
                    }
                    // The home-bar gesture taps navigate here (never a real page):
                    //   xenon-home:go          → collapse to the desktop strip
                    //   xenon-home:return      → restore the kiosk on the Edge
                    //   xenon-home:gesture-on  → the Settings toggle: block Windows'
                    //   xenon-home:gesture-off   edge swipe (or give it back) now,
                    //                            and remember the choice for launch.
                    //   xenon-home:rdp-on      → the Settings toggle: hide the kiosk
                    //   xenon-home:rdp-off       while a Windows Remote Desktop
                    //                            session is active (or stop), and
                    //                            remember the choice for launch.
                    if scheme == "xenon-home" {
                        match url.path() {
                            "rdp-on" | "rdp-off" => {
                                let on = url.path() == "rdp-on";
                                // The watchdog reads this atomic each tick; update it
                                // immediately so the next tick applies the choice.
                                monitor::HIDE_ON_RDP
                                    .store(on, std::sync::atomic::Ordering::SeqCst);
                                // Persist off the WebView UI thread (this hook runs on
                                // it, and file IO here can stall the page mid-load).
                                // prefs::update locks the whole load→save so it can't
                                // race the swipe-home writer below (or a tray toggle).
                                let handle = nav_handle.clone();
                                std::thread::spawn(move || {
                                    prefs::update(&handle, |p| p.hide_on_rdp = on);
                                });
                            }
                            "gesture-on" | "gesture-off" => {
                                let on = url.path() == "gesture-on";
                                // reg.exe + file IO — off the WebView UI thread:
                                // this hook runs on it, and blocking it here can
                                // stall the page mid-load.
                                let handle = nav_handle.clone();
                                std::thread::spawn(move || {
                                    prefs::update(&handle, |p| p.swipe_home = on);
                                    #[cfg(windows)]
                                    if on {
                                        edge_swipe::disable();
                                    } else {
                                        edge_swipe::restore();
                                    }
                                });
                            }
                            "return" => {
                                if let Some(win) = nav_handle.get_webview_window("main") {
                                    monitor::exit_home(&win);
                                }
                            }
                            _ => {
                                if let Some(win) = nav_handle.get_webview_window("main") {
                                    monitor::enter_home(&win);
                                }
                            }
                        }
                        return false;
                    }
                    // Touch interactions on the dashboard end here (never a real
                    // page): put the mouse back on the monitor it was on before
                    // Windows teleported it to the touched point.
                    if scheme == "xenon-cursor" {
                        #[cfg(windows)]
                        cursor_guard::restore();
                        return false;
                    }
                    if scheme == "xenon-fullscreen" {
                        if url.path() == "toggle" {
                            let handle = nav_handle.clone();
                            if let Some(win) = handle.get_webview_window("main") {
                                if let Ok(is_fullscreen) = win.is_fullscreen() {
                                    let next_fs = !is_fullscreen;
                                    let _ = win.set_fullscreen(next_fs);
                                    let app_handle = handle.clone();
                                    std::thread::spawn(move || {
                                        prefs::update(&app_handle, |p| p.fullscreen = next_fs);
                                    });
                                }
                            }
                        }
                        return false;
                    }
                    // Game-focus guard signals (never a real page): the dashboard
                    // reports game mode and text-field focus so touches don't
                    // steal the game's focus — except while the user types.
                    if scheme == "xenon-focus" {
                        #[cfg(windows)]
                        match url.path() {
                            "guard-on" => focus_guard::set_game_mode(true),
                            "guard-off" => focus_guard::set_game_mode(false),
                            "type-start" => {
                                if let Some(win) = nav_handle.get_webview_window("main") {
                                    focus_guard::type_start(&win);
                                }
                            }
                            "type-end" => focus_guard::type_end(),
                            _ => {}
                        }
                        return false;
                    }
                    // Always allow the app's own pages: the bundled splash asset
                    // and the loopback dashboard it hands over to. On Windows the
                    // bundled assets are served over `http://tauri.localhost`, not
                    // the `tauri://` custom scheme (macOS/Linux) — treating that
                    // host as external would bounce the splash itself to the OS
                    // browser and leave the kiosk black.
                    if matches!(scheme, "tauri" | "data" | "blob" | "about") {
                        return true;
                    }
                    let loopback = matches!(
                        url.host_str(),
                        Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("tauri.localhost")
                    );
                    if matches!(scheme, "http" | "https") && loopback {
                        return true;
                    }
                    // Anything else (external http/https, mailto, tel, …) is handed
                    // to the default browser and the in-webview navigation cancelled.
                    use tauri_plugin_opener::OpenerExt;
                    let _ = nav_handle.opener().open_url(url.as_str(), None::<&str>);
                    false
                })
                .build()?;

            // Place the kiosk window on the Xeneon Edge (if connected) and keep a
            // watchdog running so it returns there after display reorders, replug
            // or resume from standby.
            monitor::place_now(&window);
            // Seed the watchdog's Remote-Desktop-hide flag from the saved pref so a
            // launch that starts inside an RDP session already knows to hide (the
            // dashboard's toggle updates it live once the page loads).
            monitor::HIDE_ON_RDP.store(
                prefs::load(app.handle()).hide_on_rdp,
                std::sync::atomic::Ordering::SeqCst,
            );
            // Hide right away if we're launching INSIDE an RDP session, so the kiosk
            // never flashes over the remote desktop for a watchdog interval first.
            monitor::apply_rdp_hide_now(&window);
            monitor::start_watchdog(app.handle().clone());

            // Remember where the desktop mouse is so it can be put back after a
            // touch on the kiosk yanks it onto the Edge (tray-toggleable).
            #[cfg(windows)]
            cursor_guard::start(&window);

            // While a game runs, stop kiosk touches from stealing its focus; if
            // an activation slips through anyway, hand the focus straight back.
            #[cfg(windows)]
            {
                focus_guard::start(&window);
                window.on_window_event(|event| {
                    if let tauri::WindowEvent::Focused(true) = event {
                        focus_guard::on_focused();
                    }
                });
            }

            // System-tray icon (show / hide / restart / exit).
            if let Err(err) = tray::build(app) {
                eprintln!("failed to build tray icon: {err}");
            }

            // If the local backend never comes up, kick its logon task once.
            #[cfg(windows)]
            spawn_backend_nudge(port);

            // Start at login only when asked to, once, with `--enable-autostart`
            // (or `--disable-autostart` to undo it). A plain launch never touches
            // the login entries, so test runs leave no trace.
            #[cfg(desktop)]
            {
                use tauri_plugin_autostart::ManagerExt;
                if std::env::args().any(|a| a == "--enable-autostart") {
                    let _ = app.autolaunch().enable();
                } else if std::env::args().any(|a| a == "--disable-autostart") {
                    let _ = app.autolaunch().disable();
                }
            }

            // Stop Windows from stealing edge touch swipes (taskbar/Start reveal)
            // so the "swipe up to the desktop" gesture reaches the dashboard —
            // unless the user turned the gesture off in Settings (mirrored into
            // prefs by the xenon-home:gesture-* signals above). Best-effort: the
            // policy lives in HKLM and is normally written by the elevated
            // installer; this only takes over when the app itself runs elevated.
            // Never reverted on exit — that would undo the installer's work
            // (uninstall.ps1 is what gives Windows its edge swipes back).
            #[cfg(windows)]
            if prefs::load(app.handle()).swipe_home {
                edge_swipe::disable();
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Xenon native app")
        .run(|_app, _event| {});
}
