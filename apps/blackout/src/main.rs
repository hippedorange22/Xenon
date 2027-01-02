//! Draws the blackout: a black, non-activating topmost window on every monitor
//! except the 1920x480 one. The server starts it when needed and owns the state;
//! this process follows /ambient/stream and exits once the windows are gone.
//! If the server stays silent for 10 seconds the windows go away by themselves.
//!
//! `--port N`  the server's port. `--probe`  the real code path with fully
//! transparent, click-through windows and no hotkey, for testing.
#![windows_subsystem = "windows"]
use std::cell::RefCell;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU16, Ordering::Relaxed};
use std::sync::mpsc::{channel, Sender};
use std::time::{Duration, Instant};
use windows::core::*;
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
const WM_MODE: u32 = WM_APP + 1; // wparam: 1 black, 0 clear
const WM_RAISE: u32 = WM_APP + 2;
const WM_DESKTOP: u32 = WM_APP + 3;
const TIMER_FADE: usize = 1;

static PORT: AtomicU16 = AtomicU16::new(3030);
static PROBE: AtomicBool = AtomicBool::new(false);
static CONTROLLER: AtomicIsize = AtomicIsize::new(0);

struct Fade { from: u8, to: u8, start: Instant, length: Duration }
#[derive(Default)]
struct State { windows: Vec<(HWND, String)>, black: bool, alpha: u8, fade: Option<Fade>, locked: bool, secure: bool, away: bool, post: Option<Sender<String>> }
thread_local!(static ST: RefCell<State> = RefCell::new(State::default()));
fn st<R>(f: impl FnOnce(&mut State) -> R) -> R { ST.with(|s| f(&mut s.borrow_mut())) }

fn post(body: String) { st(|s| if let Some(p) = &s.post { let _ = p.send(body); }) }
fn notify(msg: u32, w: usize) {
    unsafe { let _ = PostMessageW(Some(HWND(CONTROLLER.load(Relaxed) as *mut _)), msg, WPARAM(w), LPARAM(0)); }
}

