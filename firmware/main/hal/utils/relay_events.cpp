#include "relay_events.h"
#include "relay_endpoint.h"
#include <ArduinoJson.hpp>

namespace {
// These IDs belong to the board's existing network interface, not GPIO pins.
constexpr int events_connection_id = 4;
constexpr size_t websocket_receive_buffer_bytes = 8 * 1024;
constexpr size_t output_envelope_limit_bytes = 16 * 1024;
constexpr size_t publication_payload_limit_bytes = 24000;
constexpr size_t publication_envelope_limit_bytes = 32 * 1024;
} // namespace

RelayEvents::RelayEvents(NetworkInterface* network, std::string origin, std::string device_id)
    : network_(network), origin_(std::move(origin)), device_id_(std::move(device_id))
{
}

RelayEvents::~RelayEvents()
{
    Disconnect();
}

bool RelayEvents::Connect(std::string, int, std::string client_id, std::string username, std::string password)
{
    Disconnect();
    const auto url = relay_endpoint::websocket(origin_, "/device/events");
    if (!network_ || url.empty() || username != "stackchan-device" || !relay_endpoint::valid_token(password)) return false;
    auto created = network_->CreateWebSocket(events_connection_id);
    if (!created) return false;
    auto socket = std::shared_ptr<WebSocket>(std::move(created));
    const auto generation = ++generation_;
    socket->SetHeader("Device-Id", device_id_.c_str());
    socket->SetHeader("Client-Id", client_id.c_str());
    const auto authorization = "Bearer " + password;
    socket->SetHeader("Authorization", authorization.c_str());
    socket->SetReceiveBufferSize(websocket_receive_buffer_bytes);
    socket->OnConnected([this, generation]() {
        if (generation != generation_) return;
        connected_ = true;
        if (on_connected_callback_) on_connected_callback_();
    });
    socket->OnDisconnected([this, generation]() {
        if (generation != generation_) return;
        if (connected_.exchange(false) && on_disconnected_callback_) on_disconnected_callback_();
    });
    socket->OnError([this, generation](int error) {
        if (generation != generation_) return;
        last_error_ = error;
        if (on_error_callback_) on_error_callback_("Remote relay connection failed");
    });
    socket->OnData([this, generation](const char* data, size_t len, bool binary) {
        if (generation != generation_ || binary || len > output_envelope_limit_bytes) return;
        ArduinoJson::JsonDocument document;
        if (ArduinoJson::deserializeJson(document, data, len)) return;
        if (!document["topic"].is<const char*>() || !document["payload"].is<const char*>()) return;
        const std::string topic = document["topic"].as<const char*>();
        const std::string payload = document["payload"].as<const char*>();
        bool subscribed;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            subscribed = subscriptions_.count(topic) != 0;
        }
        if (generation == generation_ && subscribed && on_message_callback_) on_message_callback_(topic, payload);
    });
    {
        std::lock_guard<std::mutex> lock(mutex_);
        socket_ = socket;
    }
    return socket->Connect(url.c_str()) && generation == generation_ && connected_;
}

void RelayEvents::Disconnect()
{
    ++generation_;
    std::shared_ptr<WebSocket> previous;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        previous = std::move(socket_);
        subscriptions_.clear();
    }
    const bool was_connected = connected_.exchange(false);
    if (previous) previous->Close();
    previous.reset();
    if (was_connected && on_disconnected_callback_) on_disconnected_callback_();
}

bool RelayEvents::Publish(std::string topic, std::string payload, int qos)
{
    if (!connected_ || qos != 0 || payload.size() > publication_payload_limit_bytes ||
        (topic != "nukoevi/device/stackchan/state" && topic != "nukoevi/input/text")) return false;
    ArduinoJson::JsonDocument document;
    document["topic"] = topic;
    document["payload"] = payload;
    std::string frame;
    ArduinoJson::serializeJson(document, frame);
    // JSON escaping can enlarge a valid payload. Apply the relay's envelope
    // limit after serialization as well as its raw payload limit above.
    if (frame.size() > publication_envelope_limit_bytes) return false;
    std::shared_ptr<WebSocket> socket;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        socket = socket_;
    }
    return socket && socket->IsConnected() && socket->Send(frame);
}

bool RelayEvents::Subscribe(std::string topic, int qos)
{
    if (qos != 0 || topic != "nukoevi/output/text") return false;
    std::lock_guard<std::mutex> lock(mutex_);
    subscriptions_.insert(std::move(topic));
    return connected_;
}

bool RelayEvents::Unsubscribe(std::string topic)
{
    std::lock_guard<std::mutex> lock(mutex_);
    subscriptions_.erase(topic);
    return true;
}

bool RelayEvents::IsConnected() { return connected_; }
int RelayEvents::GetLastError() { return last_error_; }
