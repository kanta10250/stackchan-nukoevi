#pragma once

#include <settings.h>

// Provisioning needs controller RAM before the conversation audio/network tasks
// start. Persist only a one-shot destination, never Wi-Fi credentials here.
class ProvisioningBoot {
public:
    bool ConsumeRequest()
    {
        if (_loaded) {
            return _active;
        }
        {
            Settings settings("app_config", false);
            _active = settings.GetBool("wifi_boot", false);
        }
        if (_active) {
            Settings settings("app_config", true);
            settings.SetBool("wifi_boot", false);
        }
        _loaded = true;
        return _active;
    }

    void Request()
    {
        if (_requested) {
            return;
        }
        Settings settings("app_config", true);
        settings.SetBool("wifi_boot", true);
        _requested = true;
    }

    bool IsActive() const { return _active; }

private:
    bool _loaded = false;
    bool _active = false;
    bool _requested = false;
};
