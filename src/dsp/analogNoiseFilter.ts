// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * ADC clock-noise filter: a host-side comb of zero-phase notches on the analog group's
 * reconstructed codes. The same biquad and the same forward/backward passes as the
 * native scope's `ApplyAdcNoiseNotch`, so both front ends show the same waveform.
 *
 * The 800 MS/s captures resolve the clock-related interference that the lower-rate
 * captures aliased onto 50 MHz. `SLogic32U3_8ch_800MHz_20261224-154636.lwcap` shows strong
 * odd-50 MHz lines at 50/150/250/350 MHz; the second capture
 * `SLogic32U3_8ch_800MHz_20261224-154935.lwcap` additionally resolves the 100 MHz clock's
 * own harmonics at 100/200/300/400 MHz (about -106.5 dBFS, 23 dB above its local noise
 * floor). Together those are all multiples of 50 MHz. Sampling at another rate folds
 * that comb into 0..Nyquist; the folded set is every multiple of gcd(50 MHz, fs) up to
 * Nyquist, e.g. 50/100 MHz at 200 MS/s, 50/100/150/200 MHz at 400 MS/s, 50..400 MHz
 * (every 50 MHz) at 800 MS/s and 10..80 MHz (every 10 MHz) at 160 MS/s.
 *
 * Every notch uses the same absolute width (500 kHz: Q = 100 at the 50 MHz line), not a
 * constant Q: the measured close sidebands keep the same offsets (~75-102 kHz) around
 * every harmonic, so scaling Q with frequency would widen the higher notches for no
 * benefit. Each notch has zeros on the unit circle and poles just inside it; the
 * forward/backward passes square the depth and cancel the phase response, so a sample's
 * time position does not move. Both passes start from the first/last sample so a constant
 * signal has no start-up transient.
 *
 * Codes are filtered, not calibrated volts: every gain scales code and volt identically,
 * so one filtered code sequence serves every declared gain. Filtered codes are fractional
 * (sub-LSB content survives the notches), which is why readers return Float64Array when
 * this is enabled.
 */

/** Comb spacing: 50 MHz (the 50 MHz spur and the 100 MHz clock's harmonics). */
export const ADC_NOISE_FILTER_HZ = 50e6;
/** Q at the 50 MHz line; gives the fixed 500 kHz notch width used at every line. */
export const ADC_NOISE_FILTER_Q = 100;
/** Absolute -3 dB width of every notch in the clock comb (Hz). */
export const ADC_NOISE_FILTER_BANDWIDTH_HZ = ADC_NOISE_FILTER_HZ / ADC_NOISE_FILTER_Q;
/**
 * How much of the pole decay a windowed read keeps outside its requested range. 1e-9 is
 * far below the 8-bit converters' own resolution; the margin is a few hundred to a few
 * thousand samples depending on the rate.
 */
export const ADC_NOISE_FILTER_DECAY = 1e-9;
/** Hard cap on the filter's look-ahead/look-back padding (samples). */
export const ADC_NOISE_FILTER_MAX_MARGIN = 16384;

export interface AdcNoiseNotchCoefficients {
  /** The frequency the notch nulls after folding into 0..Nyquist (Hz). */
  readonly frequencyHz: number;
  readonly b0: number;
  readonly b1: number;
  readonly b2: number;
  readonly a1: number;
  readonly a2: number;
  /** Pole radius, 0 < r < 1. */
  readonly radius: number;
}

const coefficientCache = new Map<string, AdcNoiseNotchCoefficients | null>();

