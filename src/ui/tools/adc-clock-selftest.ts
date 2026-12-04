// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Sipeed Co., Ltd.
/**
 * The SLogic32U3 ADC module clock (R32 AUX 7) and the rule that ties it to analog
 * inputs: on while an analog group samples, off otherwise (the 100 MHz pin is an EMI
 * source). The protocol itself is exercised in `src/device/offline-test.ts`; this
 * suite pins the App/panel/worker wiring and the feature-detect shape that keeps a
 * pre-gate firmware working.
 */

import {
  AuxTransaction, RegisterBus, configureAdcClock,
} from '../../device/protocol.js';
import { FakeSlogic, recorded32 } from '../../device/fakeUsb.js';

interface FsLike {
  readFileSync(path: string, encoding: 'utf8'): string;
}

const nodeProcess = (() => {
  const p = (globalThis as {
    process?: { exit(code: number): never; getBuiltinModule?(name: string): unknown };
  }).process;
  if (!p || typeof p.exit !== 'function') throw new Error('this entry point only runs under node');
  return p;
})();

const fs = nodeProcess.getBuiltinModule?.('fs') as FsLike | undefined;
if (!fs || typeof fs.readFileSync !== 'function') throw new Error('node fs module unavailable');

const results: { name: string; pass: boolean; detail: string }[] = [];
function check(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
}

{
  // The exact echo/width/valid encoding the firmware reference documents.
  const fake = new FakeSlogic(recorded32());
  const b = new RegisterBus(fake as unknown as USBDevice);
  const tx = await AuxTransaction.begin(b, 7);
  check('AUX 7 echoes index 7 with width code 1 on a gating firmware',
    tx.selector === 7 && tx.payloadLen === 1,
    `selector=${tx.selector}, width=${tx.payloadLen}`);
}

{
  const model = recorded32();
  model[0x07] = { status: 0x00010207, payload: [0], ready: false };
  const fake = new FakeSlogic(model);
  const b = new RegisterBus(fake as unknown as USBDevice);
  const state = await configureAdcClock(b, true);
  check('a selector that never becomes ready is a pre-gate firmware, not a failure',
    state.supported === false,
    JSON.stringify(state));
}

