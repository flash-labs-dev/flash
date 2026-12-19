#pragma once
#include "../../core/video_source.h"
#include <xcb/randr.h>
#include <cstdlib>
#include <memory>
#include <stdexcept>

namespace flash {
inline bool UseX11() {
    const auto session = std::getenv("XDG_SESSION_TYPE");
    return std::getenv("DISPLAY") && !std::getenv("WAYLAND_DISPLAY") &&
           (!session || std::string(session) == "x11");
}

class XScreen {
    int index_ = 0;
    std::unique_ptr<xcb_connection_t, decltype(&xcb_disconnect)> connection_{
        xcb_connect(nullptr, &index_), xcb_disconnect};
    xcb_screen_t* screen_ = nullptr;
public:
    XScreen() {
        if (xcb_connection_has_error(connection_.get())) return;
        auto screens = xcb_setup_roots_iterator(xcb_get_setup(connection_.get()));
        while (screens.rem && index_-- > 0) xcb_screen_next(&screens);
        if (screens.rem) screen_ = screens.data;
    }

    std::vector<DisplayInfo> Displays() {
        if (!screen_) return {};
        auto c = connection_.get();
        std::vector<DisplayInfo> result;
        auto monitors = xcb_randr_get_monitors_reply(c, xcb_randr_get_monitors(c, screen_->root, 1), nullptr);
        if (monitors) {
            for (auto it = xcb_randr_get_monitors_monitors_iterator(monitors); it.rem; xcb_randr_monitor_info_next(&it)) {
                const auto& m = *it.data;
                if (!m.width || !m.height) continue;
                auto id = static_cast<uint32_t>(result.size());
                result.push_back({id, "Monitor " + std::to_string(id + 1), m.width, m.height,
                                  bool(m.primary), 0, m.x, m.y});
            }
            free(monitors);
        }
        if (result.empty()) result.push_back({0, "X11 screen", screen_->width_in_pixels, screen_->height_in_pixels, true, 0});
        return result;
    }

    bool Grab(const DisplayInfo& d, int64_t timestamp, const FrameCallback& deliver) {
        if (!screen_) return false;
        auto c = connection_.get();
        auto request = xcb_get_image(c, XCB_IMAGE_FORMAT_Z_PIXMAP, screen_->root,
                                     d.x, d.y, d.width, d.height, ~0u);
        std::unique_ptr<xcb_get_image_reply_t, decltype(&free)> image{
            xcb_get_image_reply(c, request, nullptr), free};
        if (!image || (image->depth != 24 && image->depth != 32) ||
            xcb_get_image_data_length(image.get()) != int64_t(d.width) * d.height * 4) return false;
        deliver({xcb_get_image_data(image.get()), d.width, d.height, d.width * 4, timestamp});
        return true;
    }
};
}
