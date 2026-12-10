#include "mp4_faststart.h"

#include <algorithm>
#include <array>
#include <cstdint>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

namespace flash {
namespace {
uint32_t Read32(const uint8_t* p) {
    return (static_cast<uint32_t>(p[0]) << 24) | (static_cast<uint32_t>(p[1]) << 16) |
        (static_cast<uint32_t>(p[2]) << 8) | p[3];
}
uint64_t Read64(const uint8_t* p) { return (static_cast<uint64_t>(Read32(p)) << 32) | Read32(p + 4); }
void Write32(uint8_t* p, uint32_t v) {
    p[0] = static_cast<uint8_t>(v >> 24); p[1] = static_cast<uint8_t>(v >> 16);
    p[2] = static_cast<uint8_t>(v >> 8); p[3] = static_cast<uint8_t>(v);
}
void Write64(uint8_t* p, uint64_t v) { Write32(p, static_cast<uint32_t>(v >> 32)); Write32(p + 4, static_cast<uint32_t>(v)); }
struct Atom { uint64_t start, size; uint32_t header; std::array<uint8_t, 4> type; };
Atom Parse(const uint8_t* data, uint64_t at, uint64_t end) {
    if (end - at < 8) throw std::runtime_error("MP4 box is truncated");
    const uint32_t shortSize = Read32(data + at);
    uint32_t header = 8;
    uint64_t size = shortSize;
    if (shortSize == 1) {
        if (end - at < 16) throw std::runtime_error("MP4 large box is truncated");
        size = Read64(data + at + 8); header = 16;
    } else if (shortSize == 0) size = end - at;
    if (size < header || size > end - at) throw std::runtime_error("MP4 box size is invalid");
    return {at, size, header, {data[at + 4], data[at + 5], data[at + 6], data[at + 7]}};
}
bool Is(const Atom& atom, const char* type) {
    return atom.type[0] == type[0] && atom.type[1] == type[1] &&
        atom.type[2] == type[2] && atom.type[3] == type[3];
}
void FixOffsets(std::vector<uint8_t>& moov, uint64_t begin, uint64_t end,
                uint64_t insertion, uint64_t originalMoov, uint64_t shift, size_t& count) {
    for (uint64_t at = begin; at < end;) {
        const Atom box = Parse(moov.data(), at, end);
        if (Is(box, "stco") || Is(box, "co64")) {
            const bool large = Is(box, "co64");
            const uint64_t body = at + box.header;
            if (box.size < box.header + 8) throw std::runtime_error("MP4 offset table is truncated");
            const uint32_t entries = Read32(moov.data() + body + 4);
            const uint64_t step = large ? 8 : 4;
            if (entries > (box.size - box.header - 8) / step) throw std::runtime_error("MP4 offset table is invalid");
            for (uint32_t i = 0; i < entries; ++i) {
                uint8_t* location = moov.data() + body + 8 + i * step;
                const uint64_t old = large ? Read64(location) : Read32(location);
                if (old >= insertion && old < originalMoov) {
                    if (old > (large ? (std::numeric_limits<uint64_t>::max)()
                                     : (std::numeric_limits<uint32_t>::max)()) - shift)
                        throw std::runtime_error("MP4 chunk offset overflows after index move");
                    if (large) Write64(location, old + shift); else Write32(location, static_cast<uint32_t>(old + shift));
                }
                ++count;
            }
        } else if (Is(box, "trak") || Is(box, "mdia") || Is(box, "minf") || Is(box, "stbl")) {
            FixOffsets(moov, at + box.header, at + box.size, insertion, originalMoov, shift, count);
        }
        at += box.size;
    }
}
void CopyRange(std::ifstream& source, std::ofstream& target, uint64_t begin, uint64_t size) {
    source.seekg(static_cast<std::streamoff>(begin));
    std::array<char, 1 << 20> buffer{};
    while (size) {
        const auto chunk = static_cast<std::streamsize>((std::min)(size, static_cast<uint64_t>(buffer.size())));
        source.read(buffer.data(), chunk);
        if (source.gcount() != chunk) throw std::runtime_error("could not read staged MP4");
        target.write(buffer.data(), chunk);
        if (!target) throw std::runtime_error("could not write fast-start MP4");
        size -= static_cast<uint64_t>(chunk);
    }
}
}

void FastStartMp4(const std::filesystem::path& path) {
    std::ifstream source(path, std::ios::binary | std::ios::ate);
    if (!source) throw std::runtime_error("could not open staged MP4 for index relocation");
    const uint64_t fileSize = static_cast<uint64_t>(source.tellg());
    std::vector<Atom> root;
    for (uint64_t at = 0; at < fileSize;) {
        uint8_t head[16]{};
        source.seekg(static_cast<std::streamoff>(at)); source.read(reinterpret_cast<char*>(head), 8);
        if (!source) throw std::runtime_error("could not read MP4 box header");
        if (Read32(head) == 1) {
            source.read(reinterpret_cast<char*>(head + 8), 8);
            if (!source) throw std::runtime_error("could not read large MP4 box header");
        }
        const Atom atom = Parse(head, 0, Read32(head) == 1 ? Read64(head + 8) :
            Read32(head) == 0 ? fileSize - at : Read32(head));
        if (atom.size > fileSize - at) throw std::runtime_error("MP4 root box exceeds file");
        root.push_back({at, atom.size, atom.header, atom.type});
        at += atom.size;
    }
    const Atom* ftyp = nullptr; const Atom* moov = nullptr; const Atom* mdat = nullptr;
    for (const auto& atom : root) {
        if (Is(atom, "ftyp")) ftyp = &atom;
        if (Is(atom, "moov")) moov = &atom;
        if (Is(atom, "mdat")) mdat = &atom;
    }
    if (!ftyp || !moov || !mdat || ftyp->start != 0)
        throw std::runtime_error("MP4 cannot be indexed at the front");
    if (moov->start < mdat->start) return;
    if (moov->size > 128ull * 1024 * 1024) throw std::runtime_error("MP4 index is too large");
    std::vector<uint8_t> index(static_cast<size_t>(moov->size));
    source.seekg(static_cast<std::streamoff>(moov->start));
    source.read(reinterpret_cast<char*>(index.data()), static_cast<std::streamsize>(index.size()));
    if (!source) throw std::runtime_error("could not read MP4 index");
    size_t chunks = 0;
    FixOffsets(index, moov->header, moov->size, ftyp->size, moov->start, moov->size, chunks);
    if (!chunks) throw std::runtime_error("MP4 index has no chunk offsets");
    const auto temporary = std::filesystem::path(path.wstring() + L".fast.mp4");
    struct Cleanup { std::filesystem::path path; ~Cleanup() { std::error_code ignored; std::filesystem::remove(path, ignored); } } cleanup{temporary};
    std::ofstream target(temporary, std::ios::binary | std::ios::trunc);
    if (!target) throw std::runtime_error("could not create fast-start MP4");
    CopyRange(source, target, 0, ftyp->size);
    target.write(reinterpret_cast<const char*>(index.data()), static_cast<std::streamsize>(index.size()));
    for (const auto& atom : root) {
        if (&atom != ftyp && &atom != moov) CopyRange(source, target, atom.start, atom.size);
    }
    target.close(); source.close();
    if (!target) throw std::runtime_error("could not finish fast-start MP4");
    std::filesystem::remove(path);
    std::filesystem::rename(temporary, path);
}
} // namespace flash
