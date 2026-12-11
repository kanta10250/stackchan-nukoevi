#pragma once
#include <cstdint>

namespace battery_status {

// AXP2101 register layout, as used by the existing board PMIC driver. Keep
// register addresses/masks separate from policy such as power-save timeouts.
constexpr uint8_t power_status_register = 0x01;
constexpr uint8_t battery_percentage_register = 0xA4;
constexpr uint8_t current_direction_mask = 0b01100000;
constexpr uint8_t current_direction_shift = 5;
constexpr uint8_t charge_state_mask = 0b00000111;
constexpr uint8_t charge_done_state = 0b00000100;
constexpr uint8_t charging_direction = 1;
constexpr uint8_t discharging_direction = 2;
constexpr uint8_t maximum_percentage = 100;

struct Status {
    int level           = 0;
    bool charging       = false;
    bool discharging    = false;
    bool external_power = false;
};

template <typename Reader>
bool read(Reader reader, Status& output)
{
    uint8_t power = 0, level = 0;
    if (!reader(power_status_register, power) || !reader(battery_percentage_register, level) ||
        level > maximum_percentage) return false;
    const int direction = (power & current_direction_mask) >> current_direction_shift;
    const bool charged  = (power & charge_state_mask) == charge_done_state;
    // Publish a complete sample only after both transactions succeed.
    output = {level, direction == charging_direction, direction == discharging_direction,
              direction != discharging_direction || charged};
    return true;
}

}  // namespace battery_status
