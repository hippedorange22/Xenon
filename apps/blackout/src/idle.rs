//! Idle mode: the clock, music and the two switches on the 1920x480 display.
//! A process of its own (`--idle`), so a fault here can't touch the blackout or the
//! brightness. It shows when the server says so, or on a locked session when this is
//! the uiAccess build. Hidden, it holds no graphics device and no window.
//!
//! It takes touch and mouse only. The PIN page is on a desktop it cannot reach.
use crate::audio::{from_peak, Audio, Listener};
use crate::gfx::{Cover, Gfx};
use crate::scene::*;
use crate::night::{self, Night};
use crate::{follow, pin_page, on_secure_desktop, send, strip_rect, SERVER_LOST};
use std::cell::RefCell;
use std::collections::VecDeque;
use std::sync::mpsc::{channel, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::Security::*;
use windows::Win32::System::Com::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Power::*;
use windows::Win32::System::RemoteDesktop::*;
use windows::Win32::System::SystemInformation::GetLocalTime;
use windows::Win32::System::Threading::*;
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::*;
use windows::Win32::UI::Input::Pointer::EnableMouseInPointer;
use windows::Win32::UI::WindowsAndMessaging::*;

const WM_FEED: u32 = WM_APP + 1;
const WM_VOLUME: u32 = WM_APP + 2;
const WM_SPEAKERS: u32 = WM_APP + 3;
const DISPLAY_STATE: GUID = GUID::from_u128(0x6fe69556_704a_47a0_8f24_c28d936fda47); // GUID_CONSOLE_DISPLAY_STATE
const FADE_MS: f32 = 260.0;
/// How long the server gets to agree with a tap before its state wins again.
const SWITCH_HOLD: f64 = 2000.0;
const PLAY_HOLD: f64 = 2500.0;

enum Ev { Speakers, Pointer(i32, i32), Pressed, Down(u32, f32, f32), Move(u32, f32, f32), Up(u32, f32, f32, bool), Volume, Locked(bool), Desktop, Display, Screen(bool), Resume, Settings, Quit }
enum Feed { State(State), Art { cover: Option<Cover>, open: bool }, Sound(Audio), Listening(Option<Listener>), Room(Option<Zones>), Connected, Lost }
#[derive(Clone, Default, PartialEq, Debug)]
pub struct State { pub open: bool, pub show: bool, pub closable: bool, pub resident: bool, pub off_after: f64, pub dark_after: f64, pub blackout: bool, pub lights: bool, pub screens: bool, pub playing: bool, pub title: String, pub artist: String, pub glow: bool, pub tint: Option<[f32; 3]> }

static INBOX: Mutex<VecDeque<Feed>> = Mutex::new(VecDeque::new());
thread_local!(static EVENTS: RefCell<VecDeque<Ev>> = RefCell::new(VecDeque::new()));
fn push(e: Ev) { EVENTS.with(|q| q.borrow_mut().push_back(e)); }

fn parse(line: &str) -> Option<Feed> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    if let Some(art) = v.get("art") { // Decoded here, on the thread that reads the stream, so drawing never waits for it.
        return Some(Feed::Art { cover: Cover::decode(&base64(art.as_str()?)?).ok(), open: v.get("open").and_then(|x| x.as_bool()) != Some(false) }); }
    if let Some(room) = v.get("room") { return Some(Feed::Room(room.as_str().and_then(zones))); }
    let (b, t) = (|k: &str| v.get(k).and_then(|x| x.as_bool()), |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string());
    Some(Feed::State(State { open: b("open") != Some(false), show: b("show")?, closable: b("closable") == Some(true), resident: b("resident") == Some(true), off_after: v.get("offAfter").and_then(|x| x.as_f64()).unwrap_or(0.0), dark_after: v.get("darkAfter").and_then(|x| x.as_f64()).unwrap_or(0.0), blackout: b("blackout") == Some(true),
        lights: b("lights") != Some(false), screens: b("screens") != Some(false), playing: b("playing") == Some(true), title: t("title"), artist: t("artist"), glow: b("glow") == Some(true), tint: t("tint").strip_prefix('#').and_then(rgb) }))
}
fn rgb(s: &str) -> Option<[f32; 3]> {
    if s.len() != 6 || !s.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
    Some(std::array::from_fn(|k| u8::from_str_radix(&s[k * 2..][..2], 16).unwrap_or(0) as f32 / 255.0))
}
/// Eight colours as 48 hex digits.
fn zones(s: &str) -> Option<Zones> {
    if s.len() != ZONES * 6 || !s.is_ascii() { return None; }
    let mut out = [[0.0; 3]; ZONES];
    for (i, o) in out.iter_mut().enumerate() { *o = rgb(&s[i * 6..][..6])?; }
    Some(out)
}
fn base64(s: &str) -> Option<Vec<u8>> {
    let (mut out, mut acc, mut bits) = (Vec::with_capacity(s.len() * 3 / 4), 0u32, 0);
    for c in s.bytes().take_while(|c| *c != b'=') {
        let v = match c { b'A'..=b'Z' => c - b'A', b'a'..=b'z' => c - b'a' + 26, b'0'..=b'9' => c - b'0' + 52, b'+' => 62, b'/' => 63, _ => return None };
        acc = acc << 6 | v as u32;
        bits += 6;
        if bits >= 8 { bits -= 8; out.push((acc >> bits) as u8); acc &= (1 << bits) - 1; }
    }
    Some(out)
}
fn clock() -> (String, String, f64) {
    let t = unsafe { GetLocalTime() };
    (format!("{}:{:02}", if t.wHour % 12 == 0 { 12 } else { t.wHour % 12 }, t.wMinute), date_line(t.wDayOfWeek as usize, t.wDay, t.wMonth as usize, t.wHour), 60_010.0 - t.wSecond as f64 * 1000.0 - t.wMilliseconds as f64)
}
fn date_line(weekday: usize, day: u16, month: usize, hour: u16) -> String {
    const D: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const M: [&str; 12] = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    format!("{} {day} {}, {}", D[weekday % 7], M[(month + 11) % 12], if hour < 12 { "morning" } else if hour < 17 { "afternoon" } else { "evening" })
}

