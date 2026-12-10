#pragma once

#include <filesystem>

namespace flash {
// Move the MP4 index ahead of media data and update chunk offsets in a staged file.
void FastStartMp4(const std::filesystem::path& path);
}
