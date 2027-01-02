//! Black windows over the other monitors while the PC is locked and the panel shows.
//! Windows can only keep all displays on or none, so this is what makes them dark.
//! They appear when Blackout is on, or once nobody has used the big monitors for a while,
//! and go at the first mouse movement there or when the PIN page comes. Touching the panel
//! does not count. The ordinary helper's own black windows are below the lock screen.
//! The brightness is the other helper's job: the server tells it, see server/ambient.js.
use crate::others;
use crate::scene::{Ease, Tr};
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
use windows::Win32::UI::WindowsAndMessaging::*;

pub const CLASS: PCWSTR = w!("XenonLockBlack");
pub const FADE: f32 = 600.0;
/// Pixels. A new window under a resting pointer gets a move message without any movement.
const MOVED: i32 = 10;
/// A pointer that creeps less than that and then rests starts from where it is now.
const RESTED: f64 = 1500.0;
/// Input this close to a touch on the panel was that touch.
const SAME: f64 = 300.0;

pub struct Night { windows: Vec<HWND>, fade: Tr, pointer: (i32, i32), pointed: f64, asked: Option<f32>, since: f64, touched: f64, told: bool }
impl Night {
    pub fn new() -> Self { Night { windows: vec![], fade: Tr::new(0.0), pointer: (0, 0), pointed: 0.0, asked: None, since: 0.0, touched: -1e9, told: false } }
    /// The panel was touched.
    pub fn touch(&mut self, now: f64) { self.touched = now; }
    /// Cover them now, without waiting. `fade` in ms.
    pub fn cover(&mut self, fade: f32) { self.asked = Some(fade); }
    /// Starts the waiting time again and clears the windows at once. True if there were any.
    pub fn wake(&mut self, now: f64) -> bool {
        let was = !self.windows.is_empty() || self.asked.is_some();
        self.since = now;
        self.asked = None;
        self.destroy();
        self.fade.set(0.0);
        was
    }
    /// The pointer is at this place on a black window.
    pub fn pointer(&mut self, now: f64, at: (i32, i32)) -> bool {
        if self.windows.is_empty() { return false; } // a late message of a window that is gone
        if moved(self.pointer, at) { return self.wake(now); }
        if now - self.pointed > RESTED { self.pointer = at; }
        self.pointed = now;
        false
    }
    pub fn pressed(&mut self, now: f64) -> bool { !self.windows.is_empty() && self.wake(now) }
    /// Monitors came or went: cover what is there now, without a new fade.
    pub fn displays(&mut self) { if !self.windows.is_empty() { self.destroy(); self.create(); } }
    fn destroy(&mut self) { for h in self.windows.drain(..) { unsafe { let _ = DestroyWindow(h); } } }
    fn create(&mut self) {
        let (all, strip) = others();
        if !strip { return; } // the panel is what leads back
        unsafe {
            let mut p = POINT::default();
            let _ = GetCursorPos(&mut p);
            self.pointer = (p.x, p.y);
            let inst = GetModuleHandleW(None).unwrap_or_default();
            for (_, r, _) in all {
                if let Ok(h) = CreateWindowExW(WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED, CLASS, w!("Xenon locked blackout"), WS_POPUP, r.left, r.top, r.right - r.left, r.bottom - r.top, None, None, Some(inst.into()), None) { self.windows.push(h); }
            }
        }
        self.paint(self.fade.to);
        for h in &self.windows { unsafe { let _ = SetWindowPos(*h, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW); } }
    }
    fn paint(&self, v: f32) { for h in &self.windows { unsafe { let _ = SetLayeredWindowAttributes(*h, COLORREF(0), (v.clamp(0.0, 1.0) * 255.0) as u8, LWA_ALPHA); } } }

