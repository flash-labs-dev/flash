//! Capture orchestration and the Linux platform adapter.
#[path = "engine_logic.rs"]
mod logic;

use logic::{CaptureState, PlatformStatus};
use serde_json::Value;
use std::sync::{Mutex, OnceLock};

static STATE: OnceLock<Mutex<CaptureState>> = OnceLock::new();
static LIFECYCLE: Mutex<()> = Mutex::new(());
fn state() -> &'static Mutex<CaptureState> {
    STATE.get_or_init(|| Mutex::new(CaptureState::default()))
}
fn lock_state() -> std::sync::MutexGuard<'static, CaptureState> {
    state()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub struct Quality {
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
}
pub fn quality(name: &str) -> Quality {
    let (mut height, mut fps) = (1080u32, 60u32);
    let parts: Vec<&str> = name.trim().split_whitespace().collect();
    if let [res, rate] = parts[..] {
        let res_num = res.trim_end_matches(['p', 'K', 'k']);
        if let (Ok(h), Some(f)) = (
            res_num.parse::<u32>(),
            rate.strip_suffix("fps").and_then(|f| f.parse::<u32>().ok()),
        ) {
            if res.ends_with('p') || res.ends_with(['K', 'k']) {
                height = if h == 4 { 2160 } else { h };
                fps = f;
            }
        }
    }
    let effective_fps = if fps > 60 {
        60.0 * (fps as f64 / 60.0).powf(0.45)
    } else {
        fps as f64
    };
    let pixels = height as f64 * (height as f64 * 16.0 / 9.0);
    let bits_per_pixel = 0.048 * (pixels / (1080.0 * 1920.0)).powf(-0.1);
    Quality {
        height,
        fps,
        bitrate_kbps: (pixels * effective_fps * bits_per_pixel / 1000.0).round() as u32,
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::*;
    use flash_core::quality::compute_even_width;
    use flash_core::ring_buffer::{EncodedPacket, RingBuffer};
    use logic::AudioBlock;
    use logic::Display;
    use std::ffi::{c_char, c_void, CStr, CString};

    #[repr(C)]
    struct RawDisplay {
        id: u32,
        width: u32,
        height: u32,
        refresh_hz: u32,
        is_primary: i32,
        name: [c_char; 512],
    }
    #[repr(C)]
    struct RawStatus {
        recording: i32,
        healthy: i32,
        pending: i32,
        error: [c_char; 512],
        backend: [c_char; 512],
        encoder: [c_char; 512],
    }
    #[repr(C)]
    struct RawPacket {
        data: *const u8,
        len: usize,
        pts_us: i64,
        dts_us: i64,
        duration_us: i64,
        keyframe: i32,
    }
    #[repr(C)]
    struct RawAudio {
        samples: *const f32,
        frame_count: u32,
        channels: u32,
        sample_rate: u32,
        timestamp_us: i64,
        source_id: *const c_char,
    }
    extern "C" {
        fn flash_platform_display_count() -> usize;
        fn flash_platform_display(index: usize, out: *mut RawDisplay) -> i32;
        fn flash_platform_start(
            display: u32,
            width: u32,
            height: u32,
            fps: u32,
            bitrate_kbps: u32,
            context: *mut c_void,
            packet: extern "C" fn(*mut c_void, *const RawPacket),
            audio: extern "C" fn(*mut c_void, *const RawAudio),
            encode_result: extern "C" fn(*mut c_void, i32),
            error: *mut c_char,
            error_len: usize,
        ) -> i32;
        fn flash_platform_stop();
        fn flash_platform_status(out: *mut RawStatus);
        fn flash_platform_write_clip(
            clips_dir: *const c_char,
            game: *const c_char,
            packets: *const RawPacket,
            packet_count: usize,
            audio: *const RawAudio,
            audio_count: usize,
            width: u32,
            height: u32,
            fps: u32,
            path: *mut c_char,
            path_len: usize,
            error: *mut c_char,
            error_len: usize,
        ) -> i32;
        fn flash_platform_set_capture_window(pid: u32);
    }
    fn ctext(buf: &[c_char]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf8_lossy(&buf[..end].iter().map(|&c| c as u8).collect::<Vec<_>>())
            .into_owned()
    }
    fn error_text(buf: &[c_char]) -> String {
        ctext(buf)
    }
    fn raw_displays() -> Vec<Display> {
        let count = unsafe { flash_platform_display_count() };
        (0..count)
            .filter_map(|index| {
                let mut raw = RawDisplay {
                    id: 0,
                    width: 0,
                    height: 0,
                    refresh_hz: 0,
                    is_primary: 0,
                    name: [0; 512],
                };
                if unsafe { flash_platform_display(index, &mut raw) } != 0 {
                    return None;
                }
                Some(Display {
                    id: raw.id,
                    name: ctext(&raw.name),
                    width: raw.width,
                    height: raw.height,
                    is_primary: raw.is_primary != 0,
                    refresh_hz: raw.refresh_hz,
                })
            })
            .collect()
    }
    extern "C" fn packet_callback(_: *mut c_void, raw: *const RawPacket) {
        if raw.is_null() {
            return;
        }
        let p = unsafe { &*raw };
        if p.data.is_null() && p.len != 0 {
            return;
        }
        let data = if p.len == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(p.data, p.len) }.to_vec()
        };
        if let Some(ring) = lock_state().ring.as_mut() {
            ring.push(EncodedPacket {
                data,
                pts_us: p.pts_us,
                dts_us: p.dts_us,
                duration_us: p.duration_us,
                is_keyframe: p.keyframe != 0,
            });
        }
    }
    extern "C" fn audio_callback(_: *mut c_void, raw: *const RawAudio) {
        if raw.is_null() {
            return;
        }
        let p = unsafe { &*raw };
        if p.samples.is_null() || p.frame_count == 0 || p.channels == 0 {
            return;
        }
        let Some(len) = (p.frame_count as usize).checked_mul(p.channels as usize) else {
            return;
        };
        let samples = unsafe { std::slice::from_raw_parts(p.samples, len) }.to_vec();
        let source_id = if p.source_id.is_null() {
            String::new()
        } else {
            unsafe { CStr::from_ptr(p.source_id) }
                .to_string_lossy()
                .into_owned()
        };
        lock_state().push_audio(AudioBlock {
            samples,
            frame_count: p.frame_count,
            channels: p.channels,
            sample_rate: p.sample_rate,
            timestamp_us: p.timestamp_us,
            source_id,
        });
    }
    extern "C" fn encode_callback(_: *mut c_void, ok: i32) {
        lock_state().encode_result(ok != 0);
    }

    pub fn start(
        clips_dir: &str,
        display: u32,
        buffer_seconds: u32,
        quality: &Quality,
    ) -> Result<(), String> {
        let _guard = LIFECYCLE.lock().unwrap();
        if clips_dir.is_empty() || buffer_seconds == 0 || quality.fps == 0 || quality.height == 0 {
            let error = "invalid engine configuration".to_string();
            lock_state().last_error = error.clone();
            return Err(error);
        }
        let _ = CString::new(clips_dir).map_err(|_| "clips folder contains a NUL byte")?;
        unsafe {
            flash_platform_stop();
        }
        {
            let mut s = lock_state();
            s.ring = None;
            s.audio.clear();
        }
        let list = raw_displays();
        let Some(d) = list.get(display as usize) else {
            let error = "display not found".to_string();
            lock_state().last_error = error.clone();
            return Err(error);
        };
        let height = quality.height.min(d.height);
        let width = compute_even_width(d.width, d.height, height);
        let previous = {
            let mut s = lock_state();
            let previous = (
                s.clips_dir.clone(),
                s.buffer_seconds,
                s.fps,
                s.width,
                s.height,
                s.failure_streak,
            );
            s.ring = Some(RingBuffer::new(buffer_seconds, quality.fps));
            s.audio.clear();
            s.clips_dir = clips_dir.into();
            s.buffer_seconds = buffer_seconds;
            s.fps = quality.fps;
            s.width = width;
            s.height = height;
            s.failure_streak = 0;
            s.last_error.clear();
            previous
        };
        let mut error = [0; 512];
        let rc = unsafe {
            flash_platform_start(
                display,
                width,
                height,
                quality.fps,
                quality.bitrate_kbps,
                std::ptr::null_mut(),
                packet_callback,
                audio_callback,
                encode_callback,
                error.as_mut_ptr(),
                error.len(),
            )
        };
        if rc != 0 {
            let message = error_text(&error);
            let mut s = lock_state();
            s.ring = None;
            s.audio.clear();
            if message == "capture initialization failed"
                || message == "no H.264 encoder initialized"
            {
                (
                    s.clips_dir,
                    s.buffer_seconds,
                    s.fps,
                    s.width,
                    s.height,
                    s.failure_streak,
                ) = previous;
            }
            s.last_error = message.clone();
            return Err(message);
        }
        Ok(())
    }
    pub fn stop() {
        let _guard = LIFECYCLE.lock().unwrap();
        unsafe {
            flash_platform_stop();
        }
        let mut s = lock_state();
        s.ring = None;
        s.audio.clear();
    }
    pub fn save_clip(seconds: f64, game: &str) -> Result<(String, f64), String> {
        let _guard = LIFECYCLE.lock().unwrap();
        let (packets, sound, duration, dir, width, height, fps) = {
            let s = lock_state();
            let (packets, sound, duration) = s.clip(seconds)?;
            (
                packets,
                sound,
                duration,
                s.clips_dir.clone(),
                s.width,
                s.height,
                s.fps,
            )
        };
        let dir = CString::new(dir).map_err(|_| "clips folder contains a NUL byte")?;
        let name = CString::new(game).unwrap_or_default();
        let sources: Vec<CString> = sound
            .iter()
            .map(|p| CString::new(p.source_id.as_str()).unwrap_or_default())
            .collect();
        let packet_views: Vec<RawPacket> = packets
            .iter()
            .map(|p| RawPacket {
                data: p.data.as_ptr(),
                len: p.data.len(),
                pts_us: p.pts_us,
                dts_us: p.dts_us,
                duration_us: p.duration_us,
                keyframe: i32::from(p.is_keyframe),
            })
            .collect();
        let audio_views: Vec<RawAudio> = sound
            .iter()
            .zip(&sources)
            .map(|(p, id)| RawAudio {
                samples: p.samples.as_ptr(),
                frame_count: p.frame_count,
                channels: p.channels,
                sample_rate: p.sample_rate,
                timestamp_us: p.timestamp_us,
                source_id: id.as_ptr(),
            })
            .collect();
        let (mut path, mut error) = ([0; 4096], [0; 512]);
        let rc = unsafe {
            flash_platform_write_clip(
                dir.as_ptr(),
                name.as_ptr(),
                packet_views.as_ptr(),
                packet_views.len(),
                audio_views.as_ptr(),
                audio_views.len(),
                width,
                height,
                fps,
                path.as_mut_ptr(),
                path.len(),
                error.as_mut_ptr(),
                error.len(),
            )
        };
        if rc != 0 {
            return Err(error_text(&error));
        }
        Ok((ctext(&path), duration))
    }
    pub fn set_capture_window(pid: u32) {
        unsafe { flash_platform_set_capture_window(pid) }
    }
    pub fn status() -> Value {
        let mut raw = RawStatus {
            recording: 0,
            healthy: 0,
            pending: 0,
            error: [0; 512],
            backend: [0; 512],
            encoder: [0; 512],
        };
        unsafe {
            flash_platform_status(&mut raw);
        }
        let s = lock_state();
        logic::status(
            &s,
            PlatformStatus {
                recording: raw.recording != 0,
                healthy: raw.healthy != 0,
                pending: raw.pending != 0,
                error: if raw.recording == 0 && !s.last_error.is_empty() {
                    s.last_error.clone()
                } else {
                    ctext(&raw.error)
                },
                backend: ctext(&raw.backend),
                encoder: ctext(&raw.encoder),
            },
        )
    }
    pub fn displays() -> Value {
        logic::displays(&raw_displays())
    }
}
#[cfg(target_os = "linux")]
pub use platform::{displays, save_clip, set_capture_window, start, status, stop};

