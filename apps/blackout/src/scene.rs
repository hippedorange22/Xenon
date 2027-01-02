//! What idle mode shows and how it moves, without any drawing or Windows calls.
//! Time comes in as milliseconds, so all of it can be tested.

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Ease { Out3, InOut3, Bez(f32, f32, f32, f32) }
pub const EASE_IN: Ease = Ease::Bez(0.42, 0.0, 1.0, 1.0);
pub const EASE: Ease = Ease::Bez(0.25, 0.1, 0.25, 1.0);
impl Ease {
    pub fn at(self, x: f32) -> f32 {
        let x = x.clamp(0.0, 1.0);
        if x <= 0.0 || x >= 1.0 { return x; }
        match self {
            Ease::Out3 => 1.0 - (1.0 - x).powi(3),
            Ease::InOut3 => if x < 0.5 { 4.0 * x * x * x } else { 1.0 - (2.0 - 2.0 * x).powi(3) / 2.0 },
            Ease::Bez(x1, y1, x2, y2) => {
                let f = |a: f32, b: f32, t: f32| 3.0 * a * t * (1.0 - t) * (1.0 - t) + 3.0 * b * t * t * (1.0 - t) + t * t * t;
                let (mut lo, mut hi) = (0.0, 1.0);
                for _ in 0..18 { let m = (lo + hi) / 2.0; if f(x1, x2, m) < x { lo = m } else { hi = m } }
                f(y1, y2, (lo + hi) / 2.0)
            }
        }
    }
}

/// A value on its way to a target, like a CSS transition.
#[derive(Clone, Copy, Debug)]
pub struct Tr { from: f32, pub to: f32, start: f64, delay: f32, ms: f32, ease: Ease }
impl Tr {
    pub fn new(v: f32) -> Self { Tr { from: v, to: v, start: 0.0, delay: 0.0, ms: 1.0, ease: EASE } }
    pub fn at(&self, now: f64) -> f32 { self.from + (self.to - self.from) * self.ease.at(((now - self.start) as f32 - self.delay) / self.ms) }
    pub fn moving(&self, now: f64) -> bool { self.from != self.to && (now - self.start) as f32 <= self.delay + self.ms }
    pub fn go(&mut self, now: f64, to: f32, ms: f32, delay: f32, ease: Ease) {
        if self.to != to { *self = Tr { from: self.at(now), to, start: now, delay, ms: ms.max(1.0), ease }; }
    }
    pub fn set(&mut self, v: f32) { *self = Tr::new(v); }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Hit { Prev = 0, Play, Next, Volume, Screens, Lights }
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Act { Prev, Play, Next, Volume(f32), Screens(bool), Lights(bool) }

#[derive(Clone, Default, PartialEq, Debug)]
pub struct Track { pub title: String, pub artist: String, pub colors: [[f32; 3]; 3] }
pub struct Swap { pub dir: f32, pub start: f64, pub old: Track }
#[derive(Clone, Copy)]
pub struct Rect { pub x: f32, pub y: f32, pub w: f32, pub h: f32 }
impl Rect { fn has(&self, x: f32, y: f32) -> bool { x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h } }
struct Drag { hit: Hit, y0: f32, k: f32, moved: bool }

pub const ROW: [Rect; 3] = [Rect { x: 960.0, y: 201.0, w: 158.9, h: 118.0 }, Rect { x: 1134.9, y: 201.0, w: 270.2, h: 118.0 }, Rect { x: 1421.1, y: 201.0, w: 158.9, h: 118.0 }];
pub const DIM_ROW: [Rect; 3] = [Rect { x: 960.0, y: 302.0, w: 176.0, h: 118.0 }, Rect { x: 1152.0, y: 302.0, w: 176.0, h: 118.0 }, Rect { x: 1344.0, y: 302.0, w: 176.0, h: 118.0 }];
pub const VOLUME: Rect = Rect { x: 960.0, y: 350.0, w: 620.0, h: 92.0 };
pub const SCREENS: Rect = Rect { x: 1600.0, y: 38.0, w: 138.0, h: 404.0 };
pub const LIGHTS: Rect = Rect { x: 1755.0, y: 38.0, w: 138.0, h: 404.0 };
const KNOB: Ease = Ease::Bez(0.3, 1.45, 0.45, 1.0);
const ROLL_MS: f32 = 620.0;
const PEEK_MS: f64 = 5000.0;

pub struct Scene {
    pub calm: bool, // Windows' "animation effects" is off
    pub playing: bool, pub lights: bool, pub screens: bool, pub volume: f32,
    pub track: Track, pub swap: Option<Swap>,
    // read by the background shader
    pub l: f32, pub level: f32, pub music: f32, pub colors: [[f32; 3]; 3], pub ripple: [f32; 3], pub t: f32,
    sweep: Option<(f32, f32, f32, f32)>, // from, to, progress, ms
    pub press: [Tr; 6], pub nudge: [Tr; 3], pub held: Tr, pub paused: Tr, pub art: Tr,
    pub knob: [Tr; 2], pub label: [Tr; 2], pub tint: [Tr; 2], pub night: Tr, pub peek: Tr, pub lift: Tr,
    peek_until: f64, nudge_back: Option<(usize, f64)>, drag: Option<Drag>,
    pub clock: String, pub clock_old: String, rolled: f64, pub date: String, pub arrived: f64, dirty: bool,
}
impl Scene {
    pub fn new(calm: bool) -> Self {
        let z = Tr::new(0.0);
        Scene { calm, playing: false, lights: true, screens: true, volume: 0.0, track: Track::default(), swap: None,
            l: 1.0, level: 0.0, music: 0.0, colors: [[0.1, 0.5, 0.3], [0.1, 0.3, 0.5], [0.4, 0.6, 0.4]], ripple: [0.9, 0.3, 9.0], t: 0.0, sweep: None,
            press: [z; 6], nudge: [z; 3], held: z, paused: Tr::new(1.0), art: Tr::new(1.0), knob: [z; 2], label: [z; 2], tint: [z; 2], night: z, peek: z, lift: Tr::new(18.0),
            peek_until: 0.0, nudge_back: None, drag: None, clock: String::new(), clock_old: String::new(), rolled: -1e9, date: String::new(), arrived: -1e9, dirty: true }
    }
    fn ms(&self, v: f32) -> f32 { if self.calm { 1.0 } else { v } }
    pub fn dark(&self) -> bool { self.l <= 0.001 }
    pub fn sweeping(&self) -> bool { self.l > 0.001 && self.l < 0.999 }

