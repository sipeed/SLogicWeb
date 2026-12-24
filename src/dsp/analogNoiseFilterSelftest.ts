// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * The ADC module's clock-noise comb: coefficient math, zero-phase behavior, rate
 * folding, the padded sample reader, the fractional code scan and the spectrum effect.
 * The UI wiring and display frame live in tools/analog-noise-filter-selftest.ts.
 */

import { createSampleStore } from '../data/index.js';
import type { SampleStore } from '../data/types.js';
import { ADC_ZERO_CODE, analogVoltsPerCode } from '../ui/channelBanks.js';
import { readMeasureSamples } from '../ui/measureSamples.js';
import { scanAnalogCodes } from './analogScan.js';
import {
  ADC_NOISE_FILTER_BANDWIDTH_HZ, ADC_NOISE_FILTER_DECAY, ADC_NOISE_FILTER_HZ,
  ADC_NOISE_FILTER_MAX_MARGIN, ADC_NOISE_FILTER_Q,
  adcNoiseFilterActive, adcNoiseFilterFrequencies, adcNoiseFilterMargin, adcNoiseFoldHz,
  adcNoiseNotch, adcNoiseNotches, applyAdcNoiseNotch,
} from './analogNoiseFilter.js';
import { computeSpectrum } from './fftSpectrum.js';

