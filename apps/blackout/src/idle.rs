//! Idle mode: the clock, music and the two switches on the 1920x480 display.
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
        s.set_clock(now, clock, "Sunday 3 January, morning");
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
    shot("rolling", &tracks[1], "10:59", &|s, now| { s.set_clock(*now, "11:00", "Sunday 3 January, morning"); s.set_track(*now, Track { title: "Sample song".into(), ..s.track.clone() }, 1.0); run(s, now, 240.0); })
}
fn run(s: &mut Scene, now: &mut f64, ms: f64) { let end = *now + ms; while *now < end { *now += 16.0; s.step(*now, 0.016, 0.5); } }