function integerGcd(a: number, b: number): number {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

/**
 * Iterate the frequency to null into 0..Nyquist for a sample rate. Below 100 MS/s the
 * 50 MHz spur aliases, so a 200 MS/s ADC's 50 MHz spur sampled at 70 MS/s sits at 20 MHz.
 * The native scope uses the same fold (`fmod(f, fs)`, mirrored across Nyquist).
 */
export function adcNoiseFoldHz(frequencyHz: number, samplerate: number): number {
  if (!Number.isFinite(frequencyHz) || !Number.isFinite(samplerate) || samplerate <= 0) {
    return Number.NaN;
  }
  const folded = frequencyHz % samplerate;
  const nyquist = samplerate / 2;
  return folded > nyquist ? samplerate - folded : folded;
}

/**
 * The distinct folded frequencies of the 50 MHz clock comb for a sample rate.
 * For an integer-Hz rate the set is every multiple of gcd(50 MHz, fs) up to Nyquist
 * (including Nyquist itself), so e.g. 800 MS/s gives every 50 MHz from 50 to 400 MHz,
 * 400 MS/s gives 50/100/150/200 MHz, 200 MS/s gives 50/100 MHz, 100 MS/s gives 50 MHz
 * and 160 MS/s gives every 10 MHz from 10 to 80 MHz. A non-integer rate falls back to
 * folding the first 15 multiples and deduplicating.
 */
export function adcNoiseFilterFrequencies(samplerate: number): number[] {
  if (!Number.isFinite(samplerate) || samplerate <= 0) return [];
  const rounded = Math.round(samplerate);
  if (Math.abs(samplerate - rounded) < 1e-6) {
    const g = integerGcd(ADC_NOISE_FILTER_HZ, rounded);
    if (g > 0) {
      const out: number[] = [];
      const nyquist = samplerate / 2;
      for (let f = g; f <= nyquist + 1e-6; f += g) out.push(f);
      if (out.length > 0) return out;
    }
  }
  const out: number[] = [];
  for (let k = 0; k < 15; k++) {
    const f = adcNoiseFoldHz(ADC_NOISE_FILTER_HZ * (k + 1), samplerate);
    if (!(f > 1) || !Number.isFinite(f)) continue;
    if (!out.some((known) => Math.abs(known - f) < 1)) out.push(f);
  }
  return out.sort((a, b) => a - b);
}

/**
 * Coefficients for one notch, or null when there is nothing to filter (a non-positive
 * rate or a spur that folds to DC). The notch is normalized to unity gain at DC.
 */
export function adcNoiseNotch(
  samplerate: number, frequencyHz = ADC_NOISE_FILTER_HZ, q = ADC_NOISE_FILTER_Q,
): AdcNoiseNotchCoefficients | null {
  if (!Number.isFinite(samplerate) || samplerate <= 0 ||
      !Number.isFinite(q) || q <= 0) {
    return null;
  }
  const key = `${samplerate}|${frequencyHz}|${q}`;
  if (coefficientCache.has(key)) return coefficientCache.get(key) ?? null;
  const fa = adcNoiseFoldHz(frequencyHz, samplerate);
  if (!Number.isFinite(fa) || fa <= 1) {
    coefficientCache.set(key, null);
    return null;
  }
  const w0 = (2 * Math.PI * fa) / samplerate;
  // Same radius the native scope computes: exp(-pi * fa / (Q * fs)).
  let r = Math.exp(-Math.PI * fa / (q * samplerate));
  if (r > 0.999999999) r = 0.999999999;
  const c = Math.cos(w0);
  const a1 = -2 * r * c;
  const a2 = r * r;
  const denominator = 2 - 2 * c;
  if (!(denominator > 0)) {
    coefficientCache.set(key, null);
    return null;
  }
  // Unity gain at DC: (b0 + b1 + b2) / (1 + a1 + a2) = 1.
  const g = (1 - 2 * r * c + r * r) / denominator;
  const result: AdcNoiseNotchCoefficients = {
    frequencyHz: fa,
    b0: g,
    b1: -2 * c * g,
    b2: g,
    a1,
    a2,
    radius: r,
  };
  coefficientCache.set(key, result);
  return result;
}

/**
 * The complete clock-comb notch set for a sample rate. Each notch keeps the same
 * absolute 500 kHz width, so its Q is the folded frequency divided by that width
 * (100 at 50 MHz, 800 at 400 MHz). Duplicate folded frequencies appear once.
 */
export function adcNoiseNotches(samplerate: number): AdcNoiseNotchCoefficients[] {
  const out: AdcNoiseNotchCoefficients[] = [];
  for (const frequencyHz of adcNoiseFilterFrequencies(samplerate)) {
    const q = frequencyHz / ADC_NOISE_FILTER_BANDWIDTH_HZ;
    if (!(q > 0) || !Number.isFinite(q)) continue;
    const coeff = adcNoiseNotch(samplerate, frequencyHz, q);
    if (coeff !== null) out.push(coeff);
  }
  return out;
}

/**
 * Samples of padding a windowed read needs on each side so its result matches filtering
 * the whole capture. Every notch in the comb has the same pole radius for a given rate,
 * so the first notch's decay is the shared margin; capped so a pathological rate cannot
 * ask for an unbounded read.
 */
export function adcNoiseFilterMargin(samplerate: number): number {
  const notches = adcNoiseNotches(samplerate);
  if (notches.length === 0) return 0;
  let smallestRadius = 1;
  for (const notch of notches) if (notch.radius < smallestRadius) smallestRadius = notch.radius;
  const decay = -Math.log(ADC_NOISE_FILTER_DECAY) / -Math.log(smallestRadius);
  return Math.min(ADC_NOISE_FILTER_MAX_MARGIN, Math.max(32, Math.ceil(decay)));
}

/** True when the clock comb has at least one notch at this sample rate. */
export function adcNoiseFilterActive(samplerate: number): boolean {
  return adcNoiseNotches(samplerate).length > 0;
}

function applyCoefficients(
  samples: Float32Array | Float64Array, coeff: AdcNoiseNotchCoefficients,
): void {
  const n = samples.length;
  const { b0, b1, b2, a1, a2 } = coeff;

  // Forward pass.
  let x1 = samples[0]!;
  let x2 = x1;
  let y1 = x1;
  let y2 = x1;
  for (let i = 0; i < n; i++) {
    const x = samples[i]!;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    samples[i] = y;
  }

  // Backward pass: the same biquad over the time-reversed data.
  const last = samples[n - 1]!;
  x1 = last;
  x2 = last;
  y1 = last;
  y2 = last;
  for (let k = n; k-- > 0;) {
    const x = samples[k]!;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    samples[k] = y;
  }
}

/**
 * In-place zero-phase clock-comb filter over `samples`, which are code-equivalent values
 * (not necessarily volts). Every notch in `adcNoiseNotches(samplerate)` is applied in
 * turn (zero-phase filters commute, so the order is irrelevant); a short array or an
 * unfilterable rate leaves it untouched. NaN samples must not be passed here: the shared
 * reader splits around gaps and calls this once per known run.
 */
export function applyAdcNoiseNotch(
  samples: Float32Array | Float64Array, samplerate: number,
): void {
  const n = samples.length;
  if (n < 2) return;
  const notches = adcNoiseNotches(samplerate);
  if (notches.length === 0) return;
  for (const coeff of notches) applyCoefficients(samples, coeff);
}