interface TestResult { name: string; pass: boolean; detail: string }
const results: TestResult[] = [];
function check(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function near(actual: number, expected: number, tolerance: number): boolean {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
}

const CHANNELS = 32;
const BUS = { bits: [7, 6, 5, 4, 3, 2, 1, 0], group: 0, gain: 1 };

function fixtureWord(code: number): number {
  let word = 0;
  for (let k = 0; k < 8; k++) if ((code >> k) & 1) word |= 1 << (7 - k);
  return word;
}

function fixtureStore(codes: Uint8Array, rate: number): SampleStore {
  const store = createSampleStore(CHANNELS, rate);
  const words = new Uint8Array(codes.length * 4);
  for (let i = 0; i < codes.length; i++) words[i * 4] = fixtureWord(codes[i]!);
  store.append(words);
  return store;
}

// ---- coefficients and folding ------------------------------------------------

{
  const at100 = adcNoiseNotch(100e6);
  const at200 = adcNoiseNotch(200e6);
  const at60 = adcNoiseNotch(60e6);
  const noRate = [0, -1, Number.NaN, Number.POSITIVE_INFINITY].map((rate) => adcNoiseNotch(rate));
  const dc = adcNoiseNotch(25e6); // 50 MHz % 25 MHz = 0: nothing to notch
  check('the notch folds 50 MHz into 0..Nyquist and refuses DC or an invalid rate',
    at100 !== null && near(at100.frequencyHz, 50e6, 1e-6) &&
      at200 !== null && near(at200.frequencyHz, 50e6, 1e-6) &&
      at60 !== null && near(at60.frequencyHz, 10e6, 1e-6) &&
      near(adcNoiseFoldHz(50e6, 70e6), 20e6, 1e-6) &&
      near(adcNoiseFoldHz(50e6, 120e6), 50e6, 1e-6) &&
      noRate.every((coeff) => coeff === null) && dc === null &&
      adcNoiseFilterActive(100e6) && !adcNoiseFilterActive(25e6) && !adcNoiseFilterActive(0),
    `at100=${JSON.stringify(at100)}, at200=${JSON.stringify(at200)}, at60=${JSON.stringify(at60)}`);
}

{
  // At 100 MS/s the spur sits at Nyquist: radius exp(-pi/(2Q)) and unity DC gain.
  const coeff = adcNoiseNotch(100e6)!;
  const r = Math.exp(-Math.PI / (2 * 100));
  const dcGain = (coeff.b0 + coeff.b1 + coeff.b2) / (1 + coeff.a1 + coeff.a2);
  check('the biquad is normalized to unity DC gain with the configured Q=100 pole radius',
    near(coeff.radius, r, 1e-12) && near(dcGain, 1, 1e-12) &&
      near(coeff.b2, coeff.b0, 1e-15) && coeff.radius < 1 &&
      ADC_NOISE_FILTER_HZ === 50e6,
    `radius=${coeff.radius} vs ${r}, dc=${dcGain}`);
}

{
  const margin100 = adcNoiseFilterMargin(100e6);
  const margin800 = adcNoiseFilterMargin(800e6);
  const noRate = adcNoiseFilterMargin(0);
  check('the window padding grows with the sample rate and stays bounded',
    margin100 > 32 && margin100 < margin800 && margin800 <= ADC_NOISE_FILTER_MAX_MARGIN &&
      noRate === 0 && ADC_NOISE_FILTER_DECAY === 1e-9,
    `100=${margin100}, 800=${margin800}, cap=${ADC_NOISE_FILTER_MAX_MARGIN}, none=${noRate}`);
}

// ---- the clock comb and its folded frequencies -------------------------------

{
  const f800 = adcNoiseFilterFrequencies(800e6);
  const f400 = adcNoiseFilterFrequencies(400e6);
  const f200 = adcNoiseFilterFrequencies(200e6);
  const f100 = adcNoiseFilterFrequencies(100e6);
  const f160 = adcNoiseFilterFrequencies(160e6);
  const n800 = adcNoiseNotches(800e6);
  const same = (actual: number[], expected: number[]): boolean =>
    actual.length === expected.length && actual.every((v, i) => near(v, expected[i]!, 1e-6));
  check('the 50 MHz clock comb folds to the expected frequencies at every analog rate',
    same(f800, [50e6, 100e6, 150e6, 200e6, 250e6, 300e6, 350e6, 400e6]) &&
      same(f400, [50e6, 100e6, 150e6, 200e6]) &&
      same(f200, [50e6, 100e6]) && same(f100, [50e6]) &&
      same(f160, [10e6, 20e6, 30e6, 40e6, 50e6, 60e6, 70e6, 80e6]) &&
      ADC_NOISE_FILTER_Q === 100 && ADC_NOISE_FILTER_BANDWIDTH_HZ === 500e3 &&
      n800.length === 8 && n800.map((n) => n.frequencyHz).join(',') ===
        [50e6, 100e6, 150e6, 200e6, 250e6, 300e6, 350e6, 400e6].join(','),
    `800=${f800}, 400=${f400}, 200=${f200}, 100=${f100}, 160=${f160}`);
  const r = Math.exp(-Math.PI * ADC_NOISE_FILTER_BANDWIDTH_HZ / 800e6);
  check('every comb notch keeps the same absolute 500 kHz width (Q = f / 500 kHz)',
    n800.every((n) => near(n.radius, r, 1e-12)) &&
      near(n800[0]!.radius, Math.exp(-Math.PI * 50e6 / (100 * 800e6)), 1e-12),
    n800.map((n) => `${n.frequencyHz / 1e6}:${n.radius.toFixed(8)}`).join(' '));
}

{
  // At 800 MS/s all eight measured clock lines (every 50 MHz from 50 to 400 MHz) are
  // notched, while a 75 MHz tone (not on the comb) is preserved.
  const fs = 800e6;
  const n = 65536;
  const tones = [50e6, 100e6, 150e6, 200e6, 250e6, 300e6, 350e6, 400e6];
  const source = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    let value = 128 + 12 * Math.sin(2 * Math.PI * 75e6 * t);
    for (let k = 0; k < tones.length; k++) {
      value += (20 - 2 * k) * Math.sin(2 * Math.PI * tones[k]! * t);
    }
    source[i] = value;
  }
  const filtered = Float64Array.from(source);
  applyAdcNoiseNotch(filtered, fs);
  let worst = 0;
  for (let i = 12000; i < n - 12000; i++) {
    const pass = 128 + 12 * Math.sin(2 * Math.PI * 75e6 * i / fs);
    worst = Math.max(worst, Math.abs(filtered[i]! - pass));
  }
  check('the 800 MS/s comb removes every 50 MHz line and leaves a 75 MHz tone intact',
    worst < 1e-2, `worst residual=${worst}`);
}

// ---- zero-phase behavior -----------------------------------------------------

{
  // A constant signal is a fixed point (the initial states are the first sample).
  const flat = new Float64Array(5000).fill(128);
  applyAdcNoiseNotch(flat, 100e6);
  let worst = 0;
  for (const value of flat) worst = Math.max(worst, Math.abs(value - 128));
  check('a constant code sequence is unchanged, so DC has no start-up transient',
    worst < 1e-9, `worst=${worst}`);
}

