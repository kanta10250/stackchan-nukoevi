#include "development_control.h"
#include <ArduinoJson.hpp>
#include <board.h>
#include <hal/hal.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <mutex>
#include <string>

namespace development_control {
namespace {
std::mutex mutex;
Lifecycle lifecycle;
Result result               = Result::Checking;
bool updated                = false;
Action pending              = Action::Status;
uint32_t pending_generation = 0;
uint32_t cleanup_deadline   = 0;

Result send(Action action)
{
    if (GetHAL().getWifiStatus() == WifiStatus::None) return Result::Unavailable;
    auto network = Board::GetInstance().GetNetwork();
    if (!network) return Result::Unavailable;
    auto http = network->CreateHttp(4);
    if (!http) return Result::Unavailable;
    http->SetTimeout(4000);
    http->SetKeepAlive(false);
    http->SetHeader("Authorization", std::string("Bearer ") + CONFIG_NUKOEVI_RELAY_TOKEN);
    http->SetHeader("Device-Id", GetHAL().getFactoryMacString());
    if (action != Action::Status) {
        const char* name = action == Action::Arm ? "arm" : action == Action::Cancel ? "cancel" : "disarm";
        http->SetHeader("Content-Type", "application/json");
        http->SetContent(std::string("{\"action\":\"") + name + "\"}");
    }
    const std::string url = std::string("http://") + CONFIG_NUKOEVI_RELAY_HOST + ":18080/device/development";
    if (!http->Open(action == Action::Status ? "GET" : "POST", url)) return Result::Unavailable;
    const int status = http->GetStatusCode();
    std::string body;
    char buffer[128];
    const uint32_t started = GetHAL().millis();
    while (body.size() <= 512 && GetHAL().millis() - started < 4000) {
        const int count = http->Read(buffer, sizeof(buffer));
        if (count < 0) {
            http->Close();
            return Result::Unavailable;
        }
        if (count == 0) break;
        body.append(buffer, count);
    }
    http->Close();
    if (body.size() > 512 || GetHAL().millis() - started >= 4000) return Result::Unavailable;
    if (status == 409) return Result::Busy;
    if (status == 503) return Result::NotReady;
    if (status != 200) return Result::Unavailable;
    ArduinoJson::JsonDocument doc;
    if (ArduinoJson::deserializeJson(doc, body) || !doc["ready"].is<bool>() || !doc["armed"].is<bool>())
        return Result::Unavailable;
    if (doc["armed"].as<bool>()) return action == Action::Arm ? Result::Armed : Result::AwaitingVoice;
    if (action == Action::Cancel) return Result::Cancelled;
    if (!doc["ready"].as<bool>()) return Result::NotReady;
    return doc["busy"].is<bool>() && doc["busy"].as<bool>() ? Result::Busy : Result::Ready;
}

void worker(void*)
{
    Action action;
    uint32_t generation;
    {
        std::lock_guard<std::mutex> lock(mutex);
        action     = pending;
        generation = pending_generation;
    }
    while (true) {
        const Result response = send(action);
        {
            std::lock_guard<std::mutex> lock(mutex);
            if (action != Action::Disarm && lifecycle.accepts(generation)) {
                result  = response;
                updated = true;
            }
            if (action == Action::Arm && response != Result::Armed) {
                // A lost arm response has an unknown server-side outcome.
                // Clear it before a normal microphone turn can be admitted.
                lifecycle.retryCleanup();
                cleanup_deadline = GetHAL().millis() + 75000;
            }
            if (lifecycle.takeCleanup()) {
                // A late arm must be undone before another input is admitted.
                action = Action::Disarm;
            } else if (action != Action::Disarm || response == Result::NotReady ||
                       static_cast<int32_t>(GetHAL().millis() - cleanup_deadline) >= 0) {
                lifecycle.finish();
                break;
            }
        }
        // Never hold the UI-visible mutex during network retry or waiting.
        vTaskDelay(pdMS_TO_TICKS(500));
    }
    vTaskDelete(nullptr);
}

bool startWorker()
{
    if (xTaskCreate(worker, "yonaro_control", 6144, nullptr, 3, nullptr) == pdPASS) return true;
    lifecycle.finish();
    if (pending == Action::Disarm) lifecycle.retryCleanup();
    result  = Result::Unavailable;
    updated = true;
    return false;
}
}  // namespace

void open()
{
    std::lock_guard<std::mutex> lock(mutex);
    lifecycle.open();
    updated = false;
}

void close()
{
    std::lock_guard<std::mutex> lock(mutex);
    lifecycle.close();
    // Includes the relay's 60 s reservation and its bounded admission request.
    cleanup_deadline = GetHAL().millis() + 75000;
    updated          = false;
    if (lifecycle.startCleanup()) {
        lifecycle.takeCleanup();
        pending = Action::Disarm;
        startWorker();
    }
}

bool request(Action action)
{
    std::lock_guard<std::mutex> lock(mutex);
    if (!lifecycle.start(pending_generation)) return false;
    pending = action;
    result  = Result::Checking;
    updated = true;
    return startWorker();
}

bool takeResult(Result& value)
{
    std::lock_guard<std::mutex> lock(mutex);
    if (!updated) return false;
    value   = result;
    updated = false;
    return true;
}

bool busy()
{
    std::lock_guard<std::mutex> lock(mutex);
    return lifecycle.busy();
}

void poll()
{
    std::lock_guard<std::mutex> lock(mutex);
    if (lifecycle.startCleanup()) {
        lifecycle.takeCleanup();
        if (static_cast<int32_t>(GetHAL().millis() - cleanup_deadline) >= 0) {
            lifecycle.finish();
            return;
        }
        pending = Action::Disarm;
        startWorker();
    }
}
}  // namespace development_control