// ── Server ──
fn connect(read: Duration) -> std::io::Result<TcpStream> {
    let s = TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], PORT.load(Relaxed))), Duration::from_secs(2))?;
    s.set_read_timeout(Some(read))?;
    Ok(s)
}
fn send(body: &str) -> std::io::Result<()> {
    let mut s = connect(Duration::from_secs(3))?;
    write!(s, "POST /ambient/helper HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", PORT.load(Relaxed), body.len())?;
    s.read_to_end(&mut Vec::new())?;
    Ok(())
}
/// Follows the state until the connection drops or goes quiet.
fn follow(alive: &mut Instant) -> std::io::Result<()> {
    let mut s = connect(Duration::from_secs(7))?; // the server beats every 3 s
    write!(s, "GET /ambient/stream HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n", PORT.load(Relaxed))?;
    let mut lines = BufReader::new(s).lines();
    if !lines.next().unwrap_or_else(|| Ok(String::new()))?.contains(" 200") { return Ok(()); }
    for line in lines {
        let line = line?;
        *alive = Instant::now();
        if line.starts_with("data:") { notify(WM_MODE, line.contains("\"blackout\":true") as usize); }
    }
    Ok(())
}
fn start_threads() {
    let (tx, rx) = channel::<String>();
    st(|s| s.post = Some(tx));
    std::thread::spawn(move || for body in rx { if send(&body).is_err() { std::thread::sleep(Duration::from_millis(300)); let _ = send(&body); } });
    std::thread::spawn(|| {
        let mut alive = Instant::now();
        loop {
            let _ = follow(&mut alive);
            if alive.elapsed() > SERVER_LOST { notify(WM_MODE, 0); return; }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
}

// ── Monitors ──
unsafe extern "system" fn monitor(m: HMONITOR, _: HDC, _: *mut RECT, l: LPARAM) -> BOOL {
    let mut i = MONITORINFOEXW::default();
    i.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(m, &mut i as *mut _ as *mut MONITORINFO).as_bool() {
        let name = PCWSTR(i.szDevice.as_ptr()).to_string().unwrap_or_default();
        (*(l.0 as *mut Vec<(RECT, String)>)).push((i.monitorInfo.rcMonitor, name));
    }
    true.into()
}
/// Empty when the 1920x480 display is missing: the controls live there, so
/// without it every screen would be black with no visible way back.
fn targets() -> Vec<(RECT, String)> {
    let mut all: Vec<(RECT, String)> = vec![];
    unsafe { let _ = EnumDisplayMonitors(None, None, Some(monitor), LPARAM(&mut all as *mut _ as isize)); }
    let strip = |r: &RECT| r.right - r.left == 1920 && r.bottom - r.top == 480;
    if !all.iter().any(|m| strip(&m.0)) { return vec![]; }
    all.retain(|m| !strip(&m.0));
    all
}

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
    for (r, name) in targets() {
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
fn report() {
    let names = st(|s| s.windows.iter().map(|w| format!("\"{}\"", w.1.replace('\\', "\\\\"))).collect::<Vec<_>>().join(","));
    let event = if st(|s| s.black) { "on" } else { "off" };
    post(format!("{{\"event\":\"{event}\",\"covered\":[{names}]}}"));
}
fn set_black(c: HWND, on: bool) {
    if st(|s| s.black) == on {
        if !on && st(|s| s.fade.is_none()) { finish(c); }
        if on && st(|s| s.fade.is_none()) { report(); } // the server reconnected and asks again
        return;
    }
    st(|s| s.black = on);
    unsafe {
        if on {
            destroy_windows();
            create_windows();
            if !PROBE.load(Relaxed) { let _ = RegisterHotKey(Some(c), 1, MOD_NOREPEAT, VK_ESCAPE.0 as u32); }
        } else { let _ = UnregisterHotKey(Some(c), 1); }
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
        if to == 0 { finish(c) } else { report() }
    }
}
fn finish(c: HWND) {
    destroy_windows();
    report();
    st(|s| s.post = None); // closes the channel; main waits for the last report
    unsafe { let _ = DestroyWindow(c); }
}
fn update_away() {
    let away = st(|s| { let a = s.locked || s.secure; (a != std::mem::replace(&mut s.away, a)).then_some(a) });
    if let Some(a) = away { post(format!("{{\"event\":\"away\",\"away\":{a}}}")); }
}
/// The PIN page and UAC prompts run on a desktop this process cannot open.
fn on_secure_desktop() -> bool {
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
        WM_MODE => set_black(h, w.0 == 1),
        WM_TIMER => step_fade(h),
        WM_RAISE => if st(|s| s.black) { raise() },
        WM_HOTKEY => post("{\"event\":\"exit\"}".into()),
        WM_DESKTOP => { st(|s| s.secure = on_secure_desktop()); update_away(); }
        WM_WTSSESSION_CHANGE => {
            match w.0 as u32 { WTS_SESSION_LOCK => st(|s| s.locked = true), WTS_SESSION_UNLOCK => st(|s| s.locked = false), _ => {} }
            update_away();
        }
        WM_DISPLAYCHANGE => if st(|s| s.black) {
            destroy_windows();
            create_windows();
            if st(|s| s.fade.is_none()) { report(); }
        },
        WM_DESTROY => PostQuitMessage(0),
        _ => return DefWindowProcW(h, m, w, l),
    }
    LRESULT(0)
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    PROBE.store(args.iter().any(|a| a == "--probe"), Relaxed);
    if let Some(p) = args.iter().position(|a| a == "--port").and_then(|i| args.get(i + 1)).and_then(|p| p.parse().ok()) { PORT.store(p, Relaxed); }
    unsafe {
        let name: Vec<u16> = format!("Local\\XenonBlackout{}\0", PORT.load(Relaxed)).encode_utf16().collect();
        // A quick off-and-on can start this one while the last is still closing.
        let once = CreateMutexW(None, false, PCWSTR(name.as_ptr()))?;
        if WaitForSingleObject(once, 3000) == WAIT_TIMEOUT { return Ok(()); }
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let inst: HINSTANCE = GetModuleHandleW(None)?.into();
        RegisterClassW(&WNDCLASSW { style: CS_DBLCLKS, lpfnWndProc: Some(black_proc), hInstance: inst, lpszClassName: w!("XenonBlackout"), hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0), ..Default::default() });
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(controller_proc), hInstance: inst, lpszClassName: w!("XenonBlackoutController"), ..Default::default() });
        // A hidden top-level window: message-only windows get no display-change broadcast.
        let c = CreateWindowExW(WS_EX_TOOLWINDOW, w!("XenonBlackoutController"), w!(""), WS_POPUP, 0, 0, 0, 0, None, None, Some(inst), None)?;
        CONTROLLER.store(c.0 as isize, Relaxed);
        let _ = WTSRegisterSessionNotification(c, NOTIFY_FOR_THIS_SESSION);
        for e in [EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_DESKTOPSWITCH] { SetWinEventHook(e, e, None, Some(on_event), 0, 0, WINEVENT_OUTOFCONTEXT); }
        start_threads();
        let mut m = MSG::default();
        while GetMessageW(&mut m, None, 0, 0).as_bool() { DispatchMessageW(&m); }
    }
    std::thread::sleep(Duration::from_millis(400)); // lets the last report leave
    Ok(())
}