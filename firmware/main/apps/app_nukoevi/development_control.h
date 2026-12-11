#pragma once

#include <cstdint>

namespace development_control {

enum class Action { Status, Arm, Cancel, Disarm };
enum class Result { Checking, Ready, Armed, AwaitingVoice, Busy, NotReady, Unavailable, Cancelled };

// Accessed under the transport's mutex. A new screen cannot reuse an old
// request until that request and any required disarm have completed.
class Lifecycle {
public:
    void open()
    {
        active_ = true;
        ++generation_;
    }
    void close()
    {
        active_ = false;
        ++generation_;
        cleanup_ = true;
    }
    bool start(uint32_t& generation)
    {
        if (!active_ || busy_ || cleanup_) return false;
        busy_      = true;
        generation = generation_;
        return true;
    }
    bool startCleanup()
    {
        if (busy_ || !cleanup_) return false;
        busy_ = true;
        return true;
    }
    bool takeCleanup()
    {
        const bool needed = cleanup_;
        cleanup_          = false;
        return needed;
    }
    void retryCleanup()
    {
        cleanup_ = true;
    }
    bool accepts(uint32_t generation) const
    {
        return active_ && generation_ == generation && !cleanup_;
    }
    void finish()
    {
        busy_ = false;
    }
    bool busy() const
    {
        return busy_ || cleanup_;
    }

private:
    uint32_t generation_ = 0;
    bool active_         = false;
    bool busy_           = false;
    bool cleanup_        = false;
};

void open();
void close();
bool request(Action action);
bool takeResult(Result& result);
bool busy();
void poll();

}  // namespace development_control
