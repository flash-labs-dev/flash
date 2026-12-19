#include "../src/platform/linux/x11.h"

int main() {
    setenv("DISPLAY", ":123", 1);
    unsetenv("WAYLAND_DISPLAY");
    setenv("XDG_SESSION_TYPE", "x11", 1);
    if (!flash::UseX11()) return 1;
    setenv("WAYLAND_DISPLAY", "wayland-0", 1);
    if (flash::UseX11()) return 2;
    unsetenv("WAYLAND_DISPLAY");
    setenv("XDG_SESSION_TYPE", "wayland", 1);
    return flash::UseX11() ? 3 : 0;
}
