//! Draws the blackout: a black, non-activating topmost window on every monitor
//! except the 1920x480 one. The server starts it when needed and owns the state;
//! this process follows /ambient/stream and exits once the windows are gone.
//! If the server stays silent for 10 seconds the windows go away by themselves.
//!
//! It also owns the monitors' brightness while it runs: it reads it, waits for the
//! server to have it on disk, lowers it once the fade is done, and restores it before
//! it exits, also when the server is gone. Only VCP 0x10, never the 1920x480 display.
//!
//! "dim" instead of "on" lowers the brightness without any windows, also while locked: the
//! lock-screen panel draws those itself. "on+dim" is both.
//!
//! `--restore NAME=VALUE ...`  only writes those values, once no other copy runs.
//! `--port N`  the server's port. `--probe`  the real code path with fully
//! transparent, click-through windows and no hotkey; brightness writes go to
//! xenon-blackout-probe.log in the temp folder instead of the monitor.
#![windows_subsystem = "windows"]
mod audio;
mod digits;
mod gfx;
mod idle;
mod images;
mod night;
mod scene;
use std::cell::RefCell;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU16, Ordering::Relaxed};
use std::sync::mpsc::{channel, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use windows::core::*;
use windows::Win32::Devices::Display::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::StationsAndDesktops::*;
use windows::Win32::System::Threading::{CreateMutexW, WaitForSingleObject};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::*;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const FADE_IN: Duration = Duration::from_millis(600);
const FADE_OUT: Duration = Duration::from_millis(400);
const SERVER_LOST: Duration = Duration::from_secs(10);
const WM_MODE: u32 = WM_APP + 1; // wparam: 1 black, 2 dim while locked, 3 both, 0 clear
const WM_RAISE: u32 = WM_APP + 2;
const WM_DESKTOP: u32 = WM_APP + 3;
const BRIGHTNESS: u8 = 0x10; // the only VCP code this program ever writes
const TIMER_FADE: usize = 1;

static PORT: AtomicU16 = AtomicU16::new(3030);
static PROBE: AtomicBool = AtomicBool::new(false);
static CONTROLLER: AtomicIsize = AtomicIsize::new(0);

struct Fade { from: u8, to: u8, start: Instant, length: Duration }
type Levels = Vec<(String, u32)>;
enum Ddc { Read, Write { levels: Levels, dim: bool } }
#[derive(Default)]
struct State { levels: Levels, sent: Option<(Levels, bool)>, ddc: Option<Sender<Ddc>>, ddc_thread: Option<JoinHandle<Vec<String>>>, windows: Vec<(HWND, String)>, black: bool, night: bool, alpha: u8, fade: Option<Fade>, locked: bool, secure: bool, settled: bool, ended: bool, post: Option<Sender<String>> }
thread_local!(static ST: RefCell<State> = RefCell::new(State::default()));
fn st<R>(f: impl FnOnce(&mut State) -> R) -> R { ST.with(|s| f(&mut s.borrow_mut())) }

fn post(body: String) { st(|s| if let Some(p) = &s.post { let _ = p.send(body); }) }
fn notify(msg: u32, w: usize) {
    unsafe { let _ = PostMessageW(Some(HWND(CONTROLLER.load(Relaxed) as *mut _)), msg, WPARAM(w), LPARAM(0)); }
}

// ── Server ──
pub fn connect(read: Duration) -> std::io::Result<TcpStream> {
    let s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], PORT.load(Relaxed))), Duration::from_secs(2))?;
    s.set_read_timeout(Some(read))?;
    Ok(s)
}
pub fn send(path: &str, body: &str) -> std::io::Result<()> {
    let mut s = connect(Duration::from_secs(3))?;
    write!(s, "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", PORT.load(Relaxed), body.len())?;
    s.read_to_end(&mut Vec::new())?;
    Ok(())
}
/// Follows one of the server's streams until the connection drops or goes quiet.
pub fn follow(path: &str, alive: &mut Instant, mut data: impl FnMut(&str)) -> std::io::Result<()> {
    let mut s = connect(Duration::from_secs(7))?; // the server beats every 3 s
    write!(s, "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", PORT.load(Relaxed))?;
    let mut lines = BufReader::new(s).lines();
    if !lines.next().unwrap_or_else(|| Ok(String::new()))?.contains(" 200") { return Ok(()); }
    for line in lines {
        let line = line?;
        *alive = Instant::now();
        if let Some(d) = line.strip_prefix("data:") { data(d); }
    }
    Ok(())
}
/// "on \\.\DISPLAY1=60": the mode, then the brightness values that are safely on disk.
fn parse_command(line: &str) -> Option<(usize, Levels)> {
    let mut words = line.split_whitespace();
    let on = match words.next()? { "on" => 1, "dim" => 2, "on+dim" => 3, "off" => 0, _ => return None };
    Some((on, words.filter_map(parse_level).collect()))
}
fn parse_level(word: &str) -> Option<(String, u32)> {
    let (name, value) = word.split_once('=')?;
    Some((name.to_string(), value.parse().ok().filter(|v| (1..=65535).contains(v))?))
}
fn start_threads() {
    let (tx, rx) = channel::<String>();
    let (ddc_tx, ddc_rx) = channel::<Ddc>();
    let reports = tx.clone();
    // Returns the monitors whose last write failed.
    let ddc = std::thread::spawn(move || {
        let mut failed = vec![];
        for job in ddc_rx {
            let _ = reports.send(match job {
                Ddc::Read => format!("{{\"event\":\"levels\",\"levels\":[{}]}}", read_levels().iter().map(|(n, v)| format!("[{},{v}]", json(n))).collect::<Vec<_>>().join(",")),
                Ddc::Write { levels, dim } => {
                    failed = write_levels(&levels, dim);
                    format!("{{\"event\":\"brightness\",\"dim\":{dim},\"failed\":[{}]}}", json_list(&failed))
                }
            });
        }
        failed
    });
    st(|s| { s.post = Some(tx); s.ddc = Some(ddc_tx); s.ddc_thread = Some(ddc); });
    std::thread::spawn(move || for body in rx { if send("/ambient/helper", &body).is_err() { std::thread::sleep(Duration::from_millis(300)); let _ = send("/ambient/helper", &body); } });
    std::thread::spawn(|| {
        let mut alive = Instant::now();
        loop {
            let _ = follow("/ambient/stream", &mut alive, |line| if let Some((on, levels)) = parse_command(line) {
                let boxed = Box::into_raw(Box::new(levels));
                unsafe { let _ = PostMessageW(Some(HWND(CONTROLLER.load(Relaxed) as *mut _)), WM_MODE, WPARAM(on), LPARAM(boxed as isize)); }
            });
            if alive.elapsed() > SERVER_LOST { notify(WM_MODE, 0); return; }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
}

// ── Monitors ──
type Found = (HMONITOR, RECT, String);
unsafe extern "system" fn monitor(m: HMONITOR, _: HDC, _: *mut RECT, l: LPARAM) -> BOOL {
    let mut i = MONITORINFOEXW::default();
    i.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(m, &mut i as *mut _ as *mut MONITORINFO).as_bool() {
        let name = PCWSTR(i.szDevice.as_ptr()).to_string().unwrap_or_default();
        (*(l.0 as *mut Vec<Found>)).push((m, i.monitorInfo.rcMonitor, name));
    }
    true.into()
}
/// Every monitor but the 1920x480 one, and whether that one is there.
pub fn strip_rect() -> Option<RECT> {
    let mut all: Vec<Found> = vec![];
    unsafe { let _ = EnumDisplayMonitors(None, None, Some(monitor), LPARAM(&mut all as *mut _ as isize)); }
    all.iter().map(|m| m.1).find(|r| r.right - r.left == 1920 && r.bottom - r.top == 480)
}
fn others() -> (Vec<Found>, bool) {
    let mut all: Vec<Found> = vec![];
    unsafe { let _ = EnumDisplayMonitors(None, None, Some(monitor), LPARAM(&mut all as *mut _ as isize)); }
    let count = all.len();
    all.retain(|m| !(m.1.right - m.1.left == 1920 && m.1.bottom - m.1.top == 480));
    let strip = all.len() < count;
    (all, strip)
}
/// Empty when the 1920x480 display is missing: the controls live there, so
/// without it every screen would be black with no visible way back.
fn targets() -> Vec<Found> {
    let (all, strip) = others();
    if strip { all } else { vec![] }
}

// ── Brightness ──
// Handles are opened per call (2 ms), so a display change never leaves a stale one.
fn with_monitor<R>(m: HMONITOR, f: impl FnOnce(HANDLE) -> R) -> Option<R> {
    unsafe {
        let mut n = 0;
        GetNumberOfPhysicalMonitorsFromHMONITOR(m, &mut n).ok()?;
        let mut list = vec![PHYSICAL_MONITOR::default(); n as usize];
        GetPhysicalMonitorsFromHMONITOR(m, &mut list).ok()?;
        let r = list.first().map(|p| f(p.hPhysicalMonitor));
        let _ = DestroyPhysicalMonitors(&list);
        r
    }
}
fn read_levels() -> Levels {
    targets().into_iter().filter_map(|(m, _, name)| {
        let mut v = 0;
        let ok = with_monitor(m, |h| unsafe { GetVCPFeatureAndVCPFeatureReply(h, BRIGHTNESS, None, &mut v, None) } != 0)?;
        (ok && v > 0).then_some((name, v))
    }).collect()
}
/// Returns the names that could not be written.
fn write_levels(levels: &Levels, dim: bool) -> Vec<String> {
    let found = others().0;
    levels.iter().filter(|(name, value)| {
        let value = if dim { 0 } else { *value };
        let Some(m) = found.iter().find(|f| &f.2 == name) else { return true };
        if PROBE.load(Relaxed) {
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("xenon-blackout-probe.log")) { let _ = writeln!(f, "{name}={value}"); }
            return false;
        }
        !(0..3).any(|i| {
            if i > 0 { std::thread::sleep(Duration::from_millis(60)); }
            with_monitor(m.0, |h| unsafe { SetVCPFeature(h, BRIGHTNESS, value) } != 0) == Some(true)
        })
    }).map(|l| l.0.clone()).collect()
}
/// What to write now, if anything: dark only when the fade is over, the values are
/// on disk and nobody has to read the monitors (PIN page, lock screen, UAC).
fn next_write(s: &State) -> Option<(Levels, bool)> {
    let dim = !s.ended && (s.night || s.black && !s.locked) && s.fade.is_none() && !s.secure && !s.levels.is_empty();
    let dimmed = matches!(&s.sent, Some((_, true)));
    let next = (s.levels.clone(), dim);
    ((dim || dimmed) && s.sent.as_ref() != Some(&next)).then_some(next)
}
fn write(next: (Levels, bool)) {
    st(|s| {
        if let Some(d) = &s.ddc { let _ = d.send(Ddc::Write { levels: next.0.clone(), dim: next.1 }); }
        s.sent = Some(next);
    });
}
fn update_brightness() { if let Some(n) = st(|s| next_write(s)) { write(n); } }
fn read_brightness() { st(|s| if let Some(d) = &s.ddc { let _ = d.send(Ddc::Read); }); }

// ── Windows ──
fn set_alpha(a: u8) {
    st(|s| {
        s.alpha = a;
        let shown = if PROBE.load(Relaxed) { 0 } else { a };
        for (h, _) in &s.windows { unsafe { let _ = SetLayeredWindowAttributes(*h, COLORREF(0), shown, LWA_ALPHA); } }
    });
}
fn raise() {
    for h in st(|s| s.windows.iter().map(|w| w.0).collect::<Vec<_>>()) {
        unsafe { let _ = SetWindowPos(h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW); }
    }
}
fn destroy_windows() {
    for (h, _) in st(|s| std::mem::take(&mut s.windows)) { unsafe { let _ = DestroyWindow(h); } }
}
fn create_windows() {
    let mut style = WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED;
    if PROBE.load(Relaxed) { style |= WS_EX_TRANSPARENT; }
    for (_, r, name) in targets() {
        unsafe {
            let inst = GetModuleHandleW(None).unwrap_or_default();
            if let Ok(h) = CreateWindowExW(style, w!("XenonBlackout"), w!("Xenon blackout"), WS_POPUP,
                r.left, r.top, r.right - r.left, r.bottom - r.top, None, None, Some(inst.into()), None) {
                st(|s| s.windows.push((h, name)));
            }
        }
    }
    set_alpha(st(|s| s.alpha));
    raise();
}
fn json(s: &str) -> String { format!("\"{}\"", s.replace('\\', "\\\\")) }
fn json_list(names: &[String]) -> String { names.iter().map(|n| json(n)).collect::<Vec<_>>().join(",") }
fn report(failed: &[String]) {
    let names = json_list(&st(|s| s.windows.iter().map(|w| w.1.clone()).collect::<Vec<_>>()));
    let event = if st(|s| s.black) { "on" } else { "off" };
    post(format!("{{\"event\":\"{event}\",\"covered\":[{names}],\"failed\":[{}]}}", json_list(failed)));
}
fn set_black(c: HWND, on: bool) {
    if st(|s| s.black) == on {
        if !on && st(|s| s.fade.is_none()) { finish(c); }
        if on && st(|s| s.fade.is_none()) {
            // The server reconnected and asks again: repeat both results.
            report(&[]);
            if let Some(n) = st(|s| s.sent.clone()) { write(n); }
        }
        return;
    }
    st(|s| s.black = on);
    unsafe {
        if on {
            destroy_windows();
            create_windows();
            read_brightness(); // about 60 ms, so it is on disk long before the fade ends
            if !PROBE.load(Relaxed) { let _ = RegisterHotKey(Some(c), 1, MOD_NOREPEAT, VK_ESCAPE.0 as u32); }
        } else {
            let _ = UnregisterHotKey(Some(c), 1);
            let levels = st(|s| s.levels.clone());
            if !levels.is_empty() { write((levels, false)); } // the light comes back with the picture
        }
        let (to, length) = if on { (255, FADE_IN) } else { (0, FADE_OUT) };
        st(|s| s.fade = Some(Fade { from: s.alpha, to, start: Instant::now(), length }));
        SetTimer(Some(c), TIMER_FADE, 15, None);
    }
}
fn step_fade(c: HWND) {
    let Some((from, to, k)) = st(|s| s.fade.as_ref().map(|f| (f.from, f.to, f.start.elapsed().as_secs_f32() / f.length.as_secs_f32()))) else { return };
    let k = k.min(1.0);
    let eased = k * k * (3.0 - 2.0 * k);
    set_alpha((from as f32 + (to as f32 - from as f32) * eased).round() as u8);
    if k >= 1.0 {
        unsafe { let _ = KillTimer(Some(c), TIMER_FADE); }
        st(|s| s.fade = None);
        if to == 0 { finish(c) } else { report(&[]); update_brightness(); }
    }
}
fn finish(c: HWND) {
    st(|s| s.ddc = None); // ends the brightness thread after its last write
    let failed = st(|s| s.ddc_thread.take()).and_then(|t| t.join().ok()).unwrap_or_default();
    destroy_windows();
    report(&failed);
    st(|s| s.post = None); // closes the channel; main waits for the last report
    unsafe { let _ = DestroyWindow(c); }
}
/// Whether this desktop switch is the PIN page. Locking itself passes through the secure
/// desktop for half a second first, which is not somebody signing in.
pub fn pin_page(locked: bool, secure: bool, settled: &mut bool) -> bool {
    if !locked { *settled = false; return false; }
    if !secure { *settled = true; return false; }
    *settled
}
/// The PIN page and UAC prompts run on a desktop this process cannot open.
pub fn on_secure_desktop() -> bool {
    unsafe {
        let Ok(d) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return true };
        let (mut b, mut n) = ([0u16; 64], 0u32);
        let _ = GetUserObjectInformationW(HANDLE(d.0), UOI_NAME, Some(b.as_mut_ptr() as *mut _), 126, Some(&mut n));
        let _ = CloseDesktop(d);
        PCWSTR(b.as_ptr()).to_string().unwrap_or_default() != "Default"
    }
}

unsafe extern "system" fn on_event(_: HWINEVENTHOOK, event: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) {
    notify(if event == EVENT_SYSTEM_DESKTOPSWITCH { WM_DESKTOP } else { WM_RAISE }, 0);
}
unsafe extern "system" fn black_proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_SETCURSOR => { SetCursor(None); LRESULT(1) }
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_LBUTTONDBLCLK => { post("{\"event\":\"exit\"}".into()); LRESULT(0) }
        _ => DefWindowProcW(h, m, w, l),
    }
}
unsafe extern "system" fn controller_proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_MODE => {
            // No pointer when the server is gone: then the last known values are used.
            if l.0 != 0 {
                let levels = *Box::from_raw(l.0 as *mut Levels);
                if !levels.is_empty() { st(|s| s.levels = levels); }
            }
            let (on, night) = (w.0 & 1 == 1, w.0 & 2 == 2);
            let begins = night && !st(|s| std::mem::replace(&mut s.night, night));
            if !night { st(|s| s.night = false); }
            update_brightness(); // before a helper that is no longer needed ends
            if on || !night { set_black(h, on); update_brightness(); } else if begins { read_brightness(); }
        }
        // Signing out or restarting: nobody would be left to restore it.
        WM_ENDSESSION => if w.0 != 0 { st(|s| { s.black = false; s.night = false; }); let l = st(|s| s.levels.clone()); if !l.is_empty() { write((l, false)); } finish(h); },
        WM_TIMER => step_fade(h),
        WM_RAISE => if st(|s| s.black) { raise() },
        WM_HOTKEY => post("{\"event\":\"exit\"}".into()),
        WM_DESKTOP => {
            let secure = on_secure_desktop();
            let pin = st(|s| { s.secure = secure; let pin = pin_page(s.locked, secure, &mut s.settled); s.ended |= pin; pin });
            update_brightness();
            if pin { post("{\"event\":\"wake\"}".into()); }
        }
        WM_WTSSESSION_CHANGE => {
            match w.0 as u32 {
                WTS_SESSION_LOCK => st(|s| { s.locked = true; s.settled = !s.secure; }),
                // Nobody signs in to black monitors, however they went black. The values are
                // written back here already; the windows go when the server agrees.
                WTS_SESSION_UNLOCK => {
                    st(|s| { s.locked = false; s.ended = true; });
                    post("{\"event\":\"wake\"}".into());
                }
                _ => {}
            }
            update_brightness();
        }
        WM_DISPLAYCHANGE => if st(|s| s.black || s.night) {
            if st(|s| s.black) { destroy_windows(); create_windows(); }
            read_brightness();
            if st(|s| s.black && s.fade.is_none()) { report(&[]); }
            if let Some(n) = st(|s| s.sent.clone().filter(|n| n.1)) { write(n); } // a monitor may have come back bright
        },
        WM_DESTROY => PostQuitMessage(0),
        _ => return DefWindowProcW(h, m, w, l),
    }
    LRESULT(0)
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--idle-images") { return images::images(args.get(i + 1).map_or(".", |s| s)); }
    PROBE.store(args.iter().any(|a| a == "--probe"), Relaxed);
    if let Some(p) = args.iter().position(|a| a == "--port").and_then(|i| args.get(i + 1)).and_then(|p| p.parse().ok()) { PORT.store(p, Relaxed); }
    // The installed lock-screen variant is started by Explorer, without arguments.
    let signed = args.len() == 1 && std::env::current_exe().is_ok_and(|p| p.file_stem().is_some_and(|n| n == "xenon-idle"));
    if signed || args.iter().any(|a| a == "--idle" || a == "--idle-demo") { return idle::run(&args); }
    unsafe {
        let restore = args.iter().position(|a| a == "--restore").map(|i| args[i + 1..].iter().filter_map(|a| parse_level(a)).collect::<Levels>());
        // One copy at a time, whichever server started it: that is what keeps two
        // programs from writing to a monitor at once.
        let name = if PROBE.load(Relaxed) { w!("Local\\XenonBlackoutProbe") } else { w!("Local\\XenonBlackout") };
        // A quick off-and-on can start this one while the last is still closing.
        let once = CreateMutexW(None, false, name)?;
        let wait = if restore.is_some() { 15000 } else { 3000 }; // a helper without a server gives up after 10 s
        if WaitForSingleObject(once, wait) == WAIT_TIMEOUT { std::process::exit(2); }
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        if let Some(levels) = restore { std::process::exit(!write_levels(&levels, false).is_empty() as i32); }
        let inst: HINSTANCE = GetModuleHandleW(None)?.into();
        RegisterClassW(&WNDCLASSW { style: CS_DBLCLKS, lpfnWndProc: Some(black_proc), hInstance: inst, lpszClassName: w!("XenonBlackout"), hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0), ..Default::default() });
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(controller_proc), hInstance: inst, lpszClassName: w!("XenonBlackoutController"), ..Default::default() });
        // A hidden top-level window: message-only windows get no display-change broadcast.
        let c = CreateWindowExW(WS_EX_TOOLWINDOW, w!("XenonBlackoutController"), w!(""), WS_POPUP, 0, 0, 0, 0, None, None, Some(inst), None)?;
        CONTROLLER.store(c.0 as isize, Relaxed);
        let _ = WTSRegisterSessionNotification(c, NOTIFY_FOR_THIS_SESSION);
        for e in [EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_DESKTOPSWITCH] { SetWinEventHook(e, e, None, Some(on_event), 0, 0, WINEVENT_OUTOFCONTEXT); }
        // It can be started while the PC is locked already.
        st(|s| { s.locked = idle::is_locked(); s.secure = on_secure_desktop(); s.settled = s.locked && !s.secure; });
        start_threads();
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() { DispatchMessageW(&m); }
    }
    std::thread::sleep(Duration::from_millis(400)); // lets the last report leave
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn lv(v: u32) -> Levels { vec![("D1".into(), v)] }
    #[test]
    fn commands() {
        assert_eq!(parse_command(r" on \\.\DISPLAY1=60"), Some((1, vec![(r"\\.\DISPLAY1".into(), 60)])));
        assert_eq!(parse_command("dim D1=60"), Some((2, lv(60))));
        assert_eq!(parse_command("on+dim"), Some((3, vec![])));
        assert_eq!(parse_command(" off"), Some((0, vec![])));
        assert_eq!(parse_command(" on D1=0 D2=x D3"), Some((1, vec![])));
        assert_eq!(parse_command(" what"), None);
    }
    #[test]
    fn the_pin_page_is_not_the_lock_itself() {
        let mut settled = false;
        assert!(!pin_page(true, true, &mut settled)); // passing through while locking
        assert!(!pin_page(true, false, &mut settled)); // the lock screen
        assert!(pin_page(true, true, &mut settled)); // a key was pressed
        assert!(!pin_page(false, true, &mut settled)); // a UAC prompt, unlocked
        assert!(!settled);
    }
    #[test]
    fn the_lock_screen_dims_only_when_asked_and_never_over_the_pin_page() {
        let mut s = State { night: true, locked: true, ..Default::default() };
        assert_eq!(next_write(&s), None); // nothing on disk yet
        s.levels = lv(60);
        assert_eq!(next_write(&s), Some((lv(60), true)));
        s.sent = next_write(&s);
        s.secure = true;
        assert_eq!(next_write(&s), Some((lv(60), false)));
        s.secure = false;
        s.secure = true;
        s.ended = true; // the PIN page: bright for good, also when the desktop is back
        s.secure = false;
        assert_eq!(next_write(&s), Some((lv(60), false)));
        s.ended = false;
        s.night = false; // called off
        assert_eq!(next_write(&s), Some((lv(60), false)));
        s.sent = next_write(&s);
        // A blackout from before the lock: bright while locked, dark again after.
        s.black = true;
        assert_eq!(next_write(&s), None);
        s.locked = false;
        assert_eq!(next_write(&s), Some((lv(60), true)));
    }
    #[test]
    fn dims_only_when_dark_saved_and_unlocked() {
        let mut s = State { black: true, ..Default::default() };
        assert_eq!(next_write(&s), None); // nothing on disk yet
        s.levels = lv(60);
        s.fade = Some(Fade { from: 0, to: 255, start: Instant::now(), length: FADE_IN });
        assert_eq!(next_write(&s), None); // still fading
        s.fade = None;
        assert_eq!(next_write(&s), Some((lv(60), true)));
        s.sent = next_write(&s);
        assert_eq!(next_write(&s), None); // once
        s.secure = true;
        assert_eq!(next_write(&s), Some((lv(60), false)));
        s.sent = next_write(&s);
        s.locked = true;
        assert_eq!(next_write(&s), None);
        s.secure = false;
        s.locked = false;
        assert_eq!(next_write(&s), Some((lv(60), true)));
    }
}
