#pragma once

#ifdef _WIN32
#include <cstdint>
#include <memory>
#include <vector>
#include <mfidl.h>
#include <wrl/client.h>

namespace flash {

class TiktokProcessor {
public:
    TiktokProcessor(uint32_t sourceWidth, uint32_t sourceHeight, uint32_t outputWidth, uint32_t outputHeight);
    ~TiktokProcessor();
    Microsoft::WRL::ComPtr<IMFSample> Process(const std::vector<Microsoft::WRL::ComPtr<IMFSample>>& frames,
                                               const std::vector<float>& weights);
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace flash
#endif
