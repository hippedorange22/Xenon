//! The default speakers: how loud they are now (a peak meter, nothing is recorded) and
//! their volume, with a message to the window when something else changes it.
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
pub struct Audio { meter: IAudioMeterInformation, volume: IAudioEndpointVolume, callback: IAudioEndpointVolumeCallback }
impl Audio {
    pub fn open(hwnd: HWND, msg: u32) -> Result<Self> {
        unsafe {
            let all: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            let d = all.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
            let volume: IAudioEndpointVolume = d.Activate(CLSCTX_ALL, None)?;
            let callback: IAudioEndpointVolumeCallback = Changed { hwnd: hwnd.0 as isize, msg }.into();
            volume.RegisterControlChangeNotify(&callback)?;
            Ok(Audio { meter: d.Activate(CLSCTX_ALL, None)?, volume, callback })
        }
    }
    /// 0 to 1, or None when the device is gone.
    pub fn peak(&self) -> Option<f32> { unsafe { self.meter.GetPeakValue().ok() } }
    pub fn volume(&self) -> Option<f32> { unsafe { self.volume.GetMasterVolumeLevelScalar().ok() } }
    pub fn set_volume(&self, v: f32) { unsafe { let _ = self.volume.SetMasterVolumeLevelScalar(v.clamp(0.0, 1.0), std::ptr::null()); } }
}
// The program runs in the multithreaded apartment, where these may be used from any thread.
unsafe impl Send for Audio {}
impl Drop for Audio { fn drop(&mut self) { unsafe { let _ = self.volume.UnregisterControlChangeNotify(&self.callback); } } }
