//! The clock's digits as distances to their outline, so that one can melt into another,
//! and so that they can grow and thin. Made from the built-in font when the panel opens.

pub const CHARS: &str = "0123456789:";
/// One cell, at twice the units the shader thinks in.
pub const CW: usize = 416;
pub const CH: usize = 480;
/// Distances beyond this are cut off, in the shader's units.
const REACH: f64 = 56.0;
const FAR: f64 = 1e20;

/// Squared distances along one line of `f`, in place (Felzenszwalb and Huttenlocher).
fn line(f: &mut [f64], at: usize, step: usize, n: usize, v: &mut [usize], z: &mut [f64], g: &mut [f64]) {
    for q in 0..n { g[q] = f[at + q * step]; }
    let mut k = 0usize;
    v[0] = 0; z[0] = -FAR; z[1] = FAR;
    for q in 1..n {
        let s = loop {
            let r = v[k];
            let s = (g[q] + (q * q) as f64 - g[r] - (r * r) as f64) / (2.0 * (q as f64 - r as f64));
            if s > z[k] || k == 0 { break s; }
            k -= 1;
        };
        if s > z[k] { k += 1; }
        v[k] = q; z[k] = if k == 0 { -FAR } else { s }; z[k + 1] = FAR;
    }
    k = 0;
    for q in 0..n {
        while z[k + 1] < q as f64 { k += 1; }
        let d = q as f64 - v[k] as f64;
        f[at + q * step] = g[v[k]] + d * d;
    }
}
/// Coverage 0 to 255 to signed distances, inside above the middle.
pub fn distances(cover: &[u8], w: usize, h: usize) -> Vec<u16> {
    let k = |c: u8| c as f64 / 255.0;
    let mut out: Vec<f64> = cover.iter().map(|&c| match c { 255 => 0.0, 0 => FAR, c => (0.5 - k(c)).max(0.0).powi(2) }).collect();
    let mut inn: Vec<f64> = cover.iter().map(|&c| match c { 0 => 0.0, 255 => FAR, c => (k(c) - 0.5).max(0.0).powi(2) }).collect();
    let n = w.max(h);
    let (mut v, mut z, mut g) = (vec![0; n], vec![0.0; n + 1], vec![0.0; n]);
    for f in [&mut out, &mut inn] {
        for x in 0..w { line(f, x, w, h, &mut v, &mut z, &mut g); }
        for y in 0..h { line(f, y * w, 1, w, &mut v, &mut z, &mut g); }
    }
    inn.iter().zip(&out).map(|(i, o)| ((0.5 + (i.sqrt() - o.sqrt()) / 2.0 / REACH).clamp(0.0, 1.0) * 65535.0) as u16).collect()
}
/// All cells side by side. `cover` is the same picture as 8-bit coverage.
pub fn atlas(cover: &[u8]) -> Vec<u16> {
    let n = CHARS.len();
    let cells: Vec<Vec<u16>> = std::thread::scope(|s| {
        let jobs: Vec<_> = (0..n).map(|i| s.spawn(move || {
            let cell: Vec<u8> = (0..CH).flat_map(|y| cover[(y * n + i) * CW..][..CW].iter().copied()).collect();
            distances(&cell, CW, CH)
        })).collect();
        jobs.into_iter().map(|j| j.join().unwrap_or_else(|_| vec![0; CW * CH])).collect()
    });
    (0..CH).flat_map(|y| cells.iter().flat_map(move |c| c[y * CW..][..CW].iter().copied())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn distances_to_a_bar() {
        // Columns 20 to 39 are inside.
        let (w, h) = (60, 50);
        let cover: Vec<u8> = (0..w * h).map(|i| if (20..40).contains(&(i % w)) { 255 } else { 0 }).collect();
        let d = distances(&cover, w, h);
        let at = |x: usize| (d[25 * w + x] as f64 / 65535.0 - 0.5) * REACH * 2.0;
        assert!((at(30) - 10.0).abs() < 0.01 && (at(20) - 1.0).abs() < 0.01);
        assert!((at(19) + 1.0).abs() < 0.01 && (at(5) + 15.0).abs() < 0.01);
    }
    #[test]
    fn an_empty_cell_is_all_outside() { assert!(distances(&[0; 400], 20, 20).iter().all(|&d| d == 0)); }
}
