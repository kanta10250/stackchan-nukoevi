#pragma once
#include <cassert>
#include <map>
#include <string>
#include <utility>

class Settings {
public:
    inline static std::map<std::pair<std::string, std::string>, bool> values;
    inline static unsigned writes = 0;

    Settings(const std::string& ns, bool writable) : ns_(ns), writable_(writable) {}
    bool GetBool(const std::string& key, bool fallback = false)
    {
        auto found = values.find({ns_, key});
        return found == values.end() ? fallback : found->second;
    }
    void SetBool(const std::string& key, bool value)
    {
        assert(writable_);
        values[{ns_, key}] = value;
        ++writes;
    }
    static void Reset() { values.clear(); writes = 0; }

private:
    std::string ns_;
    bool writable_;
};