/// On a locked PC only what the server filtered may be shown. Anything else can still be
/// on its way when it locks, so it is cut down here too.
fn allowed(f: Feed, locked: bool) -> Feed {
    match f {
        Feed::State(s) if locked && s.open => Feed::State(State { title: generic(&s).into(), artist: String::new(), ..s }),
        Feed::Art { open: true, .. } if locked => Feed::Art { cover: None, open: false },
        f => f,
    }
}
fn generic(s: &State) -> &'static str { if s.playing { "Playing" } else if s.title.is_empty() { "" } else { "Paused" } }

/// Whether the panel belongs on screen.
fn wanted(feed: &State, locked: bool, secure: bool, ui_access: bool, off: bool) -> bool {
    // Without uiAccess the lock screen would cover it, so there is nothing to draw.
    if secure { return ui_access && locked && !off && feed.resident; }
    if locked { return ui_access && !off && (feed.resident || feed.show); }
    feed.show
}

/// What a change of displays means for the panel. `strip` is where the 1920x480 one is now.
#[derive(PartialEq, Debug)]
enum Moved { Place(RECT), Close, Look, Nothing }
fn displays_changed(strip: Option<RECT>, open: bool) -> Moved {
    match (strip, open) {
        (Some(r), true) => Moved::Place(r),
        (None, true) => Moved::Close,
        (Some(_), false) => Moved::Look,
        (None, false) => Moved::Nothing,
    }
}
/// The displays are kept on only while the panel is really there. If its display is gone,
/// Windows may turn the others off as usual.
fn keeps_on(locked: bool, open: bool, off: bool) -> bool { locked && open && !off }
/// How long to wait before looking again for a missing display. Windows also says when it returns.
const LOOK_AGAIN: f64 = 5000.0;

struct App {
    start: Instant, night: Night, scene: Scene, gfx: Option<Gfx>, win: Option<HWND>, controller: HWND, fade: Tr, leaving: bool, covered: bool,
    feed: State, locked: bool, secure: bool, settled: bool, ui_access: bool, screen_on: bool, power: HANDLE, holding_power: bool, locked_at: f64, off: bool,
    cover: Cover, audio: Option<Audio>, listener: Option<Listener>, listen_at: f64, out: Option<Sender<String>>, finger: Option<(u32, f32)>, dir: f32, switch_hold: f64, play_hold: f64,
    last: f64, minute: f64, fails: u32, retry: f64, demo: bool, drawn: u32, fronts: u32, quit: bool, frame: f64, must_draw: bool,
    // For XENON_IDLE_STATS: touches, actions, late frames, the longest gap, time shown.
    touches: u32, acts: u32, late: u32, worst: f64, opened: f64, flowing: bool, rate: f64, busy: bool, steps: [f64; 4], slow: Vec<String>,
}
impl App {
    fn now(&self) -> f64 { self.start.elapsed().as_secs_f64() * 1000.0 }
    fn tell(&self, body: serde_json::Value) { if let Some(o) = &self.out { let _ = o.send(body.to_string()); } }

