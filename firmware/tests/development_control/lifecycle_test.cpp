#include "development_control.h"
#include <cassert>

using development_control::Lifecycle;

int main()
{
    Lifecycle state;
    uint32_t first = 0, next = 0;
    assert(!state.start(first));
    state.open();
    assert(state.start(first));
    assert(!state.start(next));
    state.close();
    state.open();
    assert(!state.accepts(first));
    assert(!state.start(next));
    assert(state.takeCleanup());
    // Even after cleanup is dispatched, it still owns the active request.
    assert(state.busy());
    assert(!state.start(next));
    state.finish();
    assert(state.start(next));
    assert(next != first);
    assert(state.accepts(next));
    assert(!state.accepts(first));
    state.finish();
    state.close();
    assert(state.startCleanup());
    assert(!state.startCleanup());
    assert(state.takeCleanup());
    state.open();
    assert(!state.start(next));
    state.finish();
    assert(state.start(next));
    state.close();
    assert(state.takeCleanup());
    // Another close during the first cleanup requires one more disarm.
    state.close();
    assert(state.takeCleanup());
    assert(!state.takeCleanup());
    state.finish();
    assert(!state.start(next));
    state.open();
    state.close();
    assert(state.startCleanup());
    assert(state.takeCleanup());
    // A failed task allocation must keep the cleanup barrier for a later poll.
    state.finish();
    state.retryCleanup();
    state.open();
    assert(!state.start(next));
    assert(state.startCleanup());
    assert(state.takeCleanup());
    state.finish();
    assert(state.start(next));
}
