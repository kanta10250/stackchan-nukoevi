#pragma once
#include <string>

namespace relay_endpoint {
inline bool valid_token(const std::string& token)
{
    constexpr size_t minimum_token_chars = 32;
    constexpr size_t maximum_token_chars = 128;
    if (token.size() < minimum_token_chars || token.size() > maximum_token_chars) return false;
    for (const char c : token) {
        const bool letter_or_digit = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9');
        if (!letter_or_digit && c != '_' && c != '-') return false;
    }
    return true;
}

inline bool valid_origin(const std::string& origin)
{
    const std::string https_scheme = "https://";
    constexpr size_t maximum_origin_chars = 240;
    constexpr size_t maximum_dns_label_chars = 63;
    constexpr unsigned maximum_tcp_port = 65535;
    if (origin.compare(0, https_scheme.size(), https_scheme) != 0 || origin.size() <= https_scheme.size() ||
        origin.size() > maximum_origin_chars) return false;
    const auto authority = origin.substr(https_scheme.size());
    if (authority.find_first_of("/@?#\\ \r\n\t") != std::string::npos) return false;
    const auto colon = authority.find(':');
    const auto host = authority.substr(0, colon);
    if (host.empty() || host.front() == '.' || host.back() == '.') return false;
    size_t label_start = 0;
    for (size_t i = 0; i <= host.size(); ++i) {
        if (i == host.size() || host[i] == '.') {
            if (i == label_start || i - label_start > maximum_dns_label_chars || host[label_start] == '-' || host[i - 1] == '-') return false;
            label_start = i + 1;
        }
    }
    for (const char c : host) {
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '.' || c == '-')) return false;
    }
    if (colon != std::string::npos) {
        unsigned port = 0;
        if (colon + 1 == authority.size()) return false;
        for (size_t i = colon + 1; i < authority.size(); ++i) {
            if (authority[i] < '0' || authority[i] > '9') return false;
            port = port * 10 + static_cast<unsigned>(authority[i] - '0');
            if (port > maximum_tcp_port) return false;
        }
        if (port == 0) return false;
    }
    return true;
}
inline std::string websocket(const std::string& origin, const std::string& path)
{
    if (!valid_origin(origin) || (path != "/audio" && path != "/device/events")) return {};
    return "wss://" + origin.substr(8) + path;
}
} // namespace relay_endpoint
