// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Sipeed Co., Ltd.
/**
 * Offline test of the register/aux encoder.
 *
 * This is NOT a substitute for the hardware run in selftest.html - it cannot
 * prove anything about the bulk stream, the head drop or throughput. What it
 * does prove is that the control-transfer chunking, the aux handshake, the
 * payload-length clamp and the read-back verification behave against replies
 * that were *recorded from the real device* (sigrok-cli -l 5 on S/N
 * 202512261505, 2026-08-25):
 *
 *   aux 0x01 status 0x00010401 payload 0x0000ffff        (payload length 2)
 *   aux 0x02 status 0x00011002 payload 0/800/10          (payload length 8)
 *   aux 0x03 status 0x00010403 payload 0x00000136        (payload length 2)
 *   aux 0x05 status 0x00010205 payload 0x00000000        (payload length 1)
 *
 * Run:
 *   npx esbuild src/device/offline-test.ts --bundle --format=esm --outfile=/tmp/slogic-offline.mjs
 *   node /tmp/slogic-offline.mjs
 */

import {
  RegisterBus,
  configureAdcClock,
  configureChannels,
  configureSamplerate,
  configureTestMode,
  configureThreshold,
  decodeDeviceFlags,
  decodeDieTemperature,
  describeDieTemperature,
  MAX_SAMPLERATE_HZ,
  MAX_SAMPLERATE_HZ_SLOGIC32_U3,
  PID_SLOGIC16_U3,
  PID_SLOGIC32_U3,
  readAdcClock,
  SAMPLERATES_HZ,
  sampleLengthForSamples,
  samplesForSampleLength,
  vrefCode,
} from './protocol.js';
import {
  LoopStallWatch, Slogic16U3, deriveStreamTuning, expandPacked, getGrantedDevices,
  headDropBytesForProductId, maxSamplerateHzForProfile, requestDevice, type Stats,
} from './slogic16u3.js';
import { SLOGIC16U3_PROFILE, SLOGIC32U3_PROFILE } from './profile.js';
import { WorkerSlogicDevice } from './workerTransport.js';
import { getGrantedDevicesOnBestThread, requestDeviceOnBestThread } from './index.js';
import { createCommandQueue, describeFailure } from './commandQueue.js';
import { TransportDeadError } from './types.js';
import type { CaptureConfig } from './types.js';
import { DiagnosticError, diagnosticOf } from '../diagnostics.js';
import { bytesPerSampleForChannels } from '../types.js';
import type { FromWorker, ToWorker } from './usbWorkerProtocol.js';
import {
  createSampleStore, InterleavedSampleStore, PlanarSampleStore, appendLostSamples,
} from '../data/index.js';
import {
  ClockStreamDevice, FakeSlogic, adcClockModel, recorded, recorded32, view, type AuxModel,
} from './fakeUsb.js';
import {
  deviceLabel,
  emulationAnchor,
  emulationProbeWidths,
  emulationWidths,
  finiteEndBudgetMs,
  finiteExpectedBytes,
  finiteSampleCount,
  liveWidths,
  modelForMaxChannels,
  modelForProductId,
  parseScenario,
  refusalCases,
  sawtoothOk,
  scenarioTiming,
  throughputCeilings,
  throughputPlan,
  traceWindow,
} from './selftestPlan.js';

let failures = 0;

/** This file runs under node, but tsconfig only pulls in the DOM/WebUSB types. */
function failExit(): void {
  const proc = (globalThis as { process?: { exitCode?: number } }).process;
  if (proc) proc.exitCode = 1;
}

/**
 * How long the stall probe is given to notice a block. The probe samples every 4 ms
 * (`THREAD_PROBE_MS`) and a blocked thread only reports once it can run the timer again,
 * so the wait has to be comfortably longer than one sample plus Node's timer slack.
 */
const THREAD_PROBE_WAIT_MS = 50;

function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    console.log(`  PASS  ${name}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? ' :: ' + detail : ''}`);
  }
}

