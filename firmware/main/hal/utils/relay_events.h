#pragma once

#include "mqtt.h"
#include "network_interface.h"
#include <atomic>
#include <memory>
#include <mutex>
#include <set>

// Retain the app's existing publish/subscribe interface over authenticated WSS.
// This is a relay event protocol, not an implementation of MQTT over WebSocket.
class RelayEvents : public Mqtt {
public:
    RelayEvents(NetworkInterface* network, std::string origin, std::string device_id);
    ~RelayEvents() override;
    bool Connect(std::string address, int port, std::string client_id, std::string username,
                 std::string password) override;
    void Disconnect() override;
    bool Publish(std::string topic, std::string payload, int qos = 0) override;
    bool Subscribe(std::string topic, int qos = 0) override;
    bool Unsubscribe(std::string topic) override;
    bool IsConnected() override;
    int GetLastError() override;

private:
    NetworkInterface* network_;
    std::string origin_;
    std::string device_id_;
    std::mutex mutex_;
    std::shared_ptr<WebSocket> socket_;
    std::set<std::string> subscriptions_;
    std::atomic<uint32_t> generation_{0};
    std::atomic<bool> connected_{false};
    std::atomic<int> last_error_{0};
};
