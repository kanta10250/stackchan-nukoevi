// Match Xiaozhi's existing device decoder; TTS providers convert into this format.
export const speechAudio = {
  sampleRateHz: 16000,
  channels: 1,
  pcmBitsPerSample: 16,
  opusFrameMs: 60,
  opusBitRateBps: 24000,
} as const;

// Hard memory limits remain in force even when the engine responds before its
// timeout. The encoder owns one deadline for the whole streamed reply.
export const speechLimits = {
  textBytes: 24000,
  pcmBytes: 16 * 1024 * 1024,
  encodedBytes: 2 * 1024 * 1024,
  encoderTimeoutMs: 60 * 1000,
} as const;
