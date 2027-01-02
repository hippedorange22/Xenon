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

/// How loud each part of the sound is, low to high, 0 to 1.
pub const BANDS: usize = 32;
pub type Bands = [f32; BANDS];
/// Colours of the room lighting, left to right.
pub const ZONES: usize = 8;
pub type Zones = [[f32; 3]; ZONES];
/// One place of the clock: from one character to another.
#[derive(Clone, Copy)]
struct Slot { from: char, to: char, done: f32, delay: f32 }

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
const PEEK_MS: f64 = 5000.0;

pub struct Scene {
    pub calm: bool, // Windows' "animation effects" is off
    pub playing: bool, pub lights: bool, pub screens: bool, pub volume: f32,
    pub track: Track, pub swap: Option<Swap>,
    // read by the background shader
    pub l: f32, pub level: f32, pub music: f32, pub colors: [[f32; 3]; 3], pub ripple: [f32; 3], pub t: f32,
    pub bass: f32, pub mid: f32, pub high: f32, pub rgb: f32, pub zones: Zones, room: Option<Zones>, pub glow: f32, glows: bool, instead: Option<[[f32; 3]; 3]>,
    pub grown: f32, pub sheen: f32, slots: Vec<Slot>,
    sweep: Option<(f32, f32, f32, f32)>, // from, to, progress, ms
    pub press: [Tr; 6], pub nudge: [Tr; 3], pub held: Tr, pub paused: Tr, pub art: Tr,
    pub knob: [Tr; 2], pub label: [Tr; 2], pub tint: [Tr; 2], pub night: Tr, pub peek: Tr, pub lift: Tr,
    peek_until: f64, nudge_back: Option<(usize, f64)>, drag: Option<Drag>,
    pub clock: String, pub date: String, pub arrived: f64, dirty: bool,
}
impl Scene {
    pub fn new(calm: bool) -> Self {
        let z = Tr::new(0.0);
        Scene { calm, playing: false, lights: true, screens: true, volume: 0.0, track: Track::default(), swap: None,
            l: 1.0, level: 0.0, music: 0.0, colors: [[0.1, 0.5, 0.3], [0.1, 0.3, 0.5], [0.4, 0.6, 0.4]], ripple: [0.9, 0.3, 9.0], t: 0.0,
            bass: 0.0, mid: 0.0, high: 0.0, rgb: 0.0, zones: [[0.0; 3]; ZONES], room: None, glow: 0.0, glows: false, instead: None, grown: 1.0, sheen: 1.0, slots: vec![], sweep: None,
            press: [z; 6], nudge: [z; 3], held: z, paused: Tr::new(1.0), art: Tr::new(1.0), knob: [z; 2], label: [z; 2], tint: [z; 2], night: z, peek: z, lift: Tr::new(18.0),
            peek_until: 0.0, nudge_back: None, drag: None, clock: String::new(), date: String::new(), arrived: -1e9, dirty: true }
    }
    fn ms(&self, v: f32) -> f32 { if self.calm { 1.0 } else { v } }
    pub fn dark(&self) -> bool { self.l <= 0.001 }
    pub fn sweeping(&self) -> bool { self.l > 0.001 && self.l < 0.999 }