    /// Runs what is due. `after` in ms, 0 for never. Returns how long nothing needs doing,
    /// and whether to tell the server that it is dark now (true) or no longer (false).
    pub fn turn(&mut self, now: f64, allowed: bool, after: f64) -> (f64, Option<bool>) {
        let mut wait = f64::MAX;
        if !allowed {
            // A request made as the PC locks waits for the lock screen to be there.
            let asked = self.asked.take();
            self.wake(now);
            self.asked = asked;
        } else if self.windows.is_empty() && self.asked.is_none() && after <= 0.0 {
            self.since = now;
        } else if self.windows.is_empty() {
            self.since = quiet_since(self.since, last_input(now), self.touched);
            let asked = self.asked.take();
            let left = if asked.is_some() { 0.0 } else { self.since + after - now };
            if left > 0.0 { wait = left.max(20.0); } else {
                self.create();
                if self.windows.is_empty() { self.since = now; } else { self.fade.go(now, 1.0, asked.unwrap_or(FADE), 0.0, Ease::Out3); }
                wait = 15.0;
            }
        } else if self.fade.moving(now) { self.paint(self.fade.at(now)); wait = 15.0; }
        else if !self.told { self.paint(1.0); }
        let dark = !self.windows.is_empty() && !self.fade.moving(now);
        let tell = (dark != self.told).then_some(dark);
        self.told = dark;
        (wait, tell)
    }
    /// The server starts from "not dark" on every new connection.
    pub fn repeat(&mut self) { self.told = false; }
}
impl Drop for Night { fn drop(&mut self) { self.destroy(); } }

fn moved(from: (i32, i32), to: (i32, i32)) -> bool { (from.0 - to.0).abs() >= MOVED || (from.1 - to.1).abs() >= MOVED }
/// Windows knows only the last input of any kind, so one that was a touch on the panel is left out.
fn quiet_since(since: f64, input: f64, touched: f64) -> f64 { if (input - touched).abs() <= SAME { since } else { since.max(input) } }
fn last_input(now: f64) -> f64 {
    unsafe {
        let mut i = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
        if !GetLastInputInfo(&mut i).as_bool() { return now; }
        now - GetTickCount().wrapping_sub(i.dwTime) as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_touch_on_the_panel_does_not_count() {
        assert_eq!(quiet_since(1000.0, 5000.0, 4950.0), 1000.0); // that was the touch
        assert_eq!(quiet_since(1000.0, 5000.0, 2000.0), 5000.0); // mouse or keyboard
        assert_eq!(quiet_since(1000.0, 400.0, -1e9), 1000.0); // from before the lock
    }
    #[test]
    fn a_resting_pointer_does_not_wake() {
        assert!(!moved((100, 100), (100, 100)) && !moved((100, 100), (103, 98)));
        assert!(moved((100, 100), (110, 100)) && moved((100, 100), (100, 90)));
    }
    #[test]
    fn a_request_waits_for_the_lock_screen_and_a_wake_drops_it() {
        let mut n = Night::new();
        n.cover(1.0);
        n.turn(1000.0, false, 60_000.0); // still passing through the secure desktop
        assert_eq!(n.asked, Some(1.0));
        assert!(n.wake(1100.0));
        assert_eq!(n.asked, None);
        assert!(!n.wake(1200.0));
        assert!(!n.pointer(1300.0, (900, 900)) && !n.pressed(1300.0)); // nothing there to clear
    }
    #[test]
    fn nothing_without_permission_and_told_once() {
        let mut n = Night::new();
        assert_eq!(n.turn(1000.0, false, 60_000.0), (f64::MAX, None));
        assert_eq!(n.turn(2000.0, true, 0.0), (f64::MAX, None)); // switched off
        assert!(n.windows.is_empty() && n.since == 2000.0);
        // Dark, then the lock ends: cleared and reported once.
        n.told = true;
        assert_eq!(n.turn(3000.0, false, 60_000.0), (f64::MAX, Some(false)));
        assert_eq!(n.turn(3001.0, false, 60_000.0), (f64::MAX, None));
    }
}