#[cfg(not(target_os = "linux"))]
pub fn start(_: &str, _: u32, _: u32, _: &Quality) -> Result<(), String> {
    Err("capture is only available on Linux".into())
}
#[cfg(not(target_os = "linux"))]
pub fn stop() {}
#[cfg(not(target_os = "linux"))]
pub fn save_clip(_: f64, _: &str) -> Result<(String, f64), String> {
    Err("capture is only available on Linux".into())
}
#[cfg(not(target_os = "linux"))]
pub fn set_capture_window(_: u32) {}
#[cfg(not(target_os = "linux"))]
pub fn status() -> Value {
    logic::status(
        &lock_state(),
        PlatformStatus {
            recording: false,
            healthy: false,
            pending: false,
            error: String::new(),
            backend: "none".into(),
            encoder: "none".into(),
        },
    )
}
#[cfg(not(target_os = "linux"))]
pub fn displays() -> Value {
    logic::displays(&[])
}

#[cfg(test)]
mod tests {
    use super::quality;
    #[test]
    fn parses_quality_names() {
        let q = quality("1440p 120fps");
        assert_eq!((q.height, q.fps), (1440, 120));
        let q = quality("4K 30fps");
        assert_eq!((q.height, q.fps), (2160, 30));
        let q = quality("nonsense");
        assert_eq!((q.height, q.fps), (1080, 60));
        assert_eq!(quality("1080p 60fps").bitrate_kbps, 5972);
    }
}