    fn tick_clock(&mut self, now: f64) {
        if now < self.minute { return; }
        if self.demo {
            // A fixed time, except when the digit roll itself is measured.
            let roll = std::env::args().any(|a| a == "rolling");
            self.minute = now + if roll { 900.0 } else { 1e9 };
            self.scene.set_clock(if self.scene.clock == "9:59" && roll { "9:48" } else { "9:59" }, &date_line(0, 3, 1, 1));
            return;
        }
        let (c, d, next) = clock();
        self.minute = now + next;
        self.scene.set_clock(&c, &d);
    }
    fn act(&mut self, now: f64, a: Act) {
        if let Act::Screens(true) = a { self.night.wake(now); } // also when only the timer made them dark
        self.acts += 1;
        match a {
            Act::Volume(v) => { if let Some(x) = self.audio.as_ref().filter(|_| !self.demo) { x.set_volume(v); } return; }
            Act::Play => { self.play_hold = now + PLAY_HOLD; self.tell(serde_json::json!({ "cmd": "playpause" })); }
            Act::Next => { self.dir = 1.0; self.tell(serde_json::json!({ "cmd": "next" })); }
            Act::Prev => { self.dir = -1.0; self.tell(serde_json::json!({ "cmd": "previous" })); }
            Act::Lights(on) => { self.switch_hold = now + SWITCH_HOLD; self.tell(serde_json::json!({ "cmd": "lights", "on": on })); }
            Act::Screens(on) => { self.switch_hold = now + SWITCH_HOLD; self.tell(serde_json::json!({ "cmd": "screens", "on": on })); }
        }
    }
    /// Brings the scene in line with the server, except where a tap is still on its way.
    fn reconcile(&mut self, now: f64) {
        if now >= self.switch_hold && !self.scene.holding() {
            if self.feed.lights != self.scene.lights { self.scene.set_lights(now, self.feed.lights); }
            if self.feed.lights && self.feed.screens != self.scene.screens { self.scene.set_screens(now, self.feed.screens); }
        }
        if now >= self.play_hold && self.feed.playing != self.scene.playing { self.scene.set_playing(now, self.feed.playing); }
    }
    /// Somebody is at the big monitors or has signed in: that ends a blackout of them.
    fn woke(&mut self) { self.tell(serde_json::json!({ "cmd": "woke" })); }
    /// Forgets the song: words, cover (also the one sliding out) and its colours.
    fn wipe(&mut self) {
        self.feed.title = generic(&self.feed).into();
        self.feed.artist.clear();
        let title = if self.feed.title.is_empty() { "Nothing playing".into() } else { self.feed.title.clone() };
        self.scene.wipe(Track { title, artist: String::new(), colors: REST });
        self.cover = Cover::from_colors(&REST);
        let ok = self.gfx.as_mut().map(|g| { g.forget(); g.set_cover(&self.cover) });
        if let Some(Err(_)) = ok { self.gfx = None; } // made again without the old cover
        self.must_draw = true;
    }
    fn on_feed(&mut self, now: f64, f: Feed) {
        match allowed(f, self.locked) {
            Feed::Art { cover, .. } => {
                let colors = cover.as_ref().map_or(REST, |c| c.colors());
                self.cover = cover.unwrap_or_else(|| Cover::from_colors(&REST));
                if let Some(g) = &mut self.gfx { if g.set_cover(&self.cover).is_err() { self.lost(now); } }
                let t = Track { colors, ..self.scene.track.clone() };
                self.scene.set_track(now, t, self.dir);
            }
            Feed::State(s) => {
                let title = if s.title.is_empty() { "Nothing playing".to_string() } else { s.title.clone() };
                let t = Track { title, artist: s.artist.clone(), colors: self.scene.track.colors };
                if t.title != self.scene.track.title { self.scene.set_track(now, t, self.dir); self.dir = 1.0; } else { self.scene.set_track(now, t, 0.0); }
                // Blackout went on or off, here or anywhere else.
                if self.locked && s.blackout != self.feed.blackout { if s.blackout { self.night.cover(night::FADE); } else { self.night.wake(now); } }
                self.scene.set_look(s.glow, s.tint);
                self.feed = s;
                if !self.feed.show && !self.feed.resident && self.win.is_none() { self.quit = true; } // called off before it opened
                self.listen(); // also follows a change of speakers
            }
            Feed::Sound(a) => {
                if self.win.is_none() { return; }
                if let Some(v) = a.volume() { if !self.scene.holding() { self.scene.set_volume(v); } }
                self.audio = Some(a);
            }
            Feed::Listening(l) => if self.hears() { self.listener = l; },
            Feed::Room(z) => self.scene.set_room(z),
            Feed::Connected => { self.covered = false; self.night.repeat(); self.tell(serde_json::json!({ "cmd": "locked", "on": self.locked })); }
            Feed::Lost => {
                self.scene.set_room(None);
                self.scene.set_look(false, None);
                self.feed = State { resident: self.feed.resident, lights: true, screens: true, ..Default::default() };
                self.scene.set_track(now, Track { title: "Nothing playing".into(), ..self.scene.track.clone() }, 1.0);
                if !self.feed.resident { self.quit = self.win.is_none(); }
            }
        }
    }
    /// Opens the speakers on another thread: some drivers take their time.
    fn listen(&mut self) {
        if self.win.is_none() || self.demo && !self.busy { return; }
        let c = self.controller.0 as isize;
        std::thread::spawn(move || { let c = HWND(c as *mut _); if let Ok(a) = Audio::open(c, WM_VOLUME, WM_SPEAKERS) { wake(c, Feed::Sound(a)); } });
    }

    /// Whether the sound is listened to: only while the panel shows music playing.
    fn hears(&self) -> bool { self.win.is_some() && self.screen_on && !self.demo && self.scene.playing }
    /// How loud each part of the sound is now.
    fn sound(&mut self, now: f64, dt: f32) -> Bands {
        if self.demo { return crate::images::beat(now); }
        match self.listener.as_mut().map(|l| l.bands(now, dt)) {
            Some(Ok(b)) => return b,
            Some(Err(_)) => { self.listener = None; self.listen_at = now + 500.0; }
            None if now >= self.listen_at => {
                self.listen_at = now + 5000.0; // tried again while another program has the speakers to itself
                let c = self.controller.0 as isize;
                std::thread::spawn(move || wake(HWND(c as *mut _), Feed::Listening(Listener::open().ok())));
            }
            None => {}
        }
        from_peak(self.audio.as_ref().and_then(|a| a.peak()).unwrap_or(0.0).powf(0.7))
    }

