// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Sipeed Co., Ltd.
/**
 * The web UI side of the ADC clock-noise comb: the Capture-panel switch, the
 * filtered analog trace/hover, the measurement/analysis wiring, and the App persistence.
 * The filter math itself is in src/dsp/analogNoiseFilterSelftest.ts.
 */

import { createSampleStore } from '../../data/index.js';
import type { SampleStore } from '../../data/types.js';
import { ADC_ZERO_CODE, analogBusConfig, analogVoltsPerCode } from '../channelBanks.js';
import {
  analogFrame, analogFrameRange, busValueAtFiltered, type BusViewState,
} from '../busView.js';
import { analogNoiseFilterRow } from '../capturePanel.js';
import { runMeasurement } from '../measurementState.js';
import { installFakeDom, fakeEvent, type FakeElement } from './fakeDom.js';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
}

const nodeProcess = (() => {
  const p = (globalThis as {
    process?: { exit(code: number): never; getBuiltinModule?(id: string): unknown };
  }).process;
  if (!p || typeof p.exit !== 'function') throw new Error('this entry point only runs under node');
  return p;
})();
const fs = nodeProcess.getBuiltinModule?.('fs') as FsLike | undefined;
if (!fs || typeof fs.readFileSync !== 'function') throw new Error('node fs module unavailable');

