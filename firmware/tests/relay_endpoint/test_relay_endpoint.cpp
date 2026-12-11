#include "hal/utils/relay_endpoint.h"
#include <cassert>
#include <string>

int main()
{
    const std::string origin = "https://stackchan-server.example.ts.net:8443";
    assert(relay_endpoint::websocket(origin, "/audio") == "wss://stackchan-server.example.ts.net:8443/audio");
    assert(relay_endpoint::websocket(origin, "/device/events") == "wss://stackchan-server.example.ts.net:8443/device/events");
    for (const std::string value : {"http://example.com", "https://name:secret@example.com", "https://example.com/health",
             "https://example.com?token=secret", "https://example.com:0", "https://example.com:65536",
             "https://example.com:8443:443", "https://example..com", "https://-example.com", "https://example.com:\r\n"}) {
        assert(!relay_endpoint::valid_origin(value));
        assert(relay_endpoint::websocket(value, "/audio").empty());
    }
    assert(relay_endpoint::websocket(origin, "/health").empty());
    assert(relay_endpoint::valid_token(std::string(32, 'a')));
    assert(relay_endpoint::valid_token(std::string(128, '_')));
    for (const std::string& token : {std::string(31, 'a'), std::string(129, 'a'), std::string(32, 'a') + "\r\nInjected: value"}) {
        assert(!relay_endpoint::valid_token(token));
    }
}
