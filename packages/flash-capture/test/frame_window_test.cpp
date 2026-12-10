#include "../src/core/frame_window.h"
#include <cassert>
#include <cmath>
#include <vector>

int main() {
    using flash::FrameWindow;
    const auto four = FrameWindow({0, 6944, 13889, 20833, 27778}, 10417);
    assert(four.size() == 4);
    assert(std::abs(four[0].weight - four[3].weight) < .001f);
    assert(std::abs(four[1].weight - four[2].weight) < .001f);
    assert(four[1].weight > four[0].weight);
    float total = 0;
    for (auto frame : four) total += frame.weight;
    assert(std::abs(total - 1.0f) < .0001f);
    const auto slow = FrameWindow({0, 16667, 33333}, 16667);
    assert(slow.size() == 1 && slow[0].index == 1);
    const auto two = FrameWindow({0, 16667, 33333}, 8333);
    assert(two.size() == 2 && std::abs(two[0].weight - two[1].weight) < .001f);
    const auto gap = FrameWindow({0, 100000}, 49000);
    assert(gap.size() == 1 && gap[0].index == 0);
}