    // ── Changes from outside ──
    pub fn set_clock(&mut self, now: f64, clock: &str, date: &str) {
        if clock != self.clock {
            self.clock_old = std::mem::replace(&mut self.clock, clock.into());
            self.rolled = if self.clock_old.len() == clock.len() && !self.calm { now } else { -1e9 };
            self.dirty = true;
        }
        if date != self.date { self.date = date.into(); self.dirty = true; }
    }
    pub fn set_playing(&mut self, now: f64, on: bool) {
        self.playing = on;
        let to = if on { 0.0 } else { 1.0 };
        self.paused.go(now, to, self.ms(380.0), 0.0, Ease::Bez(0.4, 0.0, 0.1, 1.0));
        self.art.go(now, to, self.ms(600.0), 0.0, Ease::Bez(0.3, 1.5, 0.5, 1.0));
    }
    pub fn set_track(&mut self, now: f64, track: Track, dir: f32) {
        if track == self.track { return; }
        let old = std::mem::replace(&mut self.track, track);
        let same = old.title == self.track.title && old.artist == self.track.artist;
        self.swap = (!same && !self.calm && !old.title.is_empty()).then_some(Swap { dir, start: now, old });
        self.dirty = true;
    }
    pub fn set_volume(&mut self, v: f32) {
        let v = v.clamp(0.0, 1.0);
        if (v - self.volume).abs() > 0.0005 { self.volume = v; self.dirty = true; }
    }
    /// Replaces the song at once, with nothing of the old one left to slide or fade out.
    pub fn wipe(&mut self, track: Track) {
        self.colors = track.colors;
        self.track = track;
        self.swap = None;
        self.dirty = true;
    }
    /// Makes the next frame draw everything.
    pub fn redraw(&mut self) { self.dirty = true; }
    pub fn holding(&self) -> bool { self.drag.is_some() }
    pub fn set_screens(&mut self, now: f64, on: bool) {
        self.screens = on;
        self.switch(now, 0, on && self.lights);
    }
    pub fn set_lights(&mut self, now: f64, on: bool) {
        self.lights = on;
        if on { self.screens = true; }
        self.peek_until = 0.0;
        self.switch(now, 1, on);
        self.switch(now, 0, self.screens && on);
        let to = if on { 1.0 } else { 0.0 };
        self.sweep = None;
        if self.calm { self.l = to; } else if self.l != to {
            self.sweep = Some((self.l, to, 0.0, ((if on { 1000.0 } else { 1300.0 }) * (to - self.l).abs()).max(300.0)));
        }
        self.dirty = true;
    }
    /// As it looks before anything was switched off.
    pub fn start_lit(&mut self, now: f64) {
        self.set_lights(now, true);
        self.sweep = None;
        self.l = 1.0;
        for t in self.knob.iter_mut().chain(&mut self.label).chain(&mut self.tint).chain([&mut self.night]) { t.set(0.0); }
    }
    fn switch(&mut self, now: f64, i: usize, on: bool) {
        let to = if on { 0.0 } else { 1.0 };
        let (a, b, c) = (self.ms(550.0), self.ms(300.0), self.ms(500.0));
        self.knob[i].go(now, to, a, 0.0, KNOB);
        self.label[i].go(now, to, b, if self.calm { 0.0 } else { 150.0 }, EASE);
        self.tint[i].go(now, to, c, 0.0, EASE);
    }
    /// The entrance: light spreads from the lamp and everything rises into place.
    pub fn arrive(&mut self, now: f64) {
        if self.calm || !self.lights { return; }
        self.arrived = now;
        self.l = 0.02;
        self.music = 0.0;
        self.sweep = Some((0.02, 1.0, 0.0, 1000.0));
    }
    /// Offset (in parts of the item's height) and opacity of item `i` while arriving.
    pub fn entrance(&self, now: f64, i: usize, rise: f32) -> (f32, f32) {
        let e = Ease::Bez(0.2, 1.1, 0.3, 1.0).at(((now - self.arrived) as f32 - 160.0 - i as f32 * 70.0) / 760.0);
        (rise * (1.0 - e), e.min(1.0))
    }
    /// Old and new digit at `i`: offset in parts of the height, scale, opacity.
    pub fn digit(&self, now: f64, i: usize) -> ([f32; 3], Option<[f32; 3]>) {
        let n = self.clock.len();
        if (now - self.rolled) as f32 > ROLL_MS + 70.0 * n as f32 || self.clock.as_bytes()[i] == self.clock_old.as_bytes()[i] { return ([0.0, 1.0, 1.0], None); }
        let t = (now - self.rolled) as f32 - (n - 1 - i) as f32 * 70.0;
        let (a, b) = (Ease::Bez(0.3, 1.25, 0.4, 1.0).at(t / ROLL_MS), EASE_IN.at(t / (ROLL_MS * 0.7)));
        ([0.42 * (1.0 - a), 0.94 + 0.06 * a, a.min(1.0)], Some([-0.38 * b, 1.0 - 0.06 * b, 1.0 - b]))
    }

