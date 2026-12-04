// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Sipeed Co., Ltd.
/**
 * The USB transport, on a thread of its own.
 *
 * Everything in this file runs in a Dedicated Worker; the page only ever sees chunks and
 * survives on the other side of the pipe. That is the split libsigrok already has - the
 * libusb event thread reaps and resubmits URBs (protocol.c:325) while the session thread
 * consumes a `GAsyncQueue` - and it is the only shippable way to keep a re-arm from
 * waiting on the page: at 32ch/200M a 4 s capture is 3.2 GB of store, and the garbage
 * collection that comes with it blocks the main thread for 20-38 ms against a USB queue
 * that only covers 19.6 ms (NOTES 8.18).
 *
 * WebUSB exposes `getDevices()` in workers but not `requestDevice`, so the one-time grant
 * stays a page-side, user-gesture operation; the worker then opens the device the origin
 * already has permission for. `navigator.usb` is missing entirely in older browsers, and
 * the page falls back to its own transport when `open` cannot find the device.
 */

import { createCommandQueue, describeFailure } from './commandQueue.js';
import { DiagnosticError, wireDiagnostic } from '../diagnostics.js';
import { Slogic16U3 } from './slogic16u3.js';
import type { SampleSink } from './types.js';
import type {
  ChunkMessage, FromWorker, ToWorker, WorkerStartOptions,
} from './usbWorkerProtocol.js';

const scope = self as unknown as DedicatedWorkerGlobalScope;

type QueuedCommand = Exclude<ToWorker, { kind: 'ack' }>;

let device: Slogic16U3 | null = null;
/**
 * One resolver per chunk in flight. The transport awaits it between chunks, so a slow
 * page paces the consumer. It does not stop the USB refill: for a capture with no known
 * length the transport drops and reports the oldest chunks past
 * `StreamTuning.hostLagBudgetBytes` instead of starving the device.
 */
const acks = new Map<number, () => void>();
let nextChunkId = 1;

function post(message: FromWorker, transfer: Transferable[] = []): void {
  scope.postMessage(message, transfer);
}

/**
 * Hand a delivered chunk to the page. The buffer is *transferred*: the transport never
 * touches a completed transfer's buffer again (each one comes from a fresh `transferIn`),
 * so this costs nothing and leaves the page the only owner.
 */
const sink: SampleSink = (chunk: Uint8Array): Promise<void> => {
  const id = nextChunkId++;
  const buffer = chunk.buffer as ArrayBuffer;
  const message: ChunkMessage = {
    kind: 'chunk', id, buffer,
    // After the head drop the payload starts at an offset into the transfer buffer.
    offset: chunk.byteOffset, length: chunk.byteLength,
  };
  return new Promise<void>((resolve) => {
    acks.set(id, resolve);
    post(message, [buffer]);
  });
};

async function handle(message: QueuedCommand): Promise<void> {
  switch (message.kind) {
    case 'open': {
      const all = await navigator.usb.getDevices();
      const usb = all.find((candidate) =>
        candidate.vendorId === message.filter.vendorId &&
        candidate.productId === message.filter.productId &&
        (message.filter.serial === undefined || candidate.serialNumber === message.filter.serial));
      if (!usb) {
        throw new DiagnosticError('usb.notVisible', {
          vendor: message.filter.vendorId.toString(16),
          product: message.filter.productId.toString(16),
        });
      }
      const instance = new Slogic16U3(usb);
      instance.onTrace = (entry) => post({ kind: 'trace', entry });
      instance.onError = (error) => post({
        kind: 'error',
        message: error instanceof Error ? error.message : String(error),
        ...(wireDiagnostic(error) ?? {}),
      });
      await instance.open();
      device = instance;
      post({
        kind: 'opened',
        name: instance.name,
        serial: instance.serial,
        maxChannels: instance.maxChannels,
        maxSamplerateHz: instance.maxSamplerateHz,
        recommendedSamplerateHz: instance.recommendedSamplerateHz,
      });
      return;
    }

    case 'start': {
      if (!device) throw new Error('start before open');
      const running = device;
      // The device-layer call resolves once the read loop is armed, not when the capture
      // ends, so the page is free to stop at any time after this.
      await running.start(
        message.cfg, sink,
        (position, missing) => post({ kind: 'dropout', position, missing }),
        {
          ...(message.options as WorkerStartOptions),
          // The loop is running here, not on the page: say so, so an abort that names a
          // blocked thread names the right one. The page transport already sets this; the
          // fallback covers a worker driven without it.
          threadLabel: message.options.threadLabel ?? 'worker',
          onTriggerState: (state, index) => {
            if (index === undefined) post({ kind: 'trigger', state });
            else post({ kind: 'trigger', state, index });
          },
          // Posted after the last chunk's postMessage, so the page sees every sample of
          // the capture before it learns the capture is over.
          onEnd: () => post({ kind: 'ended' }),
        },
      );
      post({ kind: 'started' });
      return;
    }

    case 'updateTrigger': {
      if (!device) throw new Error('updateTrigger before open');
      // A retune is accepted while a one-shot matcher waits, and (continuous mode) after
      // its first match until the stream is terminal. A false return cannot be delivered
      // over the asynchronous worker port; the caller keeps the edit pending for the next
      // acquisition, matching the pre-existing worker contract.
      device.updateSoftwareTrigger?.(message.config);
      return;
    }

    case 'stop': {
      if (!device) throw new Error('stop before open');
      await device.stop();
      post({ kind: 'stopped' });
      return;
    }

    case 'stats': {
      if (!device) throw new Error('stats before open');
      post({ kind: 'stats', stats: device.getStats() });
      return;
    }

    case 'temperature': {
      if (!device) throw new Error('temperature before open');
      post({ kind: 'temperature', reading: await device.readTemperature() });
      return;
    }

    case 'recalibrate-ddr': {
      if (!device) throw new Error('recalibrate-ddr before open');
      await device.recalibrateDdr();
      post({ kind: 'ddr-calibrated' });
      return;
    }

    case 'adc-clock-read': {
      if (!device) throw new Error('adc-clock-read before open');
      post({ kind: 'adc-clock', reading: await device.readAdcClock() });
      return;
    }

    case 'adc-clock-set': {
      if (!device) throw new Error('adc-clock-set before open');
      post({ kind: 'adc-clock', reading: await device.setAdcClock(message.enabled) });
      return;
    }

    case 'console': {
      if (!device) throw new Error('console before open');
      post({ kind: 'console', result: await device.usbControl(message.command) });
      return;
    }
  }
}

function acknowledge(id: number): void {
  const resolve = acks.get(id);
  if (resolve) {
    acks.delete(id);
    resolve();
  }
}

const commands = createCommandQueue<QueuedCommand>(
  handle,
  (error: unknown) => {
    post({ kind: 'failed', ...describeFailure(error) });
  },
);

scope.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  if (message.kind === 'ack') {
    acknowledge(message.id);
    return;
  }
  void commands.push(message);
};