{
  const app = fs.readFileSync('src/ui/app.ts', 'utf8');
  const panel = fs.readFileSync('src/ui/capturePanel.ts', 'utf8');
  const types = fs.readFileSync('src/device/types.ts', 'utf8');
  const worker = fs.readFileSync('src/device/usbWorker.ts', 'utf8');
  const workerProtocol = fs.readFileSync('src/device/usbWorkerProtocol.ts', 'utf8');
  const transport = fs.readFileSync('src/device/workerTransport.ts', 'utf8');
  const profiles = fs.readFileSync('src/device/profiles.ts', 'utf8');
  const device = fs.readFileSync('src/device/slogic16u3.ts', 'utf8');

  check('the public Device contract exposes readAdcClock/setAdcClock and their reading',
    types.includes('readAdcClock?(): Promise<AdcClockReading>;') &&
      types.includes('setAdcClock?(enabled: boolean): Promise<AdcClockReading>;') &&
      types.includes("export type AdcClockReading = import('./protocol.js').AdcClockState;"),
    'the optional clock methods are missing');

  check('the transport resets the clock off at open and off again at close',
    device.includes('await this.resetAdcClock(bus, \'open\');') &&
      device.includes('private async resetAdcClock(') &&
      device.includes("if (this.adcClockEnabled && this.bus) {") &&
      device.includes('() => configureAdcClock(bus, false, (e) => this.trace(e)));'),
    'the open/close clock state is not enforced');

  const turns = device.match(/this\.withAux\(/g) ?? [];
  check('every AUX 7 access and the capture\'s AUX configuration take turns',
    turns.length === 5 &&
      device.includes('const turn = this.auxTurn.then(work, work);') &&
      device.includes('await this.withAux(async () => {\n      await configureTestMode(') &&
      !/[^.]configureAdcClock\(this\.bus/.test(device) &&
      !/= await readAdcClock\(/.test(device),
    `turns=${turns.length}`);

  check('the worker carries the clock read and write on its command queue',
    workerProtocol.includes("| { kind: 'adc-clock-read' }") &&
      workerProtocol.includes("| { kind: 'adc-clock-set'; enabled: boolean }") &&
      workerProtocol.includes("| { kind: 'adc-clock'; reading: AdcClockReading }") &&
      worker.includes("case 'adc-clock-read':") &&
      worker.includes("case 'adc-clock-set':") &&
      transport.includes("readAdcClock(): Promise<AdcClockReading>") &&
      transport.includes("setAdcClock(enabled: boolean): Promise<AdcClockReading>"),
    'a worker message is missing');

  const wanted = (app.slice(app.indexOf('private adcClockWanted(): boolean {'),
    app.indexOf('private syncAdcClock(force = false): Promise<void> {')).replace(/\s+/g, ' '));
  check('the clock is wanted exactly for an analog group on a real device capture',
    wanted.includes('if (this.adcClockCaptureWant !== null) return this.adcClockCaptureWant;') &&
      wanted.includes('if (!this.device) return false;') &&
      wanted.includes('if (this.loadedCapture()) return false;') &&
      wanted.includes('if (this.settings.testMode === SOFTWARE_TEST_MODE) return false;') &&
      wanted.includes('return analogBankActive(this.busViews, this.settings.channels);'),
    wanted.slice(0, 160));
  check('while a capture runs its own width decides, not the pending width',
    wanted.includes('if (this.running || this.stopping) {') &&
      wanted.includes('if (this.lastCaptureTestMode === SOFTWARE_TEST_MODE) return false;') &&
      wanted.includes('return analogBankActive(this.busViews, this.lastCaptureChannels);') &&
      wanted.indexOf('this.running || this.stopping') < wanted.indexOf('this.loadedCapture()'),
    wanted.slice(0, 160));

  const start = app.slice(app.indexOf('private async startCapture('),
    app.indexOf('private async stopCapture('));
  const mutateAt = start.indexOf('this.startMutatedCapture = true;');
  const syncAt = start.indexOf('await this.syncAdcClock();');
  check('an analog capture switches the clock before it mutates capture state, and refuses unclocked',
    syncAt > 0 && mutateAt > syncAt &&
      start.includes('const captureNeedsAdcClock = !softwareTest &&') &&
      start.includes('this.adcClockCaptureWant = captureNeedsAdcClock;') &&
      start.includes('if (captureNeedsAdcClock) {') &&
      start.includes("throw new DiagnosticError('device.adcClockUnavailable', {") &&
      start.includes('this.adcClockError !== null') &&
      start.includes('!this.adcClock.enabled'),
    `sync=${syncAt}, mutate=${mutateAt}`);
  check('a second Capture click cannot race the clock await',
    start.includes('if (this.startPreparing) return;') &&
      start.includes('this.startPreparing = true;') &&
      start.indexOf('this.startPreparing = false;') > start.indexOf('this.startPreparing = true;') &&
      start.includes('if (this.device !== device || this.resetting) return;'),
    'the start window is not guarded');

  const finish = app.slice(app.indexOf('private finishCapture('),
    app.indexOf('// ------------------------------------------------------------------ analyzers'));
  check('toggling an analog group, editing settings and ending a capture resync the clock',
    (app.match(/void this\.syncAdcClock\(\);/g) ?? []).length >= 4 &&
      app.includes('void this.syncAdcClock(true);') &&
      finish.includes('void this.syncAdcClock();'),
    `syncs=${(app.match(/this\.syncAdcClock\(/g) ?? []).length}`);

  check('the profile documents the gated clock and the old firmware behavior',
    profiles.includes("id: 'adc-clock-gate',") &&
      profiles.includes('AUX function 7') &&
      profiles.includes('Pre-gate firmware reports width 0 and always runs.'),
    'the profile quirk is missing');

  check('the Advanced section renders the readback and a warning, not a second switch',
    panel.includes('export interface CapturePanelAdcClockView {') &&
      panel.includes("t('capturePanel.adcClock')") &&
      panel.includes("t('capturePanel.adcClockHelp')") &&
      panel.includes('this.fillAdcClockNote(v.adcClock);') &&
      panel.includes("t('capturePanel.adcClockRequiredOff')") &&
      !panel.includes('onAdcClock') && !panel.includes('adc-clock-toggle'),
    'the panel control shape is wrong');
}

{
  const failures = results.filter((result) => !result.pass);
  for (const result of results) {
    console.log(`  ${result.pass ? 'PASS' : 'FAIL'}  ${result.name}${result.pass ? '' : ` :: ${result.detail}`}`);
  }
  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'}  adc clock (${failures.length} failure(s))`);
  nodeProcess.exit(failures.length === 0 ? 0 : 1);
}