    // ── Touch ──
    fn hit(&self, x: f32, y: f32) -> Option<Hit> {
        if LIGHTS.has(x, y) { return Some(Hit::Lights); }
        let all = [Hit::Prev, Hit::Play, Hit::Next];
        if !self.lights { return if self.peek.to > 0.0 { (0..3).find(|&i| DIM_ROW[i].has(x, y)).map(|i| all[i]) } else { None }; }
        if SCREENS.has(x, y) { return Some(Hit::Screens); }
        if VOLUME.has(x, y) { return Some(Hit::Volume); }
        (0..3).find(|&i| ROW[i].has(x, y)).map(|i| all[i])
    }
    pub fn down(&mut self, now: f64, x: f32, y: f32) -> Option<Act> {
        if self.drag.is_some() { return None; } // one finger at a time
        let hit = self.hit(x, y);
        if !self.lights && hit != Some(Hit::Lights) {
            self.peek_until = now + PEEK_MS;
            let (a, b) = (self.ms(500.0), self.ms(600.0));
            self.peek.go(now, 1.0, a, 0.0, EASE);
            self.lift.go(now, 0.0, b, 0.0, Ease::Bez(0.2, 0.9, 0.3, 1.0));
        }
        let hit = hit?;
        // Only for buttons: Windows marks every touch itself.
        if !self.calm && hit != Hit::Volume { self.ripple = [x / 1920.0, y / 480.0, 0.0]; }
        self.press[hit as usize].go(now, 1.0, 90.0, 0.0, EASE);
        let k = match hit { Hit::Lights => !self.lights, Hit::Screens => !self.screens, _ => false } as i32 as f32;
        self.drag = Some(Drag { hit, y0: y, k, moved: false });
        if hit != Hit::Volume { return None; }
        self.held.go(now, 1.0, 150.0, 0.0, EASE);
        self.slide(x)
    }
    fn slide(&mut self, x: f32) -> Option<Act> { self.set_volume((x - VOLUME.x) / VOLUME.w); Some(Act::Volume(self.volume)) }
    pub fn drag(&mut self, x: f32, y: f32) -> Option<Act> {
        let d = self.drag.as_mut()?;
        if d.hit == Hit::Volume { return self.slide(x); }
        let i = match d.hit { Hit::Screens => 0, Hit::Lights => 1, _ => return None };
        let by = (y - d.y0) / 200.0;
        if !d.moved && by.abs() < 0.06 { return None; }
        d.moved = true;
        let on = if i == 1 { self.lights } else { self.screens };
        let base = if on { 0.0 } else { 1.0 };
        d.k = (base + by).clamp(-0.06, 1.06);
        self.knob[i].set(d.k);
        if i == 1 { self.sweep = None; self.l = (1.0 - d.k).clamp(0.0011, 1.0); } // the switch is a dimmer
        self.dirty = true;
        None
    }
    pub fn up(&mut self, now: f64, x: f32, y: f32, cancelled: bool) -> Option<Act> {
        let d = self.drag.take()?;
        let slow = self.ms(500.0);
        self.press[d.hit as usize].go(now, 0.0, slow, 0.0, Ease::Bez(0.25, 1.9, 0.4, 1.0));
        match d.hit {
            Hit::Volume => { self.held.go(now, 0.0, slow, 0.0, Ease::Bez(0.25, 1.7, 0.4, 1.0)); None }
            Hit::Lights | Hit::Screens => {
                let lights = d.hit == Hit::Lights;
                let was = if lights { self.lights } else { self.screens };
                let on = if d.moved { d.k < 0.5 } else if cancelled { was } else { !was };
                if lights { self.set_lights(now, on); } else { self.set_screens(now, on); }
                (on != was).then_some(if lights { Act::Lights(on) } else { Act::Screens(on) })
            }
            _ if cancelled || self.hit(x, y) != Some(d.hit) => None,
            Hit::Play => { let p = !self.playing; self.set_playing(now, p); Some(Act::Play) }
            side => {
                let i = side as usize;
                let to = if side == Hit::Next { 12.0 } else { -12.0 };
                if !self.calm { self.nudge[i].go(now, to, 130.0, 0.0, EASE); self.nudge_back = Some((i, now + 130.0)); }
                Some(if side == Hit::Next { Act::Next } else { Act::Prev })
            }
        }
    }

