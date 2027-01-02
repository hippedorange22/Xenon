//! Sample pictures of idle mode, for checking the look.
use crate::gfx::{Cover, Gfx};
use crate::scene::*;
use windows::core::*;
use windows::Win32::System::Com::*;

/// Draws a fixed set of moments to PNG files, without a window.
pub fn images(dir: &str) -> Result<()> {
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()?; }
    let tracks = [Track { title: "Sample song".into(), artist: "Sample artist".into(), colors: [[0.88, 0.30, 0.24], [0.16, 0.42, 0.62], [0.95, 0.68, 0.26]] },
        Track { title: "A much longer sample title that is cut".into(), artist: "Another artist".into(), colors: [[0.44, 0.24, 0.86], [0.10, 0.62, 0.66], [0.92, 0.36, 0.62]] }];
    let mut g = Gfx::new()?;
    let mut shot = |name: &str, track: &Track, clock: &str, setup: &dyn Fn(&mut Scene, &mut f64)| -> Result<()> {
        let (mut s, mut now) = (Scene::new(false), 0.0);
        s.set_track(now, track.clone(), 1.0);
        s.colors = track.colors;
        s.set_clock(clock, "Sunday 3 January, morning");
        s.set_volume(0.45);
        s.set_playing(now, true);
        run(&mut s, &mut now, 9000.0);
        setup(&mut s, &mut now);
        g.set_cover(&Cover::from_colors(&track.colors))?;
        g.draw(&s, now, true, false)?;
        g.save_png(&format!("{dir}/{name}.png"))
    };
    shot("lit", &tracks[0], "1:16", &|_, _| {})?;
    shot("draining", &tracks[0], "1:16", &|s, now| { s.set_lights(*now, false); run(s, now, 620.0); })?;
    shot("dark", &tracks[0], "1:16", &|s, now| { s.set_lights(*now, false); run(s, now, 3000.0); })?;
    shot("dark-controls", &tracks[0], "1:16", &|s, now| { s.set_lights(*now, false); run(s, now, 3000.0); s.down(*now, 1240.0, 200.0); run(s, now, 1500.0); })?;
    shot("paused", &tracks[1], "1:16", &|s, now| { s.set_playing(*now, false); s.set_screens(*now, false); run(s, now, 6000.0); })?;
    shot("wide", &tracks[1], "10:48", &|_, _| {})?;
    shot("rolling", &tracks[1], "10:59", &|s, now| { s.set_clock("11:00", "Sunday 3 January, morning"); s.set_track(*now, Track { title: "Sample song".into(), ..s.track.clone() }, 1.0); run(s, now, 420.0); })?;
    for (i, name) in [(0.0, "beat-1"), (130.0, "beat-2"), (520.0, "beat-3")] { shot(name, &tracks[0], "9:41", &|s, now| run(s, now, i))?; }
    shot("room", &tracks[0], "9:41", &|s, now| { s.set_playing(*now, false); s.set_room(Some(std::array::from_fn(|i| hue(i as f32 * 0.105)))); run(s, now, 9000.0); })?;
    shot("paused-glow", &tracks[1], "9:41", &|s, now| { s.set_playing(*now, false); s.set_look(true, None); run(s, now, 9000.0); })?;
    shot("own-accent", &tracks[1], "9:41", &|s, now| { s.set_playing(*now, false); s.set_look(false, Some([0.12, 0.84, 0.38])); run(s, now, 9000.0); })?;
    shot("still", &tracks[0], "9:41", &|s, now| { s.set_playing(*now, false); run(s, now, 9000.0); })?;
    shot("arriving", &tracks[0], "9:41", &|s, now| { s.arrive(*now); run(s, now, 380.0); })?;
    shot("volume", &tracks[1], "9:41", &|s, now| { s.down(*now, 1450.0, 396.0); run(s, now, 400.0); })
}
fn hue(h: f32) -> [f32; 3] { [5.0, 3.0, 1.0].map(|n| { let k = (h * 6.0 + n) % 6.0; 0.9 * (1.0 - 0.82 * k.min(4.0 - k).clamp(0.0, 1.0)) }) }
/// A made-up song: a kick, a snare, hats, a bass line and a voice.
pub fn beat(ms: f64) -> Bands {
    let q = (ms / 1000.0 * 1.9) as f32;
    let (b, bar) = (q.fract(), q as i32 % 4);
    let bell = |x: f32, w: f32| (-x * x / w).exp();
    let kick = (-b * 7.0).exp() * if bar % 2 == 0 { 1.0 } else { 0.25 };
    let (snare, hat) = (if bar % 2 == 1 { (-b * 9.0).exp() } else { 0.0 }, (-(q * 2.0).fract() * 8.0).exp());
    std::array::from_fn(|i| { let f = i as f32 / (BANDS - 1) as f32;
        (kick * bell(f - 0.03, 0.012) * 1.05 + 0.55 * bell(f - 0.16 - 0.05 * (q * 0.5).sin(), 0.006) * (0.6 + 0.4 * (q * 3.14).sin())
            + 0.62 * bell(f - 0.42 - 0.12 * (q * 0.37).sin(), 0.010) * (0.45 + 0.55 * (q * 0.8).sin().powi(2)) + snare * 0.7 * bell(f - 0.6, 0.03) + hat * 0.5 * bell(f - 0.9, 0.012)).min(1.0) })
}
fn run(s: &mut Scene, now: &mut f64, ms: f64) { let end = *now + ms; while *now < end { *now += 16.0; s.step(*now, 0.016, &beat(*now)); } }