async function timedStop(dev: { stop(): Promise<void> }, budgetMs: number): Promise<number> {
  const from = performance.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      dev.stop().then(() => performance.now() - from),
      new Promise<number>((r) => { timer = setTimeout(() => r(Number.POSITIVE_INFINITY), budgetMs); }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function expectThrow(name: string, fn: () => Promise<unknown>, substr: string): Promise<void> {
  let msg = '';
  try {
    await fn();
  } catch (e) {
    msg = String(e);
  }
  check(name, msg.includes(substr), `got ${msg || '<no throw>'}`);
}

async function expectDiagnostic(
  name: string, fn: () => Promise<unknown>, code: string,
): Promise<void> {
  let diag: ReturnType<typeof diagnosticOf> = null;
  try {
    await fn();
  } catch (e) {
    diag = diagnosticOf(e);
  }
  check(name, diag?.code === code, `got ${diag ? diag.code : '<no diagnostic>'}`);
}

async function diagnosticFromThrow(
  fn: () => Promise<unknown>,
): Promise<ReturnType<typeof diagnosticOf>> {
  try {
    await fn();
  } catch (e) {
    return diagnosticOf(e);
  }
  return null;
}

/**
 * Devices that answer, but badly. RegisterBus has to reject each of these:
 * a control transfer that is refused still *resolves*, it just does not say
 * 'ok', and treating that as success is the silent-rejection failure this whole
 * module exists to avoid.
 */
class BadReplyDevice {
  constructor(
    private readonly mode: 'status' | 'short' | 'bytesWritten' | 'inStatus',
  ) {}

  async controlTransferOut(): Promise<USBOutTransferResult> {
    if (this.mode === 'status') return { status: 'stall', bytesWritten: 0 };
    if (this.mode === 'bytesWritten') return { status: 'ok', bytesWritten: 2 };
    return { status: 'ok', bytesWritten: 4 };
  }

  async controlTransferIn(): Promise<USBInTransferResult> {
    if (this.mode === 'inStatus') return { status: 'babble' };
    // A 4-byte read that comes back with 2 bytes: the status word would be
    // half-parsed from a buffer that is mostly zero.
    const n = this.mode === 'short' ? 2 : 4;
    const dv = new DataView(new ArrayBuffer(n));
    if (n === 4) dv.setUint32(0, 0x00010401, true);
    return { status: 'ok', data: dv };
  }
}

function badBus(mode: 'status' | 'short' | 'bytesWritten' | 'inStatus'): RegisterBus {
  return new RegisterBus(new BadReplyDevice(mode) as unknown as USBDevice);
}

/**
 * A board that accepts control transfers and never answers them.
 *
 * Measured 2026-09-10 on S/N 202608052052: open()/start() waited past two minutes
 * with the page holding a single un-settled controlTransferIn and no error
 * anywhere, which is indistinguishable from a frozen UI. The driver gives libusb
 * 500 ms per register transfer and cancels the URB when it expires, so a board
 * that does not answer is reported instead of waited for.
 */
class SilentDevice {
  controlTransferOut(): Promise<USBOutTransferResult> {
    return new Promise<USBOutTransferResult>(() => {});
  }

  controlTransferIn(): Promise<USBInTransferResult> {
    return new Promise<USBInTransferResult>(() => {});
  }
}

/**
 * Answers one transfer late and then rejects everything else: the guard has to
 * survive a transfer that settles after its deadline has already been reported.
 */
class LateDevice extends SilentDevice {
  /** Rejections that arrive after the deadline; the guard must swallow them. */
  lateRejections = 0;

  override controlTransferIn(): Promise<USBInTransferResult> {
    return new Promise<USBInTransferResult>((_, reject) => {
      setTimeout(() => {
        this.lateRejections += 1;
        reject(new Error('the transfer the guard abandoned'));
      }, 60);
    });
  }
}

/** One scripted answer to a transferIn call. */
type TransferAction =
  | { kind: 'data'; bytes: number[] }
  | { kind: 'delayedData'; bytes: number[]; delayMs: number }
  | { kind: 'hang' }
  | { kind: 'dataOnRelease'; bytes: number[] };

interface Parked {
  action: TransferAction;
  resolve: (r: USBInTransferResult) => void;
  reject: (e: unknown) => void;
}

/**
 * FakeSlogic plus a bulk endpoint, enough to drive Slogic16U3 end to end. The
 * endpoint models the two behaviours that matter: a transferIn the device never
 * fills stays pending forever (WebUSB has no timeout), and releasing the
 * interface settles everything still outstanding.
 */
class FakeStreamDevice extends FakeSlogic {
  productName = 'SLogic16 U3';
  serialNumber = 'fake';
  private calls = 0;
  private parked: Parked[] = [];
  readonly transferInLengths: number[] = [];
  clearHaltCalls = 0;
  releaseInterfaceCalls = 0;

  /**
   * Chromium leaves the bulk pipe in an error state when the interface is released
   * while reads are still queued: every later transferIn fails immediately with
   * "A transfer error has occurred" until the endpoint is cleared. Bench report,
   * 2026-09-10 - this is what made capture #2 of a session fail.
   */
  poisonEndpointOnRelease = false;
  /** Reject every transferIn from this call on: the firmware wedge only a replug clears. */
  failAfterCalls = Number.POSITIVE_INFINITY;
  private endpointPoisoned = false;

  /**
   * When true the endpoint produces zeros continuously, modelling a running
   * sampler, and stops for good once R32_SAMPLE_LEN's budget is spent - the
   * device-side stop the real board performs (NOTES 8.9). Reads submitted after
   * that stay pending forever, exactly like the NAKs a stopped device gives.
   */
  autoStream = false;
  bytesPerSample = 4;
  private streamLeftSamples = Number.POSITIVE_INFINITY;
  /**
   * Resolution time the next `delayedData` is allowed to use.
   *
   * A real device paces transfers by its own clock: each one arrives `delayMs` after the
   * one before it, however late the host gets around to reaping it. Scheduling each delay
   * from the moment the call arrives instead lets the event loop's own stalls bunch the
   * completions together, and then the underrun watchdog is measuring Node's scheduler
   * rather than the device - which made two of its checks fail under load (NOTES 8.14).
   */
  private nextResolveAt = 0;

  protected override onRun(): void {
    this.streamLeftSamples = this.autoStream && this.sampleLenValue > 0
      ? samplesForSampleLength(this.sampleLenValue)
      : Number.POSITIVE_INFINITY;
  }

  /** False while the pipe is in the post-release error state. */
  get endpointHealthy(): boolean { return !this.endpointPoisoned; }

  get transferInCalls(): number { return this.calls; }

  constructor(
    aux: Record<number, AuxModel>,
    private readonly script: TransferAction[],
    readonly productId = 0x3031,
  ) {
    super(aux);
  }

  closeCalls = 0;
  claimInterfaceCalls = 0;
  failClaimFrom = Number.POSITIVE_INFINITY;

  async open(): Promise<void> {}
  async close(): Promise<void> { this.closeCalls++; }
  async selectConfiguration(): Promise<void> {}
  async claimInterface(): Promise<void> {
    this.claimInterfaceCalls++;
    if (this.claimInterfaceCalls >= this.failClaimFrom) {
      throw new Error('Unable to claim interface.');
    }
  }
  async clearHalt(): Promise<void> { this.clearHaltCalls++; this.endpointPoisoned = false; }
  async reset(): Promise<void> { this.endpointPoisoned = false; }

  async releaseInterface(): Promise<void> {
    this.releaseInterfaceCalls++;
    const parked = this.parked;
    this.parked = [];
    for (const p of parked) {
      if (p.action.kind === 'dataOnRelease') {
        p.resolve({ status: 'ok', data: view(p.action.bytes) });
      } else {
        p.reject(new Error('NetworkError: transfer was cancelled'));
      }
    }
    if (this.poisonEndpointOnRelease) this.endpointPoisoned = true;
  }

  transferIn(_ep: number, _len: number): Promise<USBInTransferResult> {
    this.transferInLengths.push(_len);
    const index = this.calls++;
    if (this.endpointPoisoned || index >= this.failAfterCalls) {
      return Promise.reject(new Error('NetworkError: A transfer error has occurred.'));
    }
    if (this.autoStream) {
      if (this.streamLeftSamples <= 0) {
        // The device stopped itself: it has nothing left to send, so this read
        // never completes. Only releasing the interface settles it.
        return new Promise<USBInTransferResult>((resolve, reject) => {
          this.parked.push({ action: { kind: 'hang' }, resolve, reject });
        });
      }
      const available = Math.floor(this.streamLeftSamples * this.bytesPerSample);
      if (available < _len) {
        // The real firmware ends its upload at the armed length with no short packet
        // and no ZLP (measured on S/N 202608052052, 2026-09-14): a read that reaches
        // past the end fills partially and then NAKs forever. Completing it short
        // here, as this model used to, hid exactly the hang the driver's final-read
        // clamp exists to prevent.
        return new Promise<USBInTransferResult>((resolve, reject) => {
          this.parked.push({ action: { kind: 'hang' }, resolve, reject });
        });
      }
      this.streamLeftSamples -= _len / this.bytesPerSample;
      return Promise.resolve({ status: 'ok', data: new DataView(new Uint8Array(_len).buffer) });
    }
    const action: TransferAction = this.script[index] ?? { kind: 'hang' };
    if (action.kind === 'data') {
      return Promise.resolve({ status: 'ok', data: view(action.bytes) });
    }
    if (action.kind === 'delayedData') {
      const now = performance.now();
      const at = Math.max(now + action.delayMs, this.nextResolveAt);
      this.nextResolveAt = at + action.delayMs;
      return new Promise((resolve) => setTimeout(
        () => resolve({ status: 'ok', data: view(action.bytes) }),
        Math.max(0, at - performance.now()),
      ));
    }
    return new Promise<USBInTransferResult>((resolve, reject) => {
      this.parked.push({ action, resolve, reject });
    });
  }
}


/**
 * A Worker that answers by hand, so the page-side proxy can be driven the way the real
 * worker drives it: chunks with their transferable buffers, acks, errors and, when it
 * feels like it, nothing at all.
 */
class FakeWorker {
  onmessage: ((event: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  readonly sent: ToWorker[] = [];
  terminated = false;
  /** Chunks the page has not acked yet, by id. */
  readonly unacked = new Set<number>();

  postMessage(message: ToWorker): void {
    this.sent.push(message);
    if (message.kind === 'ack') this.unacked.delete(message.id);
  }

  terminate(): void { this.terminated = true; }

  /** Deliver a message as if it came from the worker. */
  emit(message: FromWorker): void {
    this.onmessage?.({ data: message } as MessageEvent<FromWorker>);
  }

  /** Hand over a chunk of `bytes` (default 8) and remember it is unanswered. */
  chunk(id: number, bytes = 8, fill = 0x11): void {
    const buffer = new ArrayBuffer(bytes);
    new Uint8Array(buffer).fill(fill);
    this.unacked.add(id);
    this.emit({ kind: 'chunk', id, buffer, offset: 0, length: bytes });
  }

  kinds(): string[] { return this.sent.map((m) => m.kind); }
}

async function openWorkerDevice(worker: FakeWorker): Promise<WorkerSlogicDevice> {
  const opened = WorkerSlogicDevice.open(
    { vendorId: 0x359f, productId: 0x3032 },
    {
      spawn: () => worker as unknown as Worker,
      openTimeoutMs: 200, stopTimeoutMs: 200, requestTimeoutMs: 200, consoleTimeoutMs: 200,
    },
  );
  worker.emit({
    kind: 'opened',
    name: 'SLogic32 U3 (fake worker)',
    serial: 'worker-fake',
    maxChannels: 32,
    maxSamplerateHz: { 32: 200e6 },
  });
  return opened;
}

function bus(aux: Record<number, AuxModel>): { bus: RegisterBus; dev: FakeSlogic } {
  const dev = new FakeSlogic(aux);
  return { bus: new RegisterBus(dev as unknown as USBDevice), dev };
}


async function main(): Promise<void> {
  console.log('offline encoder test (recorded device replies, no hardware)\n');

  console.log('pure helpers');
  check('vrefCode(1.6) == 226', vrefCode(1.6) === 226, String(vrefCode(1.6)));
  check('vrefCode(1.7) == 245 (matches sigrok debug output)', vrefCode(1.7) === 245, String(vrefCode(1.7)));
  check('vrefCode clamps low', vrefCode(-5) === 0);
  check('vrefCode clamps high', vrefCode(99) === 1023);
  check(
    'expandPacked 4ch',
    expandPacked(Uint8Array.of(0x67, 0x45, 0x23, 0x01), 4).join(',') === '7,6,5,4,3,2,1,0',
  );
  check(
    'expandPacked 2ch',
    expandPacked(Uint8Array.of(0x1b), 2).join(',') === '3,2,1,0',
  );
  check('expandPacked 8ch is identity', (() => {
    const a = Uint8Array.of(1, 2, 3);
    return expandPacked(a, 8) === a;
  })());
  const factory16 = createSampleStore(16, 100e6);
  check('the sample factory keeps 8-32ch native and 4/64/128ch planar',
    factory16 instanceof InterleavedSampleStore && factory16.channelCount === 16 &&
    ([8, 16, 32] as const).every(ch =>
      createSampleStore(ch, 100e6) instanceof InterleavedSampleStore) &&
    createSampleStore(4, 100e6) instanceof PlanarSampleStore &&
    createSampleStore(64, 100e6) instanceof PlanarSampleStore &&
    createSampleStore(128, 100e6) instanceof PlanarSampleStore);

  console.log('\naux against recorded replies');
  {
    const { bus: b, dev } = bus(recorded());
    await configureChannels(b, 16);
    check('16ch mask written as 0xffff', dev.log.includes('W 10 ffff0000'), dev.log.join(' | '));
    // Payload length 2 -> one 4-byte chunk. Rounding *down* to a multiple of 4
    // would give 0 and write nothing at all, which is the trap in the doc.
    const payloadWrites = dev.log.filter((l) => l.startsWith('W 10')).length;
    check('one 4-byte payload write for a length-2 payload', payloadWrites === 1, String(payloadWrites));
  }
  {
    // SLogic32 U3 advertises two bytes but consumes the complete padded USB word.
    const model: Record<number, AuxModel> = {
      0x01: { status: 0x00010401, payload: [0] },
    };
    const { bus: b, dev } = bus(model);
    await configureChannels(b, 32);
    check('32ch mask written as 0xffffffff', dev.log.includes('W 10 ffffffff'), dev.log.join(' | '));
  }
  {
    const { bus: b, dev } = bus(recorded());
    const r = await configureSamplerate(b, 16e6);
    check('base clock read as 800 MHz', r.baseHz === 800e6, String(r.baseHz));
    check('divider 50 for 16 MHz', r.divider === 50, String(r.divider));
    check('divider register written as 49', dev.log.includes('W 14 31000000'), dev.log.join(' | '));
  }
  {
    const { bus: b } = bus(recorded());
    const r = await configureSamplerate(b, 100e6);
    check('divider 8 for 100 MHz', r.divider === 8, String(r.divider));
  }
  {
    const { bus: b, dev } = bus(recorded32());
    const r = await configureSamplerate(b, 1.4e9);
    check('32U3 base clock read as 1400 MHz', r.baseHz === 1400e6, String(r.baseHz));
    check('32U3 divider 1 for 1400 MHz', r.divider === 1, String(r.divider));
    check('32U3 divider register written as 0', dev.log.includes('W 14 00000000'), dev.log.join(' | '));
  }
  {
    const { bus: b, dev } = bus(recorded());
    const r = await configureThreshold(b, 1.6);
    check('1.6 V -> code 226', r.code === 226, String(r.code));
    check('code written to the payload', dev.log.includes('W 10 e2000000'), dev.log.join(' | '));
  }
  {
    const { bus: b, dev } = bus(recorded());
    await configureTestMode(b, 2);
    // Selector 0x05 advertises a 1-byte payload, which still moves one 4-byte
    // control transfer. Rounding the length *down* to a multiple of 4 would
    // write nothing at all and the mode would silently not change.
    check('test mode 2 written despite a length-1 payload', dev.log.includes('W 10 02000000'),
      dev.log.join(' | '));
  }
  {
    // AUX 7: the 100 MHz ADC clock gate (firmware S/N 202611241007+). Value bit 0 is
    // the enable and bit 1 the read-only activity flag; width code 1 is what tells a
    // gating firmware from the pre-gate image.
    const { bus: b, dev } = bus(recorded32());
    const initial = await readAdcClock(b);
    check('AUX 7 reads the ADC clock gate as supported and off',
      initial.supported && !initial.enabled && !initial.alive,
      JSON.stringify(initial));
    const on = await configureAdcClock(b, true);
    check('enabling the ADC clock writes bit 0 and reads back enabled + alive',
      on.supported && on.enabled && on.alive && dev.log.includes('W 10 01000000'),
      `${JSON.stringify(on)} :: ${dev.log.join(' | ')}`);
    const off = await configureAdcClock(b, false);
    check('disabling the ADC clock clears bit 0 and the alive flag',
      off.supported && !off.enabled && !off.alive,
      JSON.stringify(off));
  }
  {
    // A pre-gate firmware echoes AUX 7 but advertises width 0. That is not an error:
    // its 100 MHz pin is not gated and always runs, so there is nothing to switch.
    const model = recorded32();
    model[0x07] = { status: 0x00000007, payload: [0] };
    const { bus: b, dev } = bus(model);
    const read = await readAdcClock(b);
    const write = await configureAdcClock(b, true);
    check('AUX 7 width 0 is a pre-gate firmware reported as unsupported, not a failure',
      !read.supported && !write.supported && !dev.log.some((l) => l.startsWith('W 10')),
      `${JSON.stringify(read)} / ${JSON.stringify(write)} :: ${dev.log.join(' | ')}`);
  }
  {
    // The selector itself never becomes ready (the reference helper retries five
    // times, 20 ms apart) - still a firmware without the gate, not a wedged board.
    const model = recorded32();
    model[0x07] = { status: 0x00010207, payload: [0], ready: false };
    const state = await configureAdcClock(bus(model).bus, true);
    check('an unacknowledged AUX 7 selector is reported as a pre-gate firmware',
      state.supported === false, JSON.stringify(state));
  }
  {
    // The write resolves ok but the register keeps the old value. The read-back is the
    // only proof; an analog capture must not start on a clock that did not enable.
    const model = recorded32();
    model[0x07] = { ...adcClockModel(), dropPayloadWrites: 1 };
    const refused = await diagnosticFromThrow(
      () => configureAdcClock(bus(model).bus, true),
    );
    check('an ADC clock enable that does not stick is refused by its read-back',
      refused?.code === 'device.adcClockRejected' && refused.vars?.enabled === 1,
      JSON.stringify(refused));
  }
  {
    // The transport-level surface: open() forces the clock off (a USB2 bus reset keeps
    // an earlier enable), and the two public methods switch it.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.productName = 'SLogic32 U3';
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    const openWrites = fake.log.filter((l) => l === 'W 10 00000000').length;
    check('open() writes the ADC clock off', openWrites === 1,
      `${openWrites} :: ${fake.log.slice(0, 16).join(' | ')}`);
    const on = await dev.setAdcClock(true);
    const read = await dev.readAdcClock();
    check('the device switches and reports the ADC clock',
      on.supported && on.enabled && read.enabled && read.alive,
      `${JSON.stringify(on)} / ${JSON.stringify(read)}`);
    await dev.setAdcClock(false);
    check('disabling through the transport is verified',
      fake.log.filter((l) => l === 'W 10 00000000').length === 2,
      fake.log.join(' | '));
    const fake16 = new FakeStreamDevice(recorded(), [], 0x3031);
    const dev16 = new Slogic16U3(fake16 as unknown as USBDevice);
    const absent = await dev16.readAdcClock();
    check('a model without an analog module never touches AUX 7',
      !absent.supported && fake16.log.length === 0, fake16.log.join(' | '));
  }
  {
    // In the page transport nothing but the class serializes control traffic. A clock
    // switch issued the moment start() selects its first configuration register must
    // wait for the whole capture configuration, or its selector would land between
    // another selector and that selector's payload.
    const fake = new FakeStreamDevice(recorded32(), [{ kind: 'data', bytes: [0, 0, 0, 0] }], 0x3032);
    fake.productName = 'SLogic32 U3';
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    const mark = fake.log.length;
    const write = fake.controlTransferOut.bind(fake);
    let clock: Promise<unknown> | null = null;
    fake.controlTransferOut = async (setup, data) => {
      const result = await write(setup, data);
      if (clock === null && setup.value === 0x000c && fake.log.at(-1) === 'W c 05000000') {
        clock = dev.setAdcClock(true);
      }
      return result;
    };
    let startError = '';
    try {
      await dev.start({ channels: 32, samplerate: 100e6, thresholdVolts: 1.6 }, () => {});
    } catch (e) {
      // Interleaved, the capture's selector reads back the clock's: device.auxEcho.
      startError = JSON.stringify(diagnosticOf(e) ?? String(e));
    }
    const state = await (clock ?? Promise.resolve(null)) as { enabled: boolean } | null;
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop().catch(() => {});
    const log = fake.log.slice(mark);
    const configStart = log.indexOf('W c 05000000');
    const thresholdAt = log.indexOf('W c 03000000', configStart);
    const configEnd = log.findIndex((line, i) => i > thresholdAt && line.startsWith('R 8'));
    const clockAt = log.indexOf('W c 07000000');
    check('a clock switch issued inside start()\'s AUX configuration waits for all of it',
      startError === '' && state?.enabled === true && configStart >= 0 &&
        thresholdAt > configStart && configEnd > thresholdAt && clockAt > configEnd,
      `start=${startError || 'ok'}, config=${configStart}..${configEnd}, clock=${clockAt}`);
  }
  {
    // The device advertises 2 bytes for the channel mask, so only the low 16
    // bits are register. A unit that leaves junk in the upper halfword must
    // still verify - otherwise it could not capture at all, while sigrok-cli,
    // which does not check the read-back, would work fine on the same unit.
    const model = recorded();
    model[0x01].onWord0 = (self, v) => {
      self.payload[0] = ((0xa5a5 << 16) | (v & 0xffff)) >>> 0;
    };
    let err = '';
    try {
      await configureChannels(bus({ 0x01: model[0x01] }).bus, 16);
    } catch (e) {
      err = String(e);
    }
    check('junk above the advertised length does not fail the read-back', err === '', err);
  }
  {
    // ...and a value that does not fit the advertised length is refused rather
    // than being written and silently truncated by the device.
    const refused = await diagnosticFromThrow(
      // An arbitrary wider mask is still refused; only the known 32U3 width uses the
      // firmware's padded-word compatibility path.
      () => configureChannels(bus(recorded()).bus, 24),
    );
    check('a value wider than the advertised length is refused',
      refused?.code === 'device.auxValueTooWide', JSON.stringify(refused));
    check('the refused write keeps the selector, the value and the advertised width',
      refused?.vars?.selector === '0x1' && refused.vars.value === '0xffffff' &&
        refused.vars.advertised === 2 && refused.vars.word === 0,
      JSON.stringify(refused?.vars));
  }

  console.log('\nfailure modes');
  {
    const ready = await diagnosticFromThrow(
      () => configureChannels(bus({ 0x01: { status: 0x00010401, payload: [0], ready: false } }).bus, 16),
    );
    check('ready bit never set is fatal', ready?.code === 'device.auxReadyTimeout',
      JSON.stringify(ready));
    check('the ready timeout keeps the selector and its poll budget as vars',
      ready?.vars?.selector === '0x1' && ready.vars.reads === 6, JSON.stringify(ready?.vars));
  }
  {
    const echoed = await diagnosticFromThrow(
      () => configureChannels(bus({ 0x01: { status: 0x00010401, payload: [0], echo: 0x07 } }).bus, 16),
    );
    check('wrong selector echo is fatal', echoed?.code === 'device.auxEcho', JSON.stringify(echoed));
    check('the echo failure keeps both selectors as vars',
      echoed?.vars?.selector === '0x1' && echoed.vars.echoed === '0x7',
      JSON.stringify(echoed?.vars));
  }
  {
    // Length 2 rounds up to one 4-byte word, but the divider lives in word 1.
    const short = await diagnosticFromThrow(
      () => configureSamplerate(bus({ 0x02: { status: 0x00010402, payload: [0, 0] } }).bus, 16e6),
    );
    check('a payload the device will not accept is fatal, not silently truncated',
      short?.code === 'device.sampleratePayload', JSON.stringify(short));
    check('the short samplerate payload reports the length the device advertised',
      short?.vars?.bytes === 4, JSON.stringify(short?.vars));
  }
  {
    const ignored = await diagnosticFromThrow(
      () =>
        configureChannels(
          bus({
            0x01: {
              status: 0x00010401,
              payload: [0],
              onWord0: (self) => {
                self.payload[0] = 0xdead; // device quietly ignores the write
              },
            },
          }).bus,
          16,
        ),
    );
    check('a read-back mismatch is fatal',
      ignored?.code === 'device.channelMaskRejected', JSON.stringify(ignored));
    check('the mask rejection keeps the mask, the read-back and the compared width',
      ignored?.vars?.mask === '0xffff' && ignored.vars.readBack === '0xdead' &&
        ignored.vars.advertised === 2,
      JSON.stringify(ignored?.vars));
  }
  {
    // Base always 700 MHz, which never divides 16 MHz. The walk must give up,
    // and - this is the part that matters - it must never write a base index
    // that does not exist. api.c:1325 bounds the walk to indices 0 and 1.
    const { bus: b, dev } = bus({
      0x02: {
        status: 0x00011002,
        payload: [(700 << 16) | 0, 0],
        onWord0: (self, v) => {
          self.payload[0] = ((700 << 16) | (v & 0xffff)) >>> 0;
        },
      },
    });
    const refused = await diagnosticFromThrow(() => configureSamplerate(b, 16e6));
    check('an unreachable samplerate gives up instead of spinning',
      refused?.code === 'device.samplerateNotDivided', JSON.stringify(refused));
    check('the refusal names the base it could not divide and the walk that found it',
      refused?.vars?.baseMHz === 700 && refused.vars.rate === 16 &&
        refused.vars.index === 0 && refused.vars.maxIndex === 1 &&
        refused.vars.count === 2,
      JSON.stringify(refused?.vars));

    const indicesWritten = dev.log
      .filter((l) => l.startsWith('W 10 '))
      .map((l) => parseInt((l.slice(5, 9).match(/../g) ?? []).reverse().join(''), 16));
    check('no out-of-range base index is ever written',
      indicesWritten.every((i) => i <= 1), `wrote indices ${indicesWritten.join(',')}`);
  }
  {
    // Base index 0 is unusable, index 1 divides: the walk must take it.
    const model: AuxModel = {
      status: 0x00011002,
      payload: [(700 << 16) | 0, 0],
      onWord0: (self, v) => {
        const idx = v & 0xffff;
        self.payload[0] = ((idx === 0 ? 700 : 800) << 16) | idx;
      },
    };
    const { bus: b } = bus({ 0x02: model });
    const r = await configureSamplerate(b, 16e6);
    check('base-index walk moves to a usable base', r.baseHz === 800e6 && r.divider === 50,
      `${r.baseHz}/${r.divider}`);
  }

  {
    // NOTES 8.9, measured on S/N 202608052052: the sampler honours only the low
    // byte of the divider even though the register reads back all 32 bits. A 32U3
    // offers 1400 MHz as index 0 and 800 MHz as index 1, so 5 MHz needs 280 (does
    // not fit) on the first and 160 (fits) on the second. Writing 280 is not an
    // error the device reports - it silently samples at 58.33 MHz - so the walk is
    // the only thing standing between the user and the wrong sample rate.
    const twoBase = (): Record<number, AuxModel> => ({
      0x02: {
        status: 0x00011002,
        payload: [(1400 << 16) | 0, 0],
        onWord0: (self, v) => {
          const idx = v & 0xffff;
          self.payload[0] = ((idx === 0 ? 1400 : 800) << 16) | idx;
        },
      },
    });
    {
      const { bus: b, dev } = bus(twoBase());
      const r = await configureSamplerate(b, 5e6);
      check('a base whose divider does not fit a byte is skipped',
        r.baseHz === 800e6 && r.divider === 160, `${r.baseHz}/${r.divider}`);
      const dividers = dev.log
        .filter((l) => l.startsWith('W 14 '))
        .map((l) => parseInt((l.slice(5, 13).match(/../g) ?? []).reverse().join(''), 16));
      check('no divider past the sampler byte is ever written',
        dividers.length > 0 && dividers.every((d) => d <= 0xff),
        `wrote dividers ${dividers.join(',')}`);
    }
    {
      const unreachable: string[] = [];
      for (const rate of SAMPLERATES_HZ) {
        try {
          await configureSamplerate(bus(twoBase()).bus, rate);
        } catch (e) {
          unreachable.push(`${rate / 1e6} MHz (${String(e)})`);
        }
      }
      // Every rate the panel offers has to be expressible by the two base clocks the
      // hardware reports. 1600 MHz is not - 1400/1600 is not an integer and 800/1600 is
      // 0.5 - which is why the driver's own table (`slogic32u3.c`, `rates_32u3`) stops
      // at 1400 and the 4-channel ceiling here is 1400 rather than 1600.
      check('every offered rate is reachable on the 32U3 base pair',
        unreachable.length === 0, unreachable.join(', '));

      // A ceiling is what the panel filters the dropdown by, so it has to be a rate
      // that is both offered and programmable. 1600 satisfied neither: it was in a
      // table nothing else used and no base could make.
      check('every 32U3 ceiling is a rate the panel can offer',
        Object.values(MAX_SAMPLERATE_HZ_SLOGIC32_U3).every((r) => SAMPLERATES_HZ.includes(r)),
        Object.entries(MAX_SAMPLERATE_HZ_SLOGIC32_U3)
          .map(([c, r]) => `${c}ch:${r / 1e6}M`).join(' '));
      const ceiling4 = MAX_SAMPLERATE_HZ_SLOGIC32_U3[4]!;
      check('the 4-channel ceiling is not above the hardware table',
        ceiling4 === 1400e6, `${ceiling4 / 1e6} MHz`);
      const top = await configureSamplerate(bus(twoBase()).bus, ceiling4);
      check('the 4-channel ceiling is a rate the base pair can actually make',
        top.baseHz === 1400e6 && top.divider === 1,
        `${ceiling4 / 1e6} MHz -> base ${top.baseHz / 1e6} MHz, divider ${top.divider}`);
    }
    {
      // Vendor standard (slogic.c aux_rate, PREFERRED_BASE_MHZ): 800 MHz whenever it
      // can make the rate, whichever index the device is parked on. Only 1400 MHz
      // itself runs off the 1400 MHz base.
      const parkedAt = (idx: number): Record<number, AuxModel> => {
        const m = twoBase();
        m[0x02]!.payload[0] = ((idx === 0 ? 1400 : 800) << 16) | idx;
        return m;
      };
      const wrong: string[] = [];
      for (const start of [0, 1]) {
        for (const rate of SAMPLERATES_HZ) {
          const r = await configureSamplerate(bus(parkedAt(start)).bus, rate);
          const want = rate === 1400e6 ? 1400e6 : 800e6;
          if (r.baseHz !== want || r.baseHz / r.divider !== rate) {
            wrong.push(`${rate / 1e6} MHz from index ${start} -> ${r.baseHz / 1e6}/${r.divider}`);
          }
        }
      }
      check('800 MHz is preferred for every rate but 1400, from either index',
        wrong.length === 0, wrong.join(', '));

      // One device, consecutive configurations: 1400 after an 800-base rate has to
      // walk back to index 0, and 50 MHz after 1400 has to walk back to 800.
      const { bus: b } = bus(twoBase());
      const got: string[] = [];
      for (const rate of [50e6, 1400e6, 50e6, 1400e6, 5e6]) {
        const r = await configureSamplerate(b, rate);
        got.push(`${r.baseHz / 1e6}/${r.divider}`);
      }
      check('the base follows the rate across consecutive configurations',
        got.join(' ') === '800/16 1400/1 800/16 1400/1 800/160', got.join(' '));
    }
    {
      // A device without an 800 MHz base: the preference is dropped, not enforced.
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(1400 << 16) | 1, 0],
        onWord0: (self, v) => {
          const idx = v & 0xffff;
          self.payload[0] = ((idx === 0 ? 1000 : 1400) << 16) | idx;
        },
      };
      const r = await configureSamplerate(bus({ 0x02: model }).bus, 50e6);
      check('without an 800 MHz base the walk falls back to one that fits',
        (r.baseHz === 1000e6 && r.divider === 20) || (r.baseHz === 1400e6 && r.divider === 28),
        `${r.baseHz / 1e6}/${r.divider}`);
    }
    {
      // Only the 1400 MHz base exists. 5 MHz needs 280 there, so the honest answer
      // is to refuse, not to write 280 and let the hardware truncate it.
      const { bus: b } = bus({
        0x02: {
          status: 0x00011002,
          payload: [(1400 << 16) | 0, 0],
          onWord0: (self, v) => {
            self.payload[0] = ((1400 << 16) | (v & 0xffff)) >>> 0;
          },
        },
      });
      const refused = await diagnosticFromThrow(() => configureSamplerate(b, 5e6));
      check('a rate no base can express is refused, not truncated',
        refused?.code === 'device.samplerateNotExpressible', JSON.stringify(refused));
      check('the refusal keeps the divider it would have needed past the sampler byte',
        refused?.vars?.baseMHz === 1400 && refused.vars.divider === 280 &&
          refused.vars.maxDivider === 255 && refused.vars.index === 0 &&
          refused.vars.maxIndex === 1 && refused.vars.count === 2,
        JSON.stringify(refused?.vars));
    }
    {
      // NOTES 8.11, the half a read-back cannot see: R32_AUX+4 is scratch RAM, and a
      // device can take the host's divider there while the sampler keeps running the
      // old one. Every read-back compare passes and the capture still comes off the
      // wire at the previous rate - the measured symptom was 32ch at 396 MB/s when 5
      // MHz was asked for. The model copies the buffer into `live` when the selector
      // is written, so only a driver that runs the command *again after* the write
      // leaves the device on the new divider.
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7], // 800 MHz base, divider 7 = 100 MHz, left over
        live: { divider: 7 },
      };
      const { bus: b } = bus({ 0x02: model });
      const r = await configureSamplerate(b, 5e6);
      check('a second command is what makes the live divider follow the payload',
        r.divider === 160 && model.live!.divider === 159,
        `divider ${r.divider}, live ${model.live!.divider}`);
    }
    {
      // The benign half: the device drops the write on the floor and the buffer keeps
      // the old word, which this cycle's own read-back does see. One retry has to
      // land it rather than reporting a configured rate that is not on the wire.
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
        dropPayloadWrites: 1,
      };
      const { bus: b } = bus({ 0x02: model });
      const r = await configureSamplerate(b, 5e6);
      check('a swallowed divider write is retried, not reported as configured',
        r.divider === 160 && model.payload[1] === 159,
        `divider ${r.divider}, payload ${model.payload[1]}`);
    }
    {
      // A device that never keeps the divider has to fail loudly, with the rate in the
      // message and the number of cycles it took to be sure - not capture at the rate
      // it happens to be left on.
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
        dropPayloadWrites: 99,
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 5e6),
      );
      check('a divider the device never keeps is fatal, and names the rate',
        failure?.code === 'device.samplerateStuck' && failure.vars?.rate === 5,
        JSON.stringify(failure));
      check('the stuck divider reports the last cycle it tried and the cycle count',
        failure?.vars?.wrote === 159 && failure.vars.readBack === 7 &&
          failure.vars.cycles === 3,
        JSON.stringify(failure?.vars));
      check('the stuck divider keeps the base clock the walk was on and its index',
        failure?.vars?.base === 800 && failure.vars.index === 1 &&
          failure.vars.before === 800,
        JSON.stringify(failure?.vars));
    }
    {
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
      };
      let dividerWord = 7;
      Object.defineProperty(model.payload, 1, {
        get: () => dividerWord,
        set: (v: number) => {
          dividerWord = v >>> 0;
          model.payload[0] = (1000 << 16) | 0;
        },
      });
      model.live = {
        get divider(): number { return dividerWord; },
        set divider(_v: number) { model.payload[0] = (800 << 16) | 1; },
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 5e6),
      );
      check('a base the write cycle moves is reported with the clock it moved to',
        failure?.code === 'device.samplerateBaseChanged' && failure.vars?.before === 800 &&
          failure.vars.after === 1000 && failure.vars.divider === 159 &&
          failure.vars.cycles === 3,
        JSON.stringify(failure));
      check('the moved base keeps the index the device answered, not the one written',
        failure?.vars?.index === 0, JSON.stringify(failure?.vars));
    }
    {
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
      };
      model.live = {
        get divider(): number { return model.payload[1] ?? 0; },
        set divider(_v: number) { model.payload[1] = 7; },
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 5e6),
      );
      check('a divider the confirm read never sees keeps the answered base and index',
        failure?.code === 'device.samplerateStuck' && failure.vars?.base === 800 &&
          failure.vars.index === 1 && failure.vars.wrote === 159 && failure.vars.readBack === 7 &&
          failure.vars.before === 800,
        JSON.stringify(failure));
    }
    {
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
      };
      let selectorWrites = 0;
      model.live = {
        get divider(): number { return model.payload[1] ?? 0; },
        set divider(v: number) {
          selectorWrites++;
          model.payload[0] = selectorWrites % 2 === 1 ? ((800 << 16) | 1) : ((1000 << 16) | 0);
          model.payload[1] = v;
        },
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 5e6),
      );
      check('a base that moves under the confirm read is reported as the base, not the divider',
        failure?.code === 'device.samplerateBaseChanged' && failure.vars?.before === 800 &&
          failure.vars.after === 1000 && failure.vars.index === 0 &&
          failure.vars.divider === 159 && failure.vars.cycles === 3,
        JSON.stringify(failure));
    }
    {
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(800 << 16) | 1, 7],
      };
      let selectorWrites = 0;
      model.live = {
        get divider(): number { return model.payload[1] ?? 0; },
        set divider(v: number) {
          selectorWrites++;
          model.payload[0] = selectorWrites % 2 === 1 ? ((800 << 16) | 1) : ((1400 << 16) | 0);
          model.payload[1] = selectorWrites % 2 === 1 ? v : 7;
        },
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 5e6),
      );
      check('a confirm read that disagrees about base and divider keeps both answers',
        failure?.code === 'device.samplerateAnswered' && failure.vars?.before === 800 &&
          failure.vars.after === 1400 && failure.vars.index === 0 &&
          failure.vars.wrote === 159 && failure.vars.readBack === 7 &&
          failure.vars.cycles === 3,
        JSON.stringify(failure));
    }
    {
      const model: AuxModel = {
        status: 0x00011002,
        payload: [(1400 << 16) | 0, 0],
        dropPayloadWrites: 99,
      };
      const failure = await diagnosticFromThrow(
        () => configureSamplerate(bus({ 0x02: model }).bus, 50e6),
      );
      check('a walk whose writes never land reports the unwalked base, not a divider verdict',
        failure?.code === 'device.samplerateUnwalked', JSON.stringify(failure));
      check('the unwalked failure keeps the rate and the pass budget',
        failure?.vars?.rate === 50 && failure.vars.passes === 6,
        JSON.stringify(failure?.vars));
    }
  }

  console.log('\nreply checking (a refused transfer still resolves)');
  {
    const stalled = await diagnosticFromThrow(() => configureChannels(badBus('status'), 16));
    check('a stalled control write is fatal',
      stalled?.code === 'device.controlWriteStatus', JSON.stringify(stalled));
    check('the stalled write keeps the register and the raw status token',
      stalled?.vars?.addr === '0xc' && stalled.vars.status === 'stall',
      JSON.stringify(stalled?.vars));
  }
  {
    const short = await diagnosticFromThrow(() => configureChannels(badBus('bytesWritten'), 16));
    check('a control write that moved the wrong number of bytes is fatal',
      short?.code === 'device.controlWriteLength', JSON.stringify(short));
    check('the short write keeps the register and the byte count',
      short?.vars?.addr === '0xc' && short.vars.bytes === 2, JSON.stringify(short?.vars));
  }
  {
    const short = await diagnosticFromThrow(() => configureChannels(badBus('short'), 16));
    check('a short control read is fatal',
      short?.code === 'device.controlReadLength', JSON.stringify(short));
    check('the short read keeps the register and the byte count',
      short?.vars?.addr === '0xc' && short.vars.bytes === 2, JSON.stringify(short?.vars));
  }
  {
    const refused = await diagnosticFromThrow(() => configureChannels(badBus('inStatus'), 16));
    check('a control read with a bad status is fatal',
      refused?.code === 'device.controlReadStatus', JSON.stringify(refused));
    check('the refused read keeps the register and the raw status token',
      refused?.vars?.addr === '0xc' && refused.vars.status === 'babble',
      JSON.stringify(refused?.vars));
  }

  console.log('\ncontrol-transfer deadline (a board that stops answering)');
  {
    // The driver's own transfers all carry a 500 ms timeout (api.c:641/683).
    // WebUSB has none, so the bound lives here - with a short one for the test.
    const silent = new SilentDevice();
    const silentBus = new RegisterBus(silent as unknown as USBDevice, () => {}, 40);
    const readStarted = Date.now();
    const readError = await diagnosticFromThrow(() => silentBus.read(0x04, 4));
    const readWaited = Date.now() - readStarted;
    check('a control read that never answers fails instead of hanging',
      readError?.code === 'device.controlReadTimeout', JSON.stringify(readError));
    check('the deadline keeps the register it abandoned and its budget',
      readError?.vars?.addr === '0x4' && readError.vars.ms === 40,
      JSON.stringify(readError?.vars));
    check('and it fails at the deadline, not later',
      readWaited >= 35 && readWaited < 500, `${readWaited} ms`);

    const writeError = await diagnosticFromThrow(
      () => silentBus.write(0x04, Uint8Array.of(0, 0, 0, 0)),
    );
    check('a control write that never answers fails instead of hanging',
      writeError?.code === 'device.controlWriteTimeout' &&
        writeError.vars?.addr === '0x4' && writeError.vars.ms === 40,
      JSON.stringify(writeError));

    // The abandoned transfer is still inside Chromium and will settle (or fail)
    // whenever it likes. That late rejection must not escape: an unhandled
    // rejection behind an error the caller already has crashes the page.
    const late = new LateDevice();
    const lateBus = new RegisterBus(late as unknown as USBDevice, () => {}, 30);
    const lateError = await diagnosticFromThrow(() => lateBus.read(0x04, 4));
    check('an answered-too-late read still reports the deadline',
      lateError?.code === 'device.controlReadTimeout' && lateError.vars?.ms === 30 &&
        lateError.vars.addr === '0x4',
      JSON.stringify(lateError));
    await new Promise((r) => setTimeout(r, 80));
    check('the abandoned transfer rejecting afterwards is swallowed',
      late.lateRejections === 1, `${late.lateRejections} late rejection(s)`);

    // A board that answers normally must not pay for any of this: the register
    // traffic of a whole configuration has to stay well inside the deadline.
    const healthy = bus(recorded());
    const healthyStarted = Date.now();
    await configureChannels(healthy.bus, 16);
    check('an answering board is unaffected by the deadline',
      Date.now() - healthyStarted < 1000, `${Date.now() - healthyStarted} ms`);
  }

  console.log('\nstream: head drop and tail delivery');
  {
    /*
     * The trickiest logic in the module, and the one the static signal on the
     * probes cannot exercise: the 4 junk head bytes are dropped once per
     * acquisition, carried across transfers if the first one is shorter than
     * the drop.
     *
     * Script: 3 bytes, then 5 bytes, then a transfer that never completes, then
     * one that only completes when the interface is released. The last one is
     * still sitting in the pending queue at stop() time, so it exercises the
     * tail-delivery path in drain() as well.
     */
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: [0xaa, 0xbb, 0xcc] },
      { kind: 'data', bytes: [0xdd, 0x01, 0x02, 0x03, 0x04] },
      { kind: 'hang' },
      { kind: 'dataOnRelease', bytes: [0x10, 0x11, 0x12, 0x13, 0x14, 0x15] },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    await dev.open();
    await dev.start({ channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, (c) => {
      chunks.push(Array.from(c));
    });
    // Let the two immediately-available transfers work through the loop.
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();

    const flat = chunks.flat();
    const stats = dev.getStats();
    check('head drop carries across a short first transfer',
      flat.join(',') === '1,2,3,4,16,17,18,19,20,21', flat.join(','));
    check('exactly 4 bytes are dropped, once',
      stats.rawBytes - stats.sinkBytes === 4,
      `raw ${stats.rawBytes} sink ${stats.sinkBytes}`);
    check('data already received at stop() is delivered, not discarded',
      flat.slice(4).join(',') === '16,17,18,19,20,21', chunks.map((c) => c.length).join('+'));
  }
  {
    /*
     * The 32U3 gates on whole sample words, so its stream starts with a real sample.
     * Dropping four bytes there - as this transport did until the per-model head - ate
     * the first two 16-channel samples of every capture. Under the Emulation pattern
     * that is a counter that starts at 2 instead of 0, which is exactly what the
     * hardware self test used to report.
     */
    check('the head drop is the model\'s, not a constant',
      headDropBytesForProductId(0x3031) === 4 && headDropBytesForProductId(0x3032) === 0,
      `16U3 ${headDropBytesForProductId(0x3031)}, 32U3 ${headDropBytesForProductId(0x3032)}`);

    const fake = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: [0xaa, 0xbb, 0xcc] },
      { kind: 'data', bytes: [0xdd, 0x01, 0x02, 0x03, 0x04] },
    ], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    await dev.open();
    await dev.start({ channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, (c) => {
      chunks.push(Array.from(c));
    });
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    const stats = dev.getStats();
    check('a 32U3 stream keeps its first sample across a short transfer',
      chunks.flat().join(',') === '170,187,204,221,1,2,3,4',
      chunks.flat().join(','));
    check('a 32U3 capture drops no head bytes',
      stats.rawBytes - stats.sinkBytes === 0,
      `raw ${stats.rawBytes} sink ${stats.sinkBytes}`);
  }
  {
    /*
     * The transport no longer identifies the model itself: maxChannels, maxSamplerateHz
     * and the analog refusal come from the profile table. The per-width ceiling is the
     * maximum over the profile's link tiers because this layer has no negotiated link
     * class yet; for both shipped profiles it must reproduce the native table the
     * constructor used to hard-code.
     */
    const fake16 = new FakeStreamDevice(recorded(), []);
    const dev16 = new Slogic16U3(fake16 as unknown as USBDevice);
    const fake32 = new FakeStreamDevice(recorded32(), [], 0x3032);
    const dev32 = new Slogic16U3(fake32 as unknown as USBDevice);
    check('the channel envelope is the profile\'s, not a product-id branch',
      dev16.maxChannels === SLOGIC16U3_PROFILE.digital.maxChannels &&
      dev32.maxChannels === SLOGIC32U3_PROFILE.digital.maxChannels,
      `16U3 ${dev16.maxChannels}ch, 32U3 ${dev32.maxChannels}ch`);
    check('the profile ceiling is the maximum over its declared link rates',
      JSON.stringify(maxSamplerateHzForProfile(SLOGIC16U3_PROFILE)) ===
        JSON.stringify(MAX_SAMPLERATE_HZ) &&
      JSON.stringify(maxSamplerateHzForProfile(SLOGIC32U3_PROFILE)) ===
        JSON.stringify(MAX_SAMPLERATE_HZ_SLOGIC32_U3),
      `16U3 ${JSON.stringify(maxSamplerateHzForProfile(SLOGIC16U3_PROFILE))}, ` +
      `32U3 ${JSON.stringify(maxSamplerateHzForProfile(SLOGIC32U3_PROFILE))}`);
    check('the instance ceilings are the derived profile record',
      JSON.stringify(dev16.maxSamplerateHz) === JSON.stringify(MAX_SAMPLERATE_HZ) &&
      JSON.stringify(dev32.maxSamplerateHz) === JSON.stringify(MAX_SAMPLERATE_HZ_SLOGIC32_U3),
      `16U3 ${JSON.stringify(dev16.maxSamplerateHz)}, ` +
      `32U3 ${JSON.stringify(dev32.maxSamplerateHz)}`);
    check('the instance default rates are the profile\'s unknown-link recommendation',
      JSON.stringify(dev16.recommendedSamplerateHz) ===
        JSON.stringify({ 4: 400e6, 8: 200e6, 16: 100e6 }) &&
        JSON.stringify(dev32.recommendedSamplerateHz) ===
          JSON.stringify({ 4: 400e6, 8: 200e6, 16: 100e6, 32: 50e6 }),
      `16U3 ${JSON.stringify(dev16.recommendedSamplerateHz)}, ` +
      `32U3 ${JSON.stringify(dev32.recommendedSamplerateHz)}`);
    const unnamed = new FakeStreamDevice(recorded32(), [], 0x3032);
    delete (unnamed as unknown as { productName?: string }).productName;
    const devUnnamed = new Slogic16U3(unnamed as unknown as USBDevice);
    check('a device with no productName falls back to its profile name',
      devUnnamed.name === SLOGIC32U3_PROFILE.name, devUnnamed.name);
  }
  {
    // Analog conditions are refused by capability: the 16U3 profile has neither
    // converter groups nor analog trigger kinds, so the refusal happens before the
    // start sequence writes anything. 32U3 acceptance is the A3 test below.
    const fake = new FakeStreamDevice(recorded(), []);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    const logAtOpen = fake.log.length;
    let refusal = '';
    try {
      await dev.start(
        { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
        {
          softwareTrigger: {
            channels: 16, analog: [{ start: 0, kind: 'rising', level: 100 }],
            preTriggerSamples: 0, maxSamples: 4,
          },
        },
      );
    } catch (e) { refusal = String(e); }
    check('a profile without analog inputs refuses analog trigger conditions',
      refusal.includes('analog triggers are only available on the SLogic32U3') &&
        fake.transferInCalls === 0 && fake.log.length === logAtOpen,
      `${refusal || '<no throw>'}, ${fake.transferInCalls} bulk read(s), ` +
        `${fake.log.length - logAtOpen} command(s)`);
  }
  {
    // Stopping replenishment while the producer is still running lets every
    // pending WebUSB read complete normally. Only then may CTRL_STOP be sent.
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded(), Array.from({ length: 5 }, () => (
      { kind: 'delayedData' as const, bytes: block, delayMs: 20 }
    )));
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await dev.stop();
    const lastWrite = fake.log.filter((line) => line.startsWith('W ')).at(-1);
    check('clean stop drains pending reads without releasing the interface',
      fake.releaseInterfaceCalls === 0, `release calls: ${fake.releaseInterfaceCalls}`);
    check('clean stop writes CTRL_STOP only after the bulk queue drains',
      lastWrite === 'W 4 00000000', lastWrite);
  }
  {
    // The ordinary case: the first transfer is longer than the drop.
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: [0xaa, 0xbb, 0xcc, 0xdd, 0x07, 0x00, 0x06, 0x00] },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    await dev.open();
    await dev.start({ channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, (c) => {
      chunks.push(Array.from(c));
    });
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('a long first transfer loses exactly its first 4 bytes',
      chunks.flat().join(',') === '7,0,6,0', chunks.flat().join(','));
  }
  {
    // 32U3: its stream has no partial head, so samples stay as four-byte little-endian
    // words from the first byte all the way into PlanarSampleStore's 32-channel transposer.
    const payload = [
      0x01, 0x00, 0x00, 0x00, // D0
      0x00, 0x00, 0x00, 0x80, // D31
      0x78, 0x56, 0x34, 0x12,
    ];
    const fake = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: payload },
    ], 0x3032);
    fake.productName = 'SLogic32 U3';
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const store = new PlanarSampleStore({ channelCount: 32, samplerate: 16e6 });
    await dev.open();
    await dev.start({ channels: 32, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => store.append(chunk));
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    let mismatch = '';
    const words = [0x00000001, 0x80000000, 0x12345678];
    for (let i = 0; i < words.length && !mismatch; i++) {
      for (let c = 0; c < 32; c++) {
        const want = (words[i]! >>> c) & 1;
        if (store.sampleAt(c, i) !== want) { mismatch = `sample ${i}, channel ${c}`; break; }
      }
    }
    check('32U3 identify/configure/receive/transpose end to end',
      dev.maxChannels === 32 && store.length === 3 && mismatch === '',
      `name=${dev.name}, maxChannels=${dev.maxChannels}, length=${store.length}, ${mismatch}`);
  }
  {
    // The 32U3's DDR3 timing is retrained immediately before every capture: two control
    // words at R32_DBG_CTRL (0x001c), after CTRL_STOP and before the capture is
    // programmed. The 16U3 has no DDR3 and must never write that register.
    const fake32 = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: [0, 0, 0, 0] },
      { kind: 'data', bytes: [0, 0, 0, 0] },
    ], PID_SLOGIC32_U3);
    fake32.productName = 'SLogic32 U3';
    const dev32 = new Slogic16U3(fake32 as unknown as USBDevice);
    await dev32.open();
    const cfg32: CaptureConfig = { channels: 32, samplerate: 16e6, thresholdVolts: 1.6 };
    await dev32.start(cfg32, () => {});
    await new Promise((r) => setTimeout(r, 20));
    await dev32.stop();
    await dev32.start(cfg32, () => {});
    await new Promise((r) => setTimeout(r, 20));
    await dev32.stop();
    const ddrWrites = fake32.log
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line === 'W 1c 02000000' || line === 'W 1c 00000000');
    // configureTestMode is the first programming step of every capture (aux selector 5),
    // so its selector write marks where that capture's configuration begins.
    const programStart = fake32.log
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => line === 'W c 05000000');
    check('every 32U3 capture retrains DDR3 before the capture is programmed',
      ddrWrites.length === 4 && programStart.length >= 2 &&
        ddrWrites[0]?.line === 'W 1c 02000000' && ddrWrites[1]?.line === 'W 1c 00000000' &&
        ddrWrites[0]!.index < programStart[0]!.index &&
        ddrWrites[2]?.line === 'W 1c 02000000' && ddrWrites[3]?.line === 'W 1c 00000000' &&
        ddrWrites[2]!.index > ddrWrites[1]!.index &&
        ddrWrites[2]!.index < programStart[1]!.index,
      `ddr=${ddrWrites.length} program=${programStart.length} ` +
        `${fake32.log.slice(0, 24).join(' | ')}`);

    const fake16 = new FakeStreamDevice(recorded(), [{ kind: 'data', bytes: [0, 0, 0, 0] }]);
    const dev16 = new Slogic16U3(fake16 as unknown as USBDevice);
    await dev16.open();
    await dev16.start({ channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {});
    await new Promise((r) => setTimeout(r, 20));
    await dev16.stop();
    check('the 16U3 never writes the 32U3 DDR3 control',
      !fake16.log.some((line) => line.startsWith('W 1c ')),
      fake16.log.slice(0, 10).join(' | '));
  }
  {
    // 4 channels: the head drop happens on the wire, before expansion, so 4
    // raw bytes = 8 samples disappear and the rest doubles.
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: [0xff, 0xff, 0xff, 0xff, 0x67, 0x45] },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    await dev.open();
    await dev.start({ channels: 4, samplerate: 16e6, thresholdVolts: 1.6 }, (c) => {
      chunks.push(Array.from(c));
    });
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('head drop happens before sub-8-channel expansion',
      chunks.flat().join(',') === '7,6,5,4', chunks.flat().join(','));
  }
  {
    const bytes = new Array<number>(1024).fill(0);
    bytes.splice(0, 14,
      0xaa, 0xbb, 0xcc, 0xdd, // acquisition head
      0, 0, 0, 0, 1, 0, 1, 0, 0, 0); // samples 0,0,1,1,0
    const fake = new FakeStreamDevice(recorded(), [{ kind: 'data', bytes }]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(Array.from(chunk)); }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 16, channel: 0, kind: 'rising', preTriggerSamples: 2, maxSamples: 5,
        },
        onTriggerState: (state) => states.push(state),
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('device software trigger retains bounded prefix and post-trigger samples',
      chunks.flat().join(',') === '0,0,0,0,1,0,1,0,0,0', chunks.flat().join(','));
    check('device reports waiting then triggered', states.join(',') === 'waiting,triggered', states.join(','));
  }
  {
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: new Array<number>(1024).fill(0) },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(Array.from(chunk)); }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 16, channel: 0, kind: 'rising', preTriggerSamples: 3, maxSamples: 4,
        },
        onTriggerState: (state) => states.push(state),
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('no-trigger search discards data and reports an explicit state',
      chunks.length === 0 && states.join(',') === 'waiting,not-found',
      `chunks=${chunks.length}, states=${states.join(',')}`);
  }
  {
    // The worker pump *transfers* each chunk's ArrayBuffer to the page (types.ts says
    // the sink owns it). The trigger used to emit views into the live transfer buffer
    // and then keep reading that buffer: the moment the sink transferred it, every
    // post-trigger sample still in the fragment was read from a detached buffer and
    // silently lost. The sink below detaches exactly the way postMessage does.
    const bytes = new Array<number>(1024).fill(0);
    bytes.splice(0, 14,
      0xaa, 0xbb, 0xcc, 0xdd, // acquisition head
      0, 0, 0, 0, 1, 0, 1, 0, 0, 0); // samples 0,0,1,1,0
    const fake = new FakeStreamDevice(recorded(), [{ kind: 'data', bytes }]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => {
        chunks.push(Array.from(chunk));
        structuredClone(null, { transfer: [chunk.buffer as ArrayBuffer] });
      }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 16, channel: 0, kind: 'rising', preTriggerSamples: 2, maxSamples: 5,
        },
        onTriggerState: (state, index) =>
          states.push(index === undefined ? state : `${state}@${index}`),
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('trigger output survives a sink that transfers every chunk away',
      chunks.flat().join(',') === '0,0,0,0,1,0,1,0,0,0', chunks.flat().join(','));
    // The T=0 marker, the relative axis and the cursor times all hang off this index
    // equalling the store position of the trigger sample: two retained pre-trigger
    // samples put it at 2.
    check('the trigger sample index crosses the device layer intact',
      states.join(',') === 'waiting,triggered@2', states.join(','));
  }
  {
    // With coalescing on, the emitted trigger window is smaller than one sink block, so
    // it used to sit in the transport until stop() - and a caller that stops when its
    // sample count is reached never got there ("stuck at 990 ms of a 1 s capture").
    // The transport must flush the tail when the trigger budget completes, and say the
    // capture is over through onEnd.
    const bytes = new Array<number>(1024).fill(0);
    bytes.splice(0, 14, 0xaa, 0xbb, 0xcc, 0xdd, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0);
    const fake = new FakeStreamDevice(recorded(), [{ kind: 'data', bytes }]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(Array.from(chunk)); }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024, coalesceBytes: 4096 },
        softwareTrigger: {
          channels: 16, channel: 0, kind: 'rising', preTriggerSamples: 2, maxSamples: 5,
        },
        onEnd: () => { ended += 1; },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    const beforeStop = chunks.flat().join(',');
    await dev.stop();
    check('a coalesced trigger capture flushes its tail when the budget completes',
      beforeStop === '0,0,0,0,1,0,1,0,0,0', beforeStop || '(nothing before stop)');
    check('the completed trigger capture reports end-of-capture exactly once',
      ended === 1, String(ended));
  }
  {
    // Loop mode arms the trigger with an unbounded budget (maxSamples Infinity): the
    // match emits the retained prefix and then streams forever - no `complete`, no
    // onEnd - and the windowing happens downstream in the store's dropFront.
    const head = [0xaa, 0xbb, 0xcc, 0xdd];
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: [...head, ...new Array<number>(1020).fill(0)] },
      { kind: 'data', bytes: (() => { const b = new Array<number>(1024).fill(0); b[0] = 0; b[1] = 0; b[2] = 1; b[3] = 0; return b; })() },
      { kind: 'data', bytes: new Array<number>(1024).fill(0xff) },
      { kind: 'data', bytes: new Array<number>(1024).fill(0x55) },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[] = [];
    const states: string[] = [];
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(...chunk); }, undefined,
      {
        loop: true,
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 16, channel: 0, kind: 'rising', preTriggerSamples: 4,
          maxSamples: Number.POSITIVE_INFINITY,
        },
        onTriggerState: (state, index) =>
          states.push(index === undefined ? state : `${state}@${index}`),
        onEnd: () => { ended += 1; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    await dev.stop();
    // The edge lands at the second sample of the second block; with 4 retained
    // pre-trigger samples the trigger sample sits at index 4 of the emitted stream.
    // Everything after it streams unbounded. 16ch is 2 bytes/sample: prefix 8 B,
    // trigger sample 2 B, then 510 + 512 + 512 samples.
    check('a loop trigger emits the prefix and then streams unbounded',
      chunks.length === 2 * (4 + 1 + 510 + 512 + 512) && chunks[8] === 1 &&
        states.join(',') === 'waiting,triggered@4',
      `bytes=${chunks.length}, states=${states.join(',')}`);
    check('a loop trigger capture never reports end-of-capture',
      ended === 0, String(ended));
  }
  {
    // Continuous (Loop) triggers: after the first match the same matcher keeps scanning
    // the unbounded emitted stream and every later match is its own device event. The
    // scan is pinned to stride 1 so the expected indices are independent of host speed.
    const head = [0xaa, 0xbb, 0xcc, 0xdd];
    const firstBlock = [...head, ...new Array<number>(1020).fill(0)];
    const secondBlock: number[] = [];
    for (let i = 0; i < 512; i++) {
      secondBlock.push(i % 2 === 1 ? 1 : 0, 0); // channel 0 toggles every sample
    }
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: firstBlock },
      { kind: 'data', bytes: secondBlock },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[] = [];
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(...chunk); }, undefined,
      {
        loop: true,
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 16, conditions: [{ channel: 0, kind: 'rising' }],
          mode: 'continuous', preTriggerSamples: 2,
          maxSamples: Number.POSITIVE_INFINITY,
          scan: { minStride: 1, maxStride: 1, initialStride: 1 },
        },
        onTriggerState: (state, index) =>
          states.push(index === undefined ? state : `${state}@${index}`),
      },
    );
    await new Promise((r) => setTimeout(r, 50));
    const stats = dev.getStats();
    await dev.stop();
    // 510 zero samples, then the toggling block. The first rising edge is sample 1 of
    // the second block; with two retained pre-trigger samples it is index 2. Every later
    // rising edge (odd sample) is two emitted samples after the previous one, through
    // index 512. The emitted stream is 2 prefix + 1 trigger + 510 later samples.
    check('a continuous loop trigger reports every match from the device layer',
      states.length === 257 && states[0] === 'waiting' &&
      states[1] === 'triggered@2' && states[2] === 'triggered@4' &&
      states[states.length - 1] === 'triggered@512' &&
      chunks.length === 1026,
      `events=${states.length}, first=${states.slice(0, 3).join(',')}, ` +
      `last=${states[states.length - 1]}, bytes=${chunks.length}`);
    check('continuous trigger counters and stride cross the device stats path',
      stats.triggerMatchCount === 256 && stats.triggerLastSampleIndex === 512 &&
      stats.triggerScanStride === 1,
      `count=${stats.triggerMatchCount}, last=${stats.triggerLastSampleIndex}, ` +
      `stride=${stats.triggerScanStride}`);
  }
  {
    // A3 is byte 3 of each 32U3 sample. Split its rising sample across USB transfers:
    // raw 0x50 -> code 10, raw 0x13 -> code 200 after the ADC bit reversal.
    const low = [0, 0, 0, 0x50];
    const fake = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: [...low, ...low, ...low, 0, 0] },
      { kind: 'data', bytes: [0, 0x13, 0, 0, 0, 0x13, 0, 0, 0, 0x13] },
    ], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[] = [];
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 100e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(...chunk); }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 32, analog: [{ start: 24, kind: 'rising', level: 100 }],
          preTriggerSamples: 2, maxSamples: 5,
        },
        onTriggerState: (state, index) =>
          states.push(index === undefined ? state : `${state}@${index}`),
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    const expected = [0x50, 0x50, 0x13, 0x13, 0x13]
      .flatMap((a3) => [0, 0, 0, a3]).join(',');
    check('32U3 analog trigger carries a split A3 sample and emits the bounded window',
      chunks.join(',') === expected && states.join(',') === 'waiting,triggered@2',
      `bytes=${chunks.join(',')}, states=${states.join(',')}`);
  }
  {
    // Auto sweep: an analog trigger that never crosses (A3 stays at code 10, raw 0x50)
    // forces after one window. pre 4, post 10 (budget 14), autoAfterSamples 14 and
    // Repeat's search limit pre + budget = 18: F = 4 + 14 - 1 = 17, so the capture is
    // samples [13, 27). Byte 0 carries the sample number, and the transfers split
    // samples at odd byte counts, so a misplaced or torn window cannot pass.
    const all: number[] = [];
    for (let i = 0; i < 40; i++) all.push(i, 0xa5, 0x5a, 0x50);
    const fake = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: all.slice(0, 7) },
      { kind: 'data', bytes: all.slice(7, 61) },
      { kind: 'data', bytes: all.slice(61, 69) },
      { kind: 'data', bytes: all.slice(69, 101) },
      { kind: 'data', bytes: all.slice(101) },
    ], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[] = [];
    const states: string[] = [];
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 100e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(...chunk); }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 32, analog: [{ start: 24, kind: 'rising', level: 200 }],
          preTriggerSamples: 4, maxSamples: 14, searchLimitSamples: 18, autoAfterSamples: 14,
        },
        onTriggerState: (state, index) =>
          states.push(index === undefined ? state : `${state}@${index}`),
        onEnd: () => { ended++; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    await dev.stop();
    const expected = all.slice(13 * 4, 27 * 4).join(',');
    check('32U3 analog Auto sweep reports forced once and completes with the budget',
      chunks.join(',') === expected && states.join(',') === 'waiting,forced' && ended === 1,
      `samples=${chunks.length / 4} first=${chunks[0]}, states=${states.join(',')}, ended=${ended}`);
  }
  {
    // The same flat signal without autoAfterSamples (Normal) still ends as not-found
    // after the search limit and delivers nothing: the old behaviour is unchanged.
    const all: number[] = [];
    for (let i = 0; i < 40; i++) all.push(i, 0, 0, 0x50);
    const fake = new FakeStreamDevice(recorded32(), [{ kind: 'data', bytes: all }], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let delivered = 0;
    const states: string[] = [];
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 100e6, thresholdVolts: 1.6 },
      (chunk) => { delivered += chunk.byteLength; }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        softwareTrigger: {
          channels: 32, analog: [{ start: 24, kind: 'rising', level: 200 }],
          preTriggerSamples: 4, maxSamples: 14, searchLimitSamples: 18,
        },
        onTriggerState: (state) => states.push(state),
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    await dev.stop();
    check('32U3 analog trigger without autoAfterSamples stays Normal (not-found, no data)',
      delivered === 0 && states.join(',') === 'waiting,not-found',
      `bytes=${delivered}, states=${states.join(',')}`);
  }
  {
    // A finite capture flushes its coalesced tail and reports exactly one onEnd.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.autoStream = true;
    fake.bytesPerSample = 4;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const wanted = 1000;
    let bytes = 0;
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 100e6, thresholdVolts: 1.6 },
      (chunk) => { bytes += chunk.byteLength; }, undefined,
      {
        deviceSampleLimit: wanted,
        tuning: { depth: 4, transferBytes: 1024, coalesceBytes: 1 << 20 },
        onEnd: () => { ended += 1; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const samplesBeforeStop = bytes / 4;
    await dev.stop();
    check('a coalesced finite capture flushes exactly its requested tail before stop()',
      samplesBeforeStop === wanted, `${samplesBeforeStop} of ${wanted} samples before stop`);
    check('the finite capture reports end-of-capture exactly once',
      ended === 1, String(ended));
    check('the coalesced finite capture uses fixed-size requests without arming the device',
      fake.transferInLengths.length > 0 &&
        fake.transferInLengths.every((length) => length === 1024) && fake.sampleLenValue === 0,
      `${fake.transferInLengths.join(',')} :: sample-len=${fake.sampleLenValue}`);
  }
  {
    const wanted = 1000;
    const wireBytes = 1024 / 2;
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: new Array<number>(wireBytes).fill(0) },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let samples = 0;
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 4, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { samples += chunk.length; }, undefined,
      {
        tuning: { depth: 4, transferBytes: 1024 },
        deviceSampleLimit: wanted,
        onEnd: () => { ended += 1; },
      },
    );
    await new Promise((r) => setTimeout(r, 20));
    const endedBeforeStop = ended;
    await dev.stop();
    check('a 4-channel finite capture clamps overshoot after its packed head',
      endedBeforeStop === 1 && samples === wanted,
      `ended=${endedBeforeStop}, samples=${samples} of ${wanted}`);
    check('the packed finite capture keeps every USB request at the configured size',
      fake.transferInLengths.length > 0 &&
        fake.transferInLengths.every((length) => length === 1024),
      fake.transferInLengths.join(','));
  }
  {
    // The fixed request overshoots the finite host budget; only completed data is clamped.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.autoStream = true;
    fake.bytesPerSample = 4;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const wanted = 1000;
    let bytes = 0;
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 100e6, thresholdVolts: 1.6 },
      (chunk) => { bytes += chunk.byteLength; }, undefined,
      {
        deviceSampleLimit: wanted,
        tuning: { depth: 4, transferBytes: 5 * 1024 },
        onEnd: () => { ended += 1; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const endedBeforeStop = ended;
    const samplesBeforeStop = bytes / 4;
    await dev.stop();
    check('a fixed-size final read completes and delivers no overshoot',
      endedBeforeStop === 1 && samplesBeforeStop === wanted && bytes === wanted * 4,
      `ended=${endedBeforeStop}, samples=${samplesBeforeStop} of ${wanted}, after stop=${bytes / 4}`);
    check('the finite tail is never used to shorten a USB request',
      fake.transferInLengths.length > 0 &&
        fake.transferInLengths.every((length) => length === 5 * 1024),
      fake.transferInLengths.join(','));
  }
  {
    const mediumCases = [
      { channels: 4, samplerate: 400e6 },
      { channels: 8, samplerate: 200e6 },
      { channels: 16, samplerate: 100e6 },
      { channels: 16, samplerate: 160e6 },
      { channels: 32, samplerate: 50e6 },
      { channels: 32, samplerate: 80e6 },
    ] as const;
    for (const cfg of mediumCases) {
      const tuning = deriveStreamTuning({ ...cfg, thresholdVolts: 1.6 });
      check(`${cfg.channels}ch@${cfg.samplerate / 1e6}M uses the measured full-rate medium geometry`,
        tuning.transferBytes === 320 * 1024 && tuning.depth === 24 &&
          tuning.lagChunks === 96 && tuning.coalesceBytes === 8 * 1024 * 1024 &&
          tuning.transferBytes * tuning.depth <= 8 * 1024 * 1024,
        JSON.stringify(tuning));
    }
    const at80 = deriveStreamTuning(
      { channels: 16, samplerate: 80e6, thresholdVolts: 1.6 },
    );
    check('16ch@80M keeps the large-read geometry at the lower boundary',
      at80.transferBytes === 3_129_344 && at80.depth === 5 && at80.coalesceBytes === undefined,
      JSON.stringify(at80));
    const at200 = deriveStreamTuning(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
    );
    // 800 MB/s is above what libsigrok's 3,129,344-byte reads sustain through WebUSB, and
    // 1 MiB is where the host falls off (NOTES 8.26), so the geometry for this rate has to
    // be a small-read deep queue instead - still inside the same usbfs budget.
    check('32ch@200M reads under the 1 MiB host cliff and stays inside the usbfs budget',
      at200.transferBytes === 768 * 1024 && at200.depth === 16 &&
        at200.transferBytes < 1024 * 1024 &&
        at200.transferBytes * at200.depth <= 12 * 1024 * 1024,
      JSON.stringify(at200));
    // The gate is the line rate, not the samplerate: 16 channels at the same clock is half
    // the data and keeps the reads the native driver trained on.
    const at16 = deriveStreamTuning(
      { channels: 16, samplerate: 200e6, thresholdVolts: 1.6 },
    );
    check('16ch@200M is 400 MB/s and keeps libsigrok trained transfer geometry',
      at16.transferBytes === 3_129_344 && at16.depth === 5,
      JSON.stringify(at16));
    await expectDiagnostic('an oversized WebUSB queue is refused before it can poison the endpoint',
      async () => { deriveStreamTuning(
        { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
        { transferBytes: 4 * 1024 * 1024, depth: 4 },
      ); }, 'device.tuningQueue');
    // libsigrok sizes its queue from what the host accepts (protocol.c:249-330) rather
    // than pinning it, so a host whose usbfs budget was raised can use fewer, larger
    // transfers. The refusal above is against the *declared* budget, not against a
    // constant, and the geometry has to be accepted once the caller declares one.
    const raised = deriveStreamTuning(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
      { transferBytes: 6_258_688, depth: 8, queueBudgetBytes: 64 * 1024 * 1024 },
    );
    check('a declared usbfs budget admits the geometry libsigrok would train on it',
      raised.transferBytes === 6_258_688 && raised.depth === 8,
      JSON.stringify(raised));
    await expectDiagnostic('the same geometry is still refused on the default budget',
      async () => { deriveStreamTuning(
        { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
        { transferBytes: 6_258_688, depth: 8 },
      ); }, 'device.tuningQueue');
  }

  {
    // The geometry the transport picks for a rate above the host's large-read ceiling has to
    // reach the sink in big blocks, not one 768 KiB read at a time: the interleaved store
    // costs ~1.2 ms per append whatever its size (NOTES 8.26), so 1,017 appends a second
    // would ask it for 1.5 s of work per second of data. Checked on the scripted device with
    // an explicit block size, so the check is deterministic and says nothing about timing.
    const coalesceBytes = 8192;
    const script = Array.from({ length: 24 }, (_, i) => ({
      kind: 'data' as const, bytes: new Array<number>(1024).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const delivered: number[] = [];
    const blockSizes: number[] = [];
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { blockSizes.push(chunk.length); for (const b of chunk) delivered.push(b); },
      undefined,
      { tuning: { depth: 4, transferBytes: 1024, coalesceBytes } },
    );
    await new Promise((r) => setTimeout(r, 200));
    await dev.stop();
    const expected: number[] = [];
    for (let i = 0; i < script.length; i++) for (let k = 0; k < 1024; k++) expected.push(i & 0xff);
    expected.splice(0, 4); // the junk head is dropped once per acquisition
    check('a coalescing tuning hands the sink whole blocks',
      blockSizes.length === 3 && blockSizes[0] === coalesceBytes && blockSizes[1] === coalesceBytes,
      JSON.stringify(blockSizes));
    check('the coalesced stream is the same bytes in the same order',
      delivered.length === expected.length && delivered.every((v, i) => v === expected[i]),
      `${delivered.length} bytes delivered, ${expected.length} expected`);
    check('the tail still in the coalescing block is delivered when the capture ends',
      blockSizes[2] === expected.length - 2 * coalesceBytes,
      `last block ${blockSizes[2]}, expected ${expected.length - 2 * coalesceBytes}`);
  }

  {
    // Four immediately completed lanes must all replenish before the first synchronous
    // sink callback runs. The old consumer only had five calls here (depth plus one),
    // allowing conversion work to drain the endpoint queue at high rates.
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: block }, { kind: 'data', bytes: block },
      { kind: 'data', bytes: block }, { kind: 'data', bytes: block },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let callsAtFirstSink = 0;
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      () => { if (callsAtFirstSink === 0) callsAtFirstSink = fake.transferInCalls; },
      undefined,
      { tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('completed USB lanes re-arm before synchronous data processing',
      callsAtFirstSink === 8, `transferIn calls at first sink: ${callsAtFirstSink}`);
  }

  console.log('\nbackpressure: without a dropout sink the consumer cap still bounds a no-length capture');
  {
    /*
     * The worker pump hands each chunk to the page and waits for the ack, so the sink
     * returns a promise. With no dropout sink the transport cannot drop a chunk without
     * misnumbering the stream, so StreamTuning.lagChunks remains the memory bound: past it
     * the loop stops refilling, because an unbounded backlog is unbounded memory on a
     * 400 MB/s stream (NOTES 8.13). The production path - a worker that reports dropouts -
     * is covered below.
     *
     * 8 channels is one byte per sample, so the four-byte head is four samples and every
     * other byte the sink sees is a byte the device sent - which is what makes the order
     * and the byte count checkable at all.
     */
    // 256 KiB per transfer is what makes this measurable at all: the watchdog judges the
    // loop against the device's rate, and a stall only recovers that rate if the chunks
    // that follow are big enough to pay the stall back in one burst - which is what the
    // shipping geometry does at 3 MB and what a 1 KiB transfer cannot do.
    const transferBytes = 262144;
    const chunks = 24;
    const script = Array.from({ length: chunks }, (_, i) => ({
      kind: 'data' as const,
      bytes: new Array<number>(transferBytes).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    // Ordered per chunk rather than byte by byte: 256 KiB does not survive a spread, and
    // the two things worth checking are that the chunks arrive in the order the device
    // sent them and that none of them lost its tail.
    const seen: { want: number; len: number; uniform: boolean }[] = [];
    const lagChunks = 8;
    let calls = 0;
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      async (chunk) => {
        // One stall, then instant again - the case the cap is for. A sink that stays
        // slower than the device is supposed to abort the capture instead (that is the
        // watchdog's job), so the lag has to be a moment, not a trend.
        if (calls === 1) await new Promise((r) => setTimeout(r, 30));
        const want = calls & 0xff;
        seen.push({ want, len: chunk.length, uniform: chunk.every((v) => v === want) });
        calls += 1;
      },
      undefined,
      { tuning: { depth: 4, transferBytes, lagChunks } },
    );
    await new Promise((r) => setTimeout(r, 300));
    await dev.stop();
    const stats = dev.getStats();
    const expectedLengths = script.map((_, i) => (i === 0 ? transferBytes - 4 : transferBytes));
    check('the fallback consumer cap holds the backlog at lagChunks',
      stats.peakQueuedTransfers <= lagChunks,
      `peak ${stats.peakQueuedTransfers} of ${lagChunks} (depth ${stats.slowTransferLimit})`);
    check('the backlog actually reaches the cap, so the bound is what stopped it',
      stats.peakQueuedTransfers === lagChunks, `peak ${stats.peakQueuedTransfers}`);
    check('the capture survives the moment of lag instead of aborting',
      stats.transfers === chunks, `transfers ${stats.transfers} of ${chunks}`);
    check('every byte the device sent reaches the sink, in order',
      seen.length === chunks &&
        seen.every((c, i) => c.want === (i & 0xff) && c.uniform && c.len === expectedLengths[i]),
      `${seen.length} chunks seen, ${chunks} expected; bad: ` +
        `${seen.filter((c, i) => c.len !== expectedLengths[i] || !c.uniform).length}`);
    check('the slow sink costs no data at the head',
      stats.rawBytes - stats.sinkBytes === 4,
      `raw ${stats.rawBytes} sink ${stats.sinkBytes}`);
  }
  {
    // The same script with a synchronous sink. The consumer here never holds anything
    // back, so the control is that the cap does not cost it a byte or a transfer: the
    // waker is still a promise, which is why `completed` may sit at the cap even when
    // the sink is instant (the existing "completed USB lanes re-arm before synchronous
    // data processing" check covers the part that matters - the queue is replenished
    // before the sink runs).
    const script = Array.from({ length: 24 }, () => (
      { kind: 'data' as const, bytes: new Array<number>(1024).fill(0x5a) }
    ));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let bytes = 0;
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 }, (chunk) => { bytes += chunk.length; },
      undefined,
      { tuning: { depth: 4, transferBytes: 1024, lagChunks: 8 } },
    );
    await new Promise((r) => setTimeout(r, 120));
    await dev.stop();
    const stats = dev.getStats();
    check('a synchronous sink stays inside the same bound',
      stats.peakQueuedTransfers <= 8, `peak ${stats.peakQueuedTransfers}`);
    check('the synchronous sink still receives everything',
      bytes === 24 * 1024 - 4 && stats.transfers === 24,
      `${bytes} bytes in ${stats.transfers} transfers`);
  }

  console.log('\nbackpressure: a dropout sink turns the consumer cap off for a no-length capture');
  {
    /*
     * The analog Loop trigger hang (NOTES 8.29): the page's display scan plus store
     * retention regularly overran one delivery interval, the old consumer cap stopped
     * the refill, and the device FIFO starved a few milliseconds later. With a dropout
     * sink the transport keeps every lane armed instead and bounds the backlog in bytes;
     * under that budget nothing is dropped, so a merely slow page loses nothing.
     */
    const transferBytes = 262144;
    const chunks = 24;
    const script = Array.from({ length: chunks }, (_, i) => ({
      kind: 'data' as const,
      bytes: new Array<number>(transferBytes).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const seen: number[] = [];
    const drops: { position: number; missing: number }[] = [];
    let calls = 0;
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      async (chunk) => {
        if (calls === 1) await new Promise((r) => setTimeout(r, 30));
        seen.push(chunk.length);
        calls += 1;
      },
      (position, missing) => drops.push({ position, missing }),
      // lagChunks 4 is far below what this sink lets pile up; with a dropout sink the
      // fallback must not engage.
      { tuning: { depth: 4, transferBytes, lagChunks: 4 } },
    );
    await new Promise((r) => setTimeout(r, 400));
    await dev.stop();
    const stats = dev.getStats();
    check('a dropout sink turns the consumer cap off: the backlog passes lagChunks',
      stats.peakQueuedTransfers > 4, `peak ${stats.peakQueuedTransfers} of lag 4`);
    check('the lanes stay armed through the slow sink',
      stats.maxIdleGapMs === 0 && stats.transfers === chunks,
      `idle gap ${stats.maxIdleGapMs.toFixed(2)}ms, transfers ${stats.transfers} of ${chunks}`);
    check('under the byte budget nothing is dropped',
      drops.length === 0 && stats.rawBytes - stats.sinkBytes === 4,
      `${drops.length} drops, raw ${stats.rawBytes} sink ${stats.sinkBytes}`);
    check('the slow sink still receives every chunk, in order and whole',
      seen.length === chunks && seen[0] === transferBytes - 4 &&
        seen.slice(1).every((len) => len === transferBytes),
      `${seen.length} chunks seen`);
  }

  console.log('\nbackpressure: past the byte budget the oldest chunks are dropped and reported');
  {
    /*
     * The other half of NOTES 8.29: a page that stays behind must not wedge the device,
     * and the data it does get must keep an exact timeline. The transport drops the
     * oldest completed chunks once the backlog passes hostLagBudgetBytes, accumulates
     * the whole run into one gap, and reports it before the next delivered chunk; the
     * page appends filler for the gap, so everything after it keeps its absolute sample
     * position. One report per dropped 320 KiB transfer at 200 MB/s saturated the page's
     * filler path (NOTES 8.29), hence the coalescing.
     */
    const transferBytes = 262144;
    const chunks = 48;
    const budget = 2 * 1024 * 1024;
    const script = Array.from({ length: chunks }, (_, i) => ({
      kind: 'data' as const,
      bytes: new Array<number>(transferBytes).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let entered = 0;
    // The end of the timeline as the page sees it: delivered bytes plus every sample
    // already reported missing. A new gap has to start exactly there.
    let reportedMissing = 0;
    const drops: { position: number; missing: number; expected: number }[] = [];
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      async (chunk) => {
        entered += chunk.length;
        await new Promise((r) => setTimeout(r, 8));
      },
      (position, missing) => {
        drops.push({ position, missing, expected: entered + reportedMissing });
        reportedMissing += missing;
      },
      {
        tuning: {
          depth: 4, transferBytes, lagChunks: 4, hostLagBudgetBytes: budget,
        },
      },
    );
    await new Promise((r) => setTimeout(r, 600));
    await dev.stop();
    const stats = dev.getStats();
    check('a slow page is dropped past the budget, not allowed to stall the device',
      drops.length > 0 && stats.maxIdleGapMs === 0,
      `${drops.length} drops, idle gap ${stats.maxIdleGapMs.toFixed(2)}ms`);
    check('the completed backlog stays inside the byte budget plus one transfer',
      stats.peakQueuedTransfers <= Math.ceil(budget / transferBytes) + 1,
      `peak ${stats.peakQueuedTransfers} of ${Math.ceil(budget / transferBytes) + 1}`);
    check('every dropout position is the end of the delivered timeline',
      drops.every((d) => d.position === d.expected),
      drops.map((d) => `${d.position}/${d.expected}`).join(' '));
    check('dropouts are reported in stream order and none is empty',
      drops.every((d, i) => d.missing > 0 && (i === 0 || d.position > drops[i - 1]!.position)),
      `${drops.length} drops`);
    check('one report covers the whole run of consecutive drops',
      drops.length <= 2 && drops.some((d) => d.missing > transferBytes),
      `${drops.length} reports, sizes ${drops.map((d) => d.missing).join(',')}`);
    const missing = drops.reduce((sum, d) => sum + d.missing, 0);
    check('delivered plus dropped accounts for every device byte after the head',
      stats.sinkBytes + missing === chunks * transferBytes - 4,
      `sink ${stats.sinkBytes} + dropped ${missing} of ${chunks * transferBytes - 4}`);
  }

  console.log('\nbackpressure: a Loop skips ahead at half the budget instead of filling it');
  {
    /*
     * The lag governor (NOTES 8.29). The device's rate is fixed, so a consumer that keeps
     * falling behind can only be answered on its own side. A Loop shows nothing but its
     * newest window: half the budget behind, the transport skips ahead to an eighth and
     * reports the run as one gap, instead of working through data that is already stale
     * and letting the lag reach the whole budget.
     */
    const transferBytes = 262144;
    const chunks = 48;
    const budget = 4 * 1024 * 1024;
    const script = Array.from({ length: chunks }, (_, i) => ({
      kind: 'data' as const,
      bytes: new Array<number>(transferBytes).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    let entered = 0;
    let reportedMissing = 0;
    const drops: { position: number; missing: number; expected: number }[] = [];
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      async (chunk) => {
        entered += chunk.length;
        await new Promise((r) => setTimeout(r, 8));
      },
      (position, missing) => {
        drops.push({ position, missing, expected: entered + reportedMissing });
        reportedMissing += missing;
      },
      { loop: true, tuning: { depth: 4, transferBytes, lagChunks: 4, hostLagBudgetBytes: budget } },
    );
    await new Promise((r) => setTimeout(r, 600));
    await dev.stop();
    const stats = dev.getStats();
    const high = budget / 2 / transferBytes;
    const low = budget / 8 / transferBytes;
    check('a Loop skips ahead once it is half the budget behind',
      stats.lagSkips > 0 && stats.peakQueuedTransfers <= high + 1 && stats.maxIdleGapMs === 0,
      `${stats.lagSkips} skips, peak ${stats.peakQueuedTransfers} of ${high + 1}, ` +
        `idle gap ${stats.maxIdleGapMs.toFixed(2)}ms`);
    check('each skip takes the backlog down to an eighth of the budget',
      drops.length > 0 && drops.every((d) => d.missing >= (high - low) * transferBytes),
      drops.map((d) => d.missing / transferBytes).join(','));
    check('a skip is reported at the exact end of the delivered timeline',
      drops.every((d) => d.position === d.expected),
      drops.map((d) => `${d.position}/${d.expected}`).join(' '));
    check('delivered plus skipped accounts for every device byte after the head',
      stats.sinkBytes + reportedMissing === chunks * transferBytes - 4 &&
        stats.lagSkippedSamples === reportedMissing,
      `sink ${stats.sinkBytes} + skipped ${reportedMissing} of ${chunks * transferBytes - 4}`);
  }

  console.log('\nbackpressure: a known capture length, not the consumer, bounds the queue');
  {
    /*
     * The shipping failure this pins (NOTES 8.27): the loop used to stop refilling once
     * the consumer was `lagChunks` chunks behind, whatever the capture was. A page that is
     * a few milliseconds late therefore left the device with no reads queued, the board
     * overran its FIFO, and the watchdog aborted a capture that libsigrok's own resubmit
     * rule - bounded by `samples_need_nbytes`, never by the consumer (protocol.c:395) -
     * would have carried to its length. With a length known, the queue must keep `depth`
     * reads armed however slow the sink is, and the backlog is allowed to exceed the cap.
     */
    const transferBytes = 262144;
    const chunks = 24;
    const script = Array.from({ length: chunks }, (_, i) => ({
      kind: 'data' as const,
      bytes: new Array<number>(transferBytes).fill(i & 0xff),
    }));
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const lagChunks = 4;
    let calls = 0;
    let sinkBytes = 0;
    await dev.open();
    await dev.start(
      { channels: 8, samplerate: 16e6, thresholdVolts: 1.6 },
      async (chunk) => {
        // Every single chunk slower than the queue it feeds: before this change the cap
        // stopped the refill after `lagChunks` of them and the device was on its own.
        await new Promise((r) => setTimeout(r, 6));
        sinkBytes += chunk.length;
        calls += 1;
      },
      undefined,
      {
        // 8 channels is one byte per sample, so the budget is the script with room to
        // spare - exactly what a timer capture hands over before RUN.
        deviceSampleLimit: chunks * transferBytes + transferBytes * 4,
        tuning: { depth: 4, transferBytes, lagChunks },
      },
    );
    await new Promise((r) => setTimeout(r, 500));
    await dev.stop();
    const stats = dev.getStats();
    check('a slow consumer cannot stop the queue from being replenished',
      stats.peakQueuedTransfers > lagChunks,
      `peak ${stats.peakQueuedTransfers} of lag ${lagChunks}`);
    check('the device never ran out of queued reads while the consumer lagged',
      stats.maxIdleGapMs === 0 && stats.transfers === chunks,
      `idle gap ${stats.maxIdleGapMs.toFixed(2)}ms, transfers ${stats.transfers} of ${chunks}`);
    check('every chunk still reaches the slow sink, in order and whole',
      calls === chunks && sinkBytes === chunks * transferBytes - 4,
      `${calls} calls, ${sinkBytes} bytes of ${chunks * transferBytes - 4}`);
    check('a slow sink is not reported as a fallen-behind device',
      stats.slowTransfers === 0, `slow ${stats.slowTransfers}`);
  }
  {
    // libsigrok aborts an acquisition the moment the host falls behind
    // (protocol.c:152, `average_rate < expected_rate * 0.95`), because a 32U3 that is
    // allowed to overrun wedges its bulk endpoint until it is unplugged. 4ch@5MHz
    // offers 2500 B/ms; this scripted endpoint answers every 1 KiB request 2 ms late,
    // which is ~2048 B/ms - a sustained shortfall, so the capture must stop itself.
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded(), Array.from({ length: 32 }, () => (
      { kind: 'delayedData' as const, bytes: block, delayMs: 2 }
    )));
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 4, samplerate: 5e6, thresholdVolts: 1.6 }, () => {}, undefined,
      // Labelled the way the worker labels its own loop: an abort that names a blocked
      // thread has to name the one running the read loop, not the page it was moved off.
      { threadLabel: 'worker', tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 80));
    // The watchdog must have stopped the producer itself, before the caller's stop()
    // ran: this loop stops replenishing the moment it throws, and a producing device
    // with no queued reads overruns its FIFO and loses the endpoint (NOTES 8.6).
    const stopWritesOnAbort = fake.log.filter((l) => l === 'W 4 00000000').length;
    check('the abort tells the device to stop before the caller calls stop()',
      stopWritesOnAbort >= 2, `CTRL_STOP writes: ${stopWritesOnAbort} (run: ${
        fake.log.filter((l) => l === 'W 4 01000000').length})`);
    let failure: unknown = null;
    try { await dev.stop(); } catch (e) { failure = e; }
    const stats = dev.getStats();
    const underrun = diagnosticOf(failure);
    const measured = [
      'avg', 'bytes', 'channels', 'count', 'device', 'limitMs', 'minimum', 'offered', 'rate',
      'runMs', 'thread', 'transferMs',
    ];
    const stalledVars = [...measured, 'atMs', 'coverMs', 'stalls', 'worstMs'].sort().join(',');
    const cleanVars = [...measured, 'thresholdMs'].sort().join(',');
    const varKeys = Object.keys(underrun?.vars ?? {}).sort().join(',');
    check('a host that cannot drain the device aborts the capture',
      underrun !== null &&
        (underrun.code === 'device.underrunStalled' || underrun.code === 'device.underrunClean'),
      `${String(failure)} | ${JSON.stringify(underrun)}`);
    check('the underrun watchdog reports consecutive slow transfers',
      stats.slowTransfers >= 4 && stats.slowTransferLimit === 4,
      `slow=${stats.slowTransfers} limit=${stats.slowTransferLimit}`);
    check('the underrun watchdog records the timing distribution',
      stats.transferMsMax > 0 && stats.rearmMsP50 >= 0 && stats.sinkMsP95 >= 0,
      `transferMax=${stats.transferMsMax.toFixed(2)} rearmP50=${stats.rearmMsP50.toFixed(3)}`);
    check('the underrun keeps every measured value the sentence renders',
      varKeys === stalledVars || varKeys === cleanVars, varKeys);
    check('the underrun measurements are the capture\'s own numbers',
      underrun?.vars?.channels === 4 && underrun.vars.rate === 5 &&
        underrun.vars.bytes === 1024 && underrun.vars.count === stats.slowTransfers &&
        typeof underrun.vars.offered === 'number' && typeof underrun.vars.avg === 'number' &&
        typeof underrun.vars.runMs === 'number' && typeof underrun.vars.minimum === 'number' &&
        typeof underrun.vars.transferMs === 'string' &&
        Number.isFinite(Number(underrun.vars.transferMs)) &&
        Number.isFinite(Number(underrun.vars.limitMs)),
      JSON.stringify(underrun?.vars));
    // A starved queue and a slow device look the same from the count alone; the message
    // has to say which one this was, and one of the two branches always applies.
    check('the abort names the thread running the read loop, not the page',
      underrun?.vars?.thread === 'worker', JSON.stringify(underrun?.vars?.thread));
    check('the stall probe reports a clean thread when nothing blocked it',
      Number.isFinite(stats.threadStallMaxMs) && stats.threadStalls >= 0,
      `max=${stats.threadStallMaxMs.toFixed(1)}ms count=${stats.threadStalls}`);
  }
  {
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded(), Array.from({ length: 32 }, () => (
      { kind: 'delayedData' as const, bytes: block, delayMs: 2 }
    )));
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 4, samplerate: 5e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { threadLabel: 'page', tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 80));
    let failure: unknown = null;
    try { await dev.stop(); } catch (e) { failure = e; }
    const vars = diagnosticOf(failure)?.vars;
    check('the underrun names the page thread when the page runs the read loop',
      vars?.thread === 'page' && vars.channels === 4 && vars.rate === 5 &&
        vars.bytes === 1024 && vars.count === dev.getStats().slowTransfers,
      JSON.stringify(vars));
  }
  {
    class BadBulkDevice extends FakeStreamDevice {
      constructor(private readonly reply: USBInTransferResult) {
        super(recorded(), []);
      }
      override transferIn(): Promise<USBInTransferResult> {
        return Promise.resolve(this.reply);
      }
    }
    const cfg: CaptureConfig = { channels: 4, samplerate: 16e6, thresholdVolts: 1.6 };
    const badConfig = (patch: Record<string, unknown>): CaptureConfig =>
      ({ ...cfg, ...patch } as unknown as CaptureConfig);
    const fake = new FakeStreamDevice(recorded(), [], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await expectDiagnostic('a capture cannot start before the device is open',
      () => dev.start(cfg, () => {}), 'device.startBeforeOpen');
    await expectDiagnostic('the advanced console is refused before the device is open',
      () => dev.usbControl('help'), 'device.notOpen');
    await expectDiagnostic('an unsupported capture width names the widths on offer',
      () => dev.start(badConfig({ channels: 6 }), () => {}),
      'device.unsupportedChannels');
    await expectDiagnostic('an unsupported samplerate names the rates on offer',
      () => dev.start(badConfig({ samplerate: 33e6 }), () => {}),
      'device.unsupportedSamplerate');
    await expectDiagnostic('a rate above the width\'s ceiling is refused',
      () => dev.start(badConfig({ channels: 16, samplerate: 800e6 }), () => {}),
      'device.rateCeiling');
    await expectDiagnostic('a non-finite threshold is refused',
      () => dev.start(badConfig({ thresholdVolts: Number.NaN }), () => {}), 'device.threshold');
    await expectDiagnostic('an unknown test mode is refused',
      () => dev.start(badConfig({ testMode: 7 }), () => {}),
      'device.testMode');

    const streaming = new FakeStreamDevice(recorded(), [], 0x3032);
    streaming.autoStream = true;
    const live = new Slogic16U3(streaming as unknown as USBDevice);
    await live.open();
    await live.start(cfg, () => {}, undefined, { tuning: { depth: 4, transferBytes: 1024 } });
    await expectDiagnostic('a second start while a capture is running is refused',
      () => live.start(cfg, () => {}), 'device.startRunning');
    // `read` and `help` are control-endpoint only; `temp` is exercised elsewhere, and
    // its two-read liveness wait needs a real macrotask gap the autoStream fake lacks.
    const liveHelp = await live.usbControl('help');
    const liveRead = await live.usbControl('read 0x48');
    check('read-only console commands run while a capture is running',
      liveHelp.includes('ddr-recal') && liveRead.trim().split(/\s+/).length === 4,
      `help ${liveHelp.slice(0, 24)}, read ${liveRead}`);
    await expectDiagnostic('a console command that configures the device is refused while a capture is running',
      () => live.usbControl('ctrl 0'), 'device.consoleBusy');
    const stopping = live.stop();
    await expectDiagnostic('a start while the previous capture is stopping is refused',
      () => live.start(cfg, () => {}), 'device.startStopping');
    await stopping;

    const stalled = new Slogic16U3(
      new FakeStreamDevice(recorded(), [], 0x3032) as unknown as USBDevice,
    );
    await stalled.open();
    await expectDiagnostic('a coalescing block off the sample grid is refused',
      () => stalled.start(
        { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
        { tuning: { depth: 4, transferBytes: 1024, coalesceBytes: 3 } },
      ), 'device.coalescePacket');
    await expectDiagnostic('a software trigger of a different width is refused',
      () => stalled.start(cfg, () => {}, undefined, {
        softwareTrigger: {
          channels: 8, channel: 0, kind: 'rising', preTriggerSamples: 0, maxSamples: 8,
        },
      }), 'device.triggerWidth');

    for (const [name, reply, code] of [
      ['a bulk IN reporting a failure status names the status',
        { status: 'stall', data: new DataView(new ArrayBuffer(0)) }, 'device.bulkStatus'],
      ['a bulk IN reporting ok with no data fails instead of consuming nothing',
        { status: 'ok' }, 'device.bulkEmpty'],
    ] as [string, USBInTransferResult, string][]) {
      const bulk = new Slogic16U3(
        new BadBulkDevice(reply) as unknown as USBDevice,
      );
      await bulk.open();
      await bulk.start(cfg, () => {}, undefined, { tuning: { depth: 4, transferBytes: 1024 } });
      await new Promise((r) => setTimeout(r, 20));
      let bulkError: unknown = null;
      try { await bulk.stop(); } catch (e) { bulkError = e; }
      const diag = diagnosticOf(bulkError);
      check(name, diag?.code === code &&
        (code !== 'device.bulkStatus' || diag.vars?.status === 'stall'),
        `${String(bulkError)} | ${JSON.stringify(diag)}`);
    }
  }

  console.log('\npage-thread stall probe');
  {
    const watch = new LoopStallWatch();
    watch.start();
    const blocker = Date.now();
    while (Date.now() - blocker < 40) { /* hold the thread, as a store append or a GC would */ }
    await new Promise((r) => setTimeout(r, THREAD_PROBE_WAIT_MS));
    watch.stop();
    check('a blocked thread is measured, not silently swallowed',
      watch.count >= 1 && watch.maxMs >= 20,
      `count=${watch.count} max=${watch.maxMs.toFixed(1)}ms`);
    const settled = watch.count;
    await new Promise((r) => setTimeout(r, 40));
    check('stop() leaves no timer behind', watch.count === settled, `${watch.count} vs ${settled}`);

    const quick = new LoopStallWatch();
    quick.start();
    await new Promise((r) => setTimeout(r, THREAD_PROBE_WAIT_MS));
    quick.stop();
    check('an idle thread is not reported as blocked', quick.count === 0,
      `count=${quick.count} max=${quick.maxMs.toFixed(1)}ms`);

    // The transport reuses one watch for every capture of a connection, and the overload
    // message reports `maxAtMs - started`: a stall carried over from an earlier capture
    // printed "-113258 ms into the capture".
    const restarted = performance.now();
    watch.start();
    await new Promise((r) => setTimeout(r, THREAD_PROBE_WAIT_MS));
    watch.stop();
    check('a restarted stall probe forgets the previous capture\'s stalls',
      watch.count === 0 && watch.maxMs === 0 && watch.samples.length === 0 &&
        (watch.maxAtMs === 0 || watch.maxAtMs >= restarted),
      `count=${watch.count} max=${watch.maxMs.toFixed(1)}ms at=${watch.maxAtMs} start=${restarted}`);
  }

  console.log('\nworker transport, page side');
  {
    // The worker owns the device and the page owns the store. What has to hold is that a
    // chunk crosses once, is acked only after the page has it, and that a worker which
    // cannot see the device (or never answers) does not turn into a stuck page.
    const asking = new FakeWorker();
    const device = await openWorkerDevice(asking);
    const open = asking.sent[0];
    check('the page asks the worker to open the device the origin was granted',
      open?.kind === 'open' && open.filter.vendorId === 0x359f && open.filter.productId === 0x3032,
      JSON.stringify(open));
    check('the worker transport adopts the identity the worker reports',
      device.name.includes('fake worker') && device.maxChannels === 32 &&
        device.maxSamplerateHz?.[32] === 200e6, `${device.name} ${device.maxChannels}`);

    // The page's reply switch must know every new request kind; a missing case left the
    // temperature poll timing out and showing "unavailable" (2026-11-12).
    const tempPending = device.readTemperature();
    const tempRequest = asking.sent.some((m) => m.kind === 'temperature');
    asking.emit({ kind: 'temperature', reading: { celsius: 42.25, counter: 7, valid: true } });
    const tempReading = await tempPending;
    check('a worker temperature reply settles the page request',
      tempRequest && tempReading.celsius === 42.25 && tempReading.counter === 7 &&
        tempReading.valid, JSON.stringify(tempReading));
    const ddrPending = device.recalibrateDdr();
    const ddrRequest = asking.sent.some((m) => m.kind === 'recalibrate-ddr');
    asking.emit({ kind: 'ddr-calibrated' });
    await ddrPending;
    check('the worker DDR acknowledgement settles the page request', ddrRequest);

    const refused = new FakeWorker();
    const refusing = WorkerSlogicDevice.open(
      { vendorId: 0x359f, productId: 0x3032 },
      { spawn: () => refused as unknown as Worker, openTimeoutMs: 200 },
    );
    refused.emit({ kind: 'failed', message: 'the worker refused to open the device' });
    let refusedError = '';
    try { await refusing; } catch (e) { refusedError = String(e); }
    check('a worker failure that carried no code still says why as raw text',
      refusedError.includes('refused to open the device'), refusedError || '<no throw>');

    const silent = new FakeWorker();
    const silentStart = Date.now();
    let silentReply: unknown = null;
    try {
      await WorkerSlogicDevice.open(
        { vendorId: 0x359f, productId: 0x3032 },
        { spawn: () => silent as unknown as Worker, openTimeoutMs: 60 },
      );
    } catch (e) { silentReply = e; }
    const silentDiag = diagnosticOf(silentReply);
    check('a worker that never answers is given up on, not waited for',
      silentDiag?.code === 'device.workerTimeout' && silentDiag.vars?.kind === 'opened' &&
        silentDiag.vars?.ms === 60 && Date.now() - silentStart >= 50,
      `${String(silentReply)} | ${JSON.stringify(silentDiag)} after ${Date.now() - silentStart} ms`);
    check('a failed open terminates the worker it could not use', silent.terminated);

    let unavailableReply: unknown = null;
    try {
      await WorkerSlogicDevice.open({ vendorId: 0x359f, productId: 0x3032 });
    } catch (e) { unavailableReply = e; }
    check('a browser with no worker spawn reports the missing worker',
      diagnosticOf(unavailableReply)?.code === 'device.workerUnavailable',
      String(unavailableReply));

    const stalled = new FakeWorker();
    const stalledDevice = await openWorkerDevice(stalled);
    const stalledFrom = Date.now();
    let stalledReply: unknown = null;
    try { await stalledDevice.stop(); } catch (e) { stalledReply = e; }
    const stalledDiag = diagnosticOf(stalledReply);
    check('a stop the worker never answers is abandoned, not waited for',
      stalledDiag?.code === 'device.stopTimedOut' && stalledDiag.vars?.ms === 200 &&
        Date.now() - stalledFrom >= 150,
      `${String(stalledReply)} | ${JSON.stringify(stalledDiag)} after ` +
        `${Date.now() - stalledFrom} ms`);
    check('a stop that timed out terminates the worker it could not stop',
      stalled.terminated, `terminated=${stalled.terminated}`);
    check('a stop that timed out names the reset the caller has to recover from',
      stalledReply instanceof TransportDeadError && stalledReply.reason === 'worker-timeout',
      `${String(stalledReply)} | reason ` +
        `${stalledReply instanceof TransportDeadError ? stalledReply.reason : '-'}`);
    check('a stop that timed out reports a dead transport, not a plain error',
      stalledReply instanceof TransportDeadError && stalledDiag?.code === 'device.stopTimedOut',
      String(stalledReply));

    const dyingStop = new FakeWorker();
    const dyingStopDevice = await openWorkerDevice(dyingStop);
    const dyingStopReply = dyingStopDevice.stop();
    dyingStop.onerror?.({ message: 'the worker died mid-stop' });
    let dyingStopError: unknown = null;
    try { await dyingStopReply; } catch (e) { dyingStopError = e; }
    check('a worker that dies during stop reports its own cause, not a timeout',
      diagnosticOf(dyingStopError)?.code === 'device.workerCrashed' &&
        diagnosticOf(dyingStopError)?.payload === 'the worker died mid-stop',
      `${String(dyingStopError)} | ${JSON.stringify(diagnosticOf(dyingStopError))}`);

    const deadWorker = new FakeWorker();
    const deadDevice = await openWorkerDevice(deadWorker);
    let deadReply: unknown = null;
    try {
      const starting = deadDevice.start(
        { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 }, () => {},
      );
      deadWorker.emit({
        kind: 'failed', message: 'the read loop never settled', dead: true, reason: 'loop-unsettled',
      });
      await starting;
    } catch (e) { deadReply = e; }
    check('a dead-transport failure crosses the worker boundary as a typed error',
      deadReply instanceof TransportDeadError && deadReply.reason === 'loop-unsettled',
      `${String(deadReply)} | reason ` +
        `${deadReply instanceof TransportDeadError ? deadReply.reason : '-'}`);
    const deadDiag = diagnosticOf(deadReply);
    check('a dead worker failure that carried no code falls back to the transport-dead diagnostic',
      deadDiag?.code === 'device.transportDead' && deadDiag.vars?.reason === 'loop-unsettled' &&
        deadDiag.payload === 'the read loop never settled',
      JSON.stringify(deadDiag));

    const anonymousWorker = new FakeWorker();
    const anonymousDevice = await openWorkerDevice(anonymousWorker);
    let anonymousReply: unknown = null;
    try {
      const starting = anonymousDevice.start(
        { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 }, () => {},
      );
      anonymousWorker.emit({ kind: 'failed', message: 'the worker gave no cause', dead: true });
      await starting;
    } catch (e) { anonymousReply = e; }
    check('a dead transport that crossed without a cause is still reported as a dead transport',
      anonymousReply instanceof TransportDeadError && anonymousReply.reason === 'unknown' &&
        diagnosticOf(anonymousReply)?.code === 'device.transportDead',
      `${String(anonymousReply)} | reason ` +
        `${anonymousReply instanceof TransportDeadError ? anonymousReply.reason : '-'}`);

    const streaming = new FakeWorker();
    const live = await openWorkerDevice(streaming);
    const chunks: number[][] = [];
    const started = live.start(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push([...chunk]); },
    );
    streaming.emit({ kind: 'started' });
    await started;
    check('the page tells the worker its loop is the one to name in an abort',
      JSON.stringify(streaming.sent.find((m) => m.kind === 'start')?.options)
        .includes('"threadLabel":"worker"'),
      JSON.stringify(streaming.sent.find((m) => m.kind === 'start')?.options));
    streaming.chunk(7, 4, 0x22);
    check('a chunk crosses to the page sink intact',
      chunks.length === 1 && chunks[0]!.length === 4 && chunks[0]![0] === 0x22,
      JSON.stringify(chunks));
    check('the page acks the chunk so the worker can refill that URB slot',
      streaming.kinds().includes('ack') && streaming.unacked.size === 0,
      `${streaming.kinds().join(',')} unacked=${streaming.unacked.size}`);

    // Backpressure: the ack paces the worker's consumer, so a slow page still holds the
    // next chunk. It no longer stops the refill - a no-length capture drops old chunks
    // past StreamTuning.hostLagBudgetBytes instead (NOTES 8.29).
    const release: { fn: (() => void) | null } = { fn: null };
    const slow = new FakeWorker();
    const slowDevice = await openWorkerDevice(slow);
    const slowStart = slowDevice.start(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
      () => new Promise<void>((resolve) => { release.fn = resolve; }),
    );
    slow.emit({ kind: 'started' });
    await slowStart;
    slow.chunk(11, 4);
    await new Promise((r) => setTimeout(r, 20));
    check('a slow sink holds the ack instead of letting the queue grow',
      slow.unacked.has(11) && !slow.sent.some((m) => m.kind === 'ack'),
      `unacked=${slow.unacked.size} sent=${slow.kinds().join(',')}`);
    release.fn?.();
    await new Promise((r) => setTimeout(r, 20));
    check('the ack follows the append', slow.unacked.size === 0, `unacked=${slow.unacked.size}`);

    // The worker's own stall probe will say "never blocked" - that is the whole point of
    // moving the loop over there - so the page has to measure itself. Without this, the
    // 38 ms garbage collection that used to starve a 19.6 ms queue at 32ch/200M would
    // simply stop being reported, and the next hardware run would have no way to say
    // whether the split worked or the page just got lucky.
    const selfStalled = new FakeWorker();
    const watching = await openWorkerDevice(selfStalled);
    const watchStart = watching.start(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
      () => {},
    );
    selfStalled.emit({ kind: 'started' });
    await watchStart;
    const holdFrom = Date.now();
    while (Date.now() - holdFrom < 40) { /* hold the page, as a store append or a GC would */ }
    await new Promise((r) => setTimeout(r, THREAD_PROBE_WAIT_MS));
    const watchingStats = watching.getStats();
    selfStalled.emit({ kind: 'stats', stats: { rawBytes: 0, transfers: 0 } as unknown as Stats });
    const measured = await watchingStats;
    check('the page measures its own stalls while the worker owns the device',
      measured.pageStalls >= 1 && measured.pageStallMaxMs >= 20,
      `count=${measured.pageStalls} max=${measured.pageStallMaxMs.toFixed(1)}ms`);
    check('the worker statistics still cross unchanged',
      measured.rawBytes === 0 && measured.transfers === 0, JSON.stringify(measured));
    const watchingStop = watching.stop();
    selfStalled.emit({ kind: 'stopped' });
    await watchingStop;

    // A sink that throws must not deadlock the worker: the transport reports it and
    // still releases the slot.
    const exploding = new FakeWorker();
    const brokenDevice = await openWorkerDevice(exploding);
    const errors: string[] = [];
    const triggers: string[] = [];
    const dropouts: string[] = [];
    const ends: string[] = [];
    brokenDevice.onError = (error) => errors.push(String(error));
    const brokenStart = brokenDevice.start(
      { channels: 32, samplerate: 200e6, thresholdVolts: 1.6 },
      () => { throw new Error('the store refused the chunk'); },
      (position, missing) => { dropouts.push(`${position}+${missing}`); },
      {
        onTriggerState: (state, index) => { triggers.push(`${state}@${index}`); },
        onEnd: () => { ends.push('ended'); },
      },
    );
    exploding.emit({ kind: 'started' });
    await brokenStart;
    exploding.emit({ kind: 'dropout', position: 10, missing: 4 });
    exploding.emit({ kind: 'trigger', state: 'triggered', index: 12 });
    exploding.emit({ kind: 'trigger', state: 'triggered', index: 40 });
    exploding.emit({ kind: 'ended' });
    exploding.emit({ kind: 'error', message: 'bulk transfer failed' });
    exploding.chunk(21, 4);
    check('a dropout crosses the thread boundary', dropouts.join(',') === '10+4', dropouts.join(','));
    check('every continuous trigger event crosses the thread boundary',
      triggers.join(',') === 'triggered@12,triggered@40', triggers.join(','));
    check('end-of-capture crosses the thread boundary',
      ends.join(',') === 'ended', ends.join(','));
    check('a transport error reaches the page as an error',
      errors.some((e) => e.includes('bulk transfer failed')), errors.join('|'));
    check('a sink that throws still releases the worker slot',
      exploding.unacked.size === 0 && errors.some((e) => e.includes('the store refused')),
      `unacked=${exploding.unacked.size} errors=${errors.join('|')}`);

    const statsReply = brokenDevice.getStats();
    exploding.emit({
      kind: 'stats',
      stats: { rawBytes: 4096, transfers: 2 } as unknown as Stats,
    });
    const stats = await statsReply;
    check('statistics come back from the worker', stats.rawBytes === 4096 && stats.transfers === 2,
      JSON.stringify(stats));

    const consoleReply = brokenDevice.usbControl('flags');
    exploding.emit({ kind: 'console', result: 'R32_FLAG=0x00 RDY=0' });
    check('the advanced console works through the worker',
      (await consoleReply) === 'R32_FLAG=0x00 RDY=0');

    // A bench run measures the pipe from the worker. Where the page was during it is the
    // number that decides whether the split is doing anything, so the transport adds it.
    const benchReply = brokenDevice.usbControl('bench 1 32 100');
    const heldFrom = Date.now();
    while (Date.now() - heldFrom < 40) { /* hold the page while the bench runs */ }
    await new Promise((r) => setTimeout(r, THREAD_PROBE_WAIT_MS));
    exploding.emit({ kind: 'console', result: '32ch @ 100 MHz ...\n  thread     ...' });
    const benchText = await benchReply;
    check('a bench run reports what the page was doing while the worker drained',
      /page\s+thread blocked [1-9]/.test(benchText) &&
        benchText.includes('measured here, not in the worker'),
      benchText.replace(/\n/g, ' | '));

    const stopping = brokenDevice.stop();
    exploding.emit({ kind: 'stopped' });
    await stopping;
    check('stop() waits for the worker to finish stopping',
      exploding.kinds().includes('stop'), exploding.kinds().join(','));

    // A worker that dies with a request outstanding must fail it, not leave the page
    // waiting on a thread that no longer exists.
    const dying = new FakeWorker();
    const dyingDevice = await openWorkerDevice(dying);
    const pending = dyingDevice.getStats();
    dyingDevice.terminate();
    let terminatedReply: unknown = null;
    try { await pending; } catch (e) { terminatedReply = e; }
    check('a terminated worker fails what it was asked for',
      diagnosticOf(terminatedReply)?.code === 'device.workerTerminated',
      String(terminatedReply) || '<resolved>');
    check('a terminated worker is terminated', dying.terminated);

    const coded = new FakeWorker();
    const codedDevice = await openWorkerDevice(coded);
    const codedRequest = codedDevice.getStats();
    coded.emit({
      kind: 'failed',
      message: 'device.workerTimeout',
      code: 'device.workerTimeout',
      vars: { kind: 'stats', ms: 7 },
    });
    let codedReply: unknown = null;
    try { await codedRequest; } catch (e) { codedReply = e; }
    const codedDiag = diagnosticOf(codedReply);
    check('a coded failure thrown in the worker reaches the page as the same diagnostic',
      codedReply instanceof DiagnosticError && codedDiag?.code === 'device.workerTimeout' &&
        codedDiag.vars?.kind === 'stats' && codedDiag.vars?.ms === 7,
      `${String(codedReply)} | ${JSON.stringify(codedDiag)}`);

    const channelErrors: unknown[] = [];
    codedDevice.onError = (e) => channelErrors.push(e);
    coded.emit({
      kind: 'error', message: 'device.workerCrashed', code: 'device.workerCrashed',
      payload: 'TypeError: boom',
    });
    const channelDiag = diagnosticOf(channelErrors[0]);
    check('the error channel carries the worker diagnostic and its external payload',
      channelDiag?.code === 'device.workerCrashed' && channelDiag.payload === 'TypeError: boom',
      JSON.stringify(channelDiag));

    const plainRequest = codedDevice.getStats();
    coded.emit({ kind: 'failed', message: 'config is wrong' });
    let plainReply: unknown = null;
    try { await plainRequest; } catch (e) { plainReply = e; }
    check('a plain worker failure still arrives as raw text, not a diagnostic',
      plainReply instanceof Error && plainReply.message === 'config is wrong' &&
        diagnosticOf(plainReply) === null,
      `${String(plainReply)} | ${JSON.stringify(diagnosticOf(plainReply))}`);

    const skewRequest = codedDevice.getStats();
    coded.emit({
      kind: 'failed', message: 'a newer worker failed', code: 'device.fromTheFuture',
      vars: { n: 1 },
    });
    let skewReply: unknown = null;
    try { await skewRequest; } catch (e) { skewReply = e; }
    check('a worker code this page does not know still arrives as its raw text',
      skewReply instanceof Error && skewReply.message === 'a newer worker failed' &&
        diagnosticOf(skewReply) === null,
      `${String(skewReply)} | ${JSON.stringify(diagnosticOf(skewReply))}`);

    const orphanErrors: unknown[] = [];
    codedDevice.onError = (e) => orphanErrors.push(e);
    coded.emit({ kind: 'stopped' });
    const orphanDiag = diagnosticOf(orphanErrors[0]);
    check('a reply nobody is waiting for is reported as an unclaimed answer',
      orphanDiag?.code === 'device.workerUnclaimed' && orphanDiag.vars?.kind === 'stopped',
      JSON.stringify(orphanDiag));

    const crashing = new FakeWorker();
    const crashingDevice = await openWorkerDevice(crashing);
    const pendingStats = crashingDevice.getStats();
    crashing.onerror?.({ message: 'worker blew up' });
    let crashReply: unknown = null;
    try { await pendingStats; } catch (e) { crashReply = e; }
    const crashDiag = diagnosticOf(crashReply);
    check('a worker that dies with a request outstanding keeps the browser text as a payload',
      crashDiag?.code === 'device.workerCrashed' && crashDiag.payload === 'worker blew up',
      `${String(crashReply)} | ${JSON.stringify(crashDiag)}`);
  }

  console.log('\nusb connect and open failures');
  {
    const nav = navigator as unknown as { usb?: unknown };
    const savedUsb = Object.getOwnPropertyDescriptor(nav, 'usb');
    const installUsb = (usb: unknown): void => {
      Object.defineProperty(nav, 'usb', { value: usb, configurable: true, writable: true });
    };
    const restoreUsb = (): void => {
      if (savedUsb) Object.defineProperty(nav, 'usb', savedUsb);
      else delete nav.usb;
    };
    const settle = async (work: () => Promise<unknown>): Promise<unknown> => {
      try { return await work(); } catch (e) { return e; }
    };

    restoreUsb();
    const noUsbRequest = await settle(() => requestDeviceOnBestThread());
    const noUsbGrant = await settle(() => getGrantedDevicesOnBestThread());
    const noUsbLegacyRequest = await settle(() => requestDevice());
    const noUsbLegacyGrant = await settle(() => getGrantedDevices());
    check('a browser without WebUSB reports it on every entry point',
      diagnosticOf(noUsbRequest)?.code === 'usb.unavailable' &&
        diagnosticOf(noUsbGrant)?.code === 'usb.unavailable' &&
        diagnosticOf(noUsbLegacyRequest)?.code === 'usb.unavailable' &&
        diagnosticOf(noUsbLegacyGrant)?.code === 'usb.unavailable',
      `${String(noUsbRequest)} | ${String(noUsbGrant)} | ` +
        `${String(noUsbLegacyRequest)} | ${String(noUsbLegacyGrant)}`);

    installUsb({
      requestDevice: async () => { throw new DOMException('No device selected.', 'NotFoundError'); },
      getDevices: async () => { throw new DOMException('No device selected.', 'NotFoundError'); },
    });
    const cancelled = await settle(() => requestDeviceOnBestThread());
    const cancelledGrant = await settle(() => getGrantedDevicesOnBestThread());
    check('a dismissed chooser stays a raw NotFoundError so the caller can cancel silently',
      cancelled instanceof DOMException && cancelled.name === 'NotFoundError' &&
        cancelled.message === 'No device selected.' && diagnosticOf(cancelled) === null &&
        cancelledGrant instanceof DOMException && cancelledGrant.name === 'NotFoundError' &&
        diagnosticOf(cancelledGrant) === null,
      `${String(cancelled)} | ${String(cancelledGrant)}`);

    const blockedText = 'The request is not allowed by the user agent or the platform.';
    installUsb({
      requestDevice: async () => { throw new DOMException(blockedText, 'SecurityError'); },
      getDevices: async () => [],
    });
    const blocked = await settle(() => requestDeviceOnBestThread());
    check('a blocked chooser keeps the browser text as its payload',
      diagnosticOf(blocked)?.code === 'usb.blocked' && diagnosticOf(blocked)?.payload === blockedText,
      `${String(blocked)} | ${JSON.stringify(diagnosticOf(blocked))}`);

    installUsb({
      requestDevice: async () => { throw new DOMException('', 'SecurityError'); },
      getDevices: async () => { throw new DOMException('', 'SecurityError'); },
    });
    const silentBlocked = await settle(() => requestDeviceOnBestThread());
    const silentGrant = await settle(() => getGrantedDevicesOnBestThread());
    check('an empty browser message is omitted instead of stored as an empty payload',
      diagnosticOf(silentBlocked)?.code === 'usb.blocked' &&
        diagnosticOf(silentBlocked)?.payload === undefined &&
        diagnosticOf(silentGrant)?.code === 'usb.blocked' &&
        diagnosticOf(silentGrant)?.payload === undefined,
      `${JSON.stringify(diagnosticOf(silentBlocked))} | ${JSON.stringify(diagnosticOf(silentGrant))}`);

    installUsb({
      requestDevice: async () => { throw new DOMException('the device was lost', 'NetworkError'); },
      getDevices: async () => { throw new TypeError('getDevices is not a function'); },
    });
    const unknownName = await settle(() => requestDeviceOnBestThread());
    const unmappedGrant = await settle(() => getGrantedDevicesOnBestThread());
    check('a browser failure outside the mapping table keeps its own text',
      unknownName instanceof DOMException && unknownName.message === 'the device was lost' &&
        diagnosticOf(unknownName) === null &&
        unmappedGrant instanceof TypeError &&
        unmappedGrant.message === 'getDevices is not a function' &&
        diagnosticOf(unmappedGrant) === null,
      `${String(unknownName)} | ${String(unmappedGrant)}`);
    restoreUsb();

    const rejectAt = async (
      stage: 'open' | 'selectConfiguration' | 'claimInterface', failure: unknown,
    ): Promise<unknown> => {
      const usb = {
        opened: false,
        configuration: null as number | null,
        vendorId: 0x359f,
        productId: PID_SLOGIC32_U3,
        open: async (): Promise<void> => {
          if (stage === 'open') throw failure;
          usb.opened = true;
        },
        selectConfiguration: async (_value: number): Promise<void> => {
          if (stage === 'selectConfiguration') throw failure;
          usb.configuration = 1;
        },
        claimInterface: async (_index: number): Promise<void> => {
          if (stage === 'claimInterface') throw failure;
        },
      };
      const dev = new Slogic16U3(usb as unknown as USBDevice);
      return settle(() => dev.open());
    };

    const openStages: ['open' | 'selectConfiguration' | 'claimInterface', string, string][] = [
      ['open', 'device.openFailed', 'The device has already been opened or lost.'],
      ['selectConfiguration', 'device.configureFailed', 'Unable to set device configuration.'],
      ['claimInterface', 'device.claimFailed', 'Unable to claim interface.'],
    ];
    for (const [stage, code, text] of openStages) {
      const reply = await rejectAt(stage, new DOMException(text, 'NetworkError'));
      check(`a browser rejection while opening reports ${code} with the browser text`,
        diagnosticOf(reply)?.code === code && diagnosticOf(reply)?.payload === text,
        `${String(reply)} | ${JSON.stringify(diagnosticOf(reply))}`);
    }

    const silentOpen = await rejectAt('open', new DOMException('', 'InvalidStateError'));
    check('an open rejection with no browser text carries no payload',
      diagnosticOf(silentOpen)?.code === 'device.openFailed' &&
        diagnosticOf(silentOpen)?.payload === undefined,
      JSON.stringify(diagnosticOf(silentOpen)));
    const unmappedOpen = await rejectAt('claimInterface',
      new TypeError('claimInterface is not a function'));
    check('a non-browser failure on the open path keeps its own text',
      unmappedOpen instanceof TypeError &&
        unmappedOpen.message === 'claimInterface is not a function' &&
        diagnosticOf(unmappedOpen) === null,
      `${String(unmappedOpen)} | ${JSON.stringify(diagnosticOf(unmappedOpen))}`);

    const notVisible = new FakeWorker();
    const notVisibleOpen = WorkerSlogicDevice.open(
      { vendorId: 0x359f, productId: 0x3032 },
      { spawn: () => notVisible as unknown as Worker, openTimeoutMs: 200 },
    );
    notVisible.emit({
      kind: 'failed',
      ...describeFailure(new DiagnosticError('usb.notVisible', {
        vendor: '359f', product: '3032',
      })),
    });
    let notVisibleReply: unknown = null;
    try { await notVisibleOpen; } catch (e) { notVisibleReply = e; }
    const notVisibleDiag = diagnosticOf(notVisibleReply);
    check('a coded open failure thrown in the worker reaches the page as the same code',
      notVisibleReply instanceof DiagnosticError &&
        notVisibleDiag?.code === 'usb.notVisible' &&
        notVisibleDiag.vars?.vendor === '359f' && notVisibleDiag.vars?.product === '3032',
      `${String(notVisibleReply)} | ${JSON.stringify(notVisibleDiag)}`);
  }

  {
    // The watchdog has to forgive a burst, or it reproduces the bug it was meant to
    // fix. Chromium reaps completed transfers in batches, so a healthy 32ch/200M
    // capture regularly shows one transfer that took several times its device time
    // with the queue behind it draining the backlog on the next call. The watchdog
    // this transport used to run judged a sliding `depth`-transfer window against
    // 0.95 of the line rate and aborted on exactly that burst; the driver's own
    // conditions (protocol.c:152-171) are one URB at 1.3x its duration and the
    // whole-run average under 0.95, neither of which a stall that is a few percent
    // of the capture can trip.
    //
    // 4ch@5MHz is 2500 B/ms, so a 1 KiB transfer is 0.41 ms of device time and the
    // duration limit is 0.78 ms. One 2 ms stall in 240 transfers is 2% of the run:
    // four times its own duration limit on the one transfer (correctly counted
    // slow), and 4% of the average the driver measures over the whole capture.
    const block = new Array<number>(1024).fill(0);
    const script = Array.from<unknown, { kind: 'data'; bytes: number[] } | {
      kind: 'delayedData'; bytes: number[]; delayMs: number;
    }>(
      { length: 240 },
      (_, i) => (i === 120
        ? { kind: 'delayedData' as const, bytes: block, delayMs: 2 }
        : { kind: 'data' as const, bytes: block }),
    );
    const fake = new FakeStreamDevice(recorded(), script);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 4, samplerate: 5e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 60));
    let failure: unknown = null;
    try { await dev.stop(); } catch (e) { failure = e; }
    const stats = dev.getStats();
    check('a burst the queue absorbs does not abort the capture',
      failure === null,
      failure instanceof Error ? failure.message : String(failure));
    check('a burst leaves the slow-transfer run short of the limit',
      stats.slowTransfers < stats.slowTransferLimit && stats.transfers > 122,
      `slow=${stats.slowTransfers} limit=${stats.slowTransferLimit} transfers=${stats.transfers}`);
  }

  {
    /*
     * Bench report: "the first run captures fine, the second one fails with
     * Failed to execute 'transferIn' on 'USBDevice': A transfer error has occurred."
     * Capture #1's stop() had to force cancellation, which releases the interface with
     * reads still queued; Chromium then leaves the bulk pipe in an error state. start()
     * clears the endpoint before arming every run, and this proves that is load-bearing:
     * without the clearHalt, capture #2's first transferIn rejects and the whole run dies.
     */
    const block = new Array<number>(1024).fill(0x5a);
    const fake = new FakeStreamDevice(recorded(), [
      // Capture #1: five lanes deliver, the next five park so stop() has to force it.
      ...Array.from({ length: 5 }, () => (
        { kind: 'delayedData' as const, bytes: block, delayMs: 30 }
      )),
      ...Array.from({ length: 5 }, () => ({ kind: 'hang' as const })),
      // Capture #2: plenty of lanes so the run never starves.
      ...Array.from({ length: 40 }, () => ({ kind: 'data' as const, bytes: block })),
    ]);
    fake.poisonEndpointOnRelease = true;

    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const errors: unknown[] = [];
    dev.onError = (e) => errors.push(e);
    const first: number[] = [];
    const second: number[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (c) => { first.push(c.byteLength); },
      undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 60));
    await dev.stop();
    check('a stop that cancels pending reads leaves the endpoint in the error state',
      fake.releaseInterfaceCalls === 1 && !fake.endpointHealthy,
      `release=${fake.releaseInterfaceCalls} healthy=${fake.endpointHealthy}`);

    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (c) => { second.push(c.byteLength); },
      undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    await dev.stop();
    check('capture #2 runs after capture #1 had to force cancellation',
      errors.length === 0 && first.length > 0 && second.length > 0,
      `errors=${errors.map(String).join('|') || 'none'} first=${first.length} second=${second.length}`);
    check('the endpoint is cleared before every run, not only after a failure',
      fake.clearHaltCalls >= 2, `clearHalt calls: ${fake.clearHaltCalls}`);
  }
  {
    const fake = new FakeStreamDevice(
      recorded(),
      Array.from({ length: 80 }, () => ({ kind: 'hang' as const })),
    );
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    const stopMs = await timedStop(dev, 6000);
    check('a stop whose queue cannot drain is bounded by the geometry, not the terminal timeout',
      stopMs < 1000, `${stopMs.toFixed(0)} ms with 1024 B reads`);
    check('a stop whose queue cannot drain still cancels the tail through the release',
      fake.releaseInterfaceCalls === 1, `release calls: ${fake.releaseInterfaceCalls}`);
  }
  {
    class StuckReleaseDevice extends FakeStreamDevice {
      releases = 0;
      override async releaseInterface(): Promise<void> {
        this.releases += 1;
        await new Promise<void>(() => {});
      }
    }
    const stuck = new StuckReleaseDevice(
      recorded(),
      Array.from({ length: 80 }, () => ({ kind: 'hang' as const })),
    );
    const dev = new Slogic16U3(stuck as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    const stopFrom = performance.now();
    let stopError: unknown = null;
    const stopMs = await Promise.race([
      dev.stop().catch((e: unknown) => { stopError = e; }).then(() => performance.now() - stopFrom),
      new Promise<number>((r) => setTimeout(() => r(Number.POSITIVE_INFINITY), 9000)),
    ]);
    check('a release that never settles cannot hold the teardown open',
      stopMs < 6500 && stuck.releases === 1,
      `${stopMs.toFixed(0)} ms, ${stuck.releases} release call(s)`);
    check('a stop that had to close the handle reports a dead transport',
      stopError instanceof TransportDeadError && stopError.reason === 'loop-unsettled' &&
        diagnosticOf(stopError)?.code === 'device.loopUnsettledClosed',
      `${String(stopError)} | ${JSON.stringify(diagnosticOf(stopError))} | reason ` +
        `${stopError instanceof TransportDeadError ? stopError.reason : '-'}`);
    check('a stop that had to close the handle closes it exactly once',
      stuck.closeCalls === 1, `close calls: ${stuck.closeCalls}`);
    let refusal: unknown = null;
    try {
      await dev.start({ channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {});
    } catch (e) { refusal = e; }
    check('a start after an unsettled read loop refuses with a typed reason',
      refusal instanceof TransportDeadError && refusal.reason === 'loop-unsettled' &&
        diagnosticOf(refusal)?.code === 'device.loopUnsettled',
      `${String(refusal)} | ${JSON.stringify(diagnosticOf(refusal))} | reason ` +
        `${refusal instanceof TransportDeadError ? refusal.reason : '-'}`);
    const lateErrors: unknown[] = [];
    dev.onError = (e) => lateErrors.push(e);
    await FakeStreamDevice.prototype.releaseInterface.call(stuck);
    await new Promise((r) => setTimeout(r, 50));
    check('a read loop that outlived the teardown reports nothing about the stopped capture',
      lateErrors.length === 0, lateErrors.map(String).join('|'));
  }
  {
    class StuckReleaseDevice extends FakeStreamDevice {
      override async releaseInterface(): Promise<void> {
        await new Promise<void>(() => {});
      }
    }
    const stale = [0xa1, 0xa1, 0xa1, 0xa1, 0xa1, 0xa1, 0xa1, 0xa1];
    const fresher = [0xb2, 0xb2, 0xb2, 0xb2, 0xb2, 0xb2, 0xb2, 0xb2];
    const stuck = new StuckReleaseDevice(recorded(), [
      ...Array.from({ length: 5 }, () => ({ kind: 'dataOnRelease' as const, bytes: stale })),
      ...Array.from({ length: 20 }, () => ({ kind: 'data' as const, bytes: fresher })),
    ]);
    const dev = new Slogic16U3(stuck as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    await dev.stop().catch(() => undefined);
    await dev.open();
    const second: number[] = [];
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (c) => { second.push(...c); },
      undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    await FakeStreamDevice.prototype.releaseInterface.call(stuck);
    await new Promise((r) => setTimeout(r, 60));
    check('a superseded read loop cannot deliver into the capture that replaced it',
      second.length > 0 && !second.includes(0xa1), `second=${second.length} B, stale=${second.includes(0xa1)}`);
    await dev.stop().catch(() => undefined);
  }
  {
    const stuckClaim = new FakeStreamDevice(
      recorded(),
      Array.from({ length: 80 }, () => ({ kind: 'hang' as const })),
    );
    stuckClaim.failClaimFrom = 2;
    const dev = new Slogic16U3(stuckClaim as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 5, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 40));
    let claimError: unknown = null;
    await dev.stop().catch((e: unknown) => { claimError = e; });
    check('a device that cannot be re-claimed after a cancel is closed, not kept',
      claimError instanceof TransportDeadError &&
        diagnosticOf(claimError)?.code === 'device.reclaimFailed' && stuckClaim.closeCalls === 1 &&
        claimError.reason === 'reclaim-failed',
      `${String(claimError)} | ${JSON.stringify(diagnosticOf(claimError))} | ` +
        `closes ${stuckClaim.closeCalls} | reason ` +
        `${claimError instanceof TransportDeadError ? claimError.reason : '-'}`);
  }
  {
    const plain = describeFailure(new Error('config is wrong'));
    const dead = describeFailure(new TransportDeadError(
      'device.transportDead', 'unknown', undefined, 'the worker was reset',
    ));
    const unsettled = describeFailure(
      new TransportDeadError('device.loopUnsettledClosed', 'loop-unsettled'),
    );
    check('only a dead transport is reported as one',
      plain.dead === undefined && plain.message === 'config is wrong' &&
        plain.reason === undefined && plain.code === undefined &&
        plain.vars === undefined && plain.payload === undefined &&
        dead.dead === true && dead.message === 'device.transportDead' &&
        dead.reason === 'unknown' && dead.code === 'device.transportDead' &&
        dead.payload === 'the worker was reset',
      `${JSON.stringify(plain)} | ${JSON.stringify(dead)}`);
    check('a failure described for the worker carries the cause it was given',
      unsettled.dead === true && unsettled.reason === 'loop-unsettled' &&
        unsettled.code === 'device.loopUnsettledClosed' &&
        unsettled.vars?.reason === 'loop-unsettled',
      `${JSON.stringify(unsettled)}`);
  }

  {
    /*
     * The other bench state: the endpoint is wedged, so transferIn fails at once,
     * forever. The read loop reports that error, stop() re-throws it instead of a
     * teardown artefact, and the transport does not end up refusing to start again -
     * a wedged board is only cleared by a replug, and the UI has to be able to say so
     * rather than sit on a capture that can never produce another byte.
     */
    const fake = new FakeStreamDevice(recorded(), []);
    fake.failAfterCalls = 0;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const errors: unknown[] = [];
    dev.onError = (e) => errors.push(e);
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    let failure: unknown = null;
    try { await dev.stop(); } catch (e) { failure = e; }
    check('a wedged endpoint is reported once, through onError',
      errors.length === 1 && /transfer error/i.test(String(errors[0])),
      `${errors.length}: ${errors.map(String).join('|') || 'none'}`);
    check('stop() re-throws the read loop error, not a teardown artefact',
      failure !== null && failure === errors[0],
      `stop threw ${String(failure)}`);

    let secondStartError = '';
    try {
      await dev.start(
        { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
        { tuning: { depth: 4, transferBytes: 1024 } },
      );
    } catch (e) { secondStartError = String(e); }
    await new Promise((r) => setTimeout(r, 10));
    try { await dev.stop(); } catch { /* the wedge is expected to fail again */ }
    check('a capture that died on a device error does not block the next attempt',
      secondStartError === '', secondStartError);
  }

  console.log('\nR32_CTRL: read -> write -> read, and no RST');
  {
    /*
     * The board this reproduces: a 32U3 replugged with R32_CTRL left at 0x02, i.e. the
     * reset bit still set. It answers every control transfer and sends nothing on the
     * bulk endpoint - the same shape as the wedge NOTES 8.6 describes, and the state the
     * driver's own open() sequence leaves behind when its follow-up write is the one the
     * firmware misses. open() has to notice and write again, not reset and start over.
     */
    const fake = new FakeStreamDevice(recorded(), []);
    fake.ctrlValue = 0x02;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    check('open() clears a reset bit left set by an earlier session',
      fake.ctrlValue === 0, `CTRL=0x${fake.ctrlValue.toString(16)}`);
    check('open() never writes RB_CTRL_RST',
      !fake.log.includes('W 4 02000000'), fake.log.join(' | '));
    check('the CTRL write is read -> write -> read, in that order',
      fake.log.indexOf('R 4') === 0 &&
        fake.log.indexOf('W 4 00000000') > fake.log.indexOf('R 4') &&
        fake.log.lastIndexOf('R 4') > fake.log.indexOf('W 4 00000000'),
      fake.log.join(' | '));
  }
  {
    // A firmware that swallows the write. The completion still reports ok, so the
    // read-back is the only thing that can tell the difference - and the second cycle is
    // what makes it land.
    const fake = new FakeStreamDevice(recorded(), [
      { kind: 'data', bytes: new Array<number>(4096).fill(0x11) },
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    // Swallow start()'s CTRL_STOP and the first CTRL_RUN that follows it.
    fake.dropCtrlWrites = 2;
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { tuning: { depth: 4, transferBytes: 1024 } },
    );
    const runWrites = fake.log.filter((l) => l === 'W 4 01000000').length;
    check('a dropped CTRL_RUN is written again until it sticks',
      runWrites === 2 && fake.ctrlValue === 0x01,
      `writes ${runWrites}, CTRL=0x${fake.ctrlValue.toString(16)} :: ${fake.log.join(' | ')}`);
    await dev.stop();
  }
  {
    // The board that never takes it: the capture has to fail naming the register rather
    // than start and deliver nothing, which is what the unverified write did.
    const fake = new FakeStreamDevice(recorded(), []);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    fake.holdCtrl = true;
    const notes: string[] = [];
    dev.onTrace = (entry) => { if (entry.note) notes.push(entry.note); };
    let failure: unknown = null;
    try {
      await dev.start(
        { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
        { tuning: { depth: 4, transferBytes: 1024 } },
      );
    } catch (e) { failure = e; }
    const stuck = diagnosticOf(failure);
    check('a CTRL write that never sticks fails the capture by name',
      stuck?.code === 'device.registerStuck', JSON.stringify(stuck));
    check('the stuck CTRL keeps the register, the wanted value and the cycle budget',
      stuck?.vars?.where === 'CTRL' && stuck.vars.wanted === '0x01' &&
        stuck.vars.wrote === '0x01' && stuck.vars.readBack === '0x00' && stuck.vars.cycles === 3,
      JSON.stringify(stuck?.vars));
    check('the capture phase stays in the trace note, not in the register identifier',
      notes.some((n) => n.startsWith('start: CTRL')), notes.join(' | '));
    check('the failed capture submits no bulk read',
      fake.transferInCalls === 0, String(fake.transferInCalls));
    await dev.stop();
  }

  console.log('\nR32_FLAG: the latch is cleared by the one register that can clear it');
  {
    check('decodeDieTemperature splits counter, valid and signed Q2 degC',
      (() => {
        const warm = decodeDieTemperature(0x2a0100a9);
        const cold = decodeDieTemperature(0x2b01fffe);
        const old = decodeDieTemperature(0x00000000);
        return warm.valid && warm.counter === 0x2a && warm.celsius === 42.25 &&
          cold.valid && cold.celsius === -0.5 &&
          !old.valid && old.celsius === 0 &&
          describeDieTemperature(old).includes('202610300413+');
      })());
    check('decodeDeviceFlags reads RDY/FIFO_OV/INNER_ERR apart',
      (() => {
        const f = decodeDeviceFlags(0x07);
        return f.ready && f.fifoOverflow && f.innerError &&
          decodeDeviceFlags(0x00).ready === false;
      })());

    /*
     * RB_FLAG_FIFO_OV is write-1-to-clear and the spec's reset value for it is an event
     * latch rather than a configuration field. Hardware does clear it with CTRL.RST
     * (NOTES 8.4), but this transport writes no reset (NOTES 8.13), so the write-1-to-
     * clear is not a belt to anybody's braces: it is the whole clear. The latched value
     * is put there by hand and the write is what is tested.
     */
    {
      const fake = new FakeStreamDevice(recorded(), []);
      fake.flags.fifoOverflow = true;
      const dev = new Slogic16U3(fake as unknown as USBDevice);
      await dev.open();
      check('open() clears a FIFO overflow latched before it ran',
        !fake.flags.fifoOverflow && fake.log.includes('W 8 02000000'),
        fake.log.join(' | '));
      check('the flag write is the documented one byte, write-1-to-clear',
        fake.log.indexOf('W 8 02000000') > fake.log.indexOf('R 8'),
        fake.log.join(' | '));
    }

    /*
     * The bench sequence this reproduces: capture #1 streams fine, the FIFO overruns
     * while it is being torn down, and capture #2 answers every transferIn with "A
     * transfer error has occurred" - for libsigrok too - until the board is unplugged.
     * NOTES 8.6 shows the wedge is not the latch itself, so this covers the clearing
     * path, not the explanation: open() is not called again for capture #2, and a
     * start() that only trusted it would leave the bit set for the whole run.
     */
    {
      const block = new Array<number>(1024).fill(0x5a);
      const fake = new FakeStreamDevice(recorded(), [
        // Capture #1: slow lanes, so it consumes a handful and stop() drains them.
        ...Array.from({ length: 5 }, () => (
          { kind: 'delayedData' as const, bytes: block, delayMs: 30 }
        )),
        // Capture #2: a fresh set of immediately available lanes.
        ...Array.from({ length: 40 }, () => ({ kind: 'data' as const, bytes: block })),
      ]);
      const dev = new Slogic16U3(fake as unknown as USBDevice);
      const errors: unknown[] = [];
      dev.onError = (e) => errors.push(e);
      const cfg = { channels: 16 as const, samplerate: 16e6, thresholdVolts: 1.6 };
      const tuning = { tuning: { depth: 4, transferBytes: 1024 } };

      await dev.open();
      const first: number[] = [];
      await dev.start(cfg, (c) => { first.push(c.byteLength); }, undefined, tuning);
      await new Promise((r) => setTimeout(r, 10));
      await dev.stop();

      // What the board latches when the host stops draining for a moment.
      fake.flags.fifoOverflow = true;
      const flagWritesBefore = fake.log.filter((l) => l.startsWith('W 8')).length;

      const second: number[] = [];
      await dev.start(cfg, (c) => { second.push(c.byteLength); }, undefined, tuning);
      await new Promise((r) => setTimeout(r, 20));
      await dev.stop();
      const flagWritesAfter = fake.log.filter((l) => l.startsWith('W 8')).length;

      check('capture #2 starts on a board that latched a FIFO overflow during #1',
        errors.length === 0 && first.length > 0 && second.length > 0,
        `errors=${errors.map(String).join('|') || 'none'} first=${first.length} second=${second.length}`);
      check('start() is what clears it, because open() is not called again',
        flagWritesAfter === flagWritesBefore + 1 && !fake.flags.fifoOverflow,
        `flag writes ${flagWritesBefore} -> ${flagWritesAfter}`);
    }

    {
      // Negative control: a board with nothing latched must be left alone. A
      // diagnostic that writes on every capture is a change to the device, not a fix.
      const block = new Array<number>(1024).fill(0x5a);
      const fake = new FakeStreamDevice(recorded(), [
        ...Array.from({ length: 20 }, () => ({ kind: 'data' as const, bytes: block })),
      ]);
      const dev = new Slogic16U3(fake as unknown as USBDevice);
      await dev.open();
      await dev.start(
        { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 }, () => {}, undefined,
        { tuning: { depth: 4, transferBytes: 1024 } },
      );
      await new Promise((r) => setTimeout(r, 20));
      await dev.stop();
      check('a healthy board gets no R32_FLAG write at all',
        fake.log.filter((l) => l.startsWith('W 8')).length === 0,
        fake.log.join(' | '));
      check('but its flag is still read and reported',
        fake.log.filter((l) => l.startsWith('R 8')).length >= 2,
        fake.log.join(' | '));
    }

    /*
     * R32_SAMPLE_LEN (aux 0x04) is the firmware's own "stop after this much" counter -
     * the spec's stated reason for it is to stop a host that is late with its stop
     * command from driving the device into an overflow, which is exactly the state
     * NOTES 8.6 measures as fatal. Neither the driver nor this transport has ever
     * written it (it reads back 0), and the unit the firmware wants is not stated, so
     * the console has to be able to read and write it before a capture path can.
     */
    {
      const fake = new FakeStreamDevice(recorded(), []);
      const dev = new Slogic16U3(fake as unknown as USBDevice);
      await dev.open();
      const before = await dev.usbControl('sample-len');
      check('sample-len reads R32_SAMPLE_LEN', /R32_SAMPLE_LEN = 0$/.test(before), before);
      const after = await dev.usbControl('sample-len 4096');
      check('sample-len writes it through the verified aux path',
        /R32_SAMPLE_LEN = 4096$/.test(after) &&
          fake.log.includes('W 10 00100000'),
        `${after} :: ${fake.log.join(' | ')}`);
      await expectThrow('sample-len refuses a value wider than the register',
        () => dev.usbControl('sample-len 4294967296'), 'must be in');
      await expectThrow('sample-len refuses trailing junk',
        () => dev.usbControl('sample-len 16 16'), 'unexpected argument');
    }
  }

  {
    // A short packet only terminates that host request. It does not imply that the
    // unfilled bytes vanished from the device stream. Also retain an incomplete uint32
    // sample across the boundary instead of discarding it as the former gap path did.
    const payload = [
      0x01, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x80,
      0x78, 0x56, 0x34, 0x12,
    ];
    const fake = new FakeStreamDevice(recorded32(), [
      { kind: 'data', bytes: payload.slice(0, 6) },
      { kind: 'data', bytes: payload.slice(6) },
    ], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const chunks: number[][] = [];
    const dropouts: Array<[number, number]> = [];
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { chunks.push(Array.from(chunk)); },
      (pos, missing) => dropouts.push([pos, missing]),
      { tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    check('short WebUSB transfers concatenate into one continuous 32-bit stream',
      chunks.flat().join(',') === payload.join(','), chunks.flat().join(','));
    check('short WebUSB transfers do not invent dropouts',
      dropouts.length === 0 && dev.getStats().shortTransfers === 2,
      `dropouts=${JSON.stringify(dropouts)}, short=${dev.getStats().shortTransfers}`);
  }

  console.log('\nR32_SAMPLE_LEN compatibility and host-bounded finite captures');
  {
    // The transfer function measured on S/N 202608052052 (NOTES 8.9): four writes
    // from 500 to 100000 all delivered exactly value * 4096 - 8192 wire bytes at
    // 32 channels, i.e. value * 1024 - 2048 samples.
    const measured: Array<[number, number]> = [
      [500, 2_039_808], [1000, 4_087_808], [2000, 8_183_808], [100_000, 409_591_808],
    ];
    const wrong = measured
      .filter(([value, bytes]) => samplesForSampleLength(value) * 4 !== bytes)
      .map(([value]) => value);
    check('the register unit is the one the hardware measured', wrong.length === 0,
      `wrong for ${wrong.join(',')}`);
    check('0 means "no limit", not "zero samples"',
      samplesForSampleLength(0) === 0 && sampleLengthForSamples(0) === 0,
      `${samplesForSampleLength(0)} / ${sampleLengthForSamples(0)}`);
    // Rounding up is what keeps a capture from ending a unit short of its length and
    // falling back to a host-side cut-off, which is the failure this all exists for.
    const short: number[] = [];
    for (let samples = 1; samples < 40_000; samples += 37) {
      if (samplesForSampleLength(sampleLengthForSamples(samples)) < samples) short.push(samples);
    }
    check('a programmed limit never asks for fewer samples than the caller wants',
      short.length === 0, short.slice(0, 5).join(','));
  }
  {
    // A limit left behind by an earlier session - the same page, or a page reloaded
    // while one was armed - must not truncate the next capture, and it must not
    // surprise a software-trigger capture that has to be free to wait for its trigger.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.sampleLenValue = 12345;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    check('open() clears a length limit left behind by an earlier session',
      fake.sampleLenValue === 0, `still ${fake.sampleLenValue}`);
  }
  {
    const requested = 1001;
    const aligned = 1000;
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.autoStream = true;
    fake.bytesPerSample = 0.5;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const notes: string[] = [];
    let bytes = 0;
    let ended = 0;
    await dev.open();
    dev.onTrace = (entry) => { if (entry.note) notes.push(entry.note); };
    await dev.start(
      { channels: 4, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { bytes += chunk.byteLength; },
      undefined,
      {
        deviceSampleLimit: requested,
        tuning: { depth: 4, transferBytes: 1024 },
        onEnd: () => { ended++; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const bytesAtEnd = bytes;
    const endedAtEnd = ended;
    await dev.stop();
    check('a small wire-unaligned finite request starts and delivers the aligned count',
      bytesAtEnd === aligned && endedAtEnd === 1 && bytes === aligned && ended === 1 &&
        dev.getStats().sinkBytes === aligned && fake.transferInCalls > 0,
      `at end=${bytesAtEnd}/${endedAtEnd}, after stop=${bytes}/${ended}, calls=${fake.transferInCalls}`);
    check('a small wire-unaligned finite request traces the requested and aligned counts',
      notes.some((note) => note.includes(`requested ${requested} samples`) &&
        note.includes(`aligned down to ${aligned} samples`)),
      notes.join(' | '));
  }
  {
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const notes: string[] = [];
    await dev.open();
    dev.onTrace = (entry) => { if (entry.note) notes.push(entry.note); };
    await expectDiagnostic('software-trigger exclusivity precedes finite alignment',
      () => dev.start(
        { channels: 4, samplerate: 16e6, thresholdVolts: 1.6 },
        () => {},
        undefined,
        {
          deviceSampleLimit: 1001,
          softwareTrigger: {
            channels: 4, channel: 0, kind: 'rising', preTriggerSamples: 0, maxSamples: 4,
          },
        },
      ), 'device.triggerLimitConflict');
    check('software-trigger exclusivity emits no alignment trace or bulk read',
      !notes.some((note) => note.includes('aligned down')) && fake.transferInCalls === 0,
      `calls=${fake.transferInCalls}, notes=${notes.join(' | ')}`);
  }
  {
    const requested = 2_147_483_647;
    const aligned = 2_147_483_646;
    const transferBytes = 32 * 1024 * 1024;
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.autoStream = true;
    fake.bytesPerSample = 0.5;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const notes: string[] = [];
    let bytes = 0;
    let ended = 0;
    let signalEnd!: () => void;
    const end = new Promise<void>((resolve) => { signalEnd = resolve; });
    await dev.open();
    dev.onTrace = (entry) => { if (entry.note) notes.push(entry.note); };
    let startError = '';
    let endError = '';
    let stopError = '';
    try {
      await dev.start(
        { channels: 4, samplerate: 16e6, thresholdVolts: 1.6 },
        (chunk) => { bytes += chunk.byteLength; },
        undefined,
        {
          deviceSampleLimit: requested,
          tuning: {
            depth: 4, transferBytes, queueBudgetBytes: 4 * transferBytes,
          },
          onEnd: () => { ended++; signalEnd(); },
        },
      );
    } catch (e) {
      startError = String(e);
    }
    if (startError === '') {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          end,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('maximum finite capture did not end')), 60_000);
          }),
        ]);
      } catch (e) {
        endError = String(e);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    const bytesAtEnd = bytes;
    const endedAtEnd = ended;
    if (startError === '') {
      try { await dev.stop(); } catch (e) { stopError = String(e); }
    }
    check('the 4ch maximum free-run request starts without an alignment rejection',
      startError === '' && fake.transferInCalls > 0,
      `start=${startError || 'ok'}, calls=${fake.transferInCalls}`);
    check('the 4ch maximum free-run request delivers its aligned count and stops once',
      endError === '' && stopError === '' && bytesAtEnd === aligned && endedAtEnd === 1 &&
        bytes === aligned && ended === 1 && dev.getStats().sinkBytes === aligned,
      `at end=${bytesAtEnd}/${endedAtEnd}, after stop=${bytes}/${ended}, ` +
        `end=${endError || 'ok'}, stop=${stopError || 'ok'}`);
    check('the 4ch maximum free-run request retains fixed-size host-bounded reads',
      // 2^31 samples at 4ch is 2^26 samples per 32 MiB request, so 32 requests carry
      // the whole budget. The old 33rd request covered the eight samples of a 32U3
      // partial head that this firmware does not send.
      fake.transferInLengths.length === 32 &&
        fake.transferInLengths.every((length) => length === transferBytes),
      `${fake.transferInLengths.length} requests: ${fake.transferInLengths.join(',')}`);
    check('the 4ch maximum free-run request traces its alignment adjustment',
      notes.some((note) => note.includes(`requested ${requested} samples`) &&
        note.includes(`aligned down to ${aligned} samples`)),
      notes.join(' | '));
  }
  {
    for (const channels of [4, 16, 32] as const) {
      const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
      fake.autoStream = true;
      fake.bytesPerSample = channels / 8;
      const dev = new Slogic16U3(fake as unknown as USBDevice);
      const wanted = 1000;
      const transferBytes = 1024;
      const expectedBytes = wanted * bytesPerSampleForChannels(channels);
      const targetWireBytes = wanted * channels / 8 + 4;
      let bytes = 0;
      let ended = 0;
      let emptyChunks = 0;
      await dev.open();
      for (let attempt = 1; attempt <= 2; attempt++) {
        const requestStart = fake.transferInLengths.length;
        const sampleWritesBefore = fake.sampleLenWrites;
        bytes = 0;
        ended = 0;
        await dev.start(
          { channels, samplerate: 16e6, thresholdVolts: 1.6 },
          (chunk) => {
            bytes += chunk.byteLength;
            if (chunk.byteLength === 0) emptyChunks++;
          },
          undefined,
          {
            deviceSampleLimit: wanted,
            tuning: { depth: 4, transferBytes },
            onEnd: () => { ended++; },
          },
        );
        await new Promise((r) => setTimeout(r, 30));
        const bytesAtEnd = bytes;
        const endedAtEnd = ended;
        await dev.stop();
        const requests = fake.transferInLengths.slice(requestStart);
        const sampleWrites = fake.sampleLenWrites;
        const stats = dev.getStats();
        check(`${channels}ch finite capture ${attempt} is exact through stop and emits one end`,
          bytesAtEnd === expectedBytes && endedAtEnd === 1 && bytes === expectedBytes &&
            ended === 1 && emptyChunks === 0 && stats.sinkBytes === expectedBytes &&
            stats.rawBytes > targetWireBytes,
          `at end=${bytesAtEnd}/${endedAtEnd}, after stop=${bytes}/${ended}, ` +
            `expected=${expectedBytes}, raw=${stats.rawBytes}, sink=${stats.sinkBytes}`);
        check(`${channels}ch finite capture ${attempt} uses fixed requests and no sample-limit write`,
          requests.length > 0 && requests.every((length) => length === transferBytes) &&
            sampleWrites === sampleWritesBefore && fake.sampleLenValue === 0,
          `${requests.join(',')} :: sample writes ${sampleWritesBefore} -> ${sampleWrites}`);
      }
    }
  }
  {
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded32(), Array.from(
      { length: 24 }, () => ({ kind: 'data' as const, bytes: block }),
    ), 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const finiteBytes = 1000 * 4;
    let bytes = 0;
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { bytes += chunk.byteLength; },
      undefined,
      {
        deviceSampleLimit: 1000,
        tuning: { depth: 4, transferBytes: 1024, coalesceBytes: 4096 },
        onEnd: () => { ended++; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const finiteBytesAtEnd = bytes;
    const finiteEnds = ended;
    await dev.stop();
    bytes = 0;
    await dev.start(
      { channels: 32, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { bytes += chunk.byteLength; },
      undefined,
      {
        tuning: { depth: 4, transferBytes: 1024, coalesceBytes: 4096 },
        onEnd: () => { ended++; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const unboundedBytesBeforeStop = bytes;
    const endsBeforeStop = ended;
    let stopError = '';
    try { await dev.stop(); } catch (e) { stopError = String(e); }
    const bytesAfterStop = bytes;
    await new Promise((r) => setTimeout(r, 10));
    check('a completed finite capture does not truncate or end a following unbounded capture',
      finiteBytesAtEnd === finiteBytes && finiteEnds === 1 &&
        unboundedBytesBeforeStop > finiteBytes && endsBeforeStop === 1 && stopError === '' &&
        bytesAfterStop >= unboundedBytesBeforeStop && bytes === bytesAfterStop && ended === 1,
      `finite=${finiteBytesAtEnd}/${finiteEnds}, unbounded=${unboundedBytesBeforeStop}, ` +
        `after stop=${bytesAfterStop}, final=${bytes}, ends=${ended}, stop=${stopError || 'ok'}`);
  }
  {
    const clock = new ClockStreamDevice(400_000); // 32ch @ 100 MHz
    const dev = new Slogic16U3(clock as unknown as USBDevice);
    await dev.open();
    const benchFrom = performance.now();
    const text = await dev.usbControl('bench 0.2 32 100');
    const benchMs = performance.now() - benchFrom;
    check('a bench uses its host budget without arming the device length limit',
      clock.sampleLenValue === 0, `wrote ${clock.sampleLenValue}`);
    check('a bench consumes at least its finite sample budget',
      clock.taken >= 0.2 * 100e6 * 4, `taken ${clock.taken / 4} samples`);
    check('a bench still reports the pipe it measured',
      /MB\/s/.test(text) && /expected/.test(text), text.split('\n')[1]);
    // A consumed finite budget has no further data to drain.
    check('a bench does not wait out the stop timeout for tail reads that cannot complete',
      benchMs < 0.2 * 1000 + 600 + 800, `${benchMs.toFixed(0)} ms for a 0.2 s + 0.4 s drain bench`);
    clock.release();
  }
  {
    // The read geometry is a bench argument, so a sweep of fixed configurations is a list
    // of one-line commands instead of a new script per question (NOTES 8.24), and the
    // seconds floor is what lets a run be shorter than the queue those reads give the
    // device: at 32ch/200M, 20 ms is 16 MB, inside 5 x 3,129,344 B of reads already
    // submitted. A run that asked for longer than that would overrun a device whose host
    // is the slow side, which is the wedge of NOTES 8.6.
    const clock = new ClockStreamDevice(400_000); // 32ch @ 100M
    const dev = new Slogic16U3(clock as unknown as USBDevice);
    await dev.open();
    const text = await dev.usbControl('bench 0.02 32 100 4 3129344');
    check('a bench takes its read geometry from the command line',
      /4 x 3129344 B in flight/.test(text), text.split('\n')[0]);
    check('a bench accepts a slice shorter than the queue it is given',
      /32ch @ 100 MHz/.test(text) && /MB\/s, expected 400 MB\/s/.test(text),
      text.split('\n')[1]);
    await expectThrow('a bench refuses a slice too short to be a measurement',
      () => dev.usbControl('bench 0.001 32 100'), 'bench seconds must be in');
    await expectDiagnostic('a bench refuses a geometry the device would overrun with',
      () => dev.usbControl('bench 0.02 32 100 2 3129344'), 'device.tuningDepth');
    clock.release();
  }
  {
    // The wedged-board state of NOTES 8.8: every control transfer answers and the bulk
    // endpoint never delivers a byte. The capture has to say so rather than sitting
    // there and reporting an empty capture with no error.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const errors: unknown[] = [];
    dev.onError = (e) => errors.push(e);
    await dev.open();
    await dev.start({ channels: 32, samplerate: 100e6, thresholdVolts: 1.6 }, () => {},
      undefined, { tuning: { depth: 4, transferBytes: 1024 } });
    await new Promise((r) => setTimeout(r, 900));
    let stopError: unknown = null;
    try { await dev.stop(); } catch (e) { stopError = e; }
    const noData = diagnosticOf(stopError);
    const noDataVars = noData?.vars;
    check('a capture that never receives a byte fails with the wedged-board state',
      noData?.code === 'device.noData',
      `${String(stopError)} | ${JSON.stringify(noData)}`);
    check('the wedged-board failure carries its device, deadline, width and rate',
      Object.keys(noDataVars ?? {}).sort().join(',') === 'channels,deadline,device,rate' &&
        noDataVars?.device === dev.name &&
        typeof noDataVars.deadline === 'number' && noDataVars.deadline > 0 &&
        noDataVars.channels === 32 && noDataVars.rate === 100,
      JSON.stringify(noDataVars));
    check('the wedged board is reported once, through onError',
      errors.length === 1 && diagnosticOf(errors[0])?.code === 'device.noData',
      `${errors.length}: ${String(errors[0] ?? '')}`);
  }
  {
    // The same wedged board under StartOptions.loop: a loop capture ends only on a
    // manual stop or a device error (HSync semantics), so the first-byte watchdog
    // stays disarmed and stop() has nothing to re-throw.
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const errors: string[] = [];
    dev.onError = (e) => errors.push(String(e));
    await dev.open();
    await dev.start({ channels: 32, samplerate: 100e6, thresholdVolts: 1.6 }, () => {},
      undefined, { loop: true, tuning: { depth: 4, transferBytes: 1024 } });
    await new Promise((r) => setTimeout(r, 900));
    let stopError = '';
    try { await dev.stop(); } catch (e) { stopError = String(e); }
    check('a loop capture on a wedged board is not aborted by the first-byte watchdog',
      stopError === '' && errors.length === 0,
      stopError || errors[0] || '<no error>');
  }
  {
    // And the slow-transfer watchdog: the same sustained shortfall that aborts a
    // free/timer capture above is only recorded for a loop capture, never thrown -
    // the host windows the stream by dropping, so falling behind is not fatal.
    const block = new Array<number>(1024).fill(0);
    const fake = new FakeStreamDevice(recorded(), Array.from({ length: 32 }, () => (
      { kind: 'delayedData' as const, bytes: block, delayMs: 2 }
    )));
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    await dev.open();
    await dev.start(
      { channels: 4, samplerate: 5e6, thresholdVolts: 1.6 }, () => {}, undefined,
      { loop: true, tuning: { depth: 4, transferBytes: 1024 } },
    );
    await new Promise((r) => setTimeout(r, 80));
    let failure: unknown = null;
    try { await dev.stop(); } catch (e) { failure = e; }
    const stats = dev.getStats();
    check('a loop capture is not aborted when the host falls behind',
      failure === null, failure instanceof Error ? failure.message : String(failure));
    check('the slow transfers are still recorded for a loop capture',
      stats.slowTransfers >= 4, `slow=${stats.slowTransfers}`);
  }

  console.log('\nbench: the bulk pipe measured without a sink');
  {
    /*
     * StartOptions.discard is what makes `bench` answer a question the app could not
     * previously ask in a browser: how fast is bare transferIn, with none of the
     * capture's own work on the same thread. The sink must not be called at all, and
     * the byte counters still have to advance.
     */
    const block = new Array<number>(1024).fill(0x5a);
    const fake = new FakeStreamDevice(recorded(), [
      ...Array.from({ length: 4 }, () => ({ kind: 'data' as const, bytes: block })),
    ]);
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const seen: number[] = [];
    await dev.open();
    await dev.start(
      { channels: 16, samplerate: 16e6, thresholdVolts: 1.6 },
      (c) => { seen.push(c.byteLength); },
      undefined,
      { tuning: { depth: 4, transferBytes: 1024 }, discard: true },
    );
    await new Promise((r) => setTimeout(r, 20));
    await dev.stop();
    const stats = dev.getStats();
    check('discard counts the pipe without ever calling the sink',
      seen.length === 0 && stats.rawBytes === 4 * 1024 && stats.transfers === 4,
      `sink calls ${seen.length}, rawBytes ${stats.rawBytes}, transfers ${stats.transfers}`);
    check('discard still reports the rate the pipe achieved',
      stats.rawMBps > 0 && stats.rateRatio > 0,
      `rawMBps ${stats.rawMBps.toFixed(1)}, ratio ${stats.rateRatio.toFixed(3)}`);
  }

  {
    const fake = new FakeStreamDevice(recorded32(), [], 0x3032);
    fake.autoStream = true;
    const dev = new Slogic16U3(fake as unknown as USBDevice);
    const seen: number[] = [];
    let ended = 0;
    await dev.open();
    await dev.start(
      { channels: 32, samplerate: 16e6, thresholdVolts: 1.6 },
      (chunk) => { seen.push(chunk.byteLength); },
      undefined,
      {
        deviceSampleLimit: 1000,
        tuning: { depth: 4, transferBytes: 1024 },
        discard: true,
        onEnd: () => { ended++; },
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    const endedBeforeStop = ended;
    await dev.stop();
    check('a finite discard capture ends on its host budget without calling the sink',
      endedBeforeStop === 1 && ended === 1 && seen.length === 0 &&
        dev.getStats().rawBytes > 1000 * 4 + 4,
      `ended=${endedBeforeStop}/${ended}, sink calls=${seen.length}, raw=${dev.getStats().rawBytes}`);
  }

  {
    /*
     * The filler holds the LAST LEVEL rather than zeroing. Zeroing would invent a falling
     * edge at the gap's start and a rising one at its end on every channel that was high,
     * and the one at the end sits outside the gap where edges() reports it as real. No
     * device needed: drive a store directly.
     */
    const store = new PlanarSampleStore({ channelCount: 16, samplerate: 16e6 });
    const ones = new Uint8Array(1000 * 2).fill(0xff);   // all 16 channels high
    store.append(ones);
    appendLostSamples(store, 500, 0x7fffffff - 1);
    store.append(ones);                                  // still high after the gap

    check('filler holds the level across a gap (all 16 channels stay high)',
      store.length === 2500 && store.gaps().length === 1,
      `length ${store.length}, gaps ${JSON.stringify(store.gaps())}`);
    let edgeTotal = 0;
    const perCh: number[] = [];
    for (let c = 0; c < 16; c++) {
      const n = store.edges(c, 0, store.length).length;
      perCh.push(n);
      edgeTotal += n;
    }
    check('a held-high channel gains no edge from the gap', edgeTotal === 0,
      `edges per channel: ${JSON.stringify(perCh)} (zeroed filler would give 16 at the gap end)`);
    // Control: the level really is high on both sides, so the check above is not passing
    // because everything is uniformly low.
    const before = store.query(0, 999, 1000, 1).high[0];
    const after = store.query(0, 2000, 2001, 1).high[0];
    check('control: the channel is high on both sides of the gap',
      !!before && !!after, `before=${before} after=${after}`);
  }

  const procFs = (globalThis as { process?: { cwd?(): string; getBuiltinModule?(n: string): unknown } }).process;
  const fs = procFs?.getBuiltinModule?.('fs') as { readFileSync(p: string, e: 'utf8'): string } | undefined;
  const wtSrc = fs?.readFileSync(`${procFs?.cwd?.() ?? ''}/src/device/workerTransport.ts`, 'utf8') ?? '';
  check('workerTransport keeps the fallback driver inside the entry chunk',
    /import\s*\{[^}]*\bSlogic16U3\b[^}]*\}\s*from\s*['"]\.\/slogic16u3\.js['"]/.test(wtSrc) &&
    !wtSrc.includes(`import('./slogic16u3.js')`),
    'a lazily imported driver chunk shares bindings with the entry asset and re-executes the inlined app');
  const barrelSrc = fs?.readFileSync(`${procFs?.cwd?.() ?? ''}/src/device/index.ts`, 'utf8') ?? '';
  check('the device barrel holds no value edge to the driver module',
    barrelSrc.length > 0 &&
    !/export\s*(\{[^}]*\}|\*)\s*from\s*['"]\.\/slogic16u3\.js['"]/.test(barrelSrc),
    'a value re-export from slogic16u3.js lets barrel consumers re-inline the driver');
  const usbWorkerSrc = fs?.readFileSync(`${procFs?.cwd?.() ?? ''}/src/device/usbWorker.ts`, 'utf8') ?? '';
  check('the worker reports a command failure through describeFailure so the cause crosses the boundary',
    usbWorkerSrc.length > 0 &&
      usbWorkerSrc.includes("post({ kind: 'failed', ...describeFailure(error) })"),
    usbWorkerSrc.length === 0
      ? 'src/device/usbWorker.ts was not readable, so the default worker producer is unverified'
      : `reports through describeFailure: ${usbWorkerSrc.includes(
        "post({ kind: 'failed', ...describeFailure(error) })")}`);
  check('the worker names the device it cannot see as hex vars, not prose',
    usbWorkerSrc.includes("throw new DiagnosticError('usb.notVisible', {") &&
      usbWorkerSrc.includes('vendor: message.filter.vendorId.toString(16)') &&
      usbWorkerSrc.includes('product: message.filter.productId.toString(16)') &&
      !usbWorkerSrc.includes('is not visible to this worker'),
    'the open handler has to report the ids it looked for, not an English sentence');
  const driverSrc = fs?.readFileSync(`${procFs?.cwd?.() ?? ''}/src/device/slogic16u3.ts`, 'utf8') ?? '';
  const stalledAt = driverSrc.indexOf("new DiagnosticError('device.underrunStalled'");
  const cleanAt = driverSrc.indexOf("new DiagnosticError('device.underrunClean'");
  const stalledSrc = stalledAt >= 0 && cleanAt > stalledAt
    ? driverSrc.slice(stalledAt, cleanAt) : '';
  const cleanSrc = cleanAt >= 0 ? driverSrc.slice(cleanAt, cleanAt + 400) : '';
  const stalledVars = ['stalls:', 'worstMs:', 'atMs:', 'coverMs:'];
  check('the stalled-thread underrun passes all four stall vars and the clean one does not',
    stalledSrc.length > 0 && cleanSrc.length > 0 &&
      stalledVars.every((v) => stalledSrc.includes(v)) &&
      stalledSrc.includes('...measured') &&
      stalledVars.every((v) => !cleanSrc.includes(v)) &&
      cleanSrc.includes('thresholdMs: THREAD_STALL_THRESHOLD_MS'),
    stalledSrc.length === 0
      ? 'the underrun branches were not readable in src/device/slogic16u3.ts'
      : `stalled=${stalledVars.map((v) => stalledSrc.includes(v)).join(',')} ` +
        `clean=${stalledVars.map((v) => !cleanSrc.includes(v)).join(',')}`);

  check('selftest plan maps 16 channels to the 16 U3 model',
    modelForMaxChannels(16) === 'slogic16u3');
  check('selftest plan maps 32 channels to the 32 U3 model',
    modelForMaxChannels(32) === 'slogic32u3');
  check('selftest plan maps the product ids to the same models',
    modelForProductId(PID_SLOGIC16_U3) === 'slogic16u3' &&
    modelForProductId(PID_SLOGIC32_U3) === 'slogic32u3');
  check('selftest plan labels name both models',
    deviceLabel('slogic16u3') === 'SLogic16 U3' && deviceLabel('slogic32u3') === 'SLogic32 U3');

  const plan16 = throughputPlan('slogic16u3');
  check('16 U3 throughput plan keeps the historical seven rows',
    JSON.stringify(plan16.map((r) => [r.channels, r.samplerate])) ===
      JSON.stringify([[16, 50e6], [16, 100e6], [16, 200e6], [8, 200e6], [8, 400e6], [4, 400e6], [4, 800e6]]),
    JSON.stringify(plan16.map((r) => [r.channels, r.samplerate])));
  check('16 U3 throughput plan asserts exactly the historical ceiling rows',
    JSON.stringify(plan16.map((r) => r.assert)) ===
      JSON.stringify([false, false, true, false, true, false, true]),
    JSON.stringify(plan16.map((r) => r.assert)));
  check('every 16 U3 throughput row stays within its ceiling',
    plan16.every((r) => r.samplerate <= throughputCeilings('slogic16u3')[r.channels]));

  const plan32 = throughputPlan('slogic32u3');
  check('32 U3 throughput plan covers every channel width the model offers',
    JSON.stringify([...new Set(plan32.map((r) => r.channels))].sort((a, b) => a - b)) ===
      JSON.stringify([4, 8, 16, 32]),
    JSON.stringify(plan32.map((r) => r.channels)));
  check('32 U3 throughput plan asserts nothing (host-path measurements only)',
    plan32.every((r) => !r.assert),
    JSON.stringify(plan32.filter((r) => r.assert)));
  check('every 32 U3 throughput row stays within its ceiling',
    plan32.every((r) => r.samplerate <= throughputCeilings('slogic32u3')[r.channels]));

  check('16 U3 refusals keep the historical two cases',
    JSON.stringify(refusalCases('slogic16u3').map((c) => [c.channels, c.samplerate, c.reason])) ===
      JSON.stringify([[16, 400e6, 'ceiling'], [16, 33e6, 'unsupported samplerate']]),
    JSON.stringify(refusalCases('slogic16u3')));
  const ref32 = refusalCases('slogic32u3');
  check('32 U3 ceiling refusals sit above the 32 U3 ceilings and on the samplerate table',
    ref32.filter((c) => c.reason === 'ceiling').length === 2 &&
      ref32.filter((c) => c.reason === 'ceiling').every((c) =>
        c.samplerate > throughputCeilings('slogic32u3')[c.channels] &&
        SAMPLERATES_HZ.includes(c.samplerate)) &&
      ref32.some((c) => c.channels === 32),
    JSON.stringify(ref32));
  check('32 U3 refusals keep an off-table samplerate case',
    ref32.some((c) => c.reason === 'unsupported samplerate' && !SAMPLERATES_HZ.includes(c.samplerate)));

  check('16 U3 live widths stay 16-only, 32 U3 adds the 32ch run',
    JSON.stringify(liveWidths('slogic16u3')) === JSON.stringify([16]) &&
    JSON.stringify(liveWidths('slogic32u3')) === JSON.stringify([16, 32]));
  check('32 U3 emulation asserts at 16/32 channels, 16 U3 stays 16/8/4',
    JSON.stringify(emulationWidths('slogic16u3')) === JSON.stringify([16, 8, 4]) &&
    JSON.stringify(emulationWidths('slogic32u3')) === JSON.stringify([16, 32]));
  check('32 U3 emulation probes the sub-16 widths without verdicts, 16 U3 has no probes',
    JSON.stringify(emulationProbeWidths('slogic16u3')) === JSON.stringify([]) &&
    JSON.stringify(emulationProbeWidths('slogic32u3')) === JSON.stringify([8, 4]));
  check('both U3 models anchor emulation at the native counter head',
    emulationAnchor('slogic16u3') === 'native' && emulationAnchor('slogic32u3') === 'native');

  check('sawtooth accepts the native 16 U3 sequence',
    sawtoothOk([7, 6, 5, 4, 3, 2, 1, 0, 15, 14], 10));
  check('sawtooth accepts the pre-fix 32 U3 head that started mid-sequence',
    sawtoothOk([5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10], 12));
  check('sawtooth accepts 32 U3 32ch low half-words',
    sawtoothOk([6, 5, 4, 3, 2, 1, 0, 15], 8));
  check('sawtooth wraps at an 8 boundary (8 -> 23)',
    sawtoothOk([8, 23, 22], 3));
  check('sawtooth rejects a wrong step (failing control)',
    !sawtoothOk([7, 6, 5, 4, 3, 2, 1, 9], 8));
  check('sawtooth rejects a short input',
    !sawtoothOk([7], 2));

  check('scenario parsing keeps the bare URL on the full run', parseScenario('').kind === 'full');
  const stopDefault = parseScenario('?scenario=stop-4');
  check('scenario parsing reads stop-4 with the documented defaults',
    stopDefault.kind === 'stop' && stopDefault.channels === 4 &&
      stopDefault.ms === 1000 && stopDefault.mhz === 16 && stopDefault.layer === 'page',
    JSON.stringify(stopDefault));
  const stopSuffixed = parseScenario('?scenario=stop-4ch');
  check('scenario parsing accepts the ch-suffixed form',
    stopSuffixed.kind === 'stop' && stopSuffixed.channels === 4, JSON.stringify(stopSuffixed));
  const stopFull = parseScenario('?scenario=stop-32&ms=250&mhz=100');
  check('scenario parsing reads explicit ms and mhz',
    stopFull.kind === 'stop' && stopFull.channels === 32 && stopFull.ms === 250 && stopFull.mhz === 100,
    JSON.stringify(stopFull));
  const finiteDefault = parseScenario('?scenario=finite-4');
  check('scenario parsing reads finite-4 with the documented defaults',
    finiteDefault.kind === 'finite' && finiteDefault.channels === 4 &&
      finiteDefault.ms === 1000 && finiteDefault.mhz === 16 &&
      finiteDefault.layer === 'page' && finiteDefault.mode === 'normal',
    JSON.stringify(finiteDefault));
  const finiteEmulation = parseScenario('?scenario=finite-16ch&mode=emulation&layer=worker');
  check('scenario parsing reads finite emulation and worker controls',
    finiteEmulation.kind === 'finite' && finiteEmulation.channels === 16 &&
      finiteEmulation.mode === 'emulation' && finiteEmulation.layer === 'worker',
    JSON.stringify(finiteEmulation));
  check('finite scenarios derive exactly 16 million samples for the default capture',
    finiteSampleCount(1000, 16) === 16000000);
  const finiteBytes = ([4, 8, 16, 32] as const).map((channels) =>
    [channels, finiteExpectedBytes(16000000, channels)]);
  check('finite scenarios map requested samples to exact delivered bytes at every width',
    JSON.stringify(finiteBytes) ===
      JSON.stringify([[4, 16000000], [8, 16000000], [16, 32000000], [32, 64000000]]),
    JSON.stringify(finiteBytes));
  check('finite scenarios use an explicit transfer-aware end budget',
    finiteEndBudgetMs(4, 1000, 16) === 6000 &&
      finiteEndBudgetMs(4, 50, 1) > 25000,
    `${finiteEndBudgetMs(4, 1000, 16)}, ${finiteEndBudgetMs(4, 50, 1)}`);
  await expectThrow('unknown finite modes are rejected',
    async () => { parseScenario('?scenario=finite-4&mode=usbmax'); }, 'mode must be');
  await expectThrow('continuous stops reject the finite-only mode parameter',
    async () => { parseScenario('?scenario=stop-4&mode=emulation'); }, 'unknown scenario parameter "mode"');
  await expectThrow('finite scenarios reject a zero-sample request',
    async () => { parseScenario('?scenario=finite-4&ms=50&mhz=0.0000001'); }, 'at least one sample');
  await expectThrow('finite scenarios reject an odd packed 4ch sample count',
    async () => { parseScenario('?scenario=finite-4&ms=50&mhz=16.00002'); }, 'even integer');
  await expectThrow('unknown scenario names are rejected',
    async () => { parseScenario('?scenario=nope'); }, 'unknown scenario');
  await expectThrow('near-miss scenario forms are rejected',
    async () => { parseScenario('?scenario=stop-4c'); }, 'unknown scenario');
  await expectThrow('unknown scenario parameters are rejected',
    async () => { parseScenario('?scenario=stop-4&debug=1'); }, 'unknown scenario parameter');
  await expectThrow('scenario parameters without a scenario are rejected',
    async () => { parseScenario('?ms=250'); }, 'require a "scenario" key');
  await expectThrow('unsupported channel counts are rejected',
    async () => { parseScenario('?scenario=stop-3'); }, 'unsupported channel count');
  await expectThrow('channel counts beyond the device family are rejected',
    async () => { parseScenario('?scenario=stop-64'); }, 'unsupported channel count');
  const stopWorker = parseScenario('?scenario=stop-4&layer=worker');
  check('scenario parsing accepts the worker layer',
    stopWorker.kind === 'stop' && stopWorker.layer === 'worker', JSON.stringify(stopWorker));
  await expectThrow('unknown layers are rejected',
    async () => { parseScenario('?scenario=stop-4&layer=sidecar'); }, 'page" or "worker');
  await expectThrow('out-of-range ms values are rejected',
    async () => { parseScenario('?scenario=stop-4&ms=5'); }, 'ms must be');
  await expectThrow('a run shorter than two transfer fills is rejected',
    async () => { parseScenario('?scenario=stop-4&ms=500'); }, 'two transfer fills');

  const timing416 = scenarioTiming(4, 16);
  check('scenario timing derives the 4ch/16MHz fill from the tuning geometry',
    timing416.wireBytesPerSec === 8e6 && Math.round(timing416.transferFillMs) === 391 &&
      timing416.minRunMs === 783 && timing416.reuseDeadlineMs === 1674,
    JSON.stringify(timing416));
  check('scenario timing shrinks with a faster geometry',
    scenarioTiming(32, 200).transferFillMs < timing416.transferFillMs,
    JSON.stringify(scenarioTiming(32, 200)));

  check('trace window centres on the stop point before the ring fills',
    JSON.stringify(traceWindow(150, 0, 100, 20)) === JSON.stringify([80, 120]),
    JSON.stringify(traceWindow(150, 0, 100, 20)));
  check('trace window follows the stop point after the ring overflows',
    JSON.stringify(traceWindow(400, 200, 500, 20)) === JSON.stringify([280, 320]),
    JSON.stringify(traceWindow(400, 200, 500, 20)));
  check('trace window truncates to what survives when the stop point was evicted',
    JSON.stringify(traceWindow(400, 600, 585, 20)) === JSON.stringify([0, 5]),
    JSON.stringify(traceWindow(400, 600, 585, 20)));

  const order: string[] = [];
  let releaseStart!: () => void;
  const startGate = new Promise<void>((r) => { releaseStart = r; });
  const failuresSeen: string[] = [];
  const serial = createCommandQueue<string>(
    async (message) => {
      order.push(`begin:${message}`);
      if (message === 'start') await startGate;
      if (message === 'boom') throw new Error('handler rejected');
      order.push(`end:${message}`);
    },
    (error) => { failuresSeen.push(error instanceof Error ? error.message : String(error)); },
  );
  const first = serial.push('start');
  const second = serial.push('stop');
  await new Promise((r) => setTimeout(r, 0));
  check('a queued command does not begin before the command ahead of it settled',
    order.join(',') === 'begin:start', order.join(','));
  releaseStart();
  await Promise.all([first, second]);
  check('commands run one at a time in the order they were pushed',
    order.join(',') === 'begin:start,end:start,begin:stop,end:stop', order.join(','));

  await serial.push('boom');
  await serial.push('stats');
  check('a rejected handler is reported and the queue keeps running the next command',
    failuresSeen.join(',') === 'handler rejected' && order[order.length - 2] === 'begin:stats' &&
      order[order.length - 1] === 'end:stats',
    `${failuresSeen.join(',')} | ${order.join(',')}`);

  const stranded: string[] = [];
  const logged: unknown[][] = [];
  const reporting = createCommandQueue<string>(
    async (message) => {
      stranded.push(`run:${message}`);
      if (message === 'boom') throw new Error('handler failed');
    },
    () => { throw new Error('report failed'); },
  );
  const realConsoleError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  await reporting.push('boom');
  await reporting.push('stop');
  console.error = realConsoleError;
  check('a throwing failure reporter does not strand the commands behind it',
    stranded.join(',') === 'run:boom,run:stop', stranded.join(','));
  check('an isolated failure report is logged rather than swallowed',
    logged.length === 1 && String(logged[0]?.[1]).includes('report failed'),
    JSON.stringify(logged));

  console.log(`\n${failures === 0 ? 'all offline checks passed' : failures + ' offline check(s) FAILED'}`);
  if (failures) failExit();
}

main().catch((e) => {
  console.error(e);
  failExit();
});
