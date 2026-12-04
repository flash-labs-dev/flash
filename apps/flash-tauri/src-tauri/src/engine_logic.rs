use flash_core::ring_buffer::{EncodedPacket, RingBuffer};
use serde_json::{json, Value};
use std::collections::VecDeque;

pub const ENCODER_DEAD_AFTER_FRAMES: u32 = 120;
pub const DEAD_ENCODER_ERROR: &str = "the video encoder stopped accepting frames";

#[derive(Clone, Default)]
pub struct AudioBlock {
    pub samples: Vec<f32>,
    pub frame_count: u32,
    pub channels: u32,
    pub sample_rate: u32,
    pub timestamp_us: i64,
    pub source_id: String,
}

pub struct CaptureState {
    pub ring: Option<RingBuffer>,
    pub audio: VecDeque<AudioBlock>,
    pub clips_dir: String,
    pub buffer_seconds: u32,
    pub fps: u32,
    pub width: u32,
    pub height: u32,
    pub failure_streak: u32,
    pub last_error: String,
}
impl Default for CaptureState {
    fn default() -> Self {
        Self {
            ring: None,
            audio: VecDeque::new(),
            clips_dir: String::new(),
            buffer_seconds: 30,
            fps: 60,
            width: 0,
            height: 0,
            failure_streak: 0,
            last_error: String::new(),
        }
    }
}
impl CaptureState {
    pub fn push_audio(&mut self, block: AudioBlock) {
        let cutoff = block.timestamp_us - i64::from(self.buffer_seconds) * 1_000_000;
        self.audio.push_back(block);
        while self.audio.front().is_some_and(|p| p.timestamp_us < cutoff) {
            self.audio.pop_front();
        }
    }
    pub fn encode_result(&mut self, success: bool) {
        self.failure_streak = if success {
            0
        } else {
            self.failure_streak.saturating_add(1)
        };
    }
    pub fn clip(&self, seconds: f64) -> Result<(Vec<EncodedPacket>, Vec<AudioBlock>, f64), String> {
        if self.failure_streak >= ENCODER_DEAD_AFTER_FRAMES {
            return Err(DEAD_ENCODER_ERROR.into());
        }
        let ring = self.ring.as_ref().ok_or("capture is not running")?;
        let packets = ring.flush(seconds.max(0.0));
        if packets.is_empty() {
            return Err("replay buffer is empty".into());
        }
        let start = packets.first().unwrap().pts_us;
        let end = packets.last().unwrap().pts_us + 1_000_000 / i64::from(self.fps);
        let sound = filter_audio(&self.audio, start, end);
        Ok((packets, sound, (end - start) as f64 / 1_000_000.0))
    }
}

pub fn filter_audio(audio: &VecDeque<AudioBlock>, start: i64, end: i64) -> Vec<AudioBlock> {
    audio
        .iter()
        .filter(|p| {
            p.sample_rate != 0
                && p.timestamp_us >= start
                && p.timestamp_us + i64::from(p.frame_count) * 1_000_000 / i64::from(p.sample_rate)
                    <= end
        })
        .cloned()
        .collect()
}

pub struct PlatformStatus {
    pub recording: bool,
    pub healthy: bool,
    pub pending: bool,
    pub error: String,
    pub backend: String,
    pub encoder: String,
}
pub fn status(state: &CaptureState, platform: PlatformStatus) -> Value {
    json!({
        "recording": platform.recording,
        "captureHealthy": platform.healthy && state.failure_streak < ENCODER_DEAD_AFTER_FRAMES,
        "capturePending": platform.pending,
        "captureError": if state.failure_streak >= ENCODER_DEAD_AFTER_FRAMES {
            DEAD_ENCODER_ERROR
        } else { &platform.error },
        "captureBackend": platform.backend,
        "bufferSeconds": state.buffer_seconds,
        "encoder": platform.encoder,
        "width": state.width, "height": state.height, "fps": state.fps
    })
}
pub struct Display {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
    pub refresh_hz: u32,
}
pub fn displays(items: &[Display]) -> Value {
    Value::Array(
        items
            .iter()
            .map(|d| {
                json!({"id": d.id, "name": d.name,
        "width": d.width, "height": d.height, "isPrimary": d.is_primary,
        "refreshHz": d.refresh_hz})
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn block(at: i64, frames: u32, rate: u32) -> AudioBlock {
        AudioBlock {
            timestamp_us: at,
            frame_count: frames,
            sample_rate: rate,
            ..Default::default()
        }
    }
    #[test]
    fn audio_trim_uses_newest_timestamp_and_strict_cutoff() {
        let mut s = CaptureState {
            buffer_seconds: 2,
            ..Default::default()
        };
        for at in [0, 1_000_000, 2_000_000, 3_000_000] {
            s.push_audio(block(at, 1, 1));
        }
        assert_eq!(
            s.audio.iter().map(|p| p.timestamp_us).collect::<Vec<_>>(),
            [1_000_000, 2_000_000, 3_000_000]
        );
    }
    #[test]
    fn audio_filter_requires_whole_block_inside_video() {
        let a = VecDeque::from([
            block(0, 1, 1),
            block(1_000_000, 1, 1),
            block(2_000_000, 2, 1),
            block(2_000_000, 1, 0),
        ]);
        let selected = filter_audio(&a, 1_000_000, 3_000_000);
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].timestamp_us, 1_000_000);
    }
    #[test]
    fn save_window_and_dead_encoder() {
        let mut s = CaptureState {
            ring: Some(RingBuffer::new(10, 2)),
            fps: 2,
            ..Default::default()
        };
        assert_eq!(s.clip(0.0).err().unwrap(), "replay buffer is empty");
        for i in 0..8 {
            s.ring.as_mut().unwrap().push(EncodedPacket {
                pts_us: i * 500_000,
                is_keyframe: i % 2 == 0,
                ..Default::default()
            });
        }
        let (packets, _, duration) = s.clip(1.0).unwrap();
        assert_eq!(packets.first().unwrap().pts_us, 2_000_000);
        assert_eq!(duration, 2.0);
        for _ in 0..120 {
            s.encode_result(false);
        }
        assert_eq!(s.clip(1.0).err().unwrap(), DEAD_ENCODER_ERROR);
        s.encode_result(true);
        assert!(s.clip(1.0).is_ok());
    }
    #[test]
    fn status_and_display_json_shape() {
        let s = CaptureState {
            width: 1920,
            height: 1080,
            fps: 60,
            ..Default::default()
        };
        let p = PlatformStatus {
            recording: true,
            healthy: true,
            pending: false,
            error: "".into(),
            backend: "pipewire".into(),
            encoder: "VAAPI".into(),
        };
        let v = status(&s, p);
        assert_eq!(v.as_object().unwrap().len(), 10);
        assert_eq!(v["captureHealthy"], true);
        let list = displays(&[Display {
            id: 3,
            name: "A\"B".into(),
            width: 1920,
            height: 1080,
            is_primary: true,
            refresh_hz: 60,
        }]);
        assert_eq!(list[0]["name"], "A\"B");
        assert_eq!(list[0].as_object().unwrap().len(), 6);
    }
}