    // ── Changes from outside ──
    pub fn set_clock(&mut self, clock: &str, date: &str) {
        if clock != self.clock {
            let n = clock.len();
            if self.slots.len() != n {
                if !self.slots.is_empty() { self.grow(0.35); } // one place more or less: everything moves
                self.slots = clock.chars().map(|c| Slot { from: c, to: c, done: 1.0, delay: 0.0 }).collect();
            } else {
                for (i, (s, c)) in self.slots.iter_mut().zip(clock.chars()).enumerate() {
                    if s.to != c { *s = Slot { from: s.to, to: c, done: if self.calm { 1.0 } else { 0.0 }, delay: (n - 1 - i) as f32 * 0.09 }; }
                }
                if !self.calm { self.sheen = 0.0; }
            }
            self.clock = clock.into();
            self.dirty = true;
        }
        if date != self.date { self.date = date.into(); self.dirty = true; }
    }
    fn grow(&mut self, from: f32) { if !self.calm { self.grown = from; } }
    /// A calm light without music, and a colour to use instead of the cover's.
    pub fn set_look(&mut self, glows: bool, tint: Option<[f32; 3]>) {
        let tint = tint.map(|c| [c.map(|v| v * 0.7 + 0.25), c.map(|v| v * 0.45), c]);
        if self.calm && (glows, tint) != (self.glows, self.instead) { self.dirty = true; }
        (self.glows, self.instead) = (glows, tint);
    }
    /// Colours of the room lighting to show instead of the cover's, or none.
    pub fn set_room(&mut self, room: Option<Zones>) {
        if let (Some(z), true) = (room, self.rgb == 0.0 || self.calm) { self.zones = z; }
        if self.calm && room != self.room { self.dirty = true; }
        self.room = room;
    }
    fn goals(&self) -> [[f32; 3]; 3] { self.instead.unwrap_or(self.track.colors) }
    /// The colours are still on their way to other ones.
    fn blending(&self) -> bool { self.colors.iter().flatten().zip(self.goals().iter().flatten()).any(|(a, b)| (a - b).abs() > 0.004) }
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
        self.grown = 0.0;
        self.sheen = 0.0;
        self.sweep = Some((0.02, 1.0, 0.0, 1000.0));
    }
    /// Offset (in parts of the item's height) and opacity of item `i` while arriving.
    pub fn entrance(&self, now: f64, i: usize, rise: f32) -> (f32, f32) {
        let e = Ease::Bez(0.2, 1.1, 0.3, 1.0).at(((now - self.arrived) as f32 - 160.0 - i as f32 * 70.0) / 760.0);
        (rise * (1.0 - e), e.min(1.0))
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
    /// Moves everything on by `dt` seconds.
    pub fn step(&mut self, now: f64, dt: f32, heard: &Bands) {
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
        let slow = if self.calm { 1.0 } else { 1.0 - (-dt * 1.7).exp() }; // two seconds to other colours
        for (v, on) in [(&mut self.rgb, self.room.is_some()), (&mut self.glow, self.glows || self.room.is_some())] {
            *v += (on as i32 as f32 - *v) * slow;
            if !on && *v < 0.003 { *v = 0.0; }
        }
        if let Some(room) = self.room { for (c, goal) in self.zones.iter_mut().flatten().zip(room.iter().flatten()) { *c += (goal - *c) * (f * 2.0).min(1.0); } }
        if self.grown < 1.0 { self.grown = (self.grown + dt / 1.1).min(1.0); }
        if self.sheen < 1.0 { self.sheen = (self.sheen + dt / 1.25).min(1.0); }
        for s in &mut self.slots { if s.done < 1.0 { s.delay -= dt; if s.delay <= 0.0 { s.done = (s.done + dt / 0.75).min(1.0); } } }
        self.hear(dt, if self.playing { heard } else { &[0.0; BANDS] });
        self.t += dt * (0.45 + 0.5 * self.music + 0.7 * self.mid);
        self.level += (if self.playing { heard.iter().sum::<f32>() / BANDS as f32 * 1.6 } else { 0.0 } - self.level) * f;
        let goals = self.goals();
        for (c, goal) in self.colors.iter_mut().flatten().zip(goals.iter().flatten()) { *c += (goal - *c) * slow; }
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
    /// Quick to rise and slow to fall, so that every hit is seen.
    fn hear(&mut self, dt: f32, heard: &Bands) {
        let part = |a: usize, b: usize, k: f32| { let (a, b) = (a * BANDS / 24, b * BANDS / 24); (heard[a..b].iter().sum::<f32>() / (b - a) as f32 * k).min(1.0) };
        for (v, goal, up, down) in [(&mut self.bass, part(0, 4, 1.25), 26.0, 4.2), (&mut self.mid, part(6, 15, 1.7), 14.0, 3.2), (&mut self.high, part(17, 24, 2.1), 30.0, 6.0)] {
            *v += (goal - *v) * (1.0 - (-dt * if goal > *v { up } else { down }).exp());
        }
        if self.music == 0.0 { (self.bass, self.mid, self.high) = (0.0, 0.0, 0.0); }
    }
    /// The colour of the volume bar.
    pub fn accent(&self) -> [f32; 3] { std::array::from_fn(|i| (self.colors[2][i] * (1.0 - self.rgb) + self.zones[3][i] * self.rgb) * 0.82) }
    /// Each place of the clock for the shader (from, to, how far, x), and the digits' scale.
    pub fn digits(&self) -> ([[f32; 4]; 5], f32) {
        let size = if self.slots.len() > 4 { 300.0 } else { 350.0 };
        let (wide, colon) = (0.645 * size, 0.27 * size);
        let index = |c: char| crate::digits::CHARS.find(c).map_or(-1.0, |i| i as f32);
        let mut out = [[-1.0, -1.0, 1.0, -9999.0]; 5];
        let mut x = 58.0 - (208.0 * size / 256.0 - wide) / 2.0;
        for (o, s) in out.iter_mut().zip(&self.slots) {
            let c = s.to == ':';
            *o = [index(s.from), index(s.to), s.done * s.done * (3.0 - 2.0 * s.done), if c { x - (wide - colon) / 2.0 } else { x }];
            x += if c { colon } else { wide };
        }
        (out, size / 256.0)
    }
    /// The clock itself, which is drawn with the light and not with the controls.
    fn forming(&self) -> bool { self.grown < 1.0 || self.sheen < 1.0 || self.slots.iter().any(|s| s.done < 1.0) }
    fn animating(&self, now: f64) -> bool {
        self.swap.is_some() || self.nudge_back.is_some() || now - self.arrived < 1600.0
            || self.press.iter().chain(&self.nudge).chain(&self.knob).chain(&self.label).chain(&self.tint)
                .chain([&self.held, &self.paused, &self.art, &self.night, &self.peek, &self.lift]).any(|t| t.moving(now))
    }
    /// Whether the words and controls need drawing again.
    pub fn take_dirty(&mut self, now: f64) -> bool { std::mem::take(&mut self.dirty) || self.animating(now) }
    /// Milliseconds to the next frame; None when nothing moves, so nothing is drawn.
    pub fn next_frame(&self, now: f64) -> Option<f64> {
        if self.sweep.is_some() || self.ripple[2] < 1.0 || self.dirty || self.forming() || self.animating(now) { return Some(0.0); }
        if self.music > 0.0 && !self.calm { return Some(if self.dark() { 1000.0 / 30.0 } else { 0.0 }); }
        if (self.rgb > 0.0 || self.glow > 0.0 || self.blending()) && !self.calm { return Some(1000.0 / 30.0); }
        (self.peek.to > 0.0).then(|| (self.peek_until - now).max(1.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn run(s: &mut Scene, now: &mut f64, ms: f64) { let end = *now + ms; while *now < end { *now += 16.0; s.step(*now, 0.016, &[0.5; BANDS]); s.take_dirty(*now); } }
    fn tap(s: &mut Scene, now: &mut f64, x: f32, y: f32) -> Option<Act> { s.down(*now, x, y); *now += 50.0; s.up(*now, x, y, false) }

    #[test]
    fn nothing_moves_means_no_frames() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_clock("9:41", "Friday");
        run(&mut s, &mut now, 5000.0);
        assert_eq!(s.next_frame(now), None);
        s.set_playing(now, true); run(&mut s, &mut now, 3000.0);
        assert_eq!(s.next_frame(now), Some(0.0));
        s.set_lights(now, false);
        assert_eq!(s.next_frame(now), Some(0.0));
        run(&mut s, &mut now, 3000.0);
        assert_eq!(s.next_frame(now).unwrap().round(), 33.0);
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
        s.set_lights(now, false); s.step(now, 0.001, &[0.0; BANDS]);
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
    fn only_changed_digits_melt() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_clock("9:59", ""); assert!(!s.forming());
        s.set_clock("9:58", "");
        let done = |s: &Scene| s.slots.iter().map(|d| d.done).collect::<Vec<_>>();
        assert_eq!(done(&s), [1.0, 1.0, 1.0, 0.0]);
        run(&mut s, &mut now, 5000.0); assert!(!s.forming() && s.next_frame(now).is_none());
        s.set_clock("10:00", ""); assert!(s.grown < 1.0 && s.slots.len() == 5 && s.digits().1 < 1.2);
        let mut calm = Scene::new(true);
        calm.set_clock("9:59", ""); calm.set_clock("9:58", ""); calm.set_clock("10:00", ""); assert!(!calm.forming());
    }
    #[test]
    fn a_hit_rises_fast_and_falls_slowly() {
        let mut s = Scene::new(false);
        s.set_playing(0.0, true); s.music = 1.0;
        let low = std::array::from_fn(|i| if i < BANDS / 6 { 1.0 } else { 0.0 });
        for _ in 0..6 { s.step(0.0, 0.0167, &low); }
        assert!(s.bass > 0.9 && s.mid < 0.01 && s.high < 0.01); // each pool has its own part of the sound
        for _ in 0..6 { s.step(0.0, 0.0167, &[0.0; BANDS]); }
        assert!(s.bass > 0.6);
    }
    #[test]
    fn room_colours_come_and_go_and_fade_to_stillness() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_room(Some([[0.9, 0.1, 0.4]; ZONES]));
        run(&mut s, &mut now, 3000.0);
        assert!(s.rgb > 0.9 && s.next_frame(now).unwrap().round() == 33.0);
        s.set_room(None); // a dark effect
        run(&mut s, &mut now, 5000.0); assert!(s.rgb == 0.0 && s.next_frame(now).is_none());
    }
    #[test]
    fn a_paused_song_glows_or_rests_and_then_gives_its_colours_up() {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        run(&mut s, &mut now, 5000.0);
        assert!(s.next_frame(now).is_none()); // the setting is off: still
        s.set_look(true, None);
        run(&mut s, &mut now, 2000.0);
        assert!(s.glow > 0.9 && s.rgb == 0.0 && s.next_frame(now).unwrap() > 0.0);
        s.set_look(false, Some([0.0, 0.0, 1.0])); // three minutes later
        assert!(s.next_frame(now).is_some());
        run(&mut s, &mut now, 2000.0); assert!(s.colors[2][2] > 0.95 && s.colors[2][0] < 0.05);
        run(&mut s, &mut now, 4000.0); assert!(s.next_frame(now).is_none());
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
