//! The default speakers: their volume, a peak meter, and how loud each part of the sound is.
//! The sound itself stays in one small buffer that is constantly overwritten, and only while
//! the panel shows music playing. Nothing is stored or sent.
use crate::scene::{Bands, BANDS};
use windows::core::*;
use windows::Win32::Foundation::*;
use windows::Win32::Media::Audio::Endpoints::*;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::*;
use windows::Win32::UI::WindowsAndMessaging::*;

#[implement(IAudioEndpointVolumeCallback)]
struct Changed { hwnd: isize, msg: u32 }
impl IAudioEndpointVolumeCallback_Impl for Changed_Impl {
    fn OnNotify(&self, _: *mut AUDIO_VOLUME_NOTIFICATION_DATA) -> Result<()> {
        unsafe { PostMessageW(Some(HWND(self.hwnd as *mut _)), self.msg, WPARAM(0), LPARAM(0)) }
    }
}
/// Tells the window that Windows now uses other speakers.
#[implement(IMMNotificationClient)]
struct Switched { hwnd: isize, msg: u32 }
impl IMMNotificationClient_Impl for Switched_Impl {
    fn OnDeviceStateChanged(&self, _: &PCWSTR, _: DEVICE_STATE) -> Result<()> { Ok(()) }
    fn OnDeviceAdded(&self, _: &PCWSTR) -> Result<()> { Ok(()) }
    fn OnDeviceRemoved(&self, _: &PCWSTR) -> Result<()> { Ok(()) }
    fn OnDefaultDeviceChanged(&self, flow: EDataFlow, role: ERole, _: &PCWSTR) -> Result<()> {
        if flow != eRender || role != eMultimedia { return Ok(()); }
        unsafe { PostMessageW(Some(HWND(self.hwnd as *mut _)), self.msg, WPARAM(0), LPARAM(0)) }
    }
    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> { Ok(()) }
}
pub struct Audio { meter: IAudioMeterInformation, volume: IAudioEndpointVolume, callback: IAudioEndpointVolumeCallback, all: IMMDeviceEnumerator, switched: IMMNotificationClient }
impl Audio {
    /// `msg` is posted when the volume changes, `switched` when the speakers do.
    pub fn open(hwnd: HWND, msg: u32, switched: u32) -> Result<Self> {
        unsafe {
            let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let d = all.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
            let volume: IAudioEndpointVolume = d.Activate(CLSCTX_ALL, None)?;
            let callback: IAudioEndpointVolumeCallback = Changed { hwnd: hwnd.0 as isize, msg }.into();
            volume.RegisterControlChangeNotify(&callback)?;
            let meter = d.Activate(CLSCTX_ALL, None)?;
            let switched: IMMNotificationClient = Switched { hwnd: hwnd.0 as isize, msg: switched }.into();
            all.RegisterEndpointNotificationCallback(&switched)?;
            Ok(Audio { meter, volume, callback, all, switched })
        }
    }
    /// 0 to 1, or None when the device is gone.
    pub fn peak(&self) -> Option<f32> { unsafe { self.meter.GetPeakValue().ok() } }
    pub fn volume(&self) -> Option<f32> { unsafe { self.volume.GetMasterVolumeLevelScalar().ok() } }
    pub fn set_volume(&self, v: f32) { unsafe { let _ = self.volume.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null()); } }
}
// The program runs in the multithreaded apartment, where these may be used from any thread.
unsafe impl Send for Audio {}
impl Drop for Audio { fn drop(&mut self) { unsafe { let _ = self.volume.UnregisterControlChangeNotify(&self.callback); let _ = self.all.UnregisterEndpointNotificationCallback(&self.switched); } } }

