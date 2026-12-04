#include "../include/flash_engine.h"
#include "core/platform.h"
#include <cstdio>
#include <mutex>
#include <string>
#include <vector>

using namespace flash;
namespace {
std::mutex stateMutex, encodeMutex;
std::shared_ptr<VideoSource> video;
std::unique_ptr<AudioSource> audio;
std::unique_ptr<Encoder> encoder;
std::string lastError;

void Copy(char* out, size_t len, const std::string& value) {
    if (out && len) std::snprintf(out, len, "%s", value.c_str());
}
int Fail(char* error, size_t len, const std::string& message) {
    Copy(error, len, message);
    std::lock_guard lock(stateMutex);
    lastError = message;
    return -1;
}
}

extern "C" size_t flash_platform_display_count(void) {
    try { return ListPlatformDisplays().size(); } catch (...) { return 0; }
}
extern "C" int flash_platform_display(size_t index, FlashDisplay* out) {
    if (!out) return -1;
    try {
        const auto displays = ListPlatformDisplays();
        if (index >= displays.size()) return -1;
        const auto& d = displays[index];
        *out = {};
        out->id = d.id; out->width = d.width; out->height = d.height;
        out->refresh_hz = d.refreshHz; out->is_primary = d.isPrimary;
        Copy(out->name, sizeof out->name, d.name);
        return 0;
    } catch (...) { return -1; }
}
extern "C" int flash_platform_start(uint32_t display, uint32_t width, uint32_t height,
    uint32_t fps, uint32_t bitrate_kbps, void* context, FlashPacketCallback packet,
    FlashAudioCallback audio_callback, FlashEncodeResultCallback encode_result,
    char* error, size_t error_len) {
    flash_platform_stop();
    try {
        auto nextVideo = CreateVideoSource();
        if (!nextVideo->Initialize(fps, width, height, display))
            return Fail(error, error_len, "capture initialization failed");
        EncoderConfig config; config.width = width; config.height = height;
        config.fps = fps; config.bitrate = bitrate_kbps * 1000;
        auto nextEncoder = CreateEncoder(config);
        if (!nextEncoder) return Fail(error, error_len, "no H.264 encoder initialized");
        auto nextAudio = CreateAudioSource(); nextAudio->Initialize();
        {
            std::scoped_lock lock(stateMutex, encodeMutex);
            lastError.clear();
            video = std::move(nextVideo); encoder = std::move(nextEncoder);
            audio = std::move(nextAudio);
        }
        const bool started = video->Start([=](const FrameData& frame) {
            std::vector<EncodedPacket> packets;
            std::lock_guard lock(encodeMutex);
            if (!encoder) return;
            const bool ok = encoder->EncodeFrame(frame, packets);
            if (encode_result) encode_result(context, ok);
            for (const auto& p : packets) {
                FlashPacket view{p.data.data(), p.data.size(), p.pts_us, p.dts_us,
                    p.duration_us, p.isKeyframe};
                if (packet) packet(context, &view);
            }
        });
        if (!started) { flash_platform_stop(); return Fail(error, error_len, "failed to start capture"); }
        audio->Start([=](const AudioData& p) {
            if (!p.samples || !p.frameCount || !p.channels) return;
            FlashAudio view{p.samples, p.frameCount, p.channels, p.sampleRate,
                p.timestamp_us, p.sourceId.c_str()};
            if (audio_callback) audio_callback(context, &view);
        });
        return 0;
    } catch (const std::exception& e) {
        flash_platform_stop();
        return Fail(error, error_len, e.what());
    }
}
extern "C" void flash_platform_stop(void) {
    std::shared_ptr<VideoSource> v; AudioSource* a;
    { std::lock_guard lock(stateMutex); v = video; a = audio.get(); }
    if (v) v->Stop();
    if (a) a->Stop();
    std::scoped_lock lock(stateMutex, encodeMutex);
    encoder.reset(); video.reset(); audio.reset();
}
extern "C" void flash_platform_status(FlashPlatformStatus* out) {
    if (!out) return;
    std::scoped_lock lock(stateMutex, encodeMutex);
    *out = {};
    out->recording = video && video->IsCapturing();
    out->healthy = out->recording && video->IsHealthy();
    out->pending = video && video->IsPending();
    Copy(out->error, sizeof out->error, video ? video->GetCaptureError() : lastError);
    Copy(out->backend, sizeof out->backend, video ? video->GetCaptureBackend() : "none");
    Copy(out->encoder, sizeof out->encoder, encoder ? encoder->GetName() : "none");
}
extern "C" int flash_platform_write_clip(const char* clips_dir, const char* game,
    const FlashPacket* packets, size_t packet_count, const FlashAudio* sound, size_t audio_count,
    uint32_t width, uint32_t height, uint32_t fps, char* path, size_t path_len,
    char* error, size_t error_len) {
    try {
        std::vector<EncodedPacket> videoPackets;
        videoPackets.reserve(packet_count);
        for (size_t i = 0; i < packet_count; ++i) {
            const auto& p = packets[i];
            EncodedPacket owned;
            owned.data.assign(p.data, p.data + p.len);
            owned.pts_us = p.pts_us; owned.dts_us = p.dts_us;
            owned.duration_us = p.duration_us; owned.isKeyframe = p.keyframe;
            videoPackets.push_back(std::move(owned));
        }
        std::vector<AudioData> audioViews;
        audioViews.reserve(audio_count);
        for (size_t i = 0; i < audio_count; ++i) {
            const auto& p = sound[i];
            audioViews.push_back({const_cast<float*>(p.samples), p.frame_count, p.channels,
                p.sample_rate, p.timestamp_us, p.source_id ? p.source_id : ""});
        }
        auto muxer = CreateClipMuxer();
        const std::string name = game && *game ? game : "Unknown";
        const auto out = muxer->GenerateClipPath(clips_dir, name);
        const auto meta = muxer->Write(out, videoPackets, audioViews, width, height, fps, name);
        Copy(path, path_len, meta.filePath);
        return 0;
    } catch (const std::exception& e) { return Fail(error, error_len, e.what()); }
}
extern "C" void flash_platform_set_capture_window(uint32_t pid) { SetCaptureWindowPid(pid); }