    // ── Window and graphics ──
    /// Everything slow happens first, unseen. The entrance starts once it is ready.
    fn open(&mut self, now: f64) {
        let Some(r) = self.place() else { self.retry = now + LOOK_AGAIN; return };
        unsafe {
            let inst: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
            let Ok(h) = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_NOREDIRECTIONBITMAP, w!("XenonIdle"), w!("Xenon idle mode"), WS_POPUP,
                r.left, r.top, 1920, 480, None, None, Some(inst), None) else { return };
            self.win = Some(h);
            self.frame = 1000.0 / refresh_rate(&r) as f64 - 1.0;
            self.scene.calm = calm();
            self.scene.start_lit(now); // the dark is always reached by draining
            self.minute = 0.0;
            self.tick_clock(now);
            self.listen();
            self.fade = Tr::new(0.0);
            self.restore(now);
            // One complete picture at opacity 0 loads the font, the shaders and the glyphs.
            let ready = self.gfx.as_mut().is_some_and(|g| g.draw(&self.scene, now, true, false).is_ok());
            if !ready { if self.gfx.is_some() { self.lost(now); } self.close(); return; }
            let now = self.now();
            self.opened = now;
            self.switch_hold = now + FADE_MS as f64;
            self.scene.redraw();
            self.fade.go(now, 1.0, if self.scene.calm { 1.0 } else { FADE_MS }, 0.0, Ease::Out3);
            if self.feed.closable || self.locked { self.scene.arrive(now); }
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            let _ = SetWindowPos(h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }
    fn place(&self) -> Option<RECT> {
        if self.demo && !std::env::args().any(|a| a == "--on-screen") { return Some(RECT { left: -4000, top: -4000, right: -2080, bottom: -3520 }); }
        strip_rect()
    }
    /// Makes the graphics device (again).
    fn restore(&mut self, now: f64) {
        let Some(h) = self.win else { return };
        let made = Gfx::new().and_then(|mut g| { g.attach(h)?; g.set_cover(&self.cover)?; g.set_opacity(self.fade.at(now))?; Ok(g) });
        match made {
            Ok(g) => { self.gfx = Some(g); self.scene.redraw(); self.last = now - 1000.0; }
            Err(e) => { eprintln!("idle mode graphics: {e:?}"); self.lost(now) }
        }
    }
    fn lost(&mut self, now: f64) { self.gfx = None; self.fails += 1; self.retry = now + 500.0 * self.fails as f64; }
    fn close(&mut self) {
        if let (Some(f), true) = (std::env::var_os("XENON_IDLE_STATS"), self.win.is_some()) {
            let _ = std::fs::write(f, format!("shown {:.1} s, touches {}, actions {}, frames {}, with foreground {}, late {}, longest gap {:.0} ms, display interval {:.1} ms\n{}",
                (self.now() - self.opened) / 1000.0, self.touches, self.acts, self.drawn, self.fronts, self.late, self.worst, self.frame + 1.0, self.slow.join("\n")));
        }
        self.gfx = None;
        self.audio = None;
        self.listener = None;
        self.finger = None;
        if let Some(h) = self.win.take() { unsafe { let _ = DestroyWindow(h); } }
        self.leaving = false;
        if std::mem::take(&mut self.covered) { self.tell(serde_json::json!({ "cmd": "covered", "on": false })); }
        if !self.feed.resident { self.quit = true; }
    }
    fn hold_power(&mut self) {
        let on = keeps_on(self.locked, self.win.is_some(), self.off);
        if on == self.holding_power || self.power.is_invalid() { return; }
        self.holding_power = on;
        unsafe { let _ = if on { PowerSetRequest(self.power, PowerRequestDisplayRequired) } else { PowerClearRequest(self.power, PowerRequestDisplayRequired) }; }
    }

    fn event(&mut self, now: f64, e: Ev) {
        if self.demo && matches!(e, Ev::Locked(_) | Ev::Desktop | Ev::Screen(_)) { return; } // measured in any state of the PC
        if matches!(e, Ev::Down(..) | Ev::Move(..) | Ev::Up(..)) { self.night.touch(now); }
        match e {
            Ev::Pointer(x, y) => if self.night.pointer(now, (x, y)) { self.woke(); },
            Ev::Pressed => if self.night.pressed(now) { self.woke(); },
            Ev::Down(id, x, y) => if self.finger.is_none() && !self.leaving {
                self.finger = Some((id, x));
                self.touches += 1;
                if let Some(a) = self.scene.down(now, x, y) { self.act(now, a); }
            },
            Ev::Move(id, x, y) => if self.finger.is_some_and(|f| f.0 == id) { if let Some(a) = self.scene.drag(x, y) { self.act(now, a); } },
            Ev::Up(id, x, y, cancelled) => if let Some((_, x0)) = self.finger.filter(|f| f.0 == id) {
                self.finger = None;
                // A tap on the clock goes back to the dashboard.
                if !cancelled && x0 < 900.0 && x < 900.0 && self.scene.lights && self.feed.closable && !self.locked { self.feed.show = false; self.tell(serde_json::json!({ "cmd": "close" })); }
                if let Some(a) = self.scene.up(now, x, y, cancelled) { self.act(now, a); }
            },
            Ev::Speakers => { self.listener = None; self.listen_at = now; self.listen(); }
            Ev::Volume => if let Some(v) = self.audio.as_ref().and_then(|a| a.volume()) { if !self.scene.holding() { self.scene.set_volume(v); } },
            Ev::Locked(on) => {
                self.locked = on;
                self.locked_at = now;
                self.off = false;
                if on {
                    self.secure = on_secure_desktop();
                    self.settled = !self.secure;
                    self.wipe();
                    self.night.wake(now);
                    if self.feed.blackout { self.night.cover(1.0); } // it was on before: no lock screen first
                } else { self.night.wake(now); self.woke(); }
                self.tell(serde_json::json!({ "cmd": "locked", "on": on }));
            }
            Ev::Desktop => {
                self.secure = on_secure_desktop();
                if pin_page(self.locked, self.secure, &mut self.settled) { self.night.wake(now); self.woke(); }
            }
            Ev::Display => { self.night.displays(); match displays_changed(self.place(), self.win.is_some()) {
                Moved::Place(r) => if let Some(h) = self.win { unsafe { let _ = SetWindowPos(h, Some(HWND_TOPMOST), r.left, r.top, 1920, 480, SWP_NOACTIVATE); } self.scene.redraw(); },
                Moved::Close => self.close(),
                Moved::Look => self.retry = now,
                Moved::Nothing => {}
            } }
            Ev::Screen(on) => { self.screen_on = on; if on { self.minute = 0.0; self.scene.redraw(); } }
            Ev::Resume => { self.minute = 0.0; self.scene.redraw(); self.listen(); }
            Ev::Settings => { self.scene.calm = calm(); self.minute = 0.0; }
            Ev::Quit => self.quit = true,
        }
    }

    /// Runs everything that is due. Returns how long nothing needs doing, in ms.
    fn turn(&mut self) -> f64 {
        let now = self.now();
        // Windows first: a lock must be known before anything from the server is taken in.
        while let Some(e) = EVENTS.with(|q| q.borrow_mut().pop_front()) { self.event(now, e); }
        let t1 = self.now();
        loop { let Some(f) = INBOX.lock().unwrap().pop_front() else { break }; self.on_feed(now, f); }
        let t2 = self.now();
        self.steps[0] += t1 - now;
        self.steps[1] += t2 - t1;
        let mut wait = 3_600_000.0f64;
        if self.locked && self.feed.off_after > 0.0 && !self.off {
            let left = self.locked_at + self.feed.off_after * 60_000.0 - now;
            if left <= 0.0 { self.off = true; } else { wait = wait.min(left); }
        }
        let want = wanted(&self.feed, self.locked, self.secure, self.ui_access, self.off);
        if want && self.win.is_none() && now >= self.retry {
            self.open(now);
            if self.win.is_some() { self.leaving = false; return 0.0; } // the time has moved on
        }
        if self.win.is_some() && want == self.leaving {
            self.leaving = !want;
            self.fade.go(now, if want { 1.0 } else { 0.0 }, if self.scene.calm { 1.0 } else { FADE_MS }, 0.0, Ease::Out3);
        }
        self.hold_power();
        // Only the signed build can cover the lock screen, and only beside a panel that is there.
        let allowed = self.ui_access && self.locked && !self.secure && !self.off && !self.leaving && self.win.is_some() && self.gfx.is_some();
        let (rest, tell) = self.night.turn(now, allowed, self.feed.dark_after * 1000.0);
        wait = wait.min(rest);
        if let Some(on) = tell { self.tell(serde_json::json!({ "cmd": "dark", "on": on })); }
        if self.win.is_none() { return if want { (self.retry - now).clamp(50.0, wait) } else { wait }; }
        self.reconcile(now);
        if !self.hears() && self.listener.take().is_some() { self.listen_at = 0.0; }
        for t in [self.switch_hold, self.play_hold] { if t > now { wait = wait.min(t - now); } }
        if self.leaving && !self.fade.moving(now) { self.close(); return 0.0; }
        // Nobody can see it. But a wiped picture is replaced now, not when the display wakes.
        if !self.screen_on && !self.must_draw { return wait; }
        if self.gfx.is_none() {
            if self.fails > 6 { self.close(); return 0.0; }
            if now < self.retry { return wait.min(self.retry - now); }
            self.restore(now);
            return 0.0;
        }
        self.tick_clock(now);
        wait = wait.min(self.minute - now);

        let fading = self.fade.moving(now) || (self.fade.to == 1.0 && !self.covered);
        let Some(gap) = (if self.must_draw || fading || self.scene.holding() && self.last + self.frame < now { Some(0.0) } else { self.scene.next_frame(now) }) else { self.flowing = false; return wait };
        let due = if gap <= 100.0 { self.last + gap.max(self.frame) - now } else { gap };
        if due > 1.0 { return wait.min(due); }
        let since = now - self.last;
        let dt = if since > 200.0 { 0.016 } else { since as f32 / 1000.0 };
        // Against the slower of the rates before and after a change: waiting for the old one is not late.
        if self.flowing && since > gap.max(self.rate).max(self.frame) * 1.5 + 3.0 {
            self.late += 1;
            self.worst = self.worst.max(since);
            if self.slow.len() < 40 { self.slow.push(format!("at {:.0}: {since:.0} ms (touch {:.0}, feed {:.0}, sound {:.0}, draw {:.0})", now - self.opened, self.steps[0], self.steps[1], self.steps[2], self.steps[3])); }
        }
        self.flowing = gap <= 100.0;
        self.rate = gap;
        self.steps = [0.0; 4];
        self.last = now;
        let heard = if self.scene.playing { self.sound(now, dt) } else { [0.0; BANDS] };
        let t3 = self.now();
        self.steps[2] = t3 - now;
        self.scene.step(now, dt, &heard);
        let front = self.scene.take_dirty(now);
        let g = self.gfx.as_mut().unwrap();
        let drew = g.draw(&self.scene, now, front, gap == 0.0).and_then(|_| if fading { g.set_opacity(self.fade.at(now)) } else { Ok(()) });
        self.steps[3] = self.now() - t3;
        if drew.is_err() { self.lost(now); return 0.0; }
        self.fails = 0;
        self.must_draw = false;
        self.drawn += 1;
        self.fronts += front as u32;
        if self.fade.to == 1.0 && !self.fade.moving(now) && !self.covered { self.covered = true; self.tell(serde_json::json!({ "cmd": "covered", "on": true })); }
        0.0
    }
}
/// The colours when there is no cover.
const REST: [[f32; 3]; 3] = [[0.10, 0.50, 0.30], [0.10, 0.30, 0.48], [0.38, 0.56, 0.40]];

/// Of the display at `r`. DirectComposition runs at the fastest display's rate, and
/// frames beyond this one's would never be seen.
fn refresh_rate(r: &RECT) -> u32 {
    unsafe {
        let mut i = MONITORINFOEXW::default();
        i.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
        let mut d = DEVMODEW { dmSize: size_of::<DEVMODEW>() as u16, ..Default::default() };
        let m = MonitorFromPoint(POINT { x: r.left + 960, y: r.top + 240 }, MONITOR_DEFAULTTONULL);
        if !m.is_invalid() && GetMonitorInfoW(m, &mut i as *mut _ as *mut MONITORINFO).as_bool() && EnumDisplaySettingsW(PCWSTR(i.szDevice.as_ptr()), ENUM_CURRENT_SETTINGS, &mut d).as_bool() { return d.dmDisplayFrequency.clamp(30, 240); }
        60
    }
}
fn calm() -> bool {
    let mut on = BOOL(1);
    unsafe { let _ = SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, Some(&mut on as *mut _ as *mut _), Default::default()); }
    !on.as_bool()
}
fn has_ui_access() -> bool {
    unsafe {
        let (mut t, mut v, mut n) = (HANDLE::default(), 0u32, 0u32);
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut t).is_err() { return false; }
        let ok = GetTokenInformation(t, TokenUIAccess, Some(&mut v as *mut _ as *mut _), 4, &mut n).is_ok();
        let _ = CloseHandle(t);
        ok && v != 0
    }
}
pub fn is_locked() -> bool {
    unsafe {
        let (mut p, mut n) = (PWSTR::null(), 0);
        if WTSQuerySessionInformationW(None, WTS_CURRENT_SESSION, WTSSessionInfoEx, &mut p, &mut n).is_err() { return false; }
        let i = &*(p.0 as *const WTSINFOEXW);
        let locked = i.Level == 1 && i.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32;
        WTSFreeMemory(p.0 as _);
        locked
    }
}

