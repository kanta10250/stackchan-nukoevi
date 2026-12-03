export function mqttTopicAllowed(role: "device" | "relay", operation: "publish" | "subscribe", topic: string, prefix: string) {
  const devicePublish = [`${prefix}/input/text`, `${prefix}/device/stackchan/state`];
  const deviceSubscribe = [`${prefix}/output/text`, `${prefix}/output/audio/opus`, `${prefix}/debug/command`];
  return (role === "device" ? (operation === "publish" ? devicePublish : deviceSubscribe) : [...devicePublish, ...deviceSubscribe]).includes(topic);
}
