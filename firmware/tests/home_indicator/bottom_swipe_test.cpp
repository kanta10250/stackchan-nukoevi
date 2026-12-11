#include "bottom_swipe.h"
#include <cassert>

int main()
{
    view::BottomSwipe swipe;
    assert(!swipe.release(160, 190));

    // A short edge swipe works; taps and small finger movement do not.
    swipe.press(160, 220, 240);
    assert(swipe.release(165, 190));
    assert(!swipe.release(165, 190));
    swipe.press(160, 210, 240);
    assert(swipe.release(160, 180));
    swipe.press(160, 235, 240);
    assert(!swipe.release(160, 235));
    swipe.press(160, 235, 240);
    assert(!swipe.release(160, 215));

    // Normal content scrolling and sideways/downward swipes stay in the app.
    swipe.press(160, 180, 240);
    assert(!swipe.release(160, 120));
    swipe.press(160, 220, 240);
    assert(!swipe.release(220, 190));
    swipe.press(160, 215, 240);
    assert(!swipe.release(160, 239));

    // Input reset or an app change must not finish a previous screen's swipe.
    swipe.press(160, 230, 240);
    swipe.reset();
    assert(!swipe.release(160, 190));
    swipe.press(160, 230, 240);
    swipe.press(160, 150, 240);
    assert(!swipe.release(160, 100));

    swipe.press(160, 319, 320);
    assert(swipe.release(160, 280));
    swipe.press(160, 239, 0);
    assert(!swipe.release(160, 190));
    swipe.press(160, 240, 240);
    assert(!swipe.release(160, 190));
    swipe.press(-1, 230, 240);
    assert(!swipe.release(160, 190));
}
