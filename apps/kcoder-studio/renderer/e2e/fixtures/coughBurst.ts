// A short aspiration followed by a raspy, modulated, pitched decay.
// This is deterministic synthetic input, not a recording of a person.
export function coughBurst(decay: number, pitch: number, gain: number) {
  let seed = 43
  let filtered = 0
  return Float32Array.from({ length: 4800 }, (_, i) => {
    const t = i / 16000
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    const noise = seed / 2 ** 31 - 1
    filtered = 0.8 * filtered + 0.2 * noise
    const phase = 2 * Math.PI * (pitch * (t - 0.5 * t * t) + 0.2 * Math.sin(8 * Math.PI * t))
    const harmonics =
      Math.sin(phase) +
      0.68 * Math.sin(phase * 3) +
      0.37 * Math.sin(phase * 7) +
      0.22 * Math.sin(phase * 11)
    const burst =
      0.18 * noise * Math.exp(-t / 0.023) +
      Math.exp(-t / decay) * (0.13 * filtered + 0.3 * harmonics * (1 - Math.exp(-t / 0.035)))
    return gain * (1 + 0.45 * Math.sin(24 * Math.PI * t)) * burst
  })
}