interface TestResult { name: string; pass: boolean; detail: string }
const results: TestResult[] = [];
function check(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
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

function alternating(length: number): Uint8Array {
  const codes = new Uint8Array(length);
  for (let i = 0; i < length; i++) codes[i] = i % 2 === 0 ? 127 : 128;
  return codes;
}

// ---- the Capture-panel switch ------------------------------------------------

{
  const doc = installFakeDom();
  doc.body.replaceChildren();
  const changes: boolean[] = [];
  const row = analogNoiseFilterRow({
    enabled: false,
    onChange: (enabled) => changes.push(enabled),
  }) as unknown as FakeElement;
  doc.body.append(row);
  const input = row.querySelector('[data-analog-noise-filter]');
  const tip = row.querySelector('.help-tip');
  const label = row.querySelector('.analog-noise-filter-label');
  check('the panel builds a labeled checkbox with a help tip and starts off',
    row.className === 'help-row analog-noise-filter' &&
      input !== null && input.type === 'checkbox' && input.checked === false &&
      label?.textContent === 'ADC clock noise filter' &&
      tip !== null && tip.title.includes('50 MHz') &&
      tip.title.includes('raw codes'),
    `class=${row.className}, input=${input?.type}/${input?.checked}, label=${label?.textContent}, tip=${tip?.title}`);
  input!.checked = true;
  input!.dispatchEvent(fakeEvent('change'));
  check('a checkbox change sends the new enabled value to the App callback',
    changes.length === 1 && changes[0] === true, `changes=${changes.join(',')}`);
  const on = analogNoiseFilterRow({ enabled: true, onChange: () => {} }) as unknown as FakeElement;
  check('a persisted on value renders the checkbox checked',
    on.querySelector('[data-analog-noise-filter]')?.checked === true, '');
}

// ---- the trace and the hover readout ----------------------------------------

{
  const n = 16384;
  const store = fixtureStore(alternating(n), 100e6);
  const config = analogBusConfig(0, CHANNELS, '#4C9AFF');
  const view: BusViewState = {
    ...config,
    id: 'bus-0',
    builder: null,
    builtFor: null,
    cache: null,
  };
  const raw = analogFrame(store, view, 0, n, 64, false);
  const rawRange = analogFrameRange(raw);
  const filtered = analogFrame(store, view, 0, n, 64, false, true);
  const rawWidth = (rawRange?.max ?? 0) - (rawRange?.min ?? 0);
  // The notch's zero-phase boundary transient lives in the first/last few columns; the
  // steady-state columns everywhere else must be flat at the 127.5 mean.
  let steadyMin = Number.POSITIVE_INFINITY;
  let steadyMax = Number.NEGATIVE_INFINITY;
  if (filtered.kind === 'columns') {
    for (let c = 8; c < filtered.min.length - 8; c++) {
      steadyMin = Math.min(steadyMin, filtered.min[c]!);
      steadyMax = Math.max(steadyMax, filtered.max[c]!);
    }
  }
  const filteredWidth = steadyMax - steadyMin;
  check('the filtered analog frame removes the 50 MHz toggle the raw envelope shows',
    raw.kind === 'columns' && filtered.kind === 'columns' &&
      rawWidth >= 0.999 && filteredWidth < 1e-4 &&
      view.cache !== null && view.cache.key.includes('nf:100000000'),
    `raw=${rawWidth}, filtered=${filteredWidth}, key=${view.cache?.key}`);
  const rawHover = busValueAtFiltered(store, view, 8000, false);
  const filteredHover = busValueAtFiltered(store, view, 8000, true);
  check('the hover readout is the filtered fractional code when the switch is on',
    rawHover === 127 && Math.abs(filteredHover - 127.5) < 1e-3,
    `raw=${rawHover}, filtered=${filteredHover}`);
}

// ---- measurement path --------------------------------------------------------

{
  const n = 16384;
  const store = fixtureStore(alternating(n), 100e6);
  const scan = {
    samplerate: 100e6,
    zeroCode: ADC_ZERO_CODE,
    voltsPerCode: analogVoltsPerCode(1),
    rising: true,
    level: 128,
    hysteresis: 4,
    window: 50,
  };
  const raw = runMeasurement({
    store, bus: BUS, window: { start: 4000, end: n - 4000 }, scan,
  });
  const filtered = runMeasurement({
    store, bus: BUS, window: { start: 4000, end: n - 4000 }, scan, noiseFilter: true,
  });
  check('runMeasurement scans the notch-filtered waveform as fractional codes',
    raw.read.filtered === false && filtered.read.filtered === true &&
      raw.scan !== null && filtered.scan !== null &&
      raw.scan.vppCodes >= 0.999 && filtered.scan.vppCodes < 0.05,
    `raw=${raw.scan?.vppCodes}, filtered=${filtered.scan?.vppCodes}`);
}

// ---- gain declarations (2/4/8/16 V) do not change the filter -----------------

{
  const n = 16384;
  const store = fixtureStore(alternating(n), 100e6);
  const scan = {
    samplerate: 100e6,
    zeroCode: ADC_ZERO_CODE,
    rising: true,
    level: 128,
    hysteresis: 4,
    window: 50,
  };
  const gains = [1, 2, 4, 8]; // ±16, ±8, ±4, ±2 V
  const rows: string[] = [];
  let codesStable = true;
  let voltsScale = true;
  for (const gain of gains) {
    const run = runMeasurement({
      store,
      bus: { ...BUS, gain },
      window: { start: 4000, end: n - 4000 },
      scan: { ...scan, voltsPerCode: analogVoltsPerCode(gain) },
      noiseFilter: true,
    });
    const result = run.scan!;
    rows.push(`${gain}:${result.vppCodes.toFixed(4)}/${result.vppVolts.toExponential(2)}`);
    if (!(result.vppCodes < 0.05)) codesStable = false;
    if (Math.abs(result.vppVolts - result.vppCodes * analogVoltsPerCode(gain)) > 1e-12) voltsScale = false;
  }
  const baseStep = analogVoltsPerCode(1);
  const stepHalves = gains.every((gain) =>
    Math.abs(analogVoltsPerCode(gain) * gain - baseStep) < 1e-12);
  check('the clock filter is gain-independent: ±16/±8/±4/±2 V get the same filtered codes and 1/gain volts',
    codesStable && voltsScale && stepHalves &&
      gains.map((gain) => analogVoltsPerCode(gain) * gain).every((value) => Math.abs(value - baseStep) < 1e-12),
    rows.join(' '));
}

// ---- App and panel wiring ----------------------------------------------------

{
  const app = fs.readFileSync('src/ui/app.ts', 'utf8');
  const panel = fs.readFileSync('src/ui/capturePanel.ts', 'utf8');
  const sheet = fs.readFileSync('src/ui/style.css', 'utf8');
  const samples = fs.readFileSync('src/ui/measureSamples.ts', 'utf8');
  const measurement = fs.readFileSync('src/ui/measurementState.ts', 'utf8');
  const job = fs.readFileSync('src/ui/measureCaptureJob.ts', 'utf8');
  const setter = app.slice(app.indexOf('private setAnalogNoiseFilter('),
    app.indexOf('private setAnalogFocus('));
  check('the App owns one persisted off-by-default flag, restores it and writes it to the snapshot',
    app.includes('private analogNoiseFilter = false;') &&
      app.includes('this.analogNoiseFilter = workspace.analogNoiseFilter === true;') &&
      app.includes('analogNoiseFilter: this.analogNoiseFilter,') &&
      setter.includes('this.analogNoiseFilter = enabled;') &&
      setter.includes('this.persistWorkspace();') &&
      setter.includes('this.renderPanels();') &&
      setter.includes('this.dirty = true;'),
    `setter=${setter.length}`);
  check('the panel is wired to the App callback and renders the switch for active analog groups',
    panel.includes('onAnalogNoiseFilter(enabled: boolean): void;') &&
      panel.includes('analogNoiseFilter?: boolean;') &&
      panel.includes('chSec.body.appendChild(analogNoiseFilterRow({') &&
      panel.includes('onChange: (enabled) => this.cb.onAnalogNoiseFilter(enabled),') &&
      app.includes('onAnalogNoiseFilter: (enabled) => this.setAnalogNoiseFilter(enabled),') &&
      app.includes('analogNoiseFilter: this.analogNoiseFilter,') &&
      sheet.includes('.analog-noise-filter-label'),
    'panel wiring missing');
  check('the App renders, hovers, measures, FFTs and XY-reads through the filter flag',
    app.includes('analogFrame(store, bus, view.start, view.end, view.widthPx, this.running,\n        this.analogNoiseFilter)') &&
      app.includes('analogFrame(store, bv, view.start, view.end, view.widthPx, this.running, this.analogNoiseFilter)') &&
      app.includes('busValueAtFiltered(store, bv, s, this.analogNoiseFilter)') &&
      app.includes("this.analogNoiseFilter ? 'filtered' : 'raw'") &&
      app.includes('noiseFilter: this.analogNoiseFilter') &&
      app.includes('filtered: this.analogNoiseFilter') &&
      app.includes('noiseFilter: this.analogNoiseFilter,\n        });') &&
      app.includes("{ sample: cursor?.marker.sample ?? null, previousWave: this.repeatShowingFront,\n        noiseFilter: this.analogNoiseFilter }") &&
      app.includes("this.analogNoiseFilter && bus.analogGroup !== undefined ? { noiseFilter: true } : {}") &&
      app.includes('filtered: this.analogNoiseFilter,'),
    'one or more analog reads ignore the flag');
  check('the shared reader pads, splits gaps and scans filtered data fractionally',
    samples.includes('adcNoiseFilterMargin(store.samplerate)') &&
      samples.includes('applyAdcNoiseNotch(values.subarray(i, j), store.samplerate)') &&
      samples.includes('filtered: filter,') &&
      measurement.includes('...(read.filtered ? { fractional: true } : {})') &&
      measurement.includes('...(input.noiseFilter === true ? { noiseFilter: true } : {})') &&
      measurement.includes("...(input.filtered === true ? ['filtered'] : [])") &&
      job.includes('...(input.filtered === true ? { filtered: true } : {})') &&
      job.includes('codes: ArrayLike<number>;'),
    'shared reader or cache key wiring missing');
  check('the App exposes the filter on the debug surface for external acceptance',
    app.includes('setAnalogNoiseFilter: (enabled: boolean) => this.setAnalogNoiseFilter(enabled),') &&
      app.includes('getAnalogNoiseFilter: () => this.analogNoiseFilter,'), '');
}

{
  const failures = results.filter((result) => !result.pass);
  for (const result of results) {
    console.log(`  ${result.pass ? 'PASS' : 'FAIL'}  ${result.name}${result.pass ? '' : ` :: ${result.detail}`}`);
  }
  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'}  analog noise filter UI (${failures.length} failure(s))`);
  nodeProcess.exit(failures.length === 0 ? 0 : 1);
}