    // ── Time ──
    /// Moves everything on by `dt` seconds. `peak` is how loud it is, 0 to 1.
    pub fn step(&mut self, now: f64, dt: f32, peak: f32) {
        if let Some((a, b, x, ms)) = self.sweep {
            let x = (x + dt * 1000.0 / ms).min(1.0);
            self.l = a + (b - a) * (if b > a { Ease::Out3 } else { Ease::InOut3 }).at(x);
            self.sweep = (x < 1.0).then_some((a, b, x, ms));
            self.dirty = true;
        }
        if self.ripple[2] < 1.0 { self.ripple[2] = (self.ripple[2] + dt * 1.3).min(1.0); }
        let f = 1.0 - (-dt * 3.2).exp();
        self.music += ((self.playing as i32 as f32) - self.music) * f * 0.8;
        if !self.playing && self.music < 0.004 { self.music = 0.0; }
        self.t += dt * (0.25 + 0.75 * self.music);
        self.level += (if self.playing { peak } else { 0.0 } - self.level) * f;
        for (c, goal) in self.colors.iter_mut().flatten().zip(self.track.colors.iter().flatten()) { *c += (goal - *c) * f * 0.7; }
        if let Some((i, at)) = self.nudge_back { if now >= at { self.nudge[i].go(now, 0.0, 450.0, 0.0, Ease::Bez(0.25, 1.8, 0.4, 1.0)); self.nudge_back = None; } }
        if self.peek.to > 0.0 && now >= self.peek_until {
            let (a, b) = (self.ms(500.0), self.ms(600.0));
            self.peek.go(now, 0.0, a, 0.0, EASE);
            self.lift.go(now, 18.0, b, 0.0, Ease::Bez(0.2, 0.9, 0.3, 1.0));
        }
        let n = if self.dark() { 1.0 } else { 0.0 };
        let ms = self.ms(600.0);
        self.night.go(now, n, ms, 0.0, EASE);
        if self.swap.as_ref().is_some_and(|s| now - s.start > 700.0) { self.swap = None; self.dirty = true; }
    }
    fn animating(&self, now: f64) -> bool {
        self.swap.is_some() || self.nudge_back.is_some() || now - self.rolled < 1000.0 || now - self.arrived < 1600.0
            || self.press.iter().chain(&self.nudge).chain(&self.knob).chain(&self.label).chain(&self.tint)
                .chain([&self.held, &self.paused, &self.art, &self.night, &self.peek, &self.lift]).any(|t| t.moving(now))
    }
    /// Whether the clock and controls need drawing again.
    pub fn take_dirty(&mut self, now: f64) -> bool { std::mem::take(&mut self.dirty) || self.animating(now) }
    /// Milliseconds to the next frame; None when nothing moves, so nothing is drawn.
    pub fn next_frame(&self, now: f64) -> Option<f64> {
        if self.sweep.is_some() || self.ripple[2] < 1.0 || self.dirty || self.animating(now) { return Some(0.0); }
        if self.music > 0.0 && !self.calm { return Some(if self.dark() { 1000.0 / 15.0 } else { 1000.0 / 30.0 }); }
        (self.peek.to > 0.0).then(|| (self.peek_until - now).max(1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(s: &mut Scene, now: &mut f64, ms: f64) { let end = *now + ms; while *now < end { *now += 16.0; s.step(*now, 0.016, 0.5); s.take_dirty(*now); } }
    fn tap(s: &mut Scene, now: &mut f64, x: f32, y: f32) -> Option<Act> { s.down(*now, x, y); *now += 50.0; s.up(*now, x, y, false) }

    #[test]
    fn nothing_moves_means_no_frames() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_clock(now, "9:41", "Friday");
        run(&mut s, &mut now, 2000.0);
        assert_eq!(s.next_frame(now), None);
        s.set_playing(now, true); run(&mut s, &mut now, 3000.0);
        assert_eq!(s.next_frame(now).unwrap().round(), 33.0);
        s.set_lights(now, false);
        assert_eq!(s.next_frame(now), Some(0.0));
        run(&mut s, &mut now, 3000.0);
        assert_eq!(s.next_frame(now).unwrap().round(), 67.0);
        s.set_playing(now, false); run(&mut s, &mut now, 6000.0);
        assert_eq!(s.next_frame(now), None);
    }
    #[test]
    fn lights_take_their_time_and_turn_round_halfway() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        assert_eq!(tap(&mut s, &mut now, 1800.0, 100.0), Some(Act::Lights(false)));
        run(&mut s, &mut now, 1200.0); assert!(s.sweeping());
        run(&mut s, &mut now, 150.0); assert!(s.dark());
        s.set_lights(now, true); run(&mut s, &mut now, 200.0);
        let half = s.l; assert!(half > 0.1 && half < 0.9);
        s.set_lights(now, false); s.step(now, 0.001, 0.0);
        assert!((s.l - half).abs() < 0.02);
        s.set_screens(now, false); s.set_lights(now, true);
        assert!(s.screens); // light back on also ends the blackout
    }
    #[test]
    fn the_switch_is_a_dimmer() {
        let (mut s, now) = (Scene::new(false), 0.0);
        s.down(now, 1800.0, 100.0); s.drag(1800.0, 180.0);
        assert!((s.l - 0.6).abs() < 0.01);
        assert_eq!(s.up(now, 1800.0, 180.0, false), None); // let go before halfway: back on
        s.down(now, 1800.0, 100.0); s.drag(1800.0, 260.0);
        assert_eq!(s.up(now, 1800.0, 260.0, false), Some(Act::Lights(false)));
    }
    #[test]
    fn controls_in_the_dark_need_a_first_tap_and_leave_again() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_lights(now, false); run(&mut s, &mut now, 2000.0);
        assert_eq!(tap(&mut s, &mut now, 1240.0, 360.0), None);
        assert_eq!(tap(&mut s, &mut now, 1240.0, 360.0), Some(Act::Play));
        run(&mut s, &mut now, 4800.0); assert_eq!(s.peek.to, 1.0);
        run(&mut s, &mut now, 300.0); assert_eq!(s.peek.to, 0.0);
        assert_eq!(tap(&mut s, &mut now, 1650.0, 200.0), None); // the hidden Screens switch
    }
    #[test]
    fn a_finger_that_slides_off_a_button_does_nothing() {
        let mut s = Scene::new(false);
        s.down(0.0, 1000.0, 250.0);
        assert_eq!(s.up(50.0, 1000.0, 100.0, false), None);
        s.down(60.0, 1000.0, 250.0);
        assert_eq!(s.up(70.0, 1000.0, 250.0, true), None);
    }
    #[test]
    fn a_wipe_leaves_nothing_of_the_song() {
        let mut s = Scene::new(false);
        let song = |t: &str| Track { title: t.into(), artist: t.into(), colors: [[0.9; 3]; 3] };
        s.set_track(0.0, song("Private one"), 1.0);
        s.set_track(10.0, song("Private two"), 1.0);
        assert!(s.swap.is_some());
        s.take_dirty(5000.0);
        s.wipe(Track { title: "Playing".into(), ..Default::default() });
        assert!(s.swap.is_none() && s.track.title == "Playing" && s.track.artist.is_empty() && s.colors == [[0.0; 3]; 3]);
        assert!(s.take_dirty(5000.0)); // drawn again straight away
    }
    #[test]
    fn only_changed_digits_roll() {
        let mut s = Scene::new(false);
        s.set_clock(0.0, "9:59", ""); s.set_clock(1000.0, "9:58", "");
        assert!(s.digit(1100.0, 0).1.is_none() && s.digit(1100.0, 3).1.is_some());
        s.set_clock(5000.0, "10:00", "");
        assert!(s.digit(5100.0, 4).1.is_none());
    }
    #[test]
    fn reduced_motion_jumps() {
        let mut s = Scene::new(true);
        s.set_lights(0.0, false); assert!(s.dark());
        s.down(0.0, 400.0, 200.0); assert!(s.ripple[2] > 1.0);
    }
    #[test]
    fn only_buttons_ripple() {
        let mut s = Scene::new(false);
        assert!(s.down(0.0, 400.0, 20.0).is_none() && s.ripple[2] > 1.0); // empty space
        s.down(0.0, VOLUME.x + 5.0, VOLUME.y + VOLUME.h / 2.0); assert!(s.ripple[2] > 1.0);
        s.drag = None;
        s.down(0.0, SCREENS.x + SCREENS.w / 2.0, SCREENS.y + SCREENS.h / 2.0); assert!(s.ripple[2] == 0.0);
    }
}