{
  // Exact 50 MHz at 100 MS/s is an alternating sequence at Nyquist: the notch nulls it.
  const n = 4000;
  const values = new Float64Array(n);
  for (let i = 0; i < n; i++) values[i] = 128 + 0.5 * (i % 2 === 0 ? 1 : -1);
  applyAdcNoiseNotch(values, 100e6);
  let worst = 0;
  for (let i = 1000; i < n - 1000; i++) worst = Math.max(worst, Math.abs(values[i]! - 128));
  check('the notch removes the alternating 50 MHz component to below the floating noise floor',
    worst < 1e-6, `worst interior deviation=${worst}`);
}

{
  // 1 MHz and 10 MHz passbands keep their amplitude and phase (zero phase).
  for (const hz of [1e6, 10e6]) {
    const n = 8000;
    const rate = 100e6;
    const source = new Float64Array(n);
    for (let i = 0; i < n; i++) source[i] = 128 + 20 * Math.sin(2 * Math.PI * hz * i / rate);
    const filtered = Float64Array.from(source);
    applyAdcNoiseNotch(filtered, rate);
    let worst = 0;
    for (let i = 1500; i < n - 1500; i++) worst = Math.max(worst, Math.abs(filtered[i]! - source[i]!));
    check(`a ${hz / 1e6} MHz tone keeps its amplitude and time position (worst error ${worst.toExponential(2)})`,
      worst < 1e-3, `hz=${hz}, worst=${worst}`);
  }
}

{
  // The forward/backward impulse response is symmetric around the impulse: zero phase.
  const n = 4001;
  const center = 2000;
  const impulse = new Float64Array(n);
  impulse[center] = 100;
  applyAdcNoiseNotch(impulse, 200e6);
  let asymmetry = 0;
  let peak = 0;
  for (let d = 1; d <= 1000; d++) {
    asymmetry = Math.max(asymmetry, Math.abs(impulse[center - d]! - impulse[center + d]!));
  }
  for (const value of impulse) peak = Math.max(peak, Math.abs(value));
  check('the impulse response is even around its sample, so timing and phase do not move',
    asymmetry < 1e-7 && peak > 0,
    `asymmetry=${asymmetry}, peak=${peak}`);
}

// ---- sample reader integration ------------------------------------------------

{
  // Alternating 127/128 at 100 MS/s: an integer-encoded Nyquist spur. The filtered read is
  // fractional (the average 127.5 survives), not re-quantized.
  const n = 8192;
  const codes = new Uint8Array(n);
  for (let i = 0; i < n; i++) codes[i] = i % 2 === 0 ? 127 : 128;
  const store = fixtureStore(codes, 100e6);
  const raw = readMeasureSamples(store, BUS, { start: 0, end: n, maxSamples: n });
  const filtered = readMeasureSamples(store, BUS, {
    start: 0, end: n, maxSamples: n, noiseFilter: true,
  });
  let worst = 0;
  for (let i = 1000; i < n - 1000; i++) worst = Math.max(worst, Math.abs(filtered.codes[i]! - 127.5));
  const windowed = readMeasureSamples(store, BUS, {
    start: 2000, end: 6000, maxSamples: 4000, noiseFilter: true,
  });
  let windowWorst = 0;
  for (let i = 0; i < 4000; i++) {
    windowWorst = Math.max(windowWorst, Math.abs(windowed.codes[i]! - filtered.codes[2000 + i]!));
  }
  check('readMeasureSamples(noiseFilter: true) returns fractional codes and removes the encoded spur',
    raw.filtered === false && raw.codes instanceof Uint8Array &&
      filtered.filtered === true && filtered.codes instanceof Float64Array &&
      filtered.analyzed === n && worst < 1e-4,
    `raw=${raw.codes.constructor.name}/${raw.filtered}, ` +
      `filtered=${filtered.codes.constructor.name}/${filtered.filtered}, worst=${worst}`);
  check('padding makes a windowed filtered read match the whole-capture filter',
    windowWorst < 1e-8, `windowWorst=${windowWorst}`);
}

