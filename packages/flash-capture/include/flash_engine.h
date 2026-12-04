#pragma once
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct FlashDisplay {
    uint32_t id, width, height, refresh_hz;
    int is_primary;
    char name[512];
} FlashDisplay;

typedef struct FlashPlatformStatus {
    int recording, healthy, pending;
    char error[512], backend[512], encoder[512];
} FlashPlatformStatus;

typedef struct FlashPacket {
    const uint8_t* data;
    size_t len;
    int64_t pts_us, dts_us, duration_us;
    int keyframe;
} FlashPacket;

typedef struct FlashAudio {
    const float* samples;
    uint32_t frame_count, channels, sample_rate;
    int64_t timestamp_us;
    const char* source_id;
} FlashAudio;

typedef void (*FlashPacketCallback)(void*, const FlashPacket*);
typedef void (*FlashAudioCallback)(void*, const FlashAudio*);
typedef void (*FlashEncodeResultCallback)(void*, int);

size_t flash_platform_display_count(void);
int flash_platform_display(size_t index, FlashDisplay* out);
int flash_platform_start(uint32_t display, uint32_t width, uint32_t height, uint32_t fps,
    uint32_t bitrate_kbps, void* context, FlashPacketCallback packet,
    FlashAudioCallback audio, FlashEncodeResultCallback encode_result,
    char* error, size_t error_len);
/* Joins both producer threads before returning; callbacks may then be freed. */
void flash_platform_stop(void);
void flash_platform_status(FlashPlatformStatus* out);
int flash_platform_write_clip(const char* clips_dir, const char* game,
    const FlashPacket* packets, size_t packet_count, const FlashAudio* audio, size_t audio_count,
    uint32_t width, uint32_t height, uint32_t fps, char* path, size_t path_len,
    char* error, size_t error_len);
void flash_platform_set_capture_window(uint32_t pid);

#ifdef __cplusplus
}
#endif