const N: usize = 2048;
/// What the speakers play, as loudness per part of the sound.
pub struct Listener { client: IAudioClient, capture: IAudioCaptureClient, channels: usize, rate: f32, ring: Vec<f32>, at: usize, heard: f64, peak: f32, turns: Vec<(f32, f32)>, window: Vec<f32> }
unsafe impl Send for Listener {}
impl Listener {
    /// Fails while another program has the speakers to itself.
    pub fn open() -> Result<Self> {
        unsafe {
            let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let client: IAudioClient = all.GetDefaultAudioEndpoint(eRender, eMultimedia)?.Activate(CLSCTX_ALL, None)?;
            let f = client.GetMixFormat()?;
            let (channels, rate, bits) = ((*f).nChannels as usize, (*f).nSamplesPerSec as f32, (*f).wBitsPerSample);
            let ok = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 2_000_000, 0, f, None);
            CoTaskMemFree(Some(f as _));
            ok?;
            if bits != 32 || channels == 0 { return Err(E_NOTIMPL.into()); } // Windows mixes in 32-bit floats
            let capture: IAudioCaptureClient = client.GetService()?;
            client.Start()?;
            let angle = |i: usize| std::f32::consts::TAU * i as f32 / N as f32;
            Ok(Listener { client, capture, channels, rate, ring: vec![0.0; N], at: 0, heard: -1e9, peak: 0.3, turns: (0..N / 2).map(|i| (angle(i).cos(), -angle(i).sin())).collect(), window: (0..N).map(|i| 0.5 - 0.5 * angle(i).cos()).collect() })
        }
    }
    /// Takes in what was played since the last call. An error means the speakers are gone.
    pub fn bands(&mut self, now: f64, dt: f32) -> Result<Bands> {
        unsafe {
            while self.capture.GetNextPacketSize()? > 0 {
                let (mut p, mut n, mut flags) = (std::ptr::null_mut(), 0, 0);
                self.capture.GetBuffer(&mut p, &mut n, &mut flags, None, None)?;
                let quiet = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                for s in std::slice::from_raw_parts(p as *const f32, n as usize * self.channels).chunks_exact(self.channels) {
                    self.ring[self.at] = if quiet { 0.0 } else { s.iter().sum::<f32>() / self.channels as f32 };
                    self.at = (self.at + 1) % N;
                }
                self.capture.ReleaseBuffer(n)?;
                self.heard = now;
            }
        }
        if now - self.heard > 120.0 { return Ok([0.0; BANDS]); } // nothing is playing at all
        let mut re: Vec<f32> = (0..N).map(|i| self.ring[(self.at + i) % N] * self.window[i]).collect();
        let mut im = vec![0.0; N];
        fft(&mut re, &mut im, &self.turns);
        let mut out = bands(&re, &im, self.rate);
        // Against the loudest recent moment, so that quiet songs move the light too.
        let top = out.iter().copied().fold(0.0, f32::max);
        self.peak = top.max(self.peak * (-dt * 0.09).exp()).max(0.12);
        for b in &mut out { *b = (*b / self.peak).min(1.0); }
        Ok(out)
    }
}
impl Drop for Listener { fn drop(&mut self) { unsafe { let _ = self.client.Stop(); } } }
/// When the sound can't be listened to: one loudness, spread over the parts.
pub fn from_peak(peak: f32) -> Bands { std::array::from_fn(|i| peak * (1.0 - 0.75 * i as f32 / BANDS as f32)) }

/// Evenly spaced by ear, 40 Hz to 14 kHz, -100 to -30 dB as 0 to 1, with the quiet end pressed down.
fn bands(re: &[f32], im: &[f32], rate: f32) -> Bands {
    let bin = |b: usize| 40.0 * 350f32.powf(b as f32 / BANDS as f32) / rate * N as f32;
    std::array::from_fn(|i| {
        let (lo, hi) = ((bin(i) as usize).max(1), bin(i + 1).ceil() as usize);
        let top = (lo..hi.max(lo + 1).min(N / 2)).map(|k| re[k].hypot(im[k])).fold(0.0, f32::max) / N as f32;
        (((20.0 * top.max(1e-9).log10() + 100.0) / 70.0).clamp(0.0, 1.0)).powf(2.2) * (1.0 + 0.8 * i as f32 / BANDS as f32)
    })
}
fn fft(re: &mut [f32], im: &mut [f32], turns: &[(f32, f32)]) {
    let n = re.len();
    let bits = n.trailing_zeros();
    for i in 0..n { let j = i.reverse_bits() >> (usize::BITS - bits); if i < j { re.swap(i, j); im.swap(i, j); } }
    let mut half = 1;
    while half < n {
        let step = n / (2 * half);
        for start in (0..n).step_by(2 * half) { for k in 0..half {
            let ((c, s), a, b) = (turns[k * step], start + k, start + k + half);
            let (x, y) = (re[b] * c - im[b] * s, re[b] * s + im[b] * c);
            (re[b], im[b]) = (re[a] - x, im[a] - y);
            re[a] += x; im[a] += y;
        } }
        half *= 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_tone_lands_in_its_band() {
        let angle = |i: usize| std::f32::consts::TAU * i as f32 / N as f32;
        let turns: Vec<_> = (0..N / 2).map(|i| (angle(i).cos(), -angle(i).sin())).collect();
        for hz in [60.0f32, 440.0, 9000.0] {
            let mut re: Vec<f32> = (0..N).map(|i| (std::f32::consts::TAU * hz * i as f32 / 48000.0).sin() * 0.1 * (0.5 - 0.5 * angle(i).cos())).collect();
            let mut im = vec![0.0; N];
            fft(&mut re, &mut im, &turns);
            let b = bands(&re, &im, 48000.0);
            let top = (0..BANDS).max_by(|&x, &y| b[x].total_cmp(&b[y])).unwrap() as i32;
            let want = ((hz / 40.0).ln() / 350f32.ln() * BANDS as f32) as i32;
            assert!((top - want).abs() <= 2 && b[top as usize] > 0.3, "{hz} Hz: band {top}, expected {want}");
        }
    }
    /// Needs speakers that play something: `cargo test -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn listens_to_the_real_speakers() {
        unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
        let mut l = Listener::open().unwrap();
        let (mut top, mut heard, start) = (0f32, 0, std::time::Instant::now());
        for i in 0..180 {
            std::thread::sleep(std::time::Duration::from_millis(16));
            let b = l.bands(i as f64 * 16.0, 0.016).unwrap();
            if b.iter().any(|v| *v > 0.0) { heard += 1; }
            top = b.iter().copied().fold(top, f32::max);
        }
        println!("{heard} of 180 looks heard something, loudest {top:.2}, in {:?}", start.elapsed());
        assert!(heard > 90);
    }
}
