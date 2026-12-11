#pragma once

namespace view {

class BottomSwipe {
public:
    // Tuned for the 320x240 touch panel: start near the edge, then travel far
    // enough to reject taps while allowing the short swipe used by Home.
    static constexpr int activation_strip_height_px = 32;
    static constexpr int minimum_upward_travel_px = 24;

    void press(int x, int y, int height)
    {
        _tracking = height > 0 && x >= 0 && y >= 0 && y < height && y >= height - activation_strip_height_px;
        _start_x  = x;
        _start_y  = y;
    }

    bool release(int x, int y)
    {
        const bool tracking = _tracking;
        reset();
        const int up     = _start_y - y;
        const int across = x >= _start_x ? x - _start_x : _start_x - x;
        return tracking && x >= 0 && y >= 0 && up >= minimum_upward_travel_px && up > across;
    }

    void reset()
    {
        _tracking = false;
    }

private:
    bool _tracking                     = false;
    int _start_x                       = 0;
    int _start_y                       = 0;
};

}  // namespace view