{
  // A gap splits the filter runs: unknown samples are NaN/unknown and a clean constant
  // run on the far side still reads its constant value.
  const n = 4000;
  const codes = new Uint8Array(n).fill(128);
  const store = fixtureStore(codes, 100e6);
  store.noteGap(1500, 2000);
  const read = readMeasureSamples(store, BUS, {
    start: 0, end: n, maxSamples: n, noiseFilter: true,
  });
  let unknownOkay = true;
  let cleanOkay = true;
  for (let i = 0; i < n; i++) {
    if (i >= 1500 && i < 2000) {
      if (read.unknown[i] !== 1 || !Number.isNaN(read.codes[i])) unknownOkay = false;
    } else if (!near(read.codes[i]!, 128, 1e-6)) cleanOkay = false;
  }
  check('a capture gap stays unknown and resets the notch instead of smearing across it',
    unknownOkay && cleanOkay && read.unknownSamples === 500 && read.filtered,
    `unknown=${unknownOkay}, clean=${cleanOkay}, count=${read.unknownSamples}`);
}

{
  // The actual FFT path: the encoded Nyquist spur disappears from the spectrum.
  const n = 65536;
  const codes = new Uint8Array(n);
  for (let i = 0; i < n; i++) codes[i] = i % 2 === 0 ? 127 : 128;
  const store = fixtureStore(codes, 100e6);
  const raw = readMeasureSamples(store, BUS, { start: 0, end: n, maxSamples: n });
  const filtered = readMeasureSamples(store, BUS, {
    start: 0, end: n, maxSamples: n, noiseFilter: true,
  });
  const params = {
    samplerate: 100e6,
    zeroCode: ADC_ZERO_CODE,
    voltsPerCode: analogVoltsPerCode(1),
    window: 'rectangular' as const,
    minHz: null,
    maxHz: null,
  };
  const rawSpectrum = computeSpectrum({ ...params, codes: raw.codes });
  const filteredSpectrum = computeSpectrum({ ...params, codes: filtered.codes });
  const bin = n / 2;
  const rawMag = rawSpectrum.magnitude[bin]!;
  const filteredMag = filteredSpectrum.magnitude[bin]!;
  check('the 50 MHz peak at Nyquist drops far below the raw FFT peak',
    rawMag > 0 && filteredMag < rawMag * 1e-2,
    `raw=${rawMag}, filtered=${filteredMag}, ratio=${filteredMag / rawMag}`);
}

// ---- fractional measurement scan ---------------------------------------------

{
  const rate = 100e6;
  const n = 4000;
  const codes = new Float64Array(n);
  for (let i = 0; i < n; i++) codes[i] = 128 + 20 * Math.sin(2 * Math.PI * 1e6 * i / rate);
  const scan = scanAnalogCodes({
    codes,
    samplerate: rate,
    zeroCode: ADC_ZERO_CODE,
    voltsPerCode: analogVoltsPerCode(1),
    rising: true,
    level: 128,
    hysteresis: 4,
    window: 50,
    fractional: true,
  });
  let rejected = false;
  try {
    scanAnalogCodes({
      codes,
      samplerate: rate,
      zeroCode: ADC_ZERO_CODE,
      voltsPerCode: analogVoltsPerCode(1),
      rising: true,
      level: 128,
      hysteresis: 4,
      window: 50,
    });
  } catch (error) {
    rejected = error instanceof RangeError;
  }
  check('the code scan accepts filtered fractional values and still rejects them as raw codes',
    scan.status === 'ok' && near(scan.frequencyHz, 1e6, 1e4) &&
      near(scan.maxCode, 148, 1e-9) && near(scan.minCode, 108, 1e-9) &&
      near(scan.vppCodes, 40, 1e-9) && rejected,
    `status=${scan.status}, hz=${scan.frequencyHz}, min/max=${scan.minCode}/${scan.maxCode}, rejected=${rejected}`);
}

{
  const failures = results.filter((result) => !result.pass);
  for (const result of results) {
    console.log(`  ${result.pass ? 'PASS' : 'FAIL'}  ${result.name}${result.pass ? '' : ` :: ${result.detail}`}`);
  }
  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'}  analog noise filter (${failures.length} failure(s))`);
  (globalThis as unknown as { process: { exit(code: number): never } }).process.exit(
    failures.length === 0 ? 0 : 1);
}
