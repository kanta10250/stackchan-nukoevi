import { canonicalDeviceId } from "./device-identity";

type Peer = {
  data: { deviceId: string; kind: string };
  close(code?: number, reason?: string): void;
};

// Own one connection per device and channel. A delayed close from an older
// connection must never remove the replacement, including across LAN/WSS.
export class SocketOwners<T extends Peer> {
  private readonly peers = new Map<string, T>();

  private key(peer: T) {
    return `${canonicalDeviceId(peer.data.deviceId) || peer.data.deviceId}/${peer.data.kind}`;
  }

  claim(peer: T) {
    const key = this.key(peer);
    const previous = this.peers.get(key);
    this.peers.set(key, peer);
    if (previous && previous !== peer) previous.close(1000, "Connection replaced");
  }

  current(peer: T) {
    return this.peers.get(this.key(peer)) === peer;
  }

  release(peer: T) {
    if (this.current(peer)) this.peers.delete(this.key(peer));
  }

  close() {
    for (const peer of this.peers.values()) peer.close(1001, "Server stopping");
    this.peers.clear();
  }
}