unsafe extern "system" fn on_desktop(_: HWINEVENTHOOK, _: u32, _: HWND, _: i32, _: i32, _: u32, _: u32) { push(Ev::Desktop); }
unsafe extern "system" fn panel(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    let at = || { let mut p = POINT { x: l.0 as i16 as i32, y: (l.0 >> 16) as i16 as i32 }; let _ = ScreenToClient(h, &mut p); (p.x as f32, p.y as f32) };
    let id = (w.0 & 0xffff) as u32;
    match m {
        WM_POINTERDOWN => { let (x, y) = at(); push(Ev::Down(id, x, y)); }
        WM_POINTERUPDATE => if w.0 >> 16 & 4 != 0 { let (x, y) = at(); push(Ev::Move(id, x, y)); }, // in contact
        WM_POINTERUP => { let (x, y) = at(); push(Ev::Up(id, x, y, false)); }
        WM_POINTERCAPTURECHANGED => push(Ev::Up(id, 0.0, 0.0, true)),
        WM_POINTERACTIVATE | WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        _ => return DefWindowProcW(h, m, w, l),
    }
    LRESULT(0)
}
unsafe extern "system" fn black(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_POINTERUPDATE | WM_NCPOINTERUPDATE | WM_MOUSEMOVE => { let mut p = POINT::default(); if GetCursorPos(&mut p).is_ok() { push(Ev::Pointer(p.x, p.y)); } }
        WM_POINTERDOWN | WM_POINTERWHEEL | WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MOUSEWHEEL => push(Ev::Pressed),
        WM_POINTERACTIVATE | WM_MOUSEACTIVATE => return LRESULT(MA_NOACTIVATE as isize),
        WM_SETCURSOR => { SetCursor(None); return LRESULT(1); }
        _ => return DefWindowProcW(h, m, w, l),
    }
    LRESULT(0)
}
unsafe extern "system" fn control(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match m {
        WM_VOLUME => push(Ev::Volume),
        WM_SPEAKERS => push(Ev::Speakers),
        WM_DISPLAYCHANGE | WM_DPICHANGED => push(Ev::Display),
        WM_SETTINGCHANGE | WM_TIMECHANGE => push(Ev::Settings),
        WM_WTSSESSION_CHANGE => match w.0 as u32 { WTS_SESSION_LOCK => push(Ev::Locked(true)), WTS_SESSION_UNLOCK => push(Ev::Locked(false)), _ => {} },
        WM_POWERBROADCAST => {
            if w.0 as u32 == PBT_APMRESUMEAUTOMATIC { push(Ev::Resume); }
            if w.0 as u32 == PBT_POWERSETTINGCHANGE { push(Ev::Screen((*(l.0 as *const POWERBROADCAST_SETTING)).Data[0] != 0)); }
            return LRESULT(1);
        }
        WM_ENDSESSION | WM_CLOSE => push(Ev::Quit),
        _ => return DefWindowProcW(h, m, w, l),
    }
    LRESULT(0)
}

