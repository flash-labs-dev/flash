#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <vector>

namespace flash {

struct WeightedFrame {
    size_t index;
    float weight;
};

// The shutter is 1.5 output frames wide. Timestamp based selection also
// handles uneven source cadence and duplicate/missing source frames.
inline std::vector<WeightedFrame> FrameWindow(const std::vector<int64_t>& timesUs,
                                               int64_t centerUs, uint32_t outputFps = 60) {
    if (timesUs.empty() || !outputFps) return {};
    const double halfWidth = 750000.0 / outputFps;
    const double sigma = halfWidth / 1.5;
    std::vector<WeightedFrame> selected;
    double sum = 0;
    for (size_t i = 0; i < timesUs.size(); ++i) {
        const double distance = std::abs(static_cast<double>(timesUs[i] - centerUs));
        if (distance > halfWidth) continue;
        const double weight = std::exp(-0.5 * distance * distance / (sigma * sigma));
        selected.push_back({i, static_cast<float>(weight)});
        sum += weight;
    }
    if (selected.empty()) {
        size_t nearest = 0;
        for (size_t i = 1; i < timesUs.size(); ++i)
            if (std::abs(timesUs[i] - centerUs) < std::abs(timesUs[nearest] - centerUs)) nearest = i;
        return {{nearest, 1.0f}};
    }
    for (auto& frame : selected) frame.weight = static_cast<float>(frame.weight / sum);
    return selected;
}

} // namespace flash
