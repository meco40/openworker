/* AudioWorklet. The first sample of every block shares the AudioContext clock. */
/* global AudioWorkletProcessor, currentFrame, registerProcessor */
class PairedAudio extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) {
      const samples = Int16Array.from(channel, (value) =>
        Math.round(Math.max(-1, Math.min(1, value)) * 32767),
      );
      this.port.postMessage({ start: currentFrame, samples }, [samples.buffer]);
    }
    return true;
  }
}
registerProcessor('paired-audio', PairedAudio);