pub fn run(args: &[String]) -> Result<()> {
    let demo = args.iter().position(|a| a == "--idle-demo").map(|i| args.get(i + 1).cloned().unwrap_or_default());
    unsafe {
        let name: Vec<u16> = format!("Local\\XenonIdle{}\0", demo.as_deref().unwrap_or("")).encode_utf16().collect();
        let once = CreateMutexW(None, false, PCWSTR(name.as_ptr()))?;
        if WaitForSingleObject(once, 1500) == WAIT_TIMEOUT { return Ok(()); }
        CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = EnableMouseInPointer(true);
        let inst: HINSTANCE = GetModuleHandleW(None)?.into();
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(panel), hInstance: inst, lpszClassName: w!("XenonIdle"), hCursor: LoadCursorW(None, IDC_ARROW)?, ..Default::default() });
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(black), hInstance: inst, lpszClassName: night::CLASS, hbrBackground: HBRUSH(GetStockObject(BLACK_BRUSH).0), ..Default::default() });
        RegisterClassW(&WNDCLASSW { lpfnWndProc: Some(control), hInstance: inst, lpszClassName: w!("XenonIdleController"), ..Default::default() });
        let c = CreateWindowExW(WS_EX_TOOLWINDOW, w!("XenonIdleController"), w!(""), WS_POPUP, 0, 0, 0, 0, None, None, Some(inst), None)?;
        let _ = WTSRegisterSessionNotification(c, NOTIFY_FOR_THIS_SESSION);
        let _ = RegisterPowerSettingNotification(HANDLE(c.0), &DISPLAY_STATE, DEVICE_NOTIFY_WINDOW_HANDLE);
        SetWinEventHook(EVENT_SYSTEM_DESKTOPSWITCH, EVENT_SYSTEM_DESKTOPSWITCH, None, Some(on_desktop), 0, 0, WINEVENT_OUTOFCONTEXT);
        let mut why: Vec<u16> = "Xenon idle mode is showing on the lock screen\0".encode_utf16().collect();
        let power = PowerCreateRequest(&REASON_CONTEXT { Version: 0, Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING, Reason: REASON_CONTEXT_0 { SimpleReasonString: PWSTR(why.as_mut_ptr()) } }).unwrap_or(INVALID_HANDLE_VALUE);
        let timer = CreateWaitableTimerExW(None, None, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS.0)?;

        let mut app = App { start: Instant::now(), night: Night::new(), scene: Scene::new(calm()), gfx: None, win: None, controller: c, fade: Tr::new(0.0), leaving: false, covered: false,
            feed: State::default(), locked: is_locked(), secure: on_secure_desktop(), settled: false, ui_access: has_ui_access(), screen_on: true, power, holding_power: false, locked_at: 0.0, off: false,
            cover: Cover::from_colors(&REST), audio: None, listener: None, listen_at: 0.0, out: None, finger: None, dir: 1.0, switch_hold: 0.0, play_hold: 0.0,
            last: 0.0, minute: 0.0, fails: 0, retry: 0.0, demo: demo.is_some(), drawn: 0, fronts: 0, quit: false, frame: 16.0, must_draw: false,
            touches: 0, acts: 0, late: 0, worst: 0.0, opened: 0.0, flowing: false, rate: 0.0, busy: demo.as_deref() == Some("busy"), steps: [0.0; 4], slow: vec![] };
        app.scene.track.colors = REST;
        app.settled = app.locked && !app.secure;
        if app.demo { app.locked = false; app.secure = false; }
        let mut stop = f64::MAX;
        if let Some(kind) = &demo {
            let s = State { show: true, closable: true, lights: kind != "dark", screens: true, playing: kind != "still" && kind != "rolling" && kind != "room", title: "Sample song".into(), artist: "Sample artist".into(), ..Default::default() };
            INBOX.lock().unwrap().push_back(Feed::State(s));
            if kind == "room" { INBOX.lock().unwrap().push_back(Feed::Room(zones("ff425eff4a52c53594c5388ef67c34f27d37de8c45cd8f50"))); }
            stop = args.last().and_then(|a| a.parse::<f64>().ok()).unwrap_or(20.0) * 1000.0;
        } else { app.out = Some(threads(c)); }

        // "busy": a new song with a cover every 1.5 s, from the file in XENON_IDLE_COVER.
        let art = std::env::var_os("XENON_IDLE_COVER").and_then(|f| std::fs::read(f).ok()).unwrap_or_default();
        let (mut next, mut song) = (1500.0, 0);

        let mut m = MSG::default();
        let mut mark = None;
        while !app.quit {
            while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() { DispatchMessageW(&m); }
            let mut wait = app.turn();
            if app.quit { break; }
            let now = app.now();
            // The demo counts frames after the entrance, so only the steady state is measured.
            if demo.is_some() && now > 6000.0 && mark.is_none() { mark = Some((app.drawn, app.fronts)); }
            if now >= stop { break; }
            wait = wait.min(stop - now);
            if app.busy {
                if now >= next {
                    next += 1500.0;
                    song += 1;
                    wake(c, Feed::Art { cover: Cover::decode(&art).ok(), open: true });
                    wake(c, Feed::State(State { title: format!("Sample song {song}"), ..app.feed.clone() }));
                }
                wait = wait.min(next - now);
            }
            if wait <= 0.0 { continue; }
            SetWaitableTimer(timer, &-((wait * 10_000.0) as i64), 0, None, None, false)?;
            MsgWaitForMultipleObjectsEx(Some(&[timer]), INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        }
        if let (Some(kind), Some((d, f))) = (demo, mark) {
            let _ = std::fs::write(std::env::temp_dir().join(format!("xenon-idle-{kind}.txt")), format!("{} frames, {} with the foreground, in {:.0} s", app.drawn - d, app.fronts - f, (app.now() - 6000.0) / 1000.0));
        }
        app.close();
        app.out = None;
        std::thread::sleep(Duration::from_millis(200)); // lets the last message leave
    }
    Ok(())
}
fn wake(c: HWND, f: Feed) { INBOX.lock().unwrap().push_back(f); unsafe { let _ = PostMessageW(Some(c), WM_FEED, WPARAM(0), LPARAM(0)); } }
fn threads(c: HWND) -> Sender<String> {
    let (tx, rx) = channel::<String>();
    let c = c.0 as isize;
    std::thread::spawn(move || for body in rx { let _ = send("/idle/command", &body); });
    std::thread::spawn(move || {
        let wake = |f: Feed| wake(HWND(c as *mut _), f);
        let (mut alive, mut told) = (Instant::now(), false);
        loop {
            let mut first = true;
            let _ = follow("/idle/stream", &mut alive, |line| if let Some(f) = parse(line) {
                told = false;
                if std::mem::take(&mut first) { wake(Feed::Connected); }
                wake(f);
            });
            if alive.elapsed() > SERVER_LOST && !told { told = true; wake(Feed::Lost); }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
    tx
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_the_feed() {
        assert_eq!(base64("QUJD"), Some(b"ABC".to_vec()));
        assert_eq!(base64("QQ=="), Some(b"A".to_vec()));
        assert_eq!(base64("!"), None);
        let Some(Feed::State(s)) = parse(r#" {"show":true,"lights":false,"playing":true,"title":"A","offAfter":5}"#) else { panic!() };
        assert!(s.show && !s.lights && s.screens && s.playing && !s.closable && s.title == "A" && s.off_after == 5.0);
        let Some(Feed::Room(Some(z))) = parse(&format!(r#"{{"room":"{}"}}"#, "ff0080".repeat(8))) else { panic!() };
        assert!(z[7][0] == 1.0 && z[0][1] == 0.0);
        for bad in ["null", "\"\"", "\"zz\"", "\"ff0080\"", "5"] { assert!(matches!(parse(&format!(r#"{{"room":{bad}}}"#)), Some(Feed::Room(None)))); }
        let Some(Feed::State(s)) = parse(r##"{"show":true,"glow":true,"tint":"#00ff00"}"##) else { panic!() };
        assert!(s.glow && s.tint == Some([0.0, 1.0, 0.0]));
        assert!(parse("{}").is_none() && parse("nonsense").is_none());
    }
    #[test]
    fn a_locked_panel_takes_only_filtered_words() {
        let s = State { open: true, playing: true, title: "Private".into(), artist: "Someone".into(), ..Default::default() };
        let Feed::State(out) = allowed(Feed::State(s.clone()), true) else { panic!() };
        assert_eq!((out.title.as_str(), out.artist.as_str()), ("Playing", ""));
        let Feed::State(out) = allowed(Feed::State(s.clone()), false) else { panic!() };
        assert_eq!(out.title, "Private");
        let Feed::State(out) = allowed(Feed::State(State { open: false, ..s }), true) else { panic!() };
        assert_eq!(out.title, "Private"); // the server let this one through: a song
        let Feed::Art { cover, .. } = allowed(Feed::Art { cover: Some(Cover::from_colors(&REST)), open: true }, true) else { panic!() };
        assert!(cover.is_none());
        // Not marked at all counts as unfiltered.
        let Some(Feed::State(out)) = parse(r#"{"show":true,"title":"x"}"#) else { panic!() };
        assert!(out.open);
    }
    #[test]
    fn its_display_goes_and_comes_back_while_locked() {
        let strip = RECT { left: 398, top: 1440, right: 2318, bottom: 1920 };
        let moved = RECT { left: 0, top: 1440, right: 1920, bottom: 1920 };
        let mut open = true;
        assert!(keeps_on(true, open, false));
        // Another display goes and Windows rearranges the rest: it follows.
        assert_eq!(displays_changed(Some(moved), open), Moved::Place(moved));
        // Its own display goes: it closes and stops keeping the others on.
        assert_eq!(displays_changed(None, open), Moved::Close);
        open = false;
        assert!(!keeps_on(true, open, false));
        assert_eq!(displays_changed(None, open), Moved::Nothing);
        // It is back: looked for at once, not at the next slow look.
        assert_eq!(displays_changed(Some(strip), open), Moved::Look);
        open = true;
        assert!(keeps_on(true, open, false));
        assert!(!keeps_on(false, open, false) && !keeps_on(true, open, true));
    }
    #[test]
    fn when_it_shows() {
        let (show, res) = (State { show: true, ..Default::default() }, State { resident: true, ..Default::default() });
        assert!(wanted(&show, false, false, false, false) && !wanted(&res, false, false, true, false));
        assert!(!wanted(&show, true, false, false, false) && !wanted(&show, false, true, false, false)); // no uiAccess: nothing on the lock screen
        assert!(wanted(&res, true, false, true, false) && wanted(&res, true, true, true, false)); // stays up behind the PIN page
        assert!(!wanted(&res, true, false, true, true)); // after the off-after time
    }
    #[test]
    fn date_reads_naturally() {
        assert_eq!(date_line(0, 3, 1, 1), "Sunday 3 January, morning");
        assert_eq!(date_line(5, 31, 12, 12), "Friday 31 December, afternoon");
        assert_eq!(date_line(1, 1, 6, 17), "Monday 1 June, evening");
    }
}
