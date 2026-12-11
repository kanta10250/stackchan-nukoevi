#include "battery_status.h"
#include <cassert>

int main()
{
    battery_status::Status status;
    int calls     = 0;
    auto charging = [&](uint8_t reg, uint8_t& value) {
        calls++;
        value = reg == 0x01 ? 0b00100000 : 72;
        return true;
    };
    assert(battery_status::read(charging, status));
    assert(calls == 2 && status.level == 72 && status.charging && !status.discharging && status.external_power);

    // A partial timeout must not replace the last complete snapshot.
    assert(!battery_status::read(
        [](uint8_t reg, uint8_t& value) {
            value = 0b01000000;
            return reg == 0x01;
        },
        status));
    assert(status.level == 72 && status.charging && status.external_power);
    assert(!battery_status::read([](uint8_t, uint8_t&) { return false; }, status));
    assert(!battery_status::read(
        [](uint8_t reg, uint8_t& value) {
            value = reg == 0x01 ? 0 : 255;
            return true;
        },
        status));
    assert(status.level == 72);

    assert(battery_status::read(
        [](uint8_t reg, uint8_t& value) {
            value = reg == 0x01 ? 0b01000000 : 25;
            return true;
        },
        status));
    assert(status.level == 25 && !status.charging && status.discharging && !status.external_power);
    assert(battery_status::read(
        [](uint8_t reg, uint8_t& value) {
            value = reg == 0x01 ? 0b00000100 : 100;
            return true;
        },
        status));
    assert(status.level == 100 && !status.charging && !status.discharging && status.external_power);
}
