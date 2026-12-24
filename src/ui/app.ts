// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Sipeed Co., Ltd.
/**
 * The application: state, wiring and the frame loop.
 *
 * This is the only file that knows about all four modules at once. It talks to them
 * through their published interfaces and nothing else - no WebUSB call, no GL call, no
 * Pyodide, no direct access to another module's internals - which is what
 * docs/ARCHITECTURE.md asks of `src/ui`.
 */

import {
  appendLostSamples, createSampleStore, MAX_SOFTWARE_TRIGGER_PREFIX_BYTES,
} from '../data/index.js';
import { DROP_FRONT_QUANTUM, type SampleStore } from '../data/types.js';
import {
  bytesPerSampleForChannels, channelWidthForProbes, isChannelCount, type ChannelCount,
} from '../types.js';
import { DiagnosticError, diagnosticOf } from '../diagnostics.js';
import {
  MAX_SAMPLERATE_HZ, SAMPLERATES_HZ, TransportDeadError, getGrantedDevicesOnBestThread,
  requestDeviceOnBestThread, softwareTestDevice, vrefCode, type AdcClockReading,
  type CaptureConfig, type Device, type DieTemperatureReading,
} from '../device/index.js';
import { WorkerSlogicDevice, workerTransport } from '../device/workerTransport.js';
import { wheelSpanFactor } from '../render/index.js';
import {
  AnnotationIndex, DecodeCancelledError, DecodeTimeoutError, EDGE_BUDGET, MAX_SAMPLE,
  annotationTexts, displayRows, getDecoder, hydrateDecoders, rowForClass, sharedDecodeClient,
} from '../decode/index.js';
import type { ChannelEdges, DecodeRequest, DecodeResult } from '../decode/index.js';
import type { AnalogCodeScan } from '../dsp/analogScan.js';
import type { WindowKind } from '../dsp/fft.js';
import {
  aggregateColumns, logAxisX, logFrequencyAxis, type Spectrum,
} from '../dsp/fftSpectrum.js';
import {
  FFT_DEFAULT_CONFIG, analyzeFft, fftAccessibleText, fftDbRange, fftSummaryLines,
  fftWindowKind, fftWithBounds, panFftBounds, reconcileFftConfig, resetFftBounds,
  selectFftMinHz, selectFftSource, selectFftWindow, zoomFftBounds,
  type AnalysisViewMode, type FftAnalysis, type FftBounds, type FftConfig, type FftSectionView,
} from './fftView.js';
import {
  FftCanvas, fftNearestBin, fftTickLayout, fftViewportBox, type FftViewportBox,
} from './fftCanvas.js';
import {
  XY_DEFAULT_CONFIG, reconcileXyConfig, selectXySource, setXyFit, xyAccessibleText,
  xySourceLabel, xySummaryLines,
  type XyAnalysis, type XyAxis, type XyConfig, type XySectionView,
} from './xyPanel.js';
import { XyCanvas, xyTickLayout } from './xyCanvas.js';
import {
  planXy, xyAxes, xyDensity, xyDensitySize, xySummary, XY_MAX_ANALYZED,
  type XyAxes, type XyDensity, type XyPlan,
} from './xyView.js';

import type { AssistantHost, CaptureOutcome } from '../assistant/tools.js';

import { reconcileAnalyzers } from './analyzerForm.js';
import { analyzerLabelFrom, nextAnalyzerOrdinal } from './analyzerNaming.js';
import { AnalyzerPanel } from './analyzerPanel.js';
import { BusBuilder, validateBusSpec } from '../data/busValue.js';
import { BusPanel, cloneBusConfig, defaultBusConfig, type BusPanelView } from './busPanel.js';
import { DecodeResultsPanel } from './decodeResultsPanel.js';
import {
  analogDisplayHeight, analogFrame, analogFrameRange, applyBusBitOrder, beginAnalogFrameBudget, busColor, busLabel, busSummary,
  busValueAtFiltered, busYRange, endAnalogFrameBudget, type AnalogFrame,
  snapAnalogHeight, type BusViewConfig, type BusViewState,
} from './busView.js';
import { layoutBubbles, type AnnotationSpan, type Bubble } from './annotationLayout.js';
import { CapturePanel, cursorDistanceSideId, cursorEdgeSideId,
  type CapturePanelAdcClockView, type CapturePanelView, type CursorDistanceRowView,
  type CursorDistanceSideView, type CursorEdgeChannelView, type CursorEdgeRowView,
  type CursorRowView, type LoopDisplayMetrics, type PersistencePanelView,
  type TriggerStatusView } from './capturePanel.js';
import {
  ADC_ZERO_CODE, ANALOG_GAIN_DEFAULT, ANALOG_GROUP_COUNT, CHANNEL_BANK_SIZE, analogBankActive,
  analogBusConfig, analogCodeFromVolts, analogDefaultVoltsPerDiv, analogGainOf, analogGroupCount,
  analogHalfRangeV, analogSamplerates, analogSpan, analogTriggerCode, analogTriggerQualification,
  analogTriggerVolts,
  analogVoltsPerCode,
  analogVoltsPerDivValues, clampAnalogVolts, isAnalogGain,
  busChannelBank,
  captureWidthTiers, channelBankIndices, channelBankStart, busOutOfWidth, lockedChannelBanks,
} from './channelBanks.js';
import {
  ChannelList, type BusCell, type BusScopePatch, type ChannelCell, type ChannelConfiguration,
  type ChannelLaneLabel,
} from './channelList.js';
import type { AnalogRowConfiguration } from './analogRowDialog.js';
import { decoderRowName } from './decoderI18n.js';
import {
  columnHasEdge, computeChannelRowHeight, filterIdleRows, type IdleFilterResult,
} from './channelLayout.js';
import {
  MAX_SAMPLES, levelAt, loadFiles, loadLwcap, planLwcap, saveLwcap, writeLwcap,
  type LwcapPlan,
} from './captureIO.js';

/** A .lwcap save this large shows its progress in the capture panel. */
const SAVE_PROGRESS_MIN_BYTES = 8 << 20;
import {
  captureFileName, formatForFileName, localDateParts, saveFilePickerTypes, type CaptureFileFormat,
} from './captureFileName.js';
import { srExportParts, type SrProbe } from './srSave.js';
import { csvExportParts, vcdExportParts } from './textExport.js';
import { FileDragDepth, SavedCaptures, captureUnsaved } from './fileGuards.js';
import { ConfirmDialog } from './confirmDialog.js';
import { clearUserData } from './userData.js';
import { connectSamplerate } from './connectDefaults.js';
import {
  analogRateAfterClamp, analogRateBeforeClamp, analogRateUserEdit,
  type AnalogRateMemory, type RateChangeNote,
} from './analogRateMemory.js';
import { formatCursorTimes } from './cursorTime.js';
import { sameUsbDevice } from './deviceIdentity.js';
import {
  defaultMeasurementConfig, isMeasurementBank, measurementAddStart, measurementCacheKey,
  measurementRowViews, measurementRowSettled, measurementSectionCounts, measurementSources,
  measurementWaveValue, reconcileMeasurementConfig, resolveMeasurementWindow, runMeasurement,
  selectMeasurementFilter, selectMeasurementRange,
  type MeasurementConfig, type MeasurementCaptureView, type MeasurementRange,
  type MeasurementRangeKind, type MeasurementReadSummary, type MeasurementRowView,
  type MeasurementSectionView, type MeasurementSource, type MeasurementSourceResult,
  type MeasurementStatus,
} from './measurementState.js';
import {
  CaptureRangeJob, MEASURE_CAPTURE_BUDGET_MS, captureJobKey, captureRangeUnavailable,
  type CaptureJobSource,
} from './measureCaptureJob.js';
import type { MeasurementParameter } from './measurementCatalog.js';
import {
  addMeasurementRow, clearMeasurementRows, removeMeasurementRow,
  toggleMeasurementRow, undoClearMeasurementRows, visibleMeasurementRows,
  type MeasurementRow, type MeasurementRowState,
} from './measurementRows.js';
import { readMeasureSamples, type MeasureRead } from './measureSamples.js';
import {
  emptyMeasurementStats, measurementStatsKey, measurementStatsView, noMeasurementStatsView,
  resetAllMeasurementStats, resetMeasurementStatsFor, retainMeasurementStats,
  submitMeasurementWave,
  type MeasurementStatsState, type MeasurementStatsView, type MeasurementWaveRow,
} from './measurementStats.js';
import {
  captureAbortCause, isAllocationFailure, lowerSamplerate, saveFailureNotice,
  type CaptureAbort,
} from './captureAbort.js';
import { classifyFailureNotice, failureNoticeKey } from './failureNotice.js';
import { exampleCaptureFile } from './exampleCapture.js';
// `?url&inline`: a data: URL in every build, so the portable file:// build needs no fetch.
import exampleCaptureUrl from '../../fixtures/uart.sr?url&inline';
import {
  classifyConnectFailure, connectFailureRetryable, connectGuidanceKey, refineWithPeerTabs,
} from './connectFailure.js';
import {
  FIRMWARE_UPDATE_URL, deviceMenuItems, deviceSupport, deviceToolbarView, emptyHintKey,
  platformNoticeKey, type DeviceSupport,
} from './deviceChrome.js';
import { DeviceTabPresence } from './deviceTabPresence.js';
import { detectCapabilities, type PlatformNavigatorLike } from '../platform/capabilities.js';
import { formatCount, formatDuration, formatFreq, formatRate,
  formatAnalyzerNote, formatCaptureLabel, formatStatusError,
  formatStatusErrorDebug, statusDetailOf } from './format.js';
import { applyStaticI18n, getLocale, LOCALE_LABELS, LOCALES, onLocaleChange, setLocale, t,
  type Locale, type MessageKey, type MessageVars } from './i18n.js';
import {
  interactionAreaLabelKey, interactionAreaOf, interactionHints, MOUSE_PART_LABEL_KEYS,
  type HintSpec, type InteractionArea, type MousePart,
} from './interactionHints.js';
import { getMode, getTheme, onThemeChange, setMode, THEME_MODES, THEME_MODE_LABEL_KEYS,
  type ThemeId } from './theme.js';
import { applyToolbarHints } from './toolbarHints.js';
import { agentSession } from './agentSession.js';
import { AgentMenu } from './agentPanel.js';
import {
  analyzerStatesFrom, nextAnalyzerSequence, readWorkspaceSnapshot, restoreOrder, serializeWorkspaceSnapshot,
  WORKSPACE_SCHEMA_VERSION, writeWorkspaceSnapshot,
  type PersistedAnalyzer, type WorkspaceSnapshotV1,
} from './workspacePreferences.js';
import { baseTheme, canvasPalette, type CanvasPalette } from './canvasPalette.js';
import { SettingsMenu, type SettingsMenuItem } from './settingsMenu.js';
import { SETTINGS_DIALOG_ID, SettingsDialog } from './settingsDialog.js';
import { MenuStack } from './menuStack.js';
import {
  DEFAULT_SIDEBAR_STATE, hideSidebar, selectSidebarPage, toggleSidebarVisible,
  type SidebarPage, type SidebarState,
} from './sidebar.js';
import { SidebarHost } from './sidebarHost.js';
import { actionOf, WORK_ANYWHERE, type ShortcutId } from './shortcuts.js';
import { chordOf } from './chords.js';
import {
  fitWheelAction, wheelAction, type WheelAction, type WheelModifiers,
} from './wheelGesture.js';
import {
  flingStep, QUICK_SCROLL_RECENT_MS, releaseVelocity, startsFling, type QuickScrollSample,
} from './quickScroll.js';
import { cornerView, cornerViewEqual, type CornerView } from './cornerCell.js';
import { AXIS, COLORS, ROWS } from './metrics.js';
import { TOUCH_TARGET_PX } from './presenters.js';
import {
  Overlay, paintMarkerChip, type AnalogBandView, type AnalogMeasurementChipView,
  type AnalogReferenceView, type AnalogScopeView, type AnalogTraceView, type HoverMeasurement,
  type RegionTint,
} from './overlay.js';
import { measurementChipsByStart } from './measurementChips.js';
import {
  AnalogSourceStrip, type AnalogSourceStripItem, type AnalogSourceStripView,
} from './analogSourceStrip.js';
import {
  CursorVoltageProjection, cursorVoltageDetail, cursorVoltageValue,
  type CursorVoltagePoint, type CursorVoltageSource,
} from './cursorVoltages.js';
import { OverviewStrip, type OverviewState } from './overviewStrip.js';
import { PanelResizer } from './panelResizer.js';
import { refreshPanelMinWidth } from './panelMinWidth.js';
import { StoreRef } from './storeRef.js';
import {
  analyzerColor, analyzerLaneChannel, defaultCaptureSettings, defaultChannels, defaultChannelName, channelColor,
  carryChannelState,
  DEFAULT_TRIGGER_MODE,
  analogTriggerAutoArms,
  edgeTriggerAutoArms, clampLoopSamples, DEFAULT_LOOP_SAMPLES, loopDropSamples,
  modesToConditions, triggerModeFromCondition, mappedCaptureChannels, SOFTWARE_TEST_MODE, deviceTestMode,
  type AnalogTriggerSetting, type AnalyzerState, type CaptureSettings, type CaptureTestMode,
  type ChannelState, type TriggerMode,
  type CaptureLabel, type StatusError,
} from './state.js';
import { stopFailureIsSilent } from './stopFailure.js';
import {
  canvasLabelMeasure, computeTicks, drawAxis, type TickLabelMetrics, type TickSet,
} from './timeAxis.js';
import { clampCaptureSeconds, clampRepeatIntervalSeconds } from './captureTime.js';
import {
  captureMemoryReadout, capturePostTriggerSamples, captureStoreBudget, carryCaptureDuration,
  loopDurationSeconds,
} from './capturePolicy.js';
import {
  captureStartHoldDue, emptyHintVisible, planCaptureStartDisplay,
} from './captureStart.js';
import { liveDrawDue, liveWindowHasNewData, type LiveWindow } from './liveRefresh.js';
import {
  clearedCanvases, fingerprintOf, planLayers, storeSignature,
  type FrameFingerprint, type LayerInvalidation,
} from './frameLayers.js';
import {
  FRAME_LAYERS, FrameCostRing,
  type FrameLayer, type FrameStatsSnapshot,
} from './frameStats.js';
import type { CaptureStartOrigin, CaptureStopReason } from './captureViewport.js';
import {
  beginSweep, createSession, resolveSessionView, secondsRangeToSamples,
  sessionAfterTrigger, sessionWithManualView, sweepEndFitsCapture, triggerSearchSamples,
  type CaptureSession,
} from './captureSession.js';
import { RepeatCaptureTimer } from './repeatCapture.js';
import {
  markerEdgeWindow, markerPointerCursor, markerSnapRadii, nearestMarkerEdge, type MarkerCursor,
} from './markerGeometry.js';
import {
  cursorColor, cursorLabels, cursorsLocked, defaultCursorPair, hitCursorChip, layoutCursorChips,
  nearestCursorGrab, type CursorChip, type MeasuredCursorChip, type CursorGrabCandidate, type PlacedCursorChip,
} from './cursorSet.js';
import {
  addDistanceRow as appendDistanceRow, assignDistanceCursor, clearDistancePairs, distanceCell,
  pruneDistancePairs, removeDistanceRow as dropDistanceRow, seedDistanceRow,
  type CursorDistanceRow, type DistanceSide,
} from './cursorDistance.js';
import { planCursorZoom, type CursorZoomRefusal } from './cursorZoom.js';
import {
  addEdgeRow as appendEdgeRow, assignEdgeChannel, assignEdgeCursor, clearEdgeCursors, countCursorEdges,
  CURSOR_EDGE_DEFERRED_RESULT, CURSOR_EDGE_EMPTY_RESULT, pruneEdgeChannels, pruneEdgeCursors,
  removeEdgeRow as dropEdgeRow,
  type CursorEdgeRow,
} from './cursorEdges.js';
import { WaveformMarker, type MarkerSnapContext } from './waveformMarker.js';
import { WaveformStack, type RowBox, type RowSpec } from './waveformStack.js';
import {
  MERGED_ANALOG_BAND_ID, analogBands, analogRowProjection, focusedAnalogSource, pruneAnalogState,
  resolveAnalogFocus, toggleSourceVisibility, visibleAnalogSources, type AnalogBand,
  type AnalogBandSource, type AnalogLayout,
} from './analogBands.js';
import { acquisitionWaveKey } from './acquisitionWave.js';
import { PersistenceTrail, type PersistenceBandSpec } from './persistenceSurfaces.js';
import {
  effectivePersistence, persistenceOf, persistenceSignature, shouldCommitPersistence,
  type PersistenceClearEvent, type PersistenceClearReason, type PersistenceFrames,
  type PersistenceSourceKey,
} from './persistenceTrail.js';
import {
  nextScopeVoltsPerDiv, scopeAutoset, scopeGeometry, scopeRowDivisions, scopeScaleAt, scopeVoltsAtY,
} from './scopeScale.js';
import { openScopeMenu, type ScopeMenuItem } from './scopeMenu.js';
import {
  MAX_REFERENCE_SAMPLES, addReference, planReferenceSave, projectReference, pruneReferences,
  referenceSignature, referenceTrace, removeReference, visibleReferences,
  type ReferenceEntry, type ReferenceProjection, type ReferenceSavePlan, type ReferenceSaveRefusal,
  type ReferenceTrace,
} from './referenceTraces.js';
import {
  captureLocksTriggerView, clampLoopViewOffsets, loopOverviewWindow, loopPendingLimit,
  loopStoreLimit, mayReanchor, medianOfRecent, planLocalTriggerStep, reconcileTrigger,
  relativeTriggerSample, resumeTriggerFollow, triggerSlackSamples, triggerViewFraction,
  type TriggerReconcilePhase, type TriggerViewLock,
} from './triggerViewport.js';
import { AnalogCrossingScanner } from './analogCrossingScan.js';
import {
  finishedCaptureLabel, preTriggerFill, preTriggerShortfall,
  triggerAutoAfterSamples, triggerReconcilePhase, type PreTriggerFill, type TriggerNoteState,
} from './triggerStatus.js';
import {
  RepeatCompositeStore, remapRepeatSample, repeatHoldReleased, repeatSurfacePixels,
  type RepeatLayerStore,
} from './repeatDisplay.js';
import { planLoopSwap } from './displaySwap.js';

/** Where Pyodide and the decoder zip live; content-hashed in hosted builds (vite.config.ts). */
declare const __SLOGICWEB_RUNTIME_PATHS__: { pyodide: string; decoders: string };

/** A store that can also count edges without materialising them (native live stores do). */
type CountingStore = SampleStore & { edgeCount?(c: number, s: number, e: number): number };
type AcquireOutcome = 'connected' | 'cancelled' | 'failed';

/**
 * Hard ceiling for a rolling Loop store. The sample stores reject an append past
 * 0x7fffffff samples; a trigger lock that would need more than this must release the
 * view rather than risk that throw. The margin holds one 8 MiB delivery block at any
 * channel width (8,388,608 samples at 4 channels).
 */
const LOOP_STORE_HARD_SAMPLES = 0x7fffffff - 0x1000000;
/**
 * Above this byte rate a loop capture skips its background bus-overview builds while it
 * runs; the throttled waveform still draws every 50 ms. The builds finish after the stop.
 */
const LOOP_BUILD_SUSPEND_BYTES_PER_SEC = 160e6;

const SVG_NS = 'http://www.w3.org/2000/svg';
const EMPTY_ANALOG_HIDDEN: ReadonlySet<string> = new Set<string>();
/** Download MIME type per save format (the picker path takes it from the handle). */
const EXPORT_MIME: Record<CaptureFileFormat, string> = {
  lwcap: 'application/octet-stream', sr: 'application/zip', vcd: 'text/plain', csv: 'text/csv',
};

/** A Blob over export parts, kept as separate parts (no concatenated copy). */
async function partsBlob(
  parts: AsyncIterable<Uint8Array<ArrayBuffer>> | Iterable<Uint8Array<ArrayBuffer>>, type: string,
): Promise<Blob> {
  const list: Uint8Array<ArrayBuffer>[] = [];
  for await (const p of parts) list.push(p);
  return new Blob(list, { type });
}

/** sessionStorage flag: this tab's user dismissed the browser-support notice. */
const PLATFORM_NOTICE_DISMISSED_KEY = 'slogicweb.platformNoticeDismissed';

const CURSOR_ZOOM_REFUSALS = {
  'needs-pair': 'notice.cursorZoomNeedsPair',
  degenerate: 'notice.cursorZoomDegenerate',
  missing: 'notice.cursorZoomMissing',
} as const satisfies Record<CursorZoomRefusal, MessageKey>;

const CURSOR_ZOOM_NOTICES: ReadonlySet<MessageKey> = new Set<MessageKey>([
  ...Object.values(CURSOR_ZOOM_REFUSALS), 'notice.cursorZoomLoopLimited',
]);

const REFERENCE_SAVE_REFUSALS = {
  empty: 'references.refusedEmpty',
  outside: 'references.refusedOutside',
  'too-wide': 'references.refusedTooWide',
} as const satisfies Record<ReferenceSaveRefusal, MessageKey>;

/** Create one SVG node with constant attributes; the hint glyph has no other DOM needs. */
function svgNode(tag: string, attrs: Readonly<Record<string, string>>): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  return node;
}

/** The `+` between a keycap and the mouse glyph in one hint. */
function hintPlus(): HTMLSpanElement {
  const plus = document.createElement('span');
  plus.className = 'hint-plus';
  plus.setAttribute('aria-hidden', 'true');
  plus.textContent = '+';
  return plus;
}

interface Lane {
  analyzer: AnalyzerState;
  /** Index into displayRows(decoder). */
  displayRow: number;
  laneChannel: number;
}

interface AnalogRowEntry {
  channel: number;
  bus: number;
  source: AnalogBandSource;
}

function busFrameSignatureParts(bus: BusViewState): (string | number | boolean)[] {
  return [
    bus.id, bus.color, bus.heightCss, bus.style, bus.hideSources,
    bus.fullScaleV ?? -1, bus.offsetV, bus.voltsPerDiv ?? -1, bus.zeroPosition ?? -1,
    bus.analogGroup ?? -1, bus.spec.bits.join(','), String(bus.spec.clock ?? -1),
    bus.spec.encoding, bus.builder?.pyramid.doneUpTo ?? -1, bus.builder?.done ?? false,
  ];
}

interface CursorLine {
  id: number;
  marker: WaveformMarker;
}

export class App {
  private readonly storeRef: StoreRef;
  private readonly stack: WaveformStack;
  private readonly overlay: Overlay;
  private readonly overview: OverviewStrip;
  private readonly scopeHost: HTMLDivElement;
  private readonly sourceStrip: AnalogSourceStrip;
  private analogLayout: AnalogLayout = 'stacked';
  private analogFocusId: string | null = null;
  private analogHidden: ReadonlySet<string> = new Set<string>();
  private references: readonly ReferenceTrace[] = [];
  private referenceEntries: readonly ReferenceEntry[] = [];
  private referenceSig = '';
  private referenceSigKey = '';
  private referenceNextId = 1;
  private readonly referenceCache = new Map<number, ReferenceProjection & { key: string }>();
  private readonly analogVoltages = new CursorVoltageProjection();
  private analogRowBands: readonly AnalogBand[] = [];
  private persistenceFrames: PersistenceFrames = 0;
  private readonly persistenceTrail = new PersistenceTrail();
  private persistenceLastWaveKey: string | null = null;
  private persistencePendingKey: string | null = null;
  private persistenceClearReason: PersistenceClearReason = null;
  private persistenceClearEvent: PersistenceClearEvent = 'none';
  private persistenceLatched = false;
  private readonly scopeBars = new Map<string, HTMLDivElement>();
  private readonly scopeTriggers = new Map<string, HTMLDivElement>();
  private readonly scopeScaleAnimations = new Map<string, { from: number; to: number; startedAt: number }>();
  /** The gain last declared per analog bank start this session (see `configureAnalogGain`). */
  private readonly analogGainMemory = new Map<number, number>();
  /** Banks whose physical switch the user confirmed this session (provenance prompt). */
  private readonly analogGainConfirmed = new Set<number>();
  /** Set when a gain change clamped a stored analog level to the new range's edge. */
  private analogLevelClamped: { start: number; from: number; to: number } | null = null;
  /** The rate the first analog group took away, restored with the last (analogRateMemory.ts). */
  private analogRateMemory: AnalogRateMemory | null = null;
  /** Whether the last channel-change clamp saw an analog group: the toggle's "before". */
  private analogRateActive = false;
  /** The last rate the app changed on the user's behalf, announced in the panel. */
  private rateChange: RateChangeNote | null = null;
  /** A big streamed save's progress (percent), or null. */
  private savePercent: number | null = null;
  private scopeWheelPersist: number | null = null;
  private readonly channelList: ChannelList;
  private capturePanel!: CapturePanel;
  /** App-owned die-temperature poll (Advanced panel); the panel only renders its text. */
  private tempText = '';
  private tempRateMs = 1000;
  private tempLastCounter: number | null = null;
  private tempTimer: number | null = null;
  private tempPanelOpen = false;
  /**
   * The last ADC module clock (AUX 7) state seen. Null before the first exchange or
   * when no device is connected. `supported: false` is a pre-gate firmware whose clock
   * is not switchable and always runs.
   */
  private adcClock: AdcClockReading | null = null;
  /** Serializes clock writes so a fast analog toggle cannot reorder them. */
  private adcClockSync: Promise<void> = Promise.resolve();
  /** The last clock-control failure, for a refused analog capture's message. */
  private adcClockError: string | null = null;
  /**
   * The clock state a capture that is being armed needs, overriding the idle rule while
   * `startCapture` is between "a file may still be displayed" and "the capture label".
   */
  private adcClockCaptureWant: boolean | null = null;
  /**
   * `startCapture` is awaiting the ADC clock before it mutates any capture state. A
   * second Capture click in that window must not start a second acquisition.
   */
  private startPreparing = false;
  private analyzerPanel!: AnalyzerPanel;
  private decodeResultsPanel!: DecodeResultsPanel;
  /** The analyzer the results list shows; null follows the first one with a result. */
  private selectedAnalyzer: string | null = null;
  /**
   * Re-run the attached decoders when new data arrives (a capture completed, a file
   * opened). A per-session toggle in the analyzer panel; on by default.
   */
  private autoDecode = true;
  /** Bumped by every new capture store, so a stale auto-decode pass stops. */
  private autoDecodeGen = 0;
  /** Analyzers the last file open dropped, as listed in the panel note. */
  private droppedAnalyzersNote: string | null = null;
  private readonly sidebarHost: SidebarHost;
  /** Resolved when the running capture stops (the assistant API waits on a capture). */
  private captureWaiters: (() => void)[] = [];
  private busPanel!: BusPanel;
  /** Parallel-bus (ADC) views, drawn as analog rows above the channels. */
  private busViews: BusViewState[] = [];
  private nextBus = 0;
  /** When the analyzers panel last re-rendered for a bus build's progress. */
  private busPanelAt = 0;
  private measurementConfig: MeasurementConfig | null = null;
  private measurementCache = new Map<number, {
    store: SampleStore; key: string; read: MeasureRead; scan: AnalogCodeScan | null;
  }>();
  private measurementCapture: {
    key: string; store: SampleStore; job: CaptureRangeJob; sources: CaptureJobSource[];
  } | null = null;
  private captureSessionId = 0;
  private captureWaveGeneration = 0;
  private measurementStats: MeasurementStatsState = emptyMeasurementStats();
  /**
   * The measurement readouts painted on the analog rows, keyed by group start. Refilled
   * whenever `measurementView()` runs (the panel's own cadence), so drawing a frame never
   * re-scans or re-composes the measurement section.
   */
  private measurementChips: ReadonlyMap<number, readonly AnalogMeasurementChipView[]> =
    new Map();
  private viewMode: AnalysisViewMode = 'time';
  private fftConfig: FftConfig = FFT_DEFAULT_CONFIG;
  private fftCache: { store: SampleStore; key: string; analysis: FftAnalysis } | null = null;
  private fftPending = false;
  private fftCanvas!: FftCanvas;
  private fftHoverX: number | null = null;
  private fftDrag: { x: number; bounds: FftBounds } | null = null;
  private xyConfig: XyConfig = XY_DEFAULT_CONFIG;
  private xyCache: { store: SampleStore; key: string; plan: XyPlan } | null = null;
  private xyDensityCache: { plan: XyPlan; key: string; density: XyDensity } | null = null;
  private xyPending = false;
  private xyCanvas!: XyCanvas;
  private runningPanelAt = 0;
  private analysisPanelAt = 0;
  /** New samples are waiting for the next data-driven redraw (HSync's status cadence). */
  private livePending = false;
  /** When the screen was last drawn for any reason, in `performance.now()` terms. */
  private liveDrawAt = 0;
  private readonly frameCost = new FrameCostRing();
  private readonly ingestMsRing = new FrameCostRing();
  private lastFrameCostMs = 0;
  private liveFramesPermitted = 0;
  private liveFramesDrawn = 0;
  private liveFramesSkipped = 0;
  private statusRenders = 0;
  private drawnWindow: LiveWindow = { viewStart: 0, viewEnd: 0, dataLen: 0, dropped: 0 };
  private layerFingerprint: FrameFingerprint | null = null;
  private ingestBlocks = 0;
  private readonly layerDraws: Record<FrameLayer, number> =
    { wave: 0, axis: 0, overlay: 0, bus: 0, overview: 0 };
  private readonly layerSkips: Record<FrameLayer, number> =
    { wave: 0, axis: 0, overlay: 0, bus: 0, overview: 0 };
  private readonly menuStack = new MenuStack();
  private readonly settingsDialog: SettingsDialog;
  private readonly languageMenu: SettingsMenu;
  private readonly themeMenu: SettingsMenu;
  private readonly agentMenu: AgentMenu;
  private readonly saveMenu: SettingsMenu;
  /** Open: a file from disk, or the bundled example capture (exampleCapture.ts). */
  private readonly openMenu: SettingsMenu;
  /** The connected-device menu; the Device command opens the chooser instead when idle. */
  private readonly deviceMenu: SettingsMenu;
  /** Answers/asks "which slogicweb tab holds a device" for the busy-failure guidance. */
  private readonly tabPresence = new DeviceTabPresence(() => this.device?.name ?? null);
  /**
   * Whether this browser can connect devices at all (probed once; it cannot change). Only
   * the navigator and secure-context bits are handed to the probe, so it never spends a
   * WebGL context on a question about USB.
   */
  private readonly deviceSupport: DeviceSupport = deviceSupport(detectCapabilities({
    window: { navigator: navigator as PlatformNavigatorLike, isSecureContext: window.isSecureContext },
  }));
  private platformNoticeDismissed = false;
  /** Nested dragenter/dragleave depth of a file drag; drives the plot's drop overlay. */
  private readonly fileDrag = new FileDragDepth();
  /** What the last successful save of each capture store wrote (fileGuards.ts). */
  private readonly savedCaptures = new SavedCaptures();
  private readonly confirmDialog = new ConfirmDialog();
  /**
   * The device's channel layout (names, colours, enabled flags, order) while an opened
   * file is displayed. A file shows its own rows, but those are the viewed capture, not
   * the next capture's setup: the workspace keeps persisting this layout, and the next
   * Start restores it (ARCHITECTURE §5.3, applied vs next). Null when no file is shown.
   */
  private deviceLayout: { channels: ChannelState[]; order: number[] } | null = null;
  /** The installed `beforeunload` guard, present only while a capture is unsaved. */
  private unloadGuard: ((event: BeforeUnloadEvent) => void) | null = null;
  /** Info about the file just opened (e.g. probes an old .sr could not carry); null when none. */
  private fileNotice: { key: MessageKey; vars?: MessageVars } | null = null;
  private detailedLabels = true;
  /** "Wheel zooms without Ctrl" (PulseView habit); persisted with the workspace. */
  private wheelZooms = false;
  /** "Compact rows" (DESIGN §5.4): the digital row floor drops to 24 px; default off. */
  private compactRows = false;
  /** "Hide idle channels" (DESIGN §5.4): rows with no edge in the capture hide; default off. */
  private hideIdleChannels = false;
  private fitRows = true;
  private quickScroll = true;
  private quickScrollVelocity: number | null = null;
  private quickScrollAt = 0;
  /** The idle-channel scan of one store at one length (`idleChannelSet`). */
  private idleCache: { store: SampleStore; length: number; idle: ReadonlySet<number> } | null = null;
  /** Pointer x minus the grabbed cursor's line during an axis-chip drag. */
  private axisChipOffset = 0;
  /** Shows the raw USB register console in Capture > Advanced; persisted, off by default. */
  private developerTools = false;
  /** Host-side ADC clock-noise comb on analog groups; persisted, off by default. */
  private analogNoiseFilter = false;
  private lastWorkspaceSnapshot: string | null = null;
  private resetting = false;
  private pendingToolbarViewport: { start: number; end: number; follow: boolean } | null = null;
  private readonly resizer: PanelResizer;
  private readonly decodeClient = sharedDecodeClient({
    // Resolve from the document, not from the worker script. This supports static sites
    // hosted below a subdirectory and keeps all runtime files together in dist/. Hosted
    // builds put a content hash in both paths (versionRuntimeAssets in vite.config.ts).
    pyodideIndexURL: new URL(`./${__SLOGICWEB_RUNTIME_PATHS__.pyodide}`, document.baseURI).href,
    decodersURL: new URL(`./${__SLOGICWEB_RUNTIME_PATHS__.decoders}`, document.baseURI).href,
  });

  private channels: ChannelState[] = defaultChannels(16);
  /** Display order, holding capture channel indices. */
  private order: number[] = Array.from({ length: 16 }, (_, i) => i);
  private analyzers: AnalyzerState[] = [];
  private lanes: Lane[] = [];
  private nextAnalyzer = 0;

  private settings: CaptureSettings = defaultCaptureSettings();
  private samplerateExplicit = false;
  private widthExplicit = false;

  private device: Device | null = null;
  private captureSource: Device | null = null;
  private deviceEpoch = 0;
  private stopPending: Promise<void> | null = null;
  private readonly repeatTimer = new RepeatCaptureTimer();
  /** The current Capture -> Stop session, or null when idle. */
  private session: CaptureSession | null = null;
  /** A user pan/zoom since the last draw; the next draw records it as the fixed view. */
  private viewIntent = false;
  private get repeatSession(): boolean { return this.session?.mode === 'repeat'; }
  /** A repeat wave has started but not delivered data yet: keep the previous frame up. */
  private repeatWaveHolding = false;
  /** The previous completed Repeat wave: it fills the view until the current one reaches it. */
  private repeatFront: RepeatLayerStore | null = null;
  /** The current wave's own store (capture truth; `store` may be a Repeat composite). */
  private waveStore: SampleStore | null = null;
  /** Two-layer display for a Fixed Repeat viewport; null while following or between waves. */
  private repeatComposite: RepeatCompositeStore | null = null;
  /** The previous wave is on screen while the current one waits for its trigger. */
  private repeatShowingFront = false;
  private pendingCaptureStore: SampleStore | null = null;
  /** The old wave's T while its frame is held, in that store's coordinates. */
  private repeatHeldTrigger: number | null = null;
  /** A Repeat wave missed its trigger; keep the note up until the next successful one. */
  private repeatMissed = false;
  /** The last manual stop adopted the held previous wave; ignore the drain's not-found. */
  private settledHeldCapture = false;
  /** Marker offset to apply once the display layer changes at a Repeat hand-over. */
  private pendingCursorDelta: number | null = null;
  /** Loop display instrumentation: inter-crossing intervals, median period estimate. */
  private loopPeriodEstimates: number[] = [];
  private loopPeriodSamples = 0;
  /** Absolute sample position of the last displayed anchor block. */
  private loopSwapCursorAbs = 0;
  private loopLastAnchorStep = 0;
  /** Capture shape of the last wave, to keep a Repeat session's layout off the wave path. */
  private lastCaptureChannels = 0;
  private lastCaptureRate = 0;
  private lastCaptureTestMode: CaptureTestMode = 0;
  private rateCeilings: Readonly<Record<number, number>> = MAX_SAMPLERATE_HZ;
  /** The board's per-width default rates (`Device.recommendedSamplerateHz`). */
  private rateRecommendations: Readonly<Record<number, number>> = {};
  private running = false;
  /** True while WebUSB transfers from the previous run are being cancelled and drained. */
  private stopping = false;
  private captureStart = 0;
  private captureBytes = 0;
  /** Samples the device could not deliver, appended as filler and marked as gaps. */
  private lostSamples = 0;
  private loopRetentionLen = 0;
  private droppedTotal = 0;
  private captureIsLoop = false;
  private startMutatedCapture = false;
  private captureLimitSamples = 0;
  /**
   * The memory ceiling (`captureStoreBudget`), not the request, bounds the running
   * capture: reaching `captureLimitSamples` is then a 'memory' abort, not "Completed".
   */
  private captureMemoryBound = false;
  /** Why the last capture ended early; null once a capture starts or one is opened. */
  private captureAbort: CaptureAbort | null = null;
  /** `forced`: an analog Auto sweep captured one window without a trigger (no T). */
  private triggerState: TriggerNoteState = 'off';
  /** Trigger sample position in SampleStore; the time axis labels this sample T=0. */
  private triggerSampleIndex: number | null = null;
  /** Pre-trigger percentage as a viewport fraction while a loop trigger is armed. */
  private triggerViewFraction = 0;
  /** A trigger fired but the anchored viewport has not been placed yet (next draw). */
  private triggerViewPending = false;
  /** The user's ViewWindow offsets relative to T, in samples (within the DurationWindow). */
  private triggerViewOffsetStart = 0;
  private triggerViewOffsetEnd = 0;
  /** Latest edge reported by the display scanner; the lock releases after a quiet window. */
  private lastAnalogCrossingAbs = Number.NEGATIVE_INFINITY;
  /** An edge seen while unlocked; the next enforce re-locks the trigger view on it. */
  private pendingRelockAbs: number | null = null;
  /**
   * Loop sink chunks whose optional display scan is deferred to keep the data path
   * inside the delivery interval. A pending scan also suppresses the "no edge" release:
   * the window has not seen a scan yet, not seen the signal go away (NOTES 8.29).
   */
  private loopScanSkip = 0;
  /** The most recent display scan found at least one qualified crossing. */
  private loopScanCrossed = false;
  /** The stream skipped ahead of the retained data; the next append must not join them. */
  private loopGapPending = false;
  /** Chunks to defer between display scans; grows while the Loop sink overruns. */
  private loopScanStride = 0;
  /** Moving average of one Loop sink, in ms; the scan stride follows it. */
  private loopSinkMsAvg = 0;
  /** A loop trigger is anchored to a valid edge in the current data. */
  private triggerViewLock: TriggerViewLock | null = null;
  /** The capture in flight was armed with a host-side matcher. */
  private captureUsesSoftwareTrigger = false;
  /** Fixed per-capture trigger parameters a live retune must not change. */
  private captureTriggerBase: {
    preTriggerSamples: number; maxSamples: number; searchLimitSamples: number;
    /** The analog Auto sweep's window: `pre + post`, or the loop window in Loop. */
    autoWindowSamples?: number;
  } | null = null;
  /** The mode the capture in flight (or last finished) was started with. */
  private captureMode: CaptureSettings['mode'] = 'single';
  /** When the armed matcher's stream started (performance.now()); null when no matcher
   * is armed. The pre-fill holdoff readout counts from here (`preTriggerFill`). */
  private triggerStreamArmedAt: number | null = null;
  /** A settings change removed every condition; the capture is restarting free-run. */
  private triggerRestartPending = false;
  /** A user Stop during an automatic trigger restart cancels the pending start. */
  private triggerRestartCancelled = false;
  /**
   * A trigger reconciliation was requested while device.start() was still arming; run it
   * after the promise settles, re-evaluating the then-current settings and trigger state.
   */
  private triggerSyncDeferred = false;
  /** True between calling device.start() and its promise settling. */
  private captureArming = false;
  /** Invalidates callbacks from a superseded acquisition (late worker messages). */
  private captureGeneration = 0;
  /** A retune was requested before the device finished arming; retry once after start. */
  private triggerRetuneRequested = false;
  /** The live analog edit cannot arm at this capture's board/rate; it is pending. */
  private triggerRetuneRejected = false;
  /** A loop trigger matched, but its sample was already dropped before the page heard. */
  private triggerViewLost = false;
  /** The trigger was released because the rolling Loop store hit its hard sample cap. */
  private triggerAutoDisarmed = false;
  /** Continuous ADC crossing detector for a locked loop analog trigger; null otherwise. */
  private analogScanner: AnalogCrossingScanner | null = null;
  /** Absolute emitted-stream positions of recent scanned ADC crossings (ascending). */
  private analogCrossings: number[] = [];
  /** Reused median scratch for the chronological period-estimate window. */
  private loopPeriodScratch: number[] = [];
  /** Extra samples the locked loop store may carry beyond its visible window. */
  private loopTriggerSlackSamples = 0;

  private captureLabel: CaptureLabel = { kind: 'none' };
  /** Where the displayed capture came from, for the default Save name. */
  private captureOrigin: { model: string | null; fileName: string | null } = { model: null, fileName: null };
  private statusError: StatusError | null = null;
  /** The area under the pointer, rendered by the bottom hint bar. */
  private hoveredInteractionArea: InteractionArea = 'none';
  /** Last area/capture state drawn, so pointer moves do not rebuild the bar. */
  private renderedInteractionArea: InteractionArea | null = null;
  private renderedInteractionHasCapture: boolean | null = null;
  private renderedInteractionLocked: boolean | null = null;
  /** The corner strings last written, so an unchanged frame skips the DOM. */
  private renderedCorner: CornerView | null = null;
  private decodeBusy = false;
  private decodeWarm = false;
  private reacquiring = false;
  private awaitingReconnect = false;
  private lostSerial = '';
  private abort: AbortController | null = null;

  private cursors: CursorLine[] = [];
  private nextCursorId = 1;
  private activeCursorId: number | null = null;
  private distanceRows: readonly CursorDistanceRow[] = [];
  private nextDistanceRowId = 1;
  private edgeRows: readonly CursorEdgeRow[] = [];
  private nextEdgeRowId = 1;
  private releaseMarkerPointer: () => void = () => {};
  private hover: HoverMeasurement | null = null;
  private markerCursor: MarkerCursor = null;
  private placementLocked = false;

  private dirty = true;
  private sidebar: SidebarState = DEFAULT_SIDEBAR_STATE;
  private paintedTheme: ThemeId;
  private palette: CanvasPalette;
  /** Measured tick-label widths, so the axis can drop labels that would overlap. */
  private readonly axisLabelMetrics: TickLabelMetrics = {
    measure: canvasLabelMeasure(() => this.el.axis.getContext('2d'), AXIS.tickFont),
    offset: 1,
  };

  // DOM
  private readonly el: {
    plot: HTMLDivElement; plotCol: HTMLDivElement; waveStack: HTMLDivElement;
    axis: HTMLCanvasElement;
    overview: HTMLCanvasElement;
    scroll: HTMLDivElement; main: HTMLDivElement; resizer: HTMLDivElement;
    channelList: HTMLDivElement; side: HTMLDivElement;
    interactionBar: HTMLDivElement; interactionArea: HTMLSpanElement;
    interactionHints: HTMLUListElement;
    hint: HTMLDivElement; transport: HTMLButtonElement;
    connect: HTMLButtonElement; open: HTMLButtonElement; save: HTMLButtonElement;
    fullscreen: HTMLButtonElement; settings: HTMLButtonElement;
    corner: HTMLDivElement; cornerSummary: HTMLButtonElement; cornerSummaryText: HTMLSpanElement;
    cornerFit: HTMLButtonElement; cornerFitSpan: HTMLSpanElement;
    cornerAddDecoder: HTMLButtonElement; cornerAddText: HTMLSpanElement; cornerTrigger: HTMLSpanElement;
    language: HTMLButtonElement; theme: HTMLButtonElement; agent: HTMLButtonElement;
    errorBanner: HTMLDivElement; errorBannerText: HTMLSpanElement; errorDismiss: HTMLButtonElement;
    errorGuidance: HTMLSpanElement; errorRetry: HTMLButtonElement;
    platformNotice: HTMLDivElement; platformNoticeText: HTMLSpanElement;
    platformNoticeDismiss: HTMLButtonElement; hintDetail: HTMLSpanElement;
    fileNotice: HTMLDivElement; fileNoticeText: HTMLSpanElement; fileNoticeDismiss: HTMLButtonElement;
    errorDetails: HTMLDetailsElement; errorDetailText: HTMLSpanElement;
    errorAction: HTMLButtonElement;
    fileInput: HTMLInputElement;
  };

  constructor() {
    this.el = {
      plot: must<HTMLDivElement>('plot'),
      plotCol: must<HTMLDivElement>('plot-col'),
      scroll: must<HTMLDivElement>('scroll-area'),
      main: must<HTMLDivElement>('main'),
      resizer: must<HTMLDivElement>('panel-resizer'),
      waveStack: must<HTMLDivElement>('wave-stack'),
      axis: must<HTMLCanvasElement>('axis'),
      overview: must<HTMLCanvasElement>('overview'),
      channelList: must<HTMLDivElement>('channel-list'),
      side: must<HTMLDivElement>('side-panel'),
      interactionBar: must<HTMLDivElement>('interaction-bar'),
      interactionArea: must<HTMLSpanElement>('interaction-area'),
      interactionHints: must<HTMLUListElement>('interaction-hints'),
      hint: must<HTMLDivElement>('empty-hint'),
      transport: must<HTMLButtonElement>('transport'),
      connect: must<HTMLButtonElement>('btn-connect'),
      open: must<HTMLButtonElement>('btn-open'),
      save: must<HTMLButtonElement>('btn-save'),
      corner: must<HTMLDivElement>('labels-spacer'),
      cornerSummary: must<HTMLButtonElement>('corner-summary'),
      cornerSummaryText: mustQuery<HTMLSpanElement>('#corner-summary .corner-summary-text'),
      cornerFit: must<HTMLButtonElement>('corner-fit'),
      cornerFitSpan: mustQuery<HTMLSpanElement>('#corner-fit .corner-fit-span'),
      cornerAddDecoder: must<HTMLButtonElement>('corner-add-decoder'),
      cornerAddText: mustQuery<HTMLSpanElement>('#corner-add-decoder .corner-add-text'),
      cornerTrigger: must<HTMLSpanElement>('corner-trigger'),
      fullscreen: must<HTMLButtonElement>('btn-fullscreen'),
      settings: must<HTMLButtonElement>('btn-settings'),
      language: must<HTMLButtonElement>('btn-language'),
      agent: must<HTMLButtonElement>('btn-agent'),
      theme: must<HTMLButtonElement>('btn-theme'),
      errorBanner: must<HTMLDivElement>('error-banner'),
      errorBannerText: must<HTMLSpanElement>('error-banner-text'),
      errorDismiss: must<HTMLButtonElement>('error-banner-dismiss'),
      errorGuidance: must<HTMLSpanElement>('error-banner-guidance'),
      errorRetry: must<HTMLButtonElement>('error-banner-retry'),
      platformNotice: must<HTMLDivElement>('platform-notice'),
      platformNoticeText: must<HTMLSpanElement>('platform-notice-text'),
      platformNoticeDismiss: must<HTMLButtonElement>('platform-notice-dismiss'),
      fileNotice: must<HTMLDivElement>('file-notice'),
      fileNoticeText: must<HTMLSpanElement>('file-notice-text'),
      fileNoticeDismiss: must<HTMLButtonElement>('file-notice-dismiss'),
      hintDetail: must<HTMLSpanElement>('empty-hint-detail'),
      errorDetails: must<HTMLDetailsElement>('error-banner-details'),
      errorDetailText: must<HTMLSpanElement>('error-banner-detail-text'),
      errorAction: must<HTMLButtonElement>('error-banner-action'),
      fileInput: must<HTMLInputElement>('file-input'),
    };
    // The Agent button carries a dot while an external agent waits for an approval.
    this.syncAgentBadge();
    agentSession.subscribe(() => this.syncAgentBadge());

    // Static chrome (toolbar buttons, empty hint) translates in place,
    // and <html lang> follows the stored locale - both before the first paint.
    document.documentElement.lang = getLocale();
    applyStaticI18n(document);
    try {
      this.platformNoticeDismissed = sessionStorage.getItem(PLATFORM_NOTICE_DISMISSED_KEY) === '1';
    } catch { /* storage blocked: the notice simply shows */ }
    this.renderPlatformNotice();
    const workspace = readWorkspaceSnapshot();
    if (workspace) {
      this.detailedLabels = workspace.detailedLabels;
      this.wheelZooms = workspace.wheelZooms === true;
      this.compactRows = workspace.compactRows === true;
      this.hideIdleChannels = workspace.hideIdleChannels === true;
      this.fitRows = workspace.fitRows !== false;
      this.quickScroll = workspace.quickScroll !== false;
      this.analogLayout = workspace.analogLayout === 'merged' ? 'merged' : 'stacked';
      this.developerTools = workspace.developerTools === true;
      this.analogNoiseFilter = workspace.analogNoiseFilter === true;
      this.channels = (workspace.channels ?? defaultChannels(16)).map((channel, index) => ({ ...channel, index }));
      this.order = workspace.order ?? this.channels.map((channel) => channel.index);
      this.busViews = (workspace.busViews ?? []).map((config, id) => ({
        ...cloneBusConfig(config), id: `bus-${id}`, builder: null, builtFor: null, cache: null,
      }));
      this.nextBus = this.busViews.length;
    }
    this.analyzers = analyzerStatesFrom(workspace?.analyzers ?? []);
    this.nextAnalyzer = nextAnalyzerSequence(this.analyzers);
    this.samplerateExplicit = workspace?.capture?.samplerateExplicit === true;
    this.widthExplicit = workspace?.capture?.widthExplicit === true;
    const initialWidth = workspace?.capture?.channels ?? channelWidthForProbes(this.channels.length);
    const triggerModes = workspace?.capture?.triggerModes ?? {};
    const triggerConditions = modesToConditions(triggerModes);
    const first = triggerConditions[0];
    this.settings = this.clampSettings({
      ...defaultCaptureSettings(),
      ...(workspace?.capture ?? {}),
      channels: initialWidth,
      triggerModes,
      triggerConditions,
      triggerChannel: first?.channel ?? 0,
      triggerKind: first?.kind ?? 'rising',
      triggerLevel: first?.level ?? 1,
    });
    this.busViews = this.busViews
      .map((bus) => applyBusBitOrder(bus, this.settings.testMode));
    this.busViews = this.busViews.filter((bus) => !busOutOfWidth(bus.spec, this.displayChannelCount()));
    this.syncBankChannels();
    this.sidebar = {
      visible: workspace?.sidebar?.visible !== false,
      page: workspace?.sidebar?.page ?? 'capture',
      assistant: false,
    };
    this.lastWorkspaceSnapshot = serializeWorkspaceSnapshot(this.workspaceSnapshot());
    this.reflectDetailedLabels();

    this.settingsDialog = new SettingsDialog({
      detailedLabels: () => this.detailedLabels,
      setDetailedLabels: (on) => this.setDetailedLabels(on),
      quickScroll: () => this.quickScroll,
      setQuickScroll: (on) => this.setQuickScroll(on),
      wheelZooms: () => this.wheelZooms,
      setWheelZooms: (on) => this.setWheelZooms(on),
      fitRows: () => this.fitRows,
      setFitRows: (on) => this.setFitRows(on),
      compactRows: () => this.compactRows,
      setCompactRows: (on) => this.setCompactRows(on),
      hideIdle: () => this.hideIdleChannels,
      setHideIdle: (on) => this.setHideIdle(on),
      developerTools: () => this.developerTools,
      setDeveloperTools: (on) => this.setDeveloperTools(on),
      clearCache: () => void this.clearCache(),
    });
    this.languageMenu = new SettingsMenu(this.el.language, 'language-menu');
    this.themeMenu = new SettingsMenu(this.el.theme, 'theme-menu');
    this.agentMenu = new AgentMenu(this.el.agent, 'agent-menu');
    this.deviceMenu = new SettingsMenu(this.el.connect, 'device-menu');
    this.menuStack.register(this.deviceMenu);
    this.menuStack.register(this.languageMenu);
    this.menuStack.register(this.themeMenu);
    this.menuStack.register(this.agentMenu);
    this.saveMenu = new SettingsMenu(this.el.save, 'save-menu');
    this.menuStack.register(this.saveMenu);
    this.openMenu = new SettingsMenu(this.el.open, 'open-menu');
    this.menuStack.register(this.openMenu);
    this.el.theme.dataset.mode = getMode();
    this.resizer = new PanelResizer(this.el.resizer, this.el.side, this.el.main);

    this.storeRef = new StoreRef(createSampleStore(channelWidthForProbes(this.channels.length), this.settings.samplerate));
    this.stack = new WaveformStack(this.el.waveStack, this.storeRef);
    this.overlay = new Overlay(this.el.plot);
    this.fftCanvas = new FftCanvas(this.el.plot);
    this.wireFft();
    this.xyCanvas = new XyCanvas(this.el.plot);
    this.wireXy();
    this.syncViewMode();
    this.scopeHost = document.createElement('div');
    this.scopeHost.className = 'scope-scale-host';
    this.el.plot.appendChild(this.scopeHost);
    this.sourceStrip = new AnalogSourceStrip(this.el.plot, {
      onFocus: (busId) => this.setAnalogFocus(busId),
      onToggleVisibility: (busId) => this.toggleAnalogVisibility(busId),
    });
    this.paintedTheme = getTheme();
    this.palette = canvasPalette(this.paintedTheme);
    this.overlay.setPalette(this.palette);
    this.overview = new OverviewStrip(this.el.overview, {
      // Any strip gesture leaves follow mode. The lock is not released: the strip moves
      // only the user's ViewWindow inside D, and V is clamped afterwards.
      onIntent: () => { this.stopQuickScroll(); this.beginViewportGesture(); },
      onCenter: (sample) => this.centerOverview(sample),
      onPan: (samples) => this.panOverview(samples),
      onZoom: (anchor, factor) => this.zoomOverview(anchor, factor),
      wheelAction: (event) => this.wheelActionFor(event),
    });
    this.stack.setBaseTheme(baseTheme(this.paintedTheme));
    this.channelList = new ChannelList(this.el.channelList, {
      onConfigure: (channel, config) => this.configureChannel(channel, config),
      onReorder: (from, to) => this.reorder(from, to),
      onEditBus: (id) => this.editBus(id),
      onBusScope: (id, patch, commit) => this.configureBusScope(id, patch, commit),
      onBusConfigure: (id, config) => this.configureAnalogBus(id, config),
    });

    this.sidebarHost = new SidebarHost(this.el.side, {
      mount: (page, container) => this.mountSidebarPage(page, container),
      select: (page) => this.selectPage(page),
      collapse: () => this.handleCollapse(),
      expand: () => this.handleExpand(),
    });
    this.sidebarHost.containerFor('measure');
    this.sidebarHost.containerFor('capture');
    this.sidebarHost.containerFor('decoders');

    this.wireToolbar();
    this.wireCorner();
    this.wirePlot();
    this.wireInteractionHints();

    // A locale switch is a full re-render pass: every render path is clear-and-rebuild,
    // so re-running them swaps the language with no stale strings anywhere.
    onLocaleChange(() => this.retranslate());

    // A theme switch is chrome-only CSS: no strings or layout depend on it, so nothing
    // re-renders (a loaded/running capture is untouched). The transient settings menu
    // would keep a stale checkmark, though, so it closes - same class as 'retranslate':
    // no focus hand-off for a programmatic switch.
    onThemeChange(() => {
      const next = getTheme();
      if (next !== this.paintedTheme) {
        this.paintedTheme = next;
        this.palette = canvasPalette(next);
        this.overlay.setPalette(this.palette);
        this.stack.setBaseTheme(baseTheme(next));
        this.dirty = true;
      }
      this.el.theme.dataset.mode = getMode();
      this.menuStack.closeAll('theme');
    });

    // Observe the scroll viewport, not the plot: the plot's height is now an *output*
    // of relayout (its canvases stack in normal flow so the rows can scroll), and
    // observing it would loop layout -> resize -> layout.
    new ResizeObserver(() => { this.relayout(); }).observe(this.el.scroll);
    window.addEventListener('resize', () => this.relayout());

    this.relayout();
    this.renderPanels();
    this.frame();

    // Pay the Pyodide cold start once. The portable build uses only embedded bytes,
    // including on file://; dev uses the staged files served by Vite.
    this.decodeClient.warmup().then(
      () => { this.decodeWarm = true; this.renderPanels(); },
      (e: unknown) => this.fail('error.decodeWorkerWarmup', e),
    );
    navigator.usb?.addEventListener('disconnect', (e) => this.usbDisconnected(e.device));
    navigator.usb?.addEventListener('connect', (e) => this.usbConnected(e.device));
    void this.reconnectGranted();
  }

  // ------------------------------------------------------------------ layout

  private get store(): SampleStore { return this.storeRef.target; }

  /**
   * The samples this acquisition has actually captured. `store` is the displayed store,
   * which for a Fixed Repeat viewport is a composite of the current and previous wave;
   * progress, labels, saving and the assistant must use the current wave's own store.
   */
  private get captureStore(): SampleStore { return this.waveStore ?? this.store; }

  private enabledChannels(): ChannelState[] {
    return this.order.map((i) => this.channels[i]!).filter((c) => this.channelAvailable(c.index) && c.enabled);
  }

  /**
   * The channels the plot shows: enabled ones, minus the source bits of a bus view that
   * hides them. Display only.
   */
  private visibleChannels(): ChannelState[] {
    const hidden = new Set(this.busViews.filter((b) => b.hideSources).flatMap((b) => b.spec.bits));
    return this.enabledChannels().filter((c) => !hidden.has(c.index));
  }

  /**
   * The channel rows on screen, in order: the visible channels plus enabled ones inside the
   * selected width that the capture on screen does not have. Widening the width after a
   * narrower capture must still show the new rows (the next capture fills them), and the
   * capture already taken stays as it is rather than being thrown away.
   */
  private rowChannels(): ChannelState[] {
    return this.idleFilteredRows().shown;
  }

  /**
   * The row channels before and after "Hide idle channels" (DESIGN §5.4). The filter only
   * applies to a capture at rest: while an acquisition runs or stops every row shows, so
   * a channel that becomes active mid-capture is never hidden by a stale scan. Channels
   * carrying a decoder lane are kept (`filterIdleRows`).
   */
  private idleFilteredRows(): IdleFilterResult<ChannelState> {
    const hidden = new Set(this.busViews.filter((b) => b.hideSources).flatMap((b) => b.spec.bits));
    const width = this.renderChannelCount();
    const rows = this.order.map((i) => this.channels[i]!).filter((c) =>
      c.enabled && !hidden.has(c.index) && c.index < width &&
      (this.channelAvailable(c.index) || c.index >= this.store.channelCount));
    if (!this.hideIdleChannels || this.running || this.stopping || this.store.length === 0) {
      return { shown: rows, hidden: 0 };
    }
    const keep = new Set(this.analyzers.map((a) => a.laneChannel));
    return filterIdleRows(rows, this.idleChannelSet(), keep);
  }

  /**
   * Channels of the store on screen with no edge anywhere in it: one whole-capture column
   * per channel (`ColumnView` low/high from the store's summary levels), cached per store
   * and length so a relayout does not rescan.
   */
  private idleChannelSet(): ReadonlySet<number> {
    const store = this.store;
    const cached = this.idleCache;
    if (cached !== null && cached.store === store && cached.length === store.length) return cached.idle;
    const idle = new Set<number>();
    if (store.length > 0) {
      for (let channel = 0; channel < store.channelCount; channel++) {
        const view = store.query(channel, 0, store.length, 1);
        if (!columnHasEdge(view.low[0] ?? 0, view.high[0] ?? 0)) idle.add(channel);
      }
    }
    this.idleCache = { store, length: store.length, idle };
    return idle;
  }

  /** The idle note's click: turn "Hide idle channels" off and show every row again. */
  private showIdleChannels(): void {
    if (!this.hideIdleChannels) return;
    this.hideIdleChannels = false;
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
  }

  private captured(index: number): boolean {
    return index < this.store.channelCount;
  }

  private loadedCapture(): boolean {
    return this.captureLabel.kind === 'loaded';
  }

  /**
   * The next capture's width choices. While a file is displayed its rows are not the
   * capture model (startCapture grows the model to the device width), so the tiers follow
   * the device alone and stay visible: they edit the next capture, not the file.
   */
  private widthTiers(): number[] {
    const deviceMax = this.device?.maxChannels ?? null;
    const capacity = this.loadedCapture() ? deviceMax : this.channels.length;
    return captureWidthTiers(deviceMax === null || capacity === null ? null : Math.min(deviceMax, capacity));
  }

  private displayChannelCount(): number {
    return this.loadedCapture() ? this.channels.length : this.settings.channels;
  }

  /**
   * The width of the data currently on screen: an acquisition keeps the width it was
   * started with, so editing the pending width while it runs must not re-interpret its
   * channels. Outside a run this is the selected (next) width.
   */
  private renderChannelCount(): number {
    return this.running || this.stopping ? this.store.channelCount : this.displayChannelCount();
  }

  /**
   * Clamp with the current device ceilings, and while any bank is read as analog, with
   * the ADC module's rate rule as well. The rule depends on the candidate width, so it is
   * derived from `s`, not from the committed settings.
   */
  private clampSettings(s: CaptureSettings): CaptureSettings {
    // While a capture runs, its trigger configuration stays on the captured width even
    // when the panel's pending width shrinks; the next run re-clamps to the new width.
    const triggerChannels = this.running || this.stopping
      ? this.renderChannelCount() : s.channels;
    const clamped = clampCaptureSettings(
      s, this.rateCeilings, analogBankActive(this.busViews, s.channels), triggerChannels,
      this.analogGains(),
    );
    // Analog trigger levels belong to a displayed ADC group. Removing the group drops
    // the level (so re-adding it starts off), and its source inputs are not logic
    // channels, so digital conditions on them are ignored while the group is analog.
    const activeStarts = new Set(this.busViews
      .filter((bus) => bus.analogGroup !== undefined)
      .map((bus) => bus.analogGroup! * CHANNEL_BANK_SIZE));
    const analogTriggers = Object.fromEntries(Object.entries(clamped.analogTriggers)
      .filter(([start]) => activeStarts.has(Number(start)))) as Record<number, AnalogTriggerSetting>;
    // An analog trigger is single-channel in every source: keep the lowest displayed bank
    // and drop the rest, so a stored-but-inactive family can never show several badges.
    const analogStarts = Object.keys(analogTriggers).map(Number).sort((a, b) => a - b);
    if (analogStarts.length > 1) {
      const first = analogStarts[0]!;
      for (const key of Object.keys(analogTriggers)) {
        if (Number(key) !== first) delete analogTriggers[Number(key)];
      }
    }
    const hidden = this.hiddenTriggerChannels(activeStarts);
    const digitalArmed = clamped.triggerSource === 'digital' &&
      clamped.triggerConditions.some((condition) => !hidden.has(condition.channel));
    const analogArmed = clamped.triggerSource === 'analog' &&
      Object.keys(analogTriggers).length > 0;
    return {
      ...clamped, analogTriggers,
      softwareTrigger: clamped.triggerEnableMask && (digitalArmed || analogArmed),
    };
  }

  /** Inputs hidden under active analog groups: they are converter data, not logic. */
  private hiddenTriggerChannels(starts?: Set<number>): Set<number> {
    const hidden = new Set<number>();
    const banks = starts ?? new Set(this.busViews
      .filter((bus) => bus.analogGroup !== undefined)
      .map((bus) => bus.analogGroup! * CHANNEL_BANK_SIZE));
    for (const start of banks) {
      for (let offset = 0; offset < CHANNEL_BANK_SIZE; offset++) hidden.add(start + offset);
    }
    return hidden;
  }

  /** Digital conditions minus inputs hidden under analog groups, plus the analog ones. */
  private triggerPlan(s: CaptureSettings): {
    digital: CaptureSettings['triggerConditions'];
    analog: { start: number; kind: 'rising' | 'falling'; volts: number; gain: number }[];
  } {
    if (s.triggerSource === 'analog') {
      // An analog source fixes the time base on one crossing; a second group would only
      // make the display jump between two edges.
      return { digital: [], analog: this.activeAnalogTriggers(s).slice(0, 1) };
    }
    const hidden = this.hiddenTriggerChannels();
    return {
      digital: s.triggerConditions.filter((condition) => !hidden.has(condition.channel)),
      analog: [],
    };
  }

  /** Analog trigger entries whose bank is currently displayed as an ADC channel. */
  private activeAnalogTriggers(
    s: Pick<CaptureSettings, 'channels' | 'analogTriggers'>,
  ): { start: number; kind: 'rising' | 'falling'; volts: number; gain: number }[] {
    const out: { start: number; kind: 'rising' | 'falling'; volts: number; gain: number }[] = [];
    const gains = this.analogGains();
    for (const key of Object.keys(gains)) {
      const start = Number(key);
      if (start + CHANNEL_BANK_SIZE > s.channels) continue;
      const trigger = s.analogTriggers?.[start];
      // The level is volts; the code it selects depends on the group's declared gain.
      if (trigger) out.push({ start, kind: trigger.kind, volts: trigger.volts, gain: gains[start]! });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /**
   * The declared gain of every displayed analog group, keyed by its bank start. When a
   * restored workspace or the assistant left two views on one bank, the first one wins.
   */
  private analogGains(): Record<number, number> {
    const gains: Record<number, number> = {};
    for (const bus of this.busViews) {
      if (bus.analogGroup === undefined) continue;
      const start = bus.analogGroup * CHANNEL_BANK_SIZE;
      if (gains[start] === undefined) gains[start] = analogGainOf(bus);
    }
    return gains;
  }

  /** The V/div an analog row is configured to (its gain's default when unset). */
  private scopeTargetVoltsPerDiv(bus: BusViewConfig): number {
    return bus.voltsPerDiv ?? this.scopeDefaultVoltsPerDiv(bus);
  }

  /**
   * A gain's default V/div on the row's current division count (DESIGN.md §5.4): set when
   * the gain changes and on Home/double-click. Resizing never calls this.
   */
  private scopeDefaultVoltsPerDiv(bus: BusViewConfig, gain = analogGainOf(bus)): number {
    return analogDefaultVoltsPerDiv(gain, scopeRowDivisions(this.scopeBandHeight(bus)));
  }

  private scopeBandHeight(bus: BusViewConfig & { id?: string }): number {
    const id = bus.id;
    const band = id === undefined ? undefined
      : this.analogRowBands.find((candidate) =>
        candidate.sources.some((source) => source.busId === id));
    return band ? band.heightCss : this.rowHeightOf(bus);
  }

  /** The height a bus row is drawn at: an analog row is raised to the compact minimum. */
  private rowHeightOf(bus: BusViewConfig): number {
    if (bus.analogGroup === undefined) return bus.heightCss;
    // The compact breakpoint of style.css; `resize` relayouts when it is crossed.
    this.compactQuery ??= typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 760px)') : null;
    return analogDisplayHeight(bus.heightCss, this.compactQuery?.matches === true);
  }

  private compactQuery: MediaQueryList | null | undefined;

  /**
   * Declare the gain the ADC module's front-end stage is set to, on the hardware, for one
   * analog group. Display and conversion only: nothing is sent to the device and a
   * running capture is neither stopped nor restarted. The row's span and V/div follow the
   * gain. A configured trigger level keeps its volts and is re-snapped to the new code
   * grid, clamped to the new range, by the normal settings clamp (`clampCaptureSettings`); while
   * a capture runs the matcher (or the Loop page detector) is retuned through
   * `syncActiveTrigger`, the same live path a level drag uses. A completed capture's T is
   * not cleared: the condition in volts did not change, only how codes read.
   */
  private configureAnalogGain(start: number, gain: number): void {
    if (this.stopping || !isAnalogGain(gain)) return;
    const index = this.busViews.findIndex((bus) => bus.analogGroup === start / CHANNEL_BANK_SIZE);
    if (index < 0) return;
    const bus = this.busViews[index]!;
    this.analogGainConfirmed.add(start);
    if (analogGainOf(bus) === gain) return;
    this.analogGainMemory.set(start, gain);
    this.scopeScaleAnimations.delete(bus.id);
    // Codes are unchanged, so the bus pyramid stays valid; the frame cache key carries
    // the span and refreshes on its own.
    this.busViews[index] = {
      ...bus, analogGain: gain, ...analogSpan(gain), voltsPerDiv: this.scopeDefaultVoltsPerDiv(bus, gain),
    };
    const before = this.settings.analogTriggers[start]?.volts;
    this.settings = this.clampSettings(this.settings);
    const after = this.settings.analogTriggers[start]?.volts;
    // A level the new range cannot hold moves to its edge; say so instead of letting the
    // stored volts change silently. Re-snapping within one code is not a move.
    this.analogLevelClamped = before !== undefined && after !== undefined &&
      Math.abs(after - before) > analogVoltsPerCode(gain)
      ? { start, from: before, to: after } : null;
    // Re-snapping may keep the same volts while the code they select changes, so an
    // armed analog matcher is retuned whenever this group carries a level.
    if (after !== undefined && this.settings.triggerSource === 'analog') this.syncActiveTrigger();
    this.dirty = true;
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
  }

  private channelAvailable(index: number): boolean {
    return index < Math.min(this.renderChannelCount(), this.store.channelCount);
  }

  /** The user confirmed the module's switch range for this bank. */
  private confirmAnalogGain(start: number, gain: number): void {
    this.analogGainConfirmed.add(start);
    this.configureAnalogGain(start, gain);
    this.renderPanels();
  }

  private measurementBusView(group: number, channelCount: number): BusViewState | null {
    return this.busViews.find((bus) => bus.analogGroup === group &&
      isMeasurementBank(bus, channelCount)) ?? null;
  }

  private measurementRowsFor(
    sources: readonly MeasurementSource[], rows: readonly MeasurementRow[],
  ): MeasurementSource[] {
    const wanted = new Set(rows.map((row) => row.start));
    return sources.filter((source) => wanted.has(source.start));
  }

  private measurementStatsRowKey(
    row: MeasurementRow, sources: readonly MeasurementSource[], samplerate: number,
    range: MeasurementRange,
  ): string | null {
    const source = sources.find((entry) => entry.start === row.start);
    if (source === undefined) return null;
    const trigger = this.settings.analogTriggers[source.start] ??
      { kind: 'rising' as const, volts: 0 };
    const qualification = analogTriggerQualification(samplerate);
    return measurementStatsKey({
      sessionId: this.captureSessionId,
      source: source.start,
      parameter: row.parameter,
      rangeKind: range.kind,
      cursorA: range.a,
      cursorB: range.b,
      gain: source.gain,
      level: analogTriggerCode(trigger.kind, trigger.volts, source.gain),
      rising: trigger.kind === 'rising',
      hysteresis: qualification.analogHysteresis,
      artifactWindow: qualification.analogArtifactSamples,
      samplerate,
      filtered: this.analogNoiseFilter,
    });
  }

  private measurementStatsViews(
    rows: readonly MeasurementRow[], sources: readonly MeasurementSource[],
    samplerate: number, range: MeasurementRange,
  ): ReadonlyMap<number, MeasurementStatsView> {
    const views = new Map<number, MeasurementStatsView>();
    for (const row of rows) {
      const key = this.measurementStatsRowKey(row, sources, samplerate, range);
      views.set(row.id, key === null
        ? noMeasurementStatsView()
        : measurementStatsView(this.measurementStats, row.id, key));
    }
    return views;
  }

  private measurementWaveRows(
    rows: readonly MeasurementRowView[], sources: readonly MeasurementSource[],
    samplerate: number, range: MeasurementRange,
  ): MeasurementWaveRow[] {
    const wave: MeasurementWaveRow[] = [];
    for (const row of rows) {
      if (!measurementRowSettled(row)) continue;
      const key = this.measurementStatsRowKey(
        { id: row.id, start: row.start, parameter: row.parameter }, sources, samplerate, range);
      if (key === null) continue;
      wave.push({ rowId: row.id, key, value: measurementWaveValue(row) });
    }
    return wave;
  }

  private recordMeasurementWave(reason: CaptureStopReason): void {
    const store = this.captureStore;
    const visible = this.measurePageShown() && this.viewMode === 'time';
    const rows: MeasurementWaveRow[] = [];
    if (visible) {
      const view = this.measurementView();
      rows.push(...this.measurementWaveRows(
        view.rows, view.sources, store.samplerate, view.range));
    }
    const result = submitMeasurementWave(this.measurementStats, {
      sessionId: this.captureSessionId,
      generation: this.captureWaveGeneration,
      loop: this.captureIsLoop,
      reason: this.captureAbort === null ? reason : 'error',
      samples: store.length,
      missed: this.triggerState === 'not-found',
      visible,
      rows,
    });
    if (result.state === this.measurementStats) return;
    this.measurementStats = result.state;
    this.dirty = true;
  }

  private measurementView(): MeasurementSectionView {
    const view = this.computeMeasurementView();
    // Keep the analog rows' scope-style readouts in step with the panel: the same view
    // feeds both, so a chip cannot show a value the measurement list does not.
    const hidden = this.hiddenAnalogSources();
    const colorByStart = new Map<number, string>();
    for (const bus of this.busViews) {
      if (bus.analogGroup === undefined || hidden.has(bus.id)) continue;
      colorByStart.set(bus.analogGroup * CHANNEL_BANK_SIZE, bus.color);
    }
    this.measurementChips = measurementChipsByStart(view, (start) => colorByStart.get(start));
    return view;
  }

  private computeMeasurementView(): MeasurementSectionView {
    const store = this.captureStore;
    for (const [start, entry] of this.measurementCache) {
      if (entry.store !== store) this.measurementCache.delete(start);
    }
    const sources = measurementSources(this.busViews, store.channelCount);
    const current = this.measurementConfig;
    const config = reconcileMeasurementConfig(
      current === null ? defaultMeasurementConfig(sources) : current, sources);
    if (sources.length > 0 && config !== current) this.measurementConfig = config;
    if (config.range.kind !== 'capture' && this.measurementCapture !== null) {
      this.dropMeasurementCapture();
    }
    const state = config.rows;
    const rows = visibleMeasurementRows(state);
    const retained = retainMeasurementStats(
      this.measurementStats, state.rows.map((row) => row.id));
    if (retained !== this.measurementStats) this.measurementStats = retained;
    const stats = this.measurementStatsViews(rows, sources, store.samplerate, config.range);
    const addStart = sources.length === 0 ? null : measurementAddStart(sources, state);
    const cursors = this.cursors.flatMap((cursor) => {
      const sample = cursor.marker.sample;
      if (sample === null || !Number.isFinite(sample)) return [];
      return [{ id: cursor.id, sample, label: cursor.marker.label, color: cursor.marker.color }];
    });
    const fft = this.fftSectionView();
    const xy = this.xySectionView();
    const base = {
      sources,
      filter: state.filter,
      range: config.range,
      cursors: cursors.map((cursor) => ({
        id: cursor.id, label: cursor.label, color: cursor.color,
      })),
      allRows: state.rows,
      ...measurementSectionCounts(state),
      addStart,
      capture: null,
      fft,
      xy,
      statsSkipped: this.measurementStats.skipped,
      statsLoopUnavailable: this.captureIsLoop,
      suspended: false,
    };
    if (this.viewMode !== 'time') {
      if (this.measurementCapture !== null) this.dropMeasurementCapture();
      const paused = new Map<number, MeasurementSourceResult>();
      for (const source of this.measurementRowsFor(sources, rows)) {
        paused.set(source.start, { source, scan: null, read: null, unavailable: 'paused' });
      }
      return {
        ...base,
        suspended: true,
        rows: measurementRowViews(rows, paused, null, stats),
        window: null,
        unavailable: null,
      };
    }
    if (sources.length === 0) {
      const none = new Map<number, MeasurementSourceResult>();
      return {
        ...base,
        rows: measurementRowViews(rows, none, 'no-source', stats),
        window: null, unavailable: 'no-source',
      };
    }
    if (this.repeatShowingFront) {
      const none = new Map<number, MeasurementSourceResult>();
      return {
        ...base,
        rows: measurementRowViews(rows, none, 'previous-wave-displayed', stats),
        window: null, unavailable: 'previous-wave-displayed',
      };
    }
    const captureBlocked = config.range.kind === 'capture'
      ? captureRangeUnavailable({
        running: this.running, loop: this.captureIsLoop, storeLength: store.length,
      })
      : null;
    if (captureBlocked !== null) {
      const blocked = new Map<number, MeasurementSourceResult>();
      for (const source of this.measurementRowsFor(sources, rows)) {
        blocked.set(source.start, {
          source, scan: null, read: null, unavailable: captureBlocked,
        });
      }
      return {
        ...base,
        rows: measurementRowViews(rows, blocked, null, stats),
        window: null, unavailable: captureBlocked,
      };
    }
    const window = resolveMeasurementWindow(config, cursors, {
      start: this.stack.view.start, end: this.stack.view.end,
    }, store.length);
    if (window === null) {
      const absent = new Map<number, MeasurementSourceResult>();
      for (const source of sources) {
        absent.set(source.start, { source, scan: null, read: null, unavailable: 'no-window' });
      }
      return {
        ...base,
        rows: measurementRowViews(rows, absent, null, stats),
        window: null, unavailable: null,
      };
    }
    const start = Math.max(0, Math.min(window.start, store.length));
    const end = Math.max(start, Math.min(window.end, store.length));
    const clipped = start !== window.start || end !== window.end;
    if (config.range.kind === 'capture') {
      return this.captureMeasurementSection(base, rows, sources, store, start, end, clipped);
    }
    const qualification = analogTriggerQualification(store.samplerate);
    const results = new Map<number, MeasurementSourceResult>();
    for (const source of this.measurementRowsFor(sources, rows)) {
      const bus = this.measurementBusView(source.group, store.channelCount);
      if (bus === null) {
        results.set(source.start, { source, scan: null, read: null, unavailable: 'no-source' });
        continue;
      }
      const trigger = this.settings.analogTriggers[source.start] ??
        { kind: 'rising' as const, volts: 0 };
      const scan = {
        samplerate: store.samplerate,
        zeroCode: ADC_ZERO_CODE,
        voltsPerCode: analogVoltsPerCode(source.gain),
        rising: trigger.kind === 'rising',
        level: analogTriggerCode(trigger.kind, trigger.volts, source.gain),
        hysteresis: qualification.analogHysteresis,
        window: qualification.analogArtifactSamples,
      };
      const key = measurementCacheKey({
        store,
        storeLength: store.length,
        droppedSamples: store.droppedSamples,
        samplerate: store.samplerate,
        windowStart: start,
        windowEnd: end,
        group: source.group,
        gain: source.gain,
        rising: scan.rising,
        level: scan.level,
        hysteresis: scan.hysteresis,
        window: scan.window,
        filtered: this.analogNoiseFilter,
      });
      let cache = this.measurementCache.get(source.start);
      if (cache === undefined || cache.store !== store || cache.key !== key) {
        const run = runMeasurement({
          store,
          bus: { bits: bus.spec.bits, group: source.group, gain: source.gain },
          window: { start, end },
          scan,
          noiseFilter: this.analogNoiseFilter,
        });
        cache = { store, key, read: run.read, scan: run.scan };
        this.measurementCache.set(source.start, cache);
      }
      const read: MeasurementReadSummary = {
        analyzed: cache.read.analyzed,
        requestedSamples: cache.read.requestedSamples,
        truncated: cache.read.truncated,
        rangeClipped: cache.read.rangeClipped || clipped,
        unknownSamples: cache.read.unknownSamples,
      };
      results.set(source.start, {
        source,
        scan: cache.scan,
        read,
        unavailable: cache.read.analyzed === 0 ? 'no-data' : null,
      });
    }
    return {
      ...base,
      rows: measurementRowViews(rows, results, null, stats),
      window: { start, end },
      unavailable: null,
    };
  }

  private measurementBase(sources: readonly MeasurementSource[]): MeasurementConfig {
    return reconcileMeasurementConfig(
      this.measurementConfig ?? defaultMeasurementConfig(sources), sources);
  }

  private captureMeasurementSection(
    base: Omit<MeasurementSectionView, 'rows' | 'window' | 'unavailable' | 'capture'>,
    rows: readonly MeasurementRow[],
    sources: readonly MeasurementSource[],
    store: SampleStore,
    start: number,
    end: number,
    clipped: boolean,
  ): MeasurementSectionView {
    const stats = this.measurementStatsViews(rows, sources, store.samplerate, base.range);
    const qualification = analogTriggerQualification(store.samplerate);
    const jobSources: CaptureJobSource[] = [];
    for (const source of this.measurementRowsFor(sources, rows)) {
      const bus = this.measurementBusView(source.group, store.channelCount);
      if (bus === null) continue;
      const trigger = this.settings.analogTriggers[source.start] ??
        { kind: 'rising' as const, volts: 0 };
      jobSources.push({
        source,
        bus: { bits: bus.spec.bits, group: source.group, gain: source.gain },
        scan: {
          samplerate: store.samplerate,
          zeroCode: ADC_ZERO_CODE,
          voltsPerCode: analogVoltsPerCode(source.gain),
          rising: trigger.kind === 'rising',
          level: analogTriggerCode(trigger.kind, trigger.volts, source.gain),
          hysteresis: qualification.analogHysteresis,
          window: qualification.analogArtifactSamples,
          fractional: this.analogNoiseFilter,
        },
      });
    }
    const key = jobSources.length === 0 ? '' : captureJobKey({
      store,
      storeLength: store.length,
      droppedSamples: store.droppedSamples,
      samplerate: store.samplerate,
      windowStart: start,
      windowEnd: end,
      sources: jobSources.map((entry) => ({
        start: entry.source.start,
        group: entry.source.group,
        gain: entry.source.gain,
        rising: entry.scan.rising,
        level: entry.scan.level,
        hysteresis: entry.scan.hysteresis,
        window: entry.scan.window,
      })),
      filtered: this.analogNoiseFilter,
    });
    let entry = this.measurementCapture;
    if (jobSources.length === 0) {
      if (entry !== null) entry.job.cancel();
      entry = null;
      this.measurementCapture = null;
    } else if (entry === null || entry.key !== key || entry.store !== store) {
      if (entry !== null) entry.job.cancel();
      entry = {
        key,
        store,
        sources: jobSources,
        job: new CaptureRangeJob(key, start, end, jobSources, store.length),
      };
      this.measurementCapture = entry;
    }
    const capture: MeasurementCaptureView | null = entry === null ? null : {
      status: entry.job.status,
      scanned: entry.job.scanned,
      total: entry.job.total,
      droppedSamples: store.droppedSamples,
    };
    const results = new Map<number, MeasurementSourceResult>();
    if (entry !== null) {
      const done = entry.job.results();
      const status: MeasurementStatus = entry.job.status === 'cancelled'
        ? 'cancelled'
        : 'analyzing';
      for (const source of this.measurementRowsFor(sources, rows)) {
        const result = done === null ? undefined : done.get(source.start);
        if (result === undefined) {
          results.set(source.start, {
            source, scan: null, read: null,
            unavailable: done === null ? status : 'no-source',
          });
          continue;
        }
        results.set(source.start, {
          source,
          scan: result.scan,
          read: { ...result.read, rangeClipped: result.read.rangeClipped || clipped },
          unavailable: null,
        });
      }
    }
    return {
      ...base,
      rows: measurementRowViews(rows, results, null, stats),
      window: { start, end },
      unavailable: null,
      capture,
    };
  }

  private pumpMeasurementCapture(): void {
    const entry = this.measurementCapture;
    if (entry === null || entry.job.status !== 'running') return;
    if (this.viewMode !== 'time') return;
    if (!this.measurePageShown() && !this.measurementChipsWanted()) return;
    const store = entry.store;
    if (store !== this.captureStore) {
      entry.job.cancel();
      this.measurementCapture = null;
      this.dirty = true;
      return;
    }
    try {
      entry.job.step((source, from, to) => {
        const read = readMeasureSamples(store, source.bus, {
          start: from, end: to, maxSamples: to - from,
          noiseFilter: this.analogNoiseFilter,
        });
        return { codes: read.codes, unknown: read.unknown };
      }, MEASURE_CAPTURE_BUDGET_MS);
    } catch (e) {
      this.fail('error.render', e);
      return;
    }
    if (entry.job.done) this.dirty = true;
    this.capturePanel.updateMeasurements(this.measurementView());
  }

  private withMeasurementRows(
    config: MeasurementConfig, rows: MeasurementRowState,
  ): MeasurementConfig {
    return rows === config.rows ? config : { ...config, rows };
  }

  private measurementCursors(): { id: number; sample: number }[] {
    return this.cursors.flatMap((cursor) => {
      const sample = cursor.marker.sample;
      if (sample === null || !Number.isFinite(sample)) return [];
      return [{ id: cursor.id, sample }];
    });
  }

  private syncViewMode(): void {
    const fft = this.viewMode === 'fft';
    const xy = this.viewMode === 'xy';
    this.el.plotCol.classList.toggle('fft-active', fft);
    this.el.plot.classList.toggle('fft-active', fft);
    this.fftCanvas.el.hidden = !fft;
    this.el.plotCol.classList.toggle('xy-active', xy);
    this.el.plot.classList.toggle('xy-active', xy);
    this.xyCanvas.el.hidden = !xy;
    if (!fft) {
      this.fftHoverX = null;
      this.fftDrag = null;
    }
  }

  private setViewMode(mode: AnalysisViewMode): void {
    if (mode !== 'time' && mode !== 'fft' && mode !== 'xy') return;
    if (mode === this.viewMode) return;
    this.viewMode = mode;
    this.syncViewMode();
    if (mode === 'fft') this.fftPending = true;
    if (mode === 'xy') this.xyPending = true;
    this.renderPanels();
    this.dirty = true;
  }

  private setFftSource(start: number | null): void {
    const next = selectFftSource(this.fftConfig, start);
    if (next === this.fftConfig) return;
    this.fftConfig = next;
    this.fftCache = null;
    this.fftPending = true;
    this.renderPanels();
    this.dirty = true;
  }

  private setFftWindow(raw: WindowKind): void {
    const next = selectFftWindow(this.fftConfig, fftWindowKind(raw));
    if (next === this.fftConfig) return;
    this.fftConfig = next;
    this.fftCache = null;
    this.fftPending = true;
    this.renderPanels();
    this.dirty = true;
  }

  private setFftMinHz(hz: number | null): void {
    const next = selectFftMinHz(
      this.fftConfig, hz !== null && Number.isFinite(hz) && hz > 0 ? hz : null);
    if (next === this.fftConfig) return;
    this.fftConfig = next;
    this.renderPanels();
    this.dirty = true;
  }

  private resetFftView(): void {
    const next = resetFftBounds(this.fftConfig);
    if (next === this.fftConfig) return;
    this.fftConfig = next;
    this.renderPanels();
    this.dirty = true;
  }

  private setXySource(axis: XyAxis, start: number | null): void {
    const next = selectXySource(this.xyConfig, axis, start);
    if (next === this.xyConfig) return;
    this.xyConfig = next;
    this.xyCache = null;
    this.xyDensityCache = null;
    this.xyPending = true;
    this.renderPanels();
    this.dirty = true;
  }

  private setXyFit(fit: boolean): void {
    const next = setXyFit(this.xyConfig, fit);
    if (next === this.xyConfig) return;
    this.xyConfig = next;
    this.xyDensityCache = null;
    this.xyPending = true;
    this.renderPanels();
    this.dirty = true;
  }

  private applyFftBounds(bounds: FftBounds): void {
    if (this.fftConfig.minHz === bounds.minHz && this.fftConfig.maxHz === bounds.maxHz) return;
    this.fftConfig = { ...this.fftConfig, minHz: bounds.minHz, maxHz: bounds.maxHz };
    if (this.capturePanel !== undefined) {
      this.capturePanel.updateMeasurements(this.measurementView());
    }
    this.dirty = true;
  }

  private fftSectionView(tick = this.fftPending): FftSectionView {
    if (tick) this.fftPending = false;
    const store = this.captureStore;
    const sources = measurementSources(this.busViews, store.channelCount);
    const preferred = this.measurementConfig?.rows.filter ?? null;
    const config = reconcileFftConfig(this.fftConfig, sources, preferred);
    if (config !== this.fftConfig) this.fftConfig = config;
    const view: FftSectionView = {
      mode: this.viewMode === 'fft' ? 'fft' : 'time',
      sources,
      source: config.source,
      window: config.window,
      minHz: config.minHz,
      maxHz: config.maxHz,
      analysis: null,
    };
    if (view.mode === 'fft') view.analysis = this.fftAnalysis(config, sources, store, tick);
    return view;
  }

  private fftConfigKey(
    config: FftConfig, source: MeasurementSource, store: SampleStore,
    start: number, end: number,
  ): string {
    return [
      store.length, store.droppedSamples, store.samplerate, source.start, source.gain,
      start, end, config.window, this.analogNoiseFilter ? 'filtered' : 'raw',
    ].join('|');
  }

  private fftAnalysis(
    config: FftConfig, sources: readonly MeasurementSource[], store: SampleStore, tick: boolean,
  ): FftAnalysis {
    const source = config.source === null
      ? null : sources.find((candidate) => candidate.start === config.source) ?? null;
    const base: FftAnalysis = {
      status: 'no-source', source, spectrum: null, samplerateHz: store.samplerate,
      voltsPerCode: 0, windowStart: 0, requestedSamples: 0, analyzedSamples: 0,
      truncated: false, clipped: false, adcClipped: false, gapAt: null, minHz: null, maxHz: null,
    };
    if (source === null) return base;
    if (this.repeatShowingFront) return { ...base, status: 'previous-wave-displayed' };
    const bus = this.measurementBusView(source.group, store.channelCount);
    if (bus === null) return base;
    const window = resolveMeasurementWindow(
      this.measurementBase(sources), this.measurementCursors(),
      { start: this.stack.view.start, end: this.stack.view.end }, store.length);
    if (window === null) return { ...base, status: 'no-window' };
    const start = Math.max(0, Math.min(window.start, store.length));
    const end = Math.max(start, Math.min(window.end, store.length));
    const clipped = start !== window.start || end !== window.end;
    const key = this.fftConfigKey(config, source, store, start, end);
    const cache = this.fftCache;
    const settled = cache !== null && cache.store === store && cache.key === key;
    if (settled && !tick) return fftWithBounds(cache.analysis, config.minHz, config.maxHz);
    if (!settled && this.running && !tick && cache !== null) {
      return fftWithBounds(cache.analysis, config.minHz, config.maxHz);
    }
    const read = readMeasureSamples(store, {
      bits: bus.spec.bits, group: source.group, gain: source.gain,
    }, { start, end, noiseFilter: this.analogNoiseFilter });
    const analysis = analyzeFft({
      source,
      codes: read.codes,
      unknown: read.unknown,
      samplerate: store.samplerate,
      zeroCode: ADC_ZERO_CODE,
      voltsPerCode: analogVoltsPerCode(source.gain),
      window: config.window,
      windowStart: start,
      requestedSamples: window.end - window.start,
      clipped: clipped || read.rangeClipped,
      adcClipped: codesTouchRail(read.codes),
      minHz: config.minHz,
      maxHz: config.maxHz,
    });
    this.fftCache = { store, key, analysis };
    return fftWithBounds(analysis, config.minHz, config.maxHz);
  }

  private xySectionView(tick = this.xyPending): XySectionView {
    if (tick) this.xyPending = false;
    const store = this.captureStore;
    const sources = measurementSources(this.busViews, store.channelCount);
    const preferred = this.measurementConfig?.rows.filter ?? null;
    const config = reconcileXyConfig(this.xyConfig, sources, preferred);
    if (config !== this.xyConfig) this.xyConfig = config;
    const view: XySectionView = {
      mode: this.viewMode === 'xy' ? 'xy' : 'time',
      sources,
      sourceX: config.sourceX,
      sourceY: config.sourceY,
      fit: config.fit,
      analysis: null,
    };
    if (view.mode === 'xy') view.analysis = this.xyAnalysis(config, sources, store, tick);
    return view;
  }

  private xyAnalysis(
    config: XyConfig, sources: readonly MeasurementSource[], store: SampleStore, tick: boolean,
  ): XyAnalysis {
    const sourceX = config.sourceX === null
      ? null : sources.find((candidate) => candidate.start === config.sourceX) ?? null;
    const sourceY = config.sourceY === null
      ? null : sources.find((candidate) => candidate.start === config.sourceY) ?? null;
    const base: XyAnalysis = {
      status: 'no-source', sourceX, sourceY, windowStart: 0, windowEnd: 0,
      requestedSamples: 0, analyzedSamples: 0, clipped: false, truncated: false,
      fit: config.fit, plan: null, axes: null, density: null, summary: null,
    };
    if (sourceX === null || sourceY === null) return base;
    if (this.repeatShowingFront) return { ...base, status: 'previous-wave-displayed' };
    const busX = this.measurementBusView(sourceX.group, store.channelCount);
    const busY = this.measurementBusView(sourceY.group, store.channelCount);
    if (busX === null || busY === null) return base;
    const window = resolveMeasurementWindow(
      this.measurementBase(sources), this.measurementCursors(),
      { start: this.stack.view.start, end: this.stack.view.end }, store.length);
    if (window === null) return { ...base, status: 'no-window' };
    const start = Math.max(0, Math.min(window.start, store.length));
    const end = Math.max(start, Math.min(window.end, store.length));
    const clipped = start !== window.start || end !== window.end;
    const requested = end - start;
    const key = [
      store.length, store.droppedSamples, store.samplerate,
      sourceX.start, sourceX.gain, sourceY.start, sourceY.gain, start, end,
      this.analogNoiseFilter ? 'filtered' : 'raw',
    ].join('|');
    const cache = this.xyCache;
    const settled = cache !== null && cache.store === store && cache.key === key;
    let plan: XyPlan;
    if (settled && !tick) {
      plan = cache.plan;
    } else if (!settled && this.running && !tick && cache !== null) {
      plan = cache.plan;
    } else {
      const readX = readMeasureSamples(store, {
        bits: busX.spec.bits, group: sourceX.group, gain: sourceX.gain,
      }, { start, end, maxSamples: XY_MAX_ANALYZED, noiseFilter: this.analogNoiseFilter });
      const readY = readMeasureSamples(store, {
        bits: busY.spec.bits, group: sourceY.group, gain: sourceY.gain,
      }, { start, end, maxSamples: XY_MAX_ANALYZED, noiseFilter: this.analogNoiseFilter });
      plan = planXy({
        sourceX: sourceX.start,
        sourceY: sourceY.start,
        codesX: readX.codes,
        codesY: readY.codes,
        unknownX: readX.unknown,
        unknownY: readY.unknown,
        zeroX: ADC_ZERO_CODE,
        zeroY: ADC_ZERO_CODE,
        voltsPerCodeX: analogVoltsPerCode(sourceX.gain),
        voltsPerCodeY: analogVoltsPerCode(sourceY.gain),
        maxAnalyzed: XY_MAX_ANALYZED,
        requestedSamples: requested,
      });
      this.xyCache = { store, key, plan };
    }
    const axes = plan.status === 'ok' ? xyAxes(plan, { fit: config.fit }) : null;
    const density = plan.status === 'ok' && axes !== null
      ? this.xyDensityFor(plan, axes) : null;
    const summary = xySummary(plan, { axes, density });
    return {
      status: plan.status === 'ok' ? 'ok' : plan.reason,
      sourceX,
      sourceY,
      windowStart: start + store.droppedSamples,
      windowEnd: end + store.droppedSamples,
      requestedSamples: requested,
      analyzedSamples: plan.analyzed,
      clipped,
      truncated: plan.analyzed < requested,
      fit: config.fit,
      plan,
      axes,
      density,
      summary,
    };
  }

  private xyDensityFor(plan: XyPlan, axes: XyAxes): XyDensity | null {
    const box = this.fftCanvasBox();
    const size = xyDensitySize(box.width, box.height);
    const width = size.width;
    const height = size.height;
    const key = [
      axes.fit ? 1 : 0, axes.x.min, axes.x.max, axes.y.min, axes.y.max, width, height,
    ].join('|');
    const cache = this.xyDensityCache;
    if (cache !== null && cache.plan === plan && cache.key === key) return cache.density;
    const density = xyDensity(plan, { width, height, axes });
    if (density !== null) this.xyDensityCache = { plan, key, density };
    return density;
  }

  private drawXyView(): void {
    const box = this.fftCanvasBox();
    this.xyCanvas.syncSize(box);
    const view = this.xySectionView();
    this.xyCanvas.el.setAttribute('aria-label', xyAccessibleText(view));
    const analysis = view.analysis;
    const axes = analysis?.axes ?? null;
    const density = analysis?.density ?? null;
    if (analysis === null || analysis.status !== 'ok' || axes === null || density === null) {
      this.xyCanvas.draw({
        palette: this.palette,
        axes: axes ?? { fit: false, x: { min: 0, max: 1 }, y: { min: 0, max: 1 } },
        ticks: { x: [], y: [], stepX: 0, stepY: 0 },
        density: null,
        message: xySummaryLines(view).join('\n'),
        sourceX: '-',
        sourceY: '-',
      });
      return;
    }
    const width = Math.max(1, Math.round(box.width));
    const height = Math.max(1, Math.round(box.height));
    this.xyCanvas.draw({
      palette: this.palette,
      axes,
      ticks: xyTickLayout(axes, width, height),
      density,
      message: null,
      sourceX: xySourceLabel(analysis.sourceX),
      sourceY: xySourceLabel(analysis.sourceY),
    });
  }

  private wireXy(): void {
    const xyCanvas = this.xyCanvas.el;
    const stop = (event: Event): void => {
      if (this.viewMode === 'xy') event.stopPropagation();
    };
    const steal = (event: Event): void => {
      if (this.viewMode !== 'xy') return;
      event.preventDefault();
      event.stopPropagation();
    };
    xyCanvas.addEventListener('pointermove', stop);
    xyCanvas.addEventListener('pointerdown', steal);
    xyCanvas.addEventListener('pointerup', stop);
    xyCanvas.addEventListener('pointercancel', stop);
    xyCanvas.addEventListener('dblclick', steal);
    xyCanvas.addEventListener('wheel', steal, { passive: false });
    xyCanvas.addEventListener('keydown', stop);
  }

  private fftCanvasBox(): FftViewportBox {
    return fftViewportBox({
      scrollTop: this.el.scroll.scrollTop,
      viewportHeight: this.el.scroll.clientHeight,
      stripsHeight: this.el.overview.offsetHeight + this.el.axis.offsetHeight,
      plotHeight: this.el.plot.clientHeight,
      width: this.el.plot.clientWidth,
    });
  }

  private drawFftView(): void {
    const box = this.fftCanvasBox();
    const widthCss = box.width;
    const heightCss = box.height;
    this.fftCanvas.syncSize(box);
    const view = this.fftSectionView();
    this.fftCanvas.el.setAttribute('aria-label', fftAccessibleText(view));
    const analysis = view.analysis;
    const spectrum = analysis?.spectrum ?? null;
    if (analysis === null || spectrum === null ||
      analysis.minHz === null || analysis.maxHz === null) {
      this.fftCanvas.draw({
        palette: this.palette, axis: this.emptyFftAxis(), ticks: [],
        columns: new Float64Array(0), values: new Float64Array(0), dbTop: 0, dbBottom: -100,
        peak: null, hover: null, message: fftSummaryLines(view).join('\n'),
      });
      return;
    }
    const width = Math.max(1, Math.round(widthCss));
    const height = Math.max(1, Math.round(heightCss));
    const axis = logFrequencyAxis({
      nyquistHz: analysis.maxHz, minHz: analysis.minHz,
      binHz: spectrum.binHz, width, height,
    });
    const columns = aggregateColumns(axis.columns, spectrum.dbfs);
    const range = fftDbRange(spectrum.quantizationFloorDbfs);
    const peakHz = spectrum.peak?.interpolatedHz ?? null;
    const peak = peakHz !== null && peakHz >= analysis.minHz && peakHz <= analysis.maxHz
      ? {
        x: logAxisX(peakHz, analysis.minHz, analysis.maxHz, width),
        dbfs: spectrum.peak!.dbfs,
        label: t('capturePanel.fftPeakLabel', {
          frequency: formatFreq(spectrum.peak!.interpolatedHz),
          dbfs: spectrum.peak!.dbfs.toFixed(1),
        }),
      }
      : null;
    const hover = this.fftHoverX === null
      ? null : this.fftHoverView(spectrum, analysis, this.fftHoverX, width);
    this.fftCanvas.draw({
      palette: this.palette, axis, ticks: fftTickLayout(axis), columns,
      values: spectrum.dbfs, dbTop: range.top, dbBottom: range.bottom,
      peak, hover, message: null,
    });
  }

  private emptyFftAxis(): ReturnType<typeof logFrequencyAxis> {
    return logFrequencyAxis({ nyquistHz: 2, minHz: 1, binHz: 1, width: 1, height: 1 });
  }

  private fftHoverView(
    spectrum: Spectrum, analysis: FftAnalysis, x: number, width: number,
  ): { x: number; label: string } | null {
    if (analysis.minHz === null || analysis.maxHz === null) return null;
    const hz = analysis.minHz *
      (analysis.maxHz / analysis.minHz) ** (Math.min(width, Math.max(0, x)) / width);
    const bin = fftNearestBin(hz, spectrum.binHz, spectrum.dbfs.length);
    if (bin < 0) return null;
    const value = spectrum.dbfs[bin]!;
    return {
      x,
      label: t('capturePanel.fftHover', {
        frequency: formatFreq(bin * spectrum.binHz),
        dbfs: Number.isFinite(value) ? value.toFixed(1) : '-',
      }),
    };
  }

  private wireFft(): void {
    const canvas = this.fftCanvas.el;
    this.el.scroll.addEventListener('scroll', () => {
      if (this.viewMode !== 'fft') return;
      this.dirty = true;
    }, { passive: true });
    const boundsOf = (): FftBounds | null => {
      const analysis = this.fftCache?.analysis ?? null;
      if (analysis === null) return null;
      const live = fftWithBounds(analysis, this.fftConfig.minHz, this.fftConfig.maxHz);
      if (live.minHz === null || live.maxHz === null) return null;
      return { minHz: live.minHz, maxHz: live.maxHz };
    };
    const widthCss = (): number => Math.max(1, this.el.plot.clientWidth);
    const stop = (event: Event): void => {
      if (this.viewMode === 'fft') event.stopPropagation();
    };
    const steal = (event: Event): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    canvas.addEventListener('pointermove', (event) => {
      stop(event);
      if (this.viewMode !== 'fft') return;
      if (this.fftDrag !== null) {
        const bounds = boundsOf();
        if (bounds !== null) {
          this.applyFftBounds(panFftBounds(
            this.fftDrag.bounds, event.clientX - this.fftDrag.x, widthCss(), bounds.maxHz));
        }
        this.dirty = true;
        return;
      }
      const rect = canvas.getBoundingClientRect();
      this.fftHoverX = event.clientX - rect.left;
      this.dirty = true;
    });
    canvas.addEventListener('pointerleave', (event) => {
      stop(event);
      if (this.fftHoverX === null && this.fftDrag === null) return;
      this.fftHoverX = null;
      this.dirty = true;
    });
    canvas.addEventListener('pointerdown', (event) => {
      stop(event);
      if (this.viewMode !== 'fft' || event.button !== 0) return;
      const bounds = boundsOf();
      if (bounds === null) return;
      canvas.setPointerCapture(event.pointerId);
      this.fftDrag = { x: event.clientX, bounds };
    });
    const release = (event: PointerEvent): void => {
      stop(event);
      if (this.fftDrag === null) return;
      this.fftDrag = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      this.renderPanels();
    };
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('dblclick', (event) => { stop(event); });
    canvas.addEventListener('wheel', (event) => {
      stop(event);
      if (this.viewMode !== 'fft') return;
      const bounds = boundsOf();
      if (bounds === null) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, rect.width);
      const x = Math.min(width, Math.max(0, event.clientX - rect.left));
      const anchor = bounds.minHz * (bounds.maxHz / bounds.minHz) ** (x / width);
      const factor = wheelSpanFactor(event.deltaY, {
        isPhysicalWheel: Math.abs(event.deltaY) >= 100, shift: false,
      });
      this.applyFftBounds(zoomFftBounds(bounds, anchor, factor, bounds.maxHz));
    }, { passive: false });
    canvas.addEventListener('keydown', (event) => {
      if (this.viewMode !== 'fft') return;
      const bounds = boundsOf();
      if (bounds === null) return;
      const width = widthCss();
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        steal(event);
        const step = width * (event.shiftKey ? 0.5 : 0.1) *
          (event.key === 'ArrowLeft' ? 1 : -1);
        this.applyFftBounds(panFftBounds(bounds, step, width, bounds.maxHz));
      } else if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '_') {
        steal(event);
        const anchor = Math.sqrt(bounds.minHz * bounds.maxHz);
        const factor = event.key === '+' || event.key === '=' ? Math.SQRT1_2 : Math.SQRT2;
        this.applyFftBounds(zoomFftBounds(bounds, anchor, factor, bounds.maxHz));
      } else if (event.key === '0') {
        steal(event);
        this.resetFftView();
      }
    });
  }

  private setMeasurement(patch: {
    range?: MeasurementRange;
    filter?: number | null;
    add?: readonly { start: number; parameter: MeasurementParameter }[];
    remove?: readonly number[];
  }): MeasurementConfig {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    let next = this.measurementBase(sources);
    if (patch.filter !== undefined) next = selectMeasurementFilter(next, sources, patch.filter);
    if (patch.range !== undefined) next = selectMeasurementRange(next, patch.range);
    for (const item of patch.add ?? []) {
      next = this.withMeasurementRows(next, addMeasurementRow(next.rows, item.start, item.parameter));
    }
    for (const id of patch.remove ?? []) {
      next = this.withMeasurementRows(next, removeMeasurementRow(next.rows, id));
    }
    this.measurementConfig = reconcileMeasurementConfig(next, sources);
    this.renderPanels();
    this.dirty = true;
    return this.measurementConfig;
  }

  private resetMeasurement(): void {
    this.measurementConfig = null;
    this.measurementCache.clear();
    this.dropMeasurementCapture();
    this.captureSessionId += 1;
    this.measurementStats = resetAllMeasurementStats(this.measurementStats);
    this.renderPanels();
    this.dirty = true;
  }

  private resetMeasurementStatsRow(rowId: number): void {
    this.measurementStats = resetMeasurementStatsFor(this.measurementStats, rowId);
    this.refreshMeasurementStats();
  }

  private resetAllMeasurementStatsRows(): void {
    this.measurementStats = resetAllMeasurementStats(this.measurementStats);
    this.refreshMeasurementStats();
  }

  private refreshMeasurementStats(): void {
    this.capturePanel.updateMeasurements(this.measurementView());
    this.dirty = true;
  }

  private applyMeasurementConfig(next: MeasurementConfig): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    this.measurementConfig = reconcileMeasurementConfig(next, sources);
    this.renderPanels();
    this.dirty = true;
  }

  private pickMeasurementFilter(start: number | null): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    this.applyMeasurementConfig(selectMeasurementFilter(this.measurementBase(sources), sources, start));
  }

  private pickMeasurementRange(kind: MeasurementRangeKind): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    const seeded = this.cursors.flatMap((cursor) => {
      const sample = cursor.marker.sample;
      return sample === null || !Number.isFinite(sample) ? [] : [cursor.id];
    });
    const range: MeasurementRange = kind === 'viewport'
      ? { kind: 'viewport', a: null, b: null }
      : kind === 'capture'
        ? { kind: 'capture', a: null, b: null }
        : {
          kind: 'cursors',
          a: base.range.a ?? seeded[0] ?? null,
          b: base.range.b ?? seeded[1] ?? null,
        };
    this.applyMeasurementConfig(selectMeasurementRange(base, range));
  }

  private pickMeasurementCursor(side: 'a' | 'b', cursorId: number | null): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    if (base.range.kind !== 'cursors') return;
    const range: MeasurementRange = side === 'a'
      ? { ...base.range, a: cursorId } : { ...base.range, b: cursorId };
    this.applyMeasurementConfig(selectMeasurementRange(base, range));
  }

  private toggleMeasurementParameter(start: number, parameter: MeasurementParameter): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    const removed = base.rows.rows.find(
      (row) => row.start === start && row.parameter === parameter);
    if (removed !== undefined) {
      this.measurementStats = resetMeasurementStatsFor(this.measurementStats, removed.id);
    }
    this.applyMeasurementConfig(
      this.withMeasurementRows(base, toggleMeasurementRow(base.rows, start, parameter)));
  }

  private async clearMeasurementRows(invoker: HTMLElement | null): Promise<void> {
    const confirmed = await this.confirmDialog.ask({
      title: t('capturePanel.measureClearTitle'),
      body: t('capturePanel.measureClearBody'),
      confirm: t('capturePanel.measureClearConfirm'),
      cancel: t('capturePanel.measureClearCancel'),
    }, invoker);
    if (!confirmed) return;
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    this.measurementStats = resetAllMeasurementStats(this.measurementStats);
    this.applyMeasurementConfig(this.withMeasurementRows(base, clearMeasurementRows(base.rows)));
  }

  private undoMeasurementRows(): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    const rows = undoClearMeasurementRows(base.rows);
    if (rows === base.rows) return;
    this.measurementStats = resetAllMeasurementStats(this.measurementStats);
    this.applyMeasurementConfig(this.withMeasurementRows(base, rows));
  }

  private removeMeasurementRowById(id: number): void {
    const sources = measurementSources(this.busViews, this.captureStore.channelCount);
    const base = this.measurementBase(sources);
    this.measurementStats = resetMeasurementStatsFor(this.measurementStats, id);
    this.applyMeasurementConfig(this.withMeasurementRows(base, removeMeasurementRow(base.rows, id)));
  }

  private cancelMeasurementCapture(): void {
    const entry = this.measurementCapture;
    if (entry === null) return;
    entry.job.cancel();
    this.renderPanels();
    this.dirty = true;
  }

  private restartMeasurementCapture(): void {
    const entry = this.measurementCapture;
    if (entry !== null) entry.job.cancel();
    this.measurementCapture = null;
    this.renderPanels();
    this.dirty = true;
  }

  private dropMeasurementCapture(): void {
    const entry = this.measurementCapture;
    if (entry !== null) entry.job.cancel();
    this.measurementCapture = null;
  }

  // ------------------------------------------------------------------ bus views

  private busCell(b: BusViewState, heightCss: number, showHeight: boolean): BusCell {
    return {
      id: b.id, name: b.name, summary: busSummary(b.spec), color: b.color, heightCss, showHeight,
      ...(b.analogGroup !== undefined ? {
        analog: true,
        gain: analogGainOf(b),
        ...(this.settings.analogTriggers[b.analogGroup * CHANNEL_BANK_SIZE]
          ? {
            trigger: this.settings.analogTriggers[b.analogGroup * CHANNEL_BANK_SIZE]!,
            triggerActive: this.settings.triggerEnableMask &&
              this.settings.triggerSource === 'analog',
          }
          : {}),
      } : {}),
    };
  }

  private busCells(): BusCell[] {
    const cells: BusCell[] = [];
    for (const band of this.analogRowBands) {
      const source = focusedAnalogSource(band);
      const bus = source
        ? this.busViews.find((candidate) => candidate.id === source.busId) : undefined;
      if (!bus) continue;
      cells.push({
        ...this.busCell(bus, band.heightCss, band.sources.length <= 1),
        overlay: this.analogLayout === 'merged',
      });
    }
    return cells;
  }

  private configureAnalogBus(id: string, config: AnalogRowConfiguration): void {
    const bus = this.busViews.find((candidate) => candidate.id === id);
    if (!bus || bus.analogGroup === undefined) return;
    const name = config.name.trim() || `A${bus.analogGroup}`;
    if (name !== bus.name) {
      this.busViews = this.busViews.map((b) => (b.id === id ? { ...b, name } : b));
    }
    this.configureAnalogTrigger(id, config.kind, config.volts);
    this.setAnalogLayout(config.overlay ? 'merged' : 'stacked');
  }

  /** Edit the analog trigger; while the matcher waits the change is applied live, after
   *  a match it is pending configuration for the next acquisition. */
  private configureAnalogTrigger(
    id: string, kind: 'rising' | 'falling' | null, volts: number,
  ): void {
    const bus = this.busViews.find((candidate) => candidate.id === id);
    if (!bus || bus.analogGroup === undefined) return;
    // A level the user sets supersedes the note about one a gain change clamped.
    this.analogLevelClamped = null;
    const start = bus.analogGroup * CHANNEL_BANK_SIZE;
    const gain = analogGainOf(bus);
    const analogTriggers = kind
      ? {
        [start]: {
          kind,
          // The range is the codes 0..255 read at the group's declared gain.
          volts: analogTriggerVolts(kind, clampAnalogVolts(volts, gain), gain),
        },
      }
      : {};
    // Setting a crossing is user intent to arm, like committing a digital edge mode.
    // Removing one leaves the mask as the user set it.
    const autoArms = analogTriggerAutoArms(kind, this.settings.triggerEnableMask);
    this.applySettings({
      ...this.settings,
      ...(autoArms ? { triggerEnableMask: true } : {}),
      ...(kind ? { triggerSource: 'analog' as const } : {}),
      analogTriggers,
    });
  }

  /**
   * Push the current trigger settings into the matcher of a capture that is still
   * waiting. The capture width, retained prefix and output budget are fixed at start;
   * only the conditions change. Once the matcher has matched (or the capture is not
   * running) this is a no-op: the edit then stays pending for the next acquisition,
   * exactly as the panel says.
   */
  /**
   * Reconcile a live trigger-settings edit with the running acquisition.
   *
   * The device matcher is one-shot: it can be retuned while waiting, but after a match
   * only the page's continuous analog detector can follow new conditions. A loop that
   * was started without a trigger cannot begin matching mid-stream, and turning the
   * trigger off must tear the page detector down so a released view cannot re-lock on a
   * condition the matcher never armed.
   */
  private syncActiveTrigger(): void {
    if (!this.running || this.stopping) return;
    const channels = this.store.channelCount;
    if (!isChannelCount(channels)) return;
    const plan = this.triggerPlan(this.settings);
    const conditions = plan.digital
      .filter((condition) => condition.channel < channels)
      .map((condition) => ({
        channel: condition.channel, kind: condition.kind, level: condition.level,
      }));
    const analog = plan.analog
      .filter((trigger) => trigger.start + CHANNEL_BANK_SIZE <= channels)
      .map((trigger) => ({
        start: trigger.start, kind: trigger.kind, level: analogCodeFromVolts(trigger.volts, trigger.gain),
      }));
    const phase: TriggerReconcilePhase = triggerReconcilePhase(this.triggerState);
    const action = reconcileTrigger({
      running: this.running,
      stopping: this.stopping,
      loop: this.captureIsLoop,
      captureArmed: this.captureUsesSoftwareTrigger,
      phase,
      settingsArmed: this.settings.triggerEnableMask &&
        (conditions.length > 0 || analog.length > 0),
    });
    if (action === 'none') return;
    if (this.captureArming) {
      // No stop/start may overlap device.start(); re-evaluate after it settles.
      this.triggerSyncDeferred = true;
      return;
    }
    if (action === 'restart') {
      // Arming cannot begin mid-stream; start a new acquisition with these settings.
      this.restartCaptureForTrigger();
      return;
    }
    if (action === 'disable') {
      this.disableRunningTrigger();
      return;
    }
    const base = this.captureTriggerBase;
    if (!base) return;
    // Keep the display's continuous re-anchor detector on the same condition as the
    // matcher. A source change to digital drops it: digital locks are one-shot. An
    // analog condition the device would reject (wrong board or ADC rate) is left out of
    // the scanner too, so the page cannot re-anchor on a level the matcher never armed.
    const liveAnalog = analog[0];
    const adcRate = this.store.samplerate;
    const analogAllowed = (this.device?.maxChannels ?? 0) >= 32 &&
      adcRate >= 100e6 && 800e6 % adcRate === 0;
    this.triggerRetuneRejected = liveAnalog !== undefined && !analogAllowed;
    if (liveAnalog && analogAllowed) {
      // A matched Loop may switch from a digital one-shot to an analog page detector
      // live: the device matcher stays the record of the match, while the display can
      // follow the new source. The reverse direction drops the scanner and keeps the
      // current lock as a one-shot digital lock.
      if (this.analogScanner) {
        this.analogScanner.setCondition(liveAnalog);
      } else if (this.captureIsLoop && this.loopRetentionLen > 0) {
        this.analogScanner = new AnalogCrossingScanner({
          channels,
          condition: liveAnalog,
          stride: Math.max(1, Math.ceil(this.store.samplerate / 20e6)),
          ...analogTriggerQualification(this.store.samplerate),
        });
        this.loopTriggerSlackSamples = triggerSlackSamples(
          this.loopRetentionLen, this.store.samplerate, bytesPerSampleForChannels(channels));
      }
    } else if (!liveAnalog) {
      this.analogScanner = null;
      this.loopTriggerSlackSamples = 0;
    }
    this.analogCrossings = [];
    // The crossing condition changed; the previous inter-crossing median was measured on
    // another level/slope and must not seed the block readout.
    this.loopPeriodEstimates = [];
    this.loopPeriodSamples = 0;
    this.pendingRelockAbs = null;
    if (this.triggerState === 'triggered' && this.triggerViewLock &&
        this.triggerSampleIndex !== null) {
      // Give the new condition one full window to produce an edge; the quiet-window
      // release then applies if it never does. A digital plan has no scanner, so the
      // lock remains one-shot and is released only when its window leaves retention.
      this.lastAnalogCrossingAbs = this.droppedTotal + this.triggerSampleIndex;
    }
    if (this.triggerState !== 'waiting') return;
    // A page-side transport can answer synchronously; a worker queues the message. Only a
    // definite refusal (the device is still arming) is retried after start resolves.
    if (this.triggerRetuneRejected) {
      // The device's own guard would refuse this edit; keep the current matcher and say
      // so in the panel instead of leaving it looking armed for this acquisition.
      this.triggerRetuneRequested = false;
      return;
    }
    type Retune = (config: Parameters<NonNullable<Device['updateSoftwareTrigger']>>[0]) => boolean | void;
    const update = this.device?.updateSoftwareTrigger as Retune | undefined;
    const applied = update?.({
      channels,
      conditions,
      analog,
      // Same qualification as the start config (the artifact window is fixed by the
      // capture rate; the matcher refuses a different one).
      ...analogTriggerQualification(this.store.samplerate),
      preTriggerSamples: base.preTriggerSamples,
      maxSamples: base.maxSamples,
      searchLimitSamples: base.searchLimitSamples,
      // An analog source keeps the acquisition's Auto window; a retune to a digital
      // source waits in Normal (same rule as the start config). Always explicit: an
      // omitted value keeps the matcher's running deadline, so a switch from analog to
      // digital would otherwise still force.
      autoAfterSamples: triggerAutoAfterSamples({
        mode: this.captureMode,
        analogSource: analog.length > 0 && conditions.length === 0,
        captureWindowSamples: base.autoWindowSamples ?? 0,
      }) ?? Number.POSITIVE_INFINITY,
    });
    this.triggerRetuneRequested = applied === false;
  }

  /**
   * The running capture's trigger was turned off (or lost every live condition) after
   * the matcher may already have fired. The device keeps streaming trigger-free; tear
   * down the page detector and the lock too, so a released view cannot re-lock on a
   * condition the matcher never armed.
   */
  private disableRunningTrigger(memory = false): void {
    if (this.triggerViewLock) this.releaseLoopTrigger();
    this.triggerAutoDisarmed = memory;
    this.triggerSampleIndex = null;
    this.triggerViewPending = false;
    this.pendingRelockAbs = null;
    this.triggerViewLost = false;
    this.triggerViewOffsetStart = 0;
    this.triggerViewOffsetEnd = 0;
    this.analogScanner = null;
    this.analogCrossings = [];
    this.lastAnalogCrossingAbs = Number.NEGATIVE_INFINITY;
    this.loopPeriodEstimates = [];
    this.loopPeriodSamples = 0;
    this.loopTriggerSlackSamples = 0;
    this.loopSwapCursorAbs = 0;
    this.loopLastAnchorStep = 0;
    this.triggerRetuneRejected = false;
    this.triggerRetuneRequested = false;
    this.triggerSyncDeferred = false;
    this.captureUsesSoftwareTrigger = false;
    this.captureTriggerBase = null;
    this.triggerState = 'off';
    if (this.session?.policy.kind === 'triggerLocked') {
      this.session = { ...this.session, policy: { kind: 'follow' } };
    }
    this.renderPanels();
    this.dirty = true;
  }

  /** Stop and start the running capture so a new trigger setting owns it from zero. */
  private restartCaptureForTrigger(): void {
    if (this.triggerRestartPending) {
      // A stop/start is already in flight. Re-evaluate after it settles; the in-flight
      // start may already have read the older settings.
      this.triggerSyncDeferred = true;
      return;
    }
    if (this.captureArming) {
      this.triggerSyncDeferred = true;
      return;
    }
    this.triggerRestartPending = true;
    this.triggerRestartCancelled = false;
    void (async () => {
      try {
        await this.stopCapture('manual');
        if (this.triggerRestartCancelled || this.device === null) {
          // The user cancelled, or a transport teardown removed the device. Leave the
          // capture stopped rather than starting an interactive connect behind their back.
          this.triggerRestartCancelled = false;
          this.triggerSyncDeferred = false;
          return;
        }
        await this.startCapture('manual');
      } finally {
        this.triggerRestartPending = false;
        // A settings edit during this restart's own arming deferred its reconcile; the
        // in-flight start may have read the older settings, so run it now (re-evaluating
        // the current state, not a stored action). This also covers the case where the
        // deferred reconcile asked for another restart while this one was in flight.
        if (this.triggerSyncDeferred && !this.triggerRestartCancelled) {
          this.triggerSyncDeferred = false;
          if (this.running && !this.stopping) this.syncActiveTrigger();
        }
      }
    })();
  }

  /** Live scope controls on an analog bank: V/Div, row height and the 0 V position. */
  private configureBusScope(
    id: string, patch: BusScopePatch, commit: boolean,
  ): void {
    const index = this.busViews.findIndex((bus) => bus.id === id);
    if (index < 0) return;
    const bus = this.busViews[index]!;
    if (bus.analogGroup === undefined) return;
    const next = { ...bus };
    if (patch.voltsPerDiv !== undefined &&
        Number.isFinite(patch.voltsPerDiv) && patch.voltsPerDiv > 0) {
      const from = this.scopeVoltsPerDiv(bus);
      const to = patch.voltsPerDiv;
      if (from !== to && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        this.scopeScaleAnimations.set(bus.id, { from, to, startedAt: performance.now() });
      } else {
        this.scopeScaleAnimations.delete(bus.id);
      }
      next.voltsPerDiv = to;
    }
    if (patch.zeroPosition !== undefined && Number.isFinite(patch.zeroPosition)) {
      next.zeroPosition = Math.min(1, Math.max(0, patch.zeroPosition));
    }
    if (patch.heightCss !== undefined && Number.isFinite(patch.heightCss)) {
      next.heightCss = snapAnalogHeight(patch.heightCss);
    }
    const heightChanged = next.heightCss !== bus.heightCss;
    // Resizing keeps V/div and zero; the division count (and so the range) follows the
    // height. Pin an unset scale first so it is not re-derived from the new height.
    if (heightChanged && next.voltsPerDiv == null) next.voltsPerDiv = this.scopeTargetVoltsPerDiv(bus);
    // Scope geometry is display-only: AnalogFrame contains sample codes, not volts or
    // pixels, so vertical drags must retain the expensive frame cache.
    this.busViews[index] = { ...next };
    // Zero/V-Div previews only need the next canvas frame. Height changes (and the final
    // commit that refreshes the controls) are the only reasons to rebuild row DOM.
    if (heightChanged || commit) this.relayout();
    this.dirty = true;
    if (commit) this.persistWorkspace();
  }

  private syncBankChannels(): void {
    this.normalizeAnalogBanks();
    for (const bus of this.busViews) {
      if (busChannelBank(bus.spec) === null) continue;
      for (const channel of bus.spec.bits) {
        const c = this.channels[channel];
        if (c) c.enabled = true;
      }
    }
  }

  private editBus(id: string): void {
    const bus = this.busViews.find((candidate) => candidate.id === id);
    if (!bus) return;
    // An analog bank's wiring is fixed: MSB-first, the profile scale. Its row dialog owns
    // the name and trigger, so the generic editor (bit order included) is not offered.
    if (bus.analogGroup !== undefined) return;
    // The editor is a dialog over whatever page is shown (DESIGN §5.3), not a panel form.
    this.busPanel.edit(bus, this.busPanelView());
  }

  private addBus(raw: BusViewConfig): string | null {
    const cfg = applyBusBitOrder(raw, this.settings.testMode);
    if (busOutOfWidth(cfg.spec, this.renderChannelCount())) return null;
    if ((this.running || this.stopping) && cfg.analogGroup !== undefined) return null;
    const color = busColor(this.nextBus);
    const id = `bus-${this.nextBus++}`;
    this.busViews.push({ ...cfg, color, id, builder: null, builtFor: null, cache: null });
    if (cfg.analogGroup !== undefined) {
      this.analogGainConfirmed.add(cfg.analogGroup * CHANNEL_BANK_SIZE);
    }
    this.syncBankChannels();
    this.afterChannelChange();
    return id;
  }

  private updateBus(id: string, raw: BusViewConfig, preserveDefaultName = false): boolean {
    const i = this.busViews.findIndex((b) => b.id === id);
    if (i < 0) return false;
    const cfg = applyBusBitOrder(raw, this.settings.testMode);
    if (busOutOfWidth(cfg.spec, this.renderChannelCount())) return false;
    const current = this.busViews[i]!;
    if ((this.running || this.stopping) &&
      (current.analogGroup !== undefined || cfg.analogGroup !== undefined)) return false;
    const next = cloneBusConfig(cfg);
    if (!preserveDefaultName && next.name !== current.name) delete next.usesDefaultName;
    this.busViews[i] = { ...next, color: current.color, id, builder: null, builtFor: null, cache: null };
    if (next.analogGroup !== undefined) {
      this.analogGainConfirmed.add(next.analogGroup * CHANNEL_BANK_SIZE);
    }
    this.syncBankChannels();
    this.afterChannelChange();
    return true;
  }

  private removeBus(id: string): boolean {
    const current = this.busViews.find((bus) => bus.id === id);
    if (!current) return false;
    if (this.stopping && current.analogGroup !== undefined) return false;
    this.busViews = this.busViews.filter((b) => b.id !== id);
    this.afterChannelChange();
    return true;
  }

  /**
   * The Analog button: one click turns the bank's eight inputs into the ADC module's
   * analog channel, another turns it back off. There is no dialog - the wiring (MSB
   * first), volt scale and hidden sources are fixed by the module
   * (HSync adc.rs) - and the sample rates follow from that choice.
   */
  private toggleAnalog(start: number): void {
    // The analog view may change while a capture runs; stopping is the only moment the
    // bus state is left alone. Showing or hiding a bank also changes the trigger plan,
    // which afterChannelChange() retunes or restarts for a waiting matcher.
    if (this.stopping) return;
    if (channelBankIndices(start, this.channels.length).length !== CHANNEL_BANK_SIZE) return;
    if (start / CHANNEL_BANK_SIZE >= this.analogGroups()) return;
    const group = start / CHANNEL_BANK_SIZE;
    const active = this.busViews.some((b) => b.analogGroup === group);
    // Turning a bank off and on again asks for the switch range again: the module may have
    // been changed while the page was not reading it.
    this.analogGainConfirmed.delete(start);
    if (active) {
      // Drop every view claiming this bank: a restored workspace or the assistant may
      // have left more than one, and the button's state is per bank, not per view.
      this.analogGainMemory.set(start, analogGainOf(this.busViews.find((b) => b.analogGroup === group)));
      this.busViews = this.busViews.filter((b) => b.analogGroup !== group);
    } else {
      const color = busColor(this.nextBus);
      const id = `bus-${this.nextBus++}`;
      // The gain is set on the module, so turning the group back on in this session
      // keeps the ratio last declared for it.
      this.busViews.push({
        ...analogBusConfig(start, this.channels.length, color,
          this.analogGainMemory.get(start) ?? ANALOG_GAIN_DEFAULT),
        id, builder: null, builtFor: null, cache: null,
      });
    }
    this.syncBankChannels();
    this.afterChannelChange();
  }

  /**
   * Analog groups available to the view. Only the SLogic32U3 carries the ADC module
   * (four groups, HSync model.rs); a 32-channel capture was necessarily recorded on one.
   * A group exists only while its whole eight-input width is captured.
   *
   * An already active group is always offered, even before a board is connected (the
   * workspace may have restored it) or on a device without the module (adoption drops it
   * on connect), so the Analog button can always turn it back off.
   */
  private analogGroups(): number {
    const width = analogGroupCount(this.renderChannelCount());
    let active = 0;
    for (const bus of this.busViews) {
      if (bus.analogGroup !== undefined) active = Math.max(active, bus.analogGroup + 1);
    }
    return Math.min(width, Math.max(this.deviceAnalogGroups(), active));
  }

  /** Groups the connected device (or a loaded 32-channel capture) can offer. */
  private deviceAnalogGroups(): number {
    if (this.device) return this.deviceHasAnalogModule() ? ANALOG_GROUP_COUNT : 0;
    return this.loadedCapture() && this.channels.length >= 32 ? ANALOG_GROUP_COUNT : 0;
  }

  private deviceHasAnalogModule(): boolean {
    return this.device !== null && (this.device.maxChannels ?? 0) >= 32;
  }

  /**
   * A full aligned eight-channel bank is the converter's data bus, so every view claiming
   * one is brought to the module's fixed definition: MSB first, the profile volt scale at its gain, sources
   * hidden. Legacy workspaces and the assistant may have stored another order or range;
   * the Analog cell must never describe a different reading than the one drawn.
   */
  private normalizeAnalogBanks(): void {
    this.busViews = this.busViews.map((bus) => {
      if (bus.analogGroup === undefined) return bus;
      const start = bus.analogGroup * CHANNEL_BANK_SIZE;
      if (start + CHANNEL_BANK_SIZE > this.channels.length) return bus;
      const fixed = analogBusConfig(start, this.channels.length, bus.color, analogGainOf(bus));
      const same = bus.bitOrder === fixed.bitOrder &&
        bus.fullScaleV === fixed.fullScaleV && bus.offsetV === fixed.offsetV &&
        bus.hideSources === fixed.hideSources && bus.spec.encoding === fixed.spec.encoding &&
        bus.spec.clock === null && bus.spec.bits.join(',') === fixed.spec.bits.join(',');
      if (same) return bus;
      // V/div and the 0 V position are view state: a scale correction keeps them.
      return {
        ...fixed, name: bus.name, id: bus.id, heightCss: bus.heightCss, style: bus.style,
        ...(bus.voltsPerDiv !== undefined && bus.voltsPerDiv !== null ? { voltsPerDiv: bus.voltsPerDiv } : {}),
        ...(bus.zeroPosition !== undefined ? { zeroPosition: bus.zeroPosition } : {}),
        builder: null, builtFor: null, cache: null,
      };
    });
  }

  /** A new capture (or a growing one) invalidates every bus's overview and cache. */
  private resetBusBuilds(): void {
    for (const b of this.busViews) { b.builder = null; b.builtFor = null; b.cache = null; }
  }

  /**
   * Build bus overviews a slice per frame, following a growing capture, so a
   * 2^31-sample capture never blocks the page. One bus at a time; the panel shows progress.
   */
  private pumpBusBuilders(): void {
    if (this.stopping || this.store.length === 0) return;
    // A Repeat composite's length is stable while its contents change behind the frontier;
    // an append-only pyramid would never ingest the replacement and would serve stale
    // analog envelopes. Leave the builders off while the composite is displayed: the
    // bounded live/provisional path in analogFrame reads the composite correctly.
    if (this.repeatComposite && this.storeRef.target === this.repeatComposite) {
      for (const b of this.busViews) {
        if (b.builder || b.builtFor) { b.builder = null; b.builtFor = null; b.cache = null; }
      }
      return;
    }
    const store = this.store;
    for (const b of this.busViews) {
      if (b.builtFor !== store) {
        b.builtFor = store;
        b.cache = null;
        b.builder = validateBusSpec(b.spec, store.channelCount).length ? null
          : new BusBuilder(store, b.spec, store.length, undefined,
            this.captureIsLoop ? this.loopRetentionLen * 2 : store.length);
      }
      if (!b.builder) continue;
      b.builder.setLength(store.length);
      if (b.builder.done) continue;
      const done = b.builder.step(this.running ? 4 : 6);
      // While running, this is new data for the throttled live view; after the capture it
      // is background work whose progress still deserves an immediate frame.
      if (this.running) this.livePending = true;
      else this.dirty = true;
      const now = performance.now();
      if (this.decodersPageShown() && (done || now - this.busPanelAt > 300)) {
        this.busPanelAt = now;
        this.renderPanels();
      }
      return;
    }
  }

  /** The displayed V/Div, easing both the trace and its ruler toward the configured value. */
  private scopeVoltsPerDiv(bus: BusViewState): number {
    const target = this.scopeTargetVoltsPerDiv(bus);
    const animation = this.scopeScaleAnimations.get(bus.id);
    if (!animation || animation.to !== target) return target;
    const frame = scopeScaleAt(animation.from, animation.to, animation.startedAt, performance.now());
    if (frame.done) this.scopeScaleAnimations.delete(bus.id);
    else this.dirty = true;
    return frame.value;
  }

  /** One transparent drag/wheel ruler on the right edge of every analog row. */
  private syncScopeBars(): void {
    const active = new Set<string>();
    for (const box of this.stack.boxes()) {
      if (box.spec.kind !== 'analog' || box.spec.bus === undefined) continue;
      const bus = this.busViews[box.spec.bus];
      if (!bus || bus.analogGroup === undefined) continue;
      active.add(bus.id);
      let bar = this.scopeBars.get(bus.id);
      if (!bar) {
        bar = document.createElement('div');
        bar.className = 'scope-scale-bar';
        bar.dataset.busId = bus.id;
        bar.tabIndex = 0;
        bar.setAttribute('role', 'slider');
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        bar.setAttribute('aria-orientation', 'vertical');
        const grip = document.createElement('div');
        grip.className = 'scope-scale-grip';
        grip.setAttribute('aria-hidden', 'true');
        bar.appendChild(grip);
        bar.addEventListener('pointerdown', (event) => this.dragScopeBar(event, bar!));
        bar.addEventListener('wheel', (event) => this.wheelScopeBar(event, bar!), { passive: false });
        bar.addEventListener('dblclick', (event) => this.resetScopeBar(event, bar!));
        bar.addEventListener('contextmenu', (event) => this.scopeBarMenu(event, bar!));
        bar.addEventListener('keydown', (event) => this.keyScopeBar(event, bar!));
        this.scopeHost.appendChild(bar);
        this.scopeBars.set(bus.id, bar);
      }
      bar.style.top = `${box.top}px`;
      bar.style.height = `${box.band}px`;
      const label = t('bus.scaleBarTip');
      if (bar.title !== label) bar.title = label;
      if (bar.getAttribute('aria-label') !== label) bar.setAttribute('aria-label', label);

      const zeroPosition = Math.min(1, Math.max(0, bus.zeroPosition ?? 0.5));
      if (bar.getAttribute('aria-valuenow') !== String(Math.round(zeroPosition * 100))) {
        bar.setAttribute('aria-valuenow', String(Math.round(zeroPosition * 100)));
      }
      const valueText = `${Math.round(zeroPosition * 100)}%, ${this.scopeTargetVoltsPerDiv(bus)} ${t('bus.voltsPerDiv')}`;
      if (bar.getAttribute('aria-valuetext') !== valueText) {
        bar.setAttribute('aria-valuetext', valueText);
      }
      const perDiv = this.scopeVoltsPerDiv(bus);
      const geometry = scopeGeometry(box.top, box.band, perDiv, zeroPosition);
      const trigger = this.settings.triggerSource === 'analog' && this.settings.triggerEnableMask
        ? this.settings.analogTriggers?.[bus.analogGroup * CHANNEL_BANK_SIZE] : undefined;
      if (!trigger) {
        const drag = this.scopeTriggers.get(bus.id);
        if (drag) { drag.remove(); this.scopeTriggers.delete(bus.id); }
        continue;
      }
      const y = geometry.yVolts(trigger.volts);
      let drag = this.scopeTriggers.get(bus.id);
      if (!drag) {
        drag = document.createElement('div');
        drag.className = 'scope-trigger-drag';
        drag.dataset.busId = bus.id;
        drag.title = t('bus.triggerDragTip');
        drag.setAttribute('aria-label', drag.title);
        drag.setAttribute('role', 'slider');
        drag.setAttribute('aria-orientation', 'vertical');
        drag.tabIndex = 0;
        drag.addEventListener('pointerdown', (event) => this.dragScopeTrigger(event, drag!));
        drag.addEventListener('wheel', (event) => this.wheelScopeBar(event, drag!), { passive: false });
        drag.addEventListener('keydown', (event) => this.keyScopeTrigger(event, drag!));
        // The marker covers the ruler grip at its level. A double-click there means the
        // same thing as on the ruler, not the plot's time zoom it would otherwise reach.
        drag.addEventListener('dblclick', (event) => {
          const bar = this.scopeBars.get(bus.id);
          if (bar) this.resetScopeBar(event, bar);
        });
        this.scopeHost.appendChild(drag);
        this.scopeTriggers.set(bus.id, drag);
      }
      // Exactly the ruler's own visibility rule (`overlay.drawAnalog`): the triangle,
      // dashed line and R/F chip appear and disappear together.
      const visible = trigger.volts >= geometry.bottomV && trigger.volts <= geometry.topV;
      drag.hidden = !visible;
      drag.style.top = `${Math.round(y) - 6}px`;
      // The level's nominal range is ±16 V / G at the group's declared gain.
      const half = String(analogHalfRangeV(analogGainOf(bus)));
      if (drag.getAttribute('aria-valuemax') !== half) {
        drag.setAttribute('aria-valuemin', `-${half}`);
        drag.setAttribute('aria-valuemax', half);
      }
      drag.setAttribute('aria-valuenow', trigger.volts.toFixed(4));
      drag.setAttribute('aria-valuetext', `${trigger.volts.toFixed(3)} V`);
    }
    for (const [id, bar] of this.scopeBars) {
      if (active.has(id)) continue;
      bar.remove();
      this.scopeBars.delete(id);
    }
    for (const [id, drag] of this.scopeTriggers) {
      if (active.has(id)) continue;
      drag.remove();
      this.scopeTriggers.delete(id);
    }
    for (const id of this.scopeScaleAnimations.keys()) {
      if (!active.has(id)) this.scopeScaleAnimations.delete(id);
    }
  }

  private dragScopeBar(event: PointerEvent, bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    // A secondary button opens the ruler's menu (`contextmenu`), never a zero drag.
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    // Home only works on a focused ruler; a drag is the natural way to focus it.
    bar.focus({ preventScroll: true });
    const startY = event.clientY;
    const start = bus.zeroPosition ?? 0.5;
    const height = scopeGeometry(0, bar.offsetHeight, this.scopeTargetVoltsPerDiv(bus), start).innerHeight;
    let last = start;
    const move = (ev: PointerEvent): void => {
      last = Math.min(1, Math.max(0, start + (ev.clientY - startY) / height));
      this.configureBusScope(bus.id, { zeroPosition: last }, false);
    };
    const finish = (commit: boolean): void => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      // A browser-cancelled gesture is not a user edit: put the preview back.
      this.configureBusScope(bus.id, { zeroPosition: commit ? last : start }, commit);
    };
    const up = (): void => finish(true);
    const cancel = (): void => finish(false);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up, { once: true });
    document.addEventListener('pointercancel', cancel, { once: true });
  }

  private resetScopeBar(event: MouseEvent | KeyboardEvent, bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    // Display-only reset: recenter 0 V and restore the gain's default scale (10 V/div at
    // 1x). The usual writer keeps the spatial zoom animation and one persisted commit.
    this.configureBusScope(bus.id, {
      voltsPerDiv: this.scopeDefaultVoltsPerDiv(bus), zeroPosition: 0.5,
    }, true);
  }

  /**
   * Vertical autoset (DESIGN.md §5.2): fit the visible window's codes into ~80% of the
   * row's divisions with the finest 1-2-5 step and centre them. View state only - never
   * the device - so it is allowed while a capture runs. It reads the frame the row draws
   * (cached per window), so its cost is O(width). Nothing visible: the gain's default.
   */
  private autosetScope(bus: BusViewState): void {
    const view = this.stack.view;
    const store = this.store;
    const valid = store.length > 0 && validateBusSpec(bus.spec, store.channelCount).length === 0;
    const range = valid
      ? analogFrameRange(analogFrame(store, bus, view.start, view.end, view.widthPx, this.running,
        this.analogNoiseFilter))
      : null;
    const gain = analogGainOf(bus);
    const fullScaleV = bus.fullScaleV ?? analogSpan(gain).fullScaleV;
    const steps = 2 ** bus.spec.bits.length - 1;
    const volts = (code: number): number => bus.offsetV + (code / steps) * fullScaleV;
    const next = scopeAutoset(
      range ? volts(range.min) : Number.NaN, range ? volts(range.max) : Number.NaN,
      scopeRowDivisions(this.scopeBandHeight(bus)), analogVoltsPerDivValues(gain),
      this.scopeDefaultVoltsPerDiv(bus),
    );
    // The usual writer: the scale change animates and the ruler shows the new V/div.
    this.configureBusScope(bus.id, next, true);
  }

  private scopeBarMenu(event: MouseEvent, bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    openScopeMenu(event.clientX, event.clientY, bar, this.scopeMenuItems(bus));
  }

  private openScopeMenuAt(bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    const rect = bar.getBoundingClientRect();
    openScopeMenu(rect.right, rect.top + rect.height / 2, bar, this.scopeMenuItems(bus));
  }

  private scopeMenuItems(bus: BusViewState): ScopeMenuItem[] {
    const id = bus.id;
    const current = (): BusViewState | undefined => this.busViews.find((candidate) => candidate.id === id);
    const items: ScopeMenuItem[] = [
      {
        label: t('bus.autoset'), hint: 'A',
        onPick: () => { const b = current(); if (b) this.autosetScope(b); },
      },
      {
        label: t('bus.resetScale'), hint: 'Home',
        onPick: () => {
          const b = current();
          if (b) this.configureBusScope(b.id, { voltsPerDiv: this.scopeDefaultVoltsPerDiv(b), zeroPosition: 0.5 }, true);
        },
      },
      {
        label: t(this.analogLayout === 'merged' ? 'bus.layoutStacked' : 'bus.layoutMerged'),
        hint: '',
        onPick: () => this.setAnalogLayout(this.analogLayout === 'merged' ? 'stacked' : 'merged'),
      },
      {
        label: t('references.save'), hint: '',
        onPick: () => { const b = current(); if (b) this.saveReference(b); },
      },
    ];
    const hiddenBuses = this.hiddenAnalogSources();
    for (const trace of this.references) {
      if (trace.busId !== id) continue;
      items.push({
        label: t('references.remove'),
        hint: hiddenBuses.has(trace.busId) ? t('references.hidden') : trace.label,
        onPick: () => this.removeReference(trace.id),
      });
    }
    for (const entry of this.referenceEntries) {
      if (entry.available || entry.trace.busId === id) continue;
      items.push({
        label: t('references.removeNamed', { label: entry.trace.label }),
        hint: t('references.unavailable'),
        onPick: () => this.removeReference(entry.trace.id),
      });
    }
    return items;
  }

  private wheelScopeBar(event: WheelEvent, bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    // Ctrl zooms time and Shift pans it; those gestures belong to the plot, not V/Div.
    if (event.ctrlKey || event.shiftKey || event.deltaY === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const current = this.scopeTargetVoltsPerDiv(bus);
    const next = nextScopeVoltsPerDiv(current, event.deltaY < 0 ? -1 : 1,
      analogVoltsPerDivValues(analogGainOf(bus)));
    if (next === current) return;
    this.configureBusScope(bus.id, { voltsPerDiv: next }, false);
    // Trackpad momentum may deliver dozens of events. Animate each target, but rebuild
    // the controls and write the workspace once the wheel gesture settles.
    if (this.scopeWheelPersist !== null) window.clearTimeout(this.scopeWheelPersist);
    this.scopeWheelPersist = window.setTimeout(() => {
      this.scopeWheelPersist = null;
      this.configureBusScope(bus.id, {}, true);
    }, 180);
  }

  private keyScopeBar(event: KeyboardEvent, bar: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === bar.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault();
      event.stopPropagation();
      this.openScopeMenuAt(bar);
      return;
    }
    if (event.key === 'Home') {
      this.resetScopeBar(event, bar);
      return;
    }
    if ((event.key === 'a' || event.key === 'A') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      this.autosetScope(bus);
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const delta = (event.key === 'ArrowUp' ? -1 : 1) * (event.shiftKey ? 0.1 : 0.02);
      const zeroPosition = Math.min(1, Math.max(0, (bus.zeroPosition ?? 0.5) + delta));
      this.configureBusScope(bus.id, { zeroPosition }, true);
      return;
    }
    if (event.key !== '+' && event.key !== '=' && event.key !== '-') return;
    event.preventDefault();
    const current = this.scopeTargetVoltsPerDiv(bus);
    const next = nextScopeVoltsPerDiv(current, event.key === '-' ? 1 : -1,
      analogVoltsPerDivValues(analogGainOf(bus)));
    if (next !== current) this.configureBusScope(bus.id, { voltsPerDiv: next }, true);
  }

  private keyScopeTrigger(event: KeyboardEvent, drag: HTMLDivElement): void {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const bus = this.busViews.find((candidate) => candidate.id === drag.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    const trigger = this.settings.analogTriggers[bus.analogGroup * CHANNEL_BANK_SIZE];
    if (!trigger) return;
    event.preventDefault();
    // One converter code (LSB / G), or with Shift 1 V / G (about 8 codes).
    const gain = analogGainOf(bus);
    const step = event.shiftKey ? 1 / gain : analogVoltsPerCode(gain);
    const volts = trigger.volts + (event.key === 'ArrowUp' ? step : -step);
    this.configureAnalogTrigger(bus.id, trigger.kind, volts);
  }

  private dragScopeTrigger(event: PointerEvent, drag: HTMLDivElement): void {
    const bus = this.busViews.find((candidate) => candidate.id === drag.dataset.busId);
    if (!bus || bus.analogGroup === undefined) return;
    const start = bus.analogGroup * CHANNEL_BANK_SIZE;
    const trigger = this.settings.analogTriggers[start];
    if (!trigger) return;
    event.preventDefault();
    event.stopPropagation();
    drag.focus({ preventScroll: true });
    const startY = event.clientY;
    const startVolts = trigger.volts;
    const gain = analogGainOf(bus);
    // A V/div animation may still be easing when the handle is grabbed. Re-read the
    // displayed scale for every move so the drag follows the ruler the user can see,
    // instead of a stale snapshot taken at pointerdown.
    const row = this.scopeBars.get(bus.id);
    const top = row?.offsetTop ?? 0;
    const band = row?.offsetHeight ?? 120;
    const zeroPosition = bus.zeroPosition ?? 0.5;
    const originalSettings = this.settings;
    const originalTriggerState = this.triggerState;
    const originalTriggerSample = this.triggerSampleIndex;
    const wasRunning = this.running;
    let last = startVolts;
    const move = (ev: PointerEvent): void => {
      const perDiv = this.scopeVoltsPerDiv(bus);
      const startTraceY = scopeGeometry(top, band, perDiv, zeroPosition).yVolts(startVolts);
      const atY = startTraceY + (ev.clientY - startY);
      last = clampAnalogVolts(scopeVoltsAtY(atY, top, band, perDiv, zeroPosition), gain);
      // Volts-only preview: bypassing applySettings avoids panel/layout churn. Do not add
      // rate/width/mode/retention edits here; those need its running-capture guards.
      const next = this.clampSettings({
        ...this.settings,
        triggerSource: 'analog',
        analogTriggers: {
          [start]: { kind: trigger.kind, volts: analogTriggerVolts(trigger.kind, last, gain) },
        },
      });
      if (!this.running && !this.stopping && triggerSettingsChanged(this.settings, next)) {
        this.triggerState = 'off';
        this.clearTriggerSample();
      }
      const triggerChanged = triggerSettingsChanged(this.settings, next);
      this.settings = next;
      if (triggerChanged) this.syncActiveTrigger();
      this.dirty = true;
    };
    const finish = (commit: boolean): void => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', cancel);
      if (!commit) {
        // A browser-cancelled gesture is not a user edit: restore the level (and, when
        // idle, the trigger state the preview may have cleared). During a run T and the
        // lock belong to the live matcher and retention may have shifted them under the
        // gesture, so they are never restored here; the matcher is retuned to the level
        // the UI now shows.
        const restored = triggerSettingsChanged(this.settings, originalSettings);
        this.settings = originalSettings;
        if (!wasRunning) {
          this.triggerState = originalTriggerState;
          this.triggerSampleIndex = originalTriggerSample;
        }
        if (restored) this.syncActiveTrigger();
      }
      this.relayout();
      this.renderPanels();
      if (commit) this.persistWorkspace();
    };
    const up = (): void => finish(true);
    const cancel = (): void => finish(false);
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up, { once: true });
    document.addEventListener('pointercancel', cancel, { once: true });
  }

  private analogScopeView(bv: BusViewState): AnalogScopeView | undefined {
    if (bv.analogGroup === undefined) return undefined;
    const analogTrigger = this.settings.triggerEnableMask &&
      this.settings.triggerSource === 'analog'
      ? this.settings.analogTriggers?.[bv.analogGroup * CHANNEL_BANK_SIZE] : undefined;
    return {
      voltsPerDiv: this.scopeVoltsPerDiv(bv),
      tickVoltsPerDiv: this.scopeTargetVoltsPerDiv(bv),
      voltsPerDivUnit: t('bus.voltsPerDiv'),
      zeroPosition: Math.min(1, Math.max(0, bv.zeroPosition ?? 0.5)),
      offsetV: bv.offsetV,
      fullScaleV: bv.fullScaleV ?? analogSpan(analogGainOf(bv)).fullScaleV,
      ...(analogTrigger ? {
        triggerVolts: analogTrigger.volts,
        triggerKind: analogTrigger.kind,
      } : {}),
    };
  }

  private analogTrace(
    bv: BusViewState, scope: AnalogScopeView | undefined,
  ): AnalogTraceView {
    const store = this.store;
    const view = this.stack.view;
    const valid = store.length > 0 && validateBusSpec(bv.spec, store.channelCount).length === 0;
    const frame: AnalogFrame = valid
      ? analogFrame(store, bv, view.start, view.end, view.widthPx, this.running, this.analogNoiseFilter)
      : { kind: 'empty', reason: 'no-capture' };
    const analogBank = bv.analogGroup !== undefined;
    const range = busYRange(bv);
    return {
      frame,
      yMin: range.min,
      yMax: range.max,
      color: bv.color,
      // A combinational bus holds its value between bit changes: steps are the truth.
      // An ADC row is sampled analog data, so it gets a smooth reconstruction instead.
      style: analogBank ? 'line' : bv.spec.clock ? bv.style : 'step',
      ...(analogBank ? { smooth: true } : {}),
      ...(scope ? { scope } : {}),
    };
  }

  private drawBusRows(
    boxes: readonly RowBox[], tint: readonly RegionTint[] | null,
  ): void {
    const store = this.store;
    const busesById = new Map(this.busViews.map((bus) => [bus.id, bus]));
    const noteOf = (frame: AnalogFrame): string => frame.kind !== 'empty' ? ''
      : frame.reason === 'live' ? t('bus.liveNote')
        : store.length > 0 ? t('bus.badChannels') : '';
    const hidden = this.hiddenAnalogSources();
    const analogRows: { band: AnalogBand; box: RowBox }[] = [];
    let analogIndex = 0;
    for (const box of boxes) {
      if (box.spec.kind !== 'analog') continue;
      const band = this.analogRowBands[analogIndex];
      analogIndex += 1;
      if (!band) continue;
      analogRows.push({ band, box });
    }
    const persistenceFrames = this.effectivePersistenceFrames();
    const commitsTrail = this.persistencePendingKey !== null && store.length > 0;
    this.syncPersistenceTrail(analogRows, hidden);
    for (const { band, box } of analogRows) {
      // The analog row is a renderer row with a trace in it; cover it first, then carry
      // the Repeat two-wave tint across it like every other row.
      this.overlay.fillLane(box.top, box.height);
      if (tint) this.overlay.drawRegionTintOverlay(tint, [{ top: box.top, band: box.band }]);
      const scopes = new Map<string, AnalogScopeView | undefined>();
      const scopeOf = (bus: BusViewState): AnalogScopeView | undefined => {
        if (!scopes.has(bus.id)) scopes.set(bus.id, this.analogScopeView(bus));
        return scopes.get(bus.id);
      };
      const traces: AnalogTraceView[] = [];
      const visible = hidden.size === 0
        ? band.sources : band.sources.filter((source) => !hidden.has(source.busId));
      for (const source of visible) {
        const bus = busesById.get(source.busId);
        if (!bus) continue;
        traces.push(this.analogTrace(bus, scopeOf(bus)));
      }
      const references = this.referenceViews(visible);
      const focused = focusedAnalogSource(band);
      const focusedBus = focused ? busesById.get(focused.busId) : undefined;
      const scope = focusedBus ? scopeOf(focusedBus) : undefined;
      const first = traces[0];
      const allHidden = band.sources.length > 0 && visible.length === 0;
      const note = allHidden ? t('bus.allHiddenNote')
        : first === undefined ? ''
          : traces.length === 1 || traces.every((trace) => trace.frame.kind === 'empty')
            ? noteOf(first.frame) : '';
      const labels = band.sources.length === 1 && focusedBus && first
        ? { top: busLabel(focusedBus, first.yMax), bottom: busLabel(focusedBus, first.yMin) }
        : undefined;
      const trail = this.persistenceTrail.trailOf(band.id, persistenceFrames, commitsTrail);
      // The measurement readouts live on the waveform like a scope's on-trace boxes.
      // They stay while any panel page is open; only a non-time view hides them.
      const measurements = this.measurementChipsWanted()
        ? band.sources.flatMap((source) => this.measurementChips.get(source.start) ?? [])
        : [];
      const view: AnalogBandView = {
        top: box.top, band: box.band, traces,
        ...(trail === undefined ? {} : { trail }),
        ...(references.length > 0 ? { references } : {}),
        ...(scope ? { scope } : {}),
        ...(labels ? { labels } : {}),
        ...(note ? { note } : {}),
        ...(measurements.length > 0 ? { measurements } : {}),
      };
      this.overlay.drawAnalog(view);
    }
    this.settlePersistenceCommit(commitsTrail, analogRows);
  }

  private persistenceLoop(): boolean {
    return this.captureIsLoop || this.settings.mode === 'loop';
  }

  private effectivePersistenceFrames(): PersistenceFrames {
    return effectivePersistence(this.persistenceFrames, this.persistenceLoop());
  }

  private persistenceView(): PersistencePanelView {
    return {
      frames: this.persistenceFrames,
      effective: this.effectivePersistenceFrames(),
      loop: this.persistenceLoop(),
      clear: this.persistenceClearReason,
    };
  }

  private persistenceSources(
    band: AnalogBand, hidden: ReadonlySet<string>,
  ): PersistenceSourceKey[] {
    const sources: PersistenceSourceKey[] = [];
    for (const source of band.sources) {
      const bus = this.busViews.find((candidate) => candidate.id === source.busId);
      if (!bus) continue;
      sources.push({
        busId: bus.id,
        gain: analogGainOf(bus),
        fullScaleV: bus.fullScaleV ?? null,
        voltsPerDiv: this.scopeTargetVoltsPerDiv(bus),
        zeroPosition: Math.min(1, Math.max(0, bus.zeroPosition ?? 0.5)),
        offsetV: bus.offsetV,
        color: bus.color,
        visible: !hidden.has(bus.id),
      });
    }
    return sources;
  }

  private syncPersistenceTrail(
    rows: readonly { band: AnalogBand; box: RowBox }[], hidden: ReadonlySet<string>,
  ): void {
    const view = this.stack.view;
    const frames = this.effectivePersistenceFrames();
    const result = this.persistenceTrail.sync({
      frames,
      width: this.overlay.widthCss,
      dpr: globalThis.devicePixelRatio || 1,
      viewportStart: view.start,
      viewportEnd: view.end,
      analogLayout: this.analogLayout,
      samplerate: this.store.samplerate,
      event: this.persistenceClearEvent,
      bands: frames === 0 ? [] : rows.map(({ band, box }): PersistenceBandSpec => ({
        id: band.id,
        top: box.top,
        height: box.band,
        sources: this.persistenceSources(band, hidden),
      })),
    });
    this.persistenceClearEvent = 'none';
    const reason = result.reasons[result.reasons.length - 1];
    if (reason !== undefined) this.persistenceClearReason = reason;
    if (result.reallocated || result.removed.length > 0) this.persistenceLatched = true;
  }

  private settlePersistenceCommit(
    committed: boolean, rows: readonly { band: AnalogBand }[],
  ): void {
    if (this.persistencePendingKey === null) return;
    this.persistencePendingKey = null;
    if (!committed) return;
    for (const { band } of rows) this.persistenceTrail.commit(band.id);
    this.persistenceClearReason = null;
  }

  private submitPersistenceWave(reason: CaptureStopReason): void {
    const waveKey = acquisitionWaveKey(this.captureSessionId, this.captureWaveGeneration);
    const commit = shouldCommitPersistence({
      enabled: this.effectivePersistenceFrames() > 0,
      loop: this.persistenceLoop(),
      reason: this.captureAbort === null ? reason : 'error',
      samples: this.captureStore.length,
      missed: this.triggerState === 'not-found',
      viewMode: this.viewMode,
      visible: true,
      waveKey,
      lastWaveKey: this.persistenceLastWaveKey,
    });
    if (!commit) return;
    this.persistenceLastWaveKey = waveKey;
    this.persistencePendingKey = waveKey;
  }

  private clearPersistence(event: PersistenceClearEvent): void {
    if (event === 'none') return;
    this.persistenceClearEvent = event;
    this.persistenceClearReason = event;
    this.persistencePendingKey = null;
    this.dirty = true;
  }

  private setPersistence(raw: unknown): void {
    const next = persistenceOf(raw);
    if (next === this.persistenceFrames) return;
    this.persistenceFrames = next;
    this.persistenceClearReason = null;
    if (next === 0) this.persistenceTrail.releaseAll();
    this.renderPanels();
    this.dirty = true;
  }

  private persistenceSignatureValue(): string {
    return persistenceSignature(this.effectivePersistenceFrames(), this.persistenceTrail.views());
  }

  private applySettings(s: CaptureSettings): void {
    if (s.samplerate !== this.settings.samplerate) this.samplerateExplicit = true;
    // Clamp first (the rate may hit a ceiling), then carry the duration across a mode or
    // rate change at the rate the capture will actually use.
    const next = carryCaptureDuration(this.settings, this.clampSettings(s));
    if (s.samplerate !== this.settings.samplerate) {
      // The user's own pick: it supersedes the analog memory and the last note.
      this.analogRateMemory = analogRateUserEdit(this.analogRateMemory, next.samplerate);
      this.rateChange = null;
    } else if (next.samplerate !== this.settings.samplerate) {
      // Another edit (the width) changed the rate: say so, and keep the analog memory
      // tracking the rate the app chose.
      const isAnalog = analogBankActive(this.busViews, next.channels);
      const after = analogRateAfterClamp(this.analogRateMemory, {
        wasAnalog: isAnalog, isAnalog, rateBefore: this.settings.samplerate,
        rateAfter: next.samplerate, restoring: false,
      });
      this.analogRateMemory = after.memory;
      this.rateChange = after.note;
    }
    const testModeChanged = next.testMode !== this.settings.testMode;
    const triggerChanged = triggerSettingsChanged(this.settings, next);
    if (!this.running && !this.stopping && triggerChanged) {
      this.triggerState = 'off';
      this.clearTriggerSample();
      this.dirty = true;
    }
    // Loop is continuous, so its retention window can follow a Duration edit on the very
    // next frame. Rate and width edits are capture configuration (the running store cannot
    // be reinterpreted); carryCaptureDuration also changes loopSamples when it rescales
    // for a rate, which must not be applied to the old-rate store.
    const liveLoopWindow = this.running && this.captureIsLoop &&
      next.loopSamples !== this.settings.loopSamples &&
      next.samplerate === this.settings.samplerate &&
      next.channels === this.settings.channels;
    if (liveLoopWindow) {
      const capture = this.captureStore;
      const storeChannels = isChannelCount(capture.channelCount)
        ? capture.channelCount : next.channels;
      this.loopRetentionLen = clampLoopSamples(next.loopSamples, storeChannels);
      // The carried slack is derived from the window; keep the two in step.
      this.loopTriggerSlackSamples = this.analogScanner
        ? triggerSlackSamples(this.loopRetentionLen, capture.samplerate,
          bytesPerSampleForChannels(storeChannels))
        : 0;
      // The DurationWindow changed size: re-clamp the user's ViewWindow into it. The
      // trigger lock, T and the local roll are untouched.
      if (this.triggerViewLock) this.clampLockView();
      this.enforceLoopRetention(capture);
      this.resetBusBuilds();
    }
    this.settings = next;
    if (triggerChanged) this.syncActiveTrigger();
    if (testModeChanged) {
      // Auto bit order follows the mode (MSB on live input, LSB on test patterns). A bus
      // whose bits shifted needs its pyramid rebuilt; unchanged buses keep their builder.
      // Analog banks are pinned to msb for real input; built-in LSB-first test patterns
      // are not a supported analog voltage/trigger source (the Advanced panel says so).
      this.busViews = this.busViews.map((bus) => {
        const oriented = applyBusBitOrder(bus, next.testMode);
        return oriented === bus ? bus : { ...oriented, builder: null, builtFor: null, cache: null };
      });
    }
    this.reconcileEdgeChannels();
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
    // A width/rate/test-mode edit can change whether an analog group is active; keep
    // the ADC clock in step without waiting for the next capture.
    void this.syncAdcClock();
  }

  /** Commit one channel settings dialog draft. Name and colour stay editable during
   * capture; trigger modes reconcile live with the running acquisition (see
   * `syncActiveTrigger`). */
  private configureChannel(channel: number, config: ChannelConfiguration): void {
    const current = this.channels[channel];
    if (!current) return;
    const name = config.name.trim() || defaultChannelName(channel);
    this.channels[channel] = { ...current, name, color: config.color };

    // A name-only edit must not touch the trigger detector: it would reset crossing
    // continuity and can release a held lock for no reason.
    const editable = !this.stopping;
    if (editable) {
      const previous = this.settings.triggerModes[channel] ?? DEFAULT_TRIGGER_MODE;
      const triggerModes = { ...this.settings.triggerModes, [channel]: config.mode };
      const triggerConditions = modesToConditions(triggerModes);
      const first = triggerConditions[0] ?? {
        channel, kind: 'level' as const, level: 1 as const,
      };
      const autoArms = edgeTriggerAutoArms(previous, config.mode, this.settings.triggerEnableMask);
      // One trigger family at a time (P0): committing a digital condition makes digital the
      // source, exactly as committing an analog level makes analog the source.
      const digitalCommitted = previous !== config.mode && config.mode !== DEFAULT_TRIGGER_MODE;
      const next = this.clampSettings({
        ...this.settings, triggerModes, triggerConditions,
        triggerChannel: first.channel, triggerKind: first.kind, triggerLevel: first.level,
        ...(autoArms ? { triggerEnableMask: true } : {}),
        ...(digitalCommitted ? { triggerSource: 'digital' as const } : {}),
      });
      const triggerChanged = triggerSettingsChanged(this.settings, next);
      if (!this.running && triggerChanged) {
        this.triggerState = 'off';
        this.clearTriggerSample();
      }
      this.settings = next;
      if (triggerChanged) this.syncActiveTrigger();
    }

    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
    this.dirty = true;
  }

  private analogRowSpecs(): RowSpec[] {
    const entries = this.analogRowEntries();
    const byBusId = new Map(entries.map((entry) => [entry.source.busId, entry]));
    const bands = this.analogBandsFor(entries);
    this.analogRowBands = bands;
    return analogRowProjection(bands, (busId) => byBusId.get(busId) ?? null)
      .map((row) => ({ kind: 'analog', channel: row.channel, heightCss: row.heightCss, bus: row.bus }));
  }

  private analogBandsFor(entries: readonly AnalogRowEntry[]): AnalogBand[] {
    if (this.analogLayout !== 'merged') {
      return analogBands('stacked', entries.map((entry) => entry.source), null);
    }
    const merged = analogBands('merged',
      entries.filter((entry) => entry.source.group >= 0).map((entry) => entry.source),
      this.analogFocusId);
    const bands: AnalogBand[] = [];
    let placed = false;
    for (const entry of entries) {
      if (entry.source.group >= 0) {
        if (placed) continue;
        bands.push(...merged);
        placed = true;
        continue;
      }
      bands.push(...analogBands('stacked', [entry.source], null));
    }
    return bands;
  }

  private pruneAnalogFocus(): void {
    const valid = new Set(this.analogRowEntries()
      .filter((entry) => entry.source.group >= 0)
      .map((entry) => entry.source.busId));
    const pruned = pruneAnalogState(
      { focusedId: this.analogFocusId, hidden: this.analogHidden }, valid);
    this.analogFocusId = pruned.focusedId;
    this.analogHidden = pruned.hidden;
  }

  private mergedAnalogSources(): readonly AnalogBandSource[] {
    if (this.analogLayout !== 'merged') return [];
    return this.analogRowBands.find((band) => band.id === MERGED_ANALOG_BAND_ID)?.sources ?? [];
  }

  private hiddenAnalogSources(): ReadonlySet<string> {
    return this.analogLayout === 'merged' ? this.analogHidden : EMPTY_ANALOG_HIDDEN;
  }

  private voltageCursor(): CursorLine | null {
    const active = this.activeCursor();
    if (active !== null && active.marker.sample !== null) return active;
    return this.cursors.find((cursor) => cursor.marker.sample !== null) ?? null;
  }

  private analogCursorVoltages(
    sources: readonly AnalogBandSource[],
  ): Map<string, CursorVoltagePoint> {
    const cursor = this.voltageCursor();
    const inputs: CursorVoltageSource[] = [];
    for (const source of visibleAnalogSources(sources, this.hiddenAnalogSources())) {
      const bus = this.busViews.find((candidate) => candidate.id === source.busId);
      if (bus === undefined) continue;
      inputs.push({
        busId: source.busId, name: source.name, color: source.color,
        bits: bus.spec.bits, group: source.group, gain: source.gain,
      });
    }
    const points = this.analogVoltages.project(
      this.captureStore.length > 0 ? this.captureStore : null, inputs,
      { sample: cursor?.marker.sample ?? null, previousWave: this.repeatShowingFront,
        noiseFilter: this.analogNoiseFilter });
    return new Map(points.map((point) => [point.busId, point]));
  }

  private analogStripView(sources: readonly AnalogBandSource[]): AnalogSourceStripView {
    const points = this.analogCursorVoltages(sources);
    const cursor = this.voltageCursor();
    const label = cursor?.marker.label ?? '';
    const focused = resolveAnalogFocus(sources, this.analogFocusId);
    const hidden = this.hiddenAnalogSources();
    const items: AnalogSourceStripItem[] = sources.map((source) => {
      const point = points.get(source.busId);
      const visible = !hidden.has(source.busId);
      const read = cursor !== null && visible ? point : undefined;
      return {
        busId: source.busId,
        name: source.name,
        color: source.color,
        focused: source.busId === focused,
        visible,
        volts: read === undefined ? '' : cursorVoltageValue(read),
        voltsDetail: read === undefined ? '' : cursorVoltageDetail(read, label),
      };
    });
    return { items, note: this.analogStripNote(sources) };
  }

  private analogStripNote(sources: readonly AnalogBandSource[]): string {
    if (sources.length > 0 && visibleAnalogSources(sources, this.hiddenAnalogSources()).length === 0) {
      return t('bus.allHiddenHint');
    }
    if (this.voltageCursor() !== null && this.repeatShowingFront) {
      return t('bus.voltsPreviousWaveNote');
    }
    return '';
  }

  private renderAnalogSources(): void {
    const sources = this.mergedAnalogSources();
    this.sourceStrip.render(
      sources.length === 0 ? { items: [], note: '' } : this.analogStripView(sources));
  }

  private refreshAnalogVoltages(): void {
    const sources = this.mergedAnalogSources();
    if (sources.length === 0) return;
    this.sourceStrip.updateVoltages(this.analogStripView(sources));
  }

  private toggleAnalogVisibility(busId: string): void {
    const sources = this.mergedAnalogSources();
    if (!sources.some((source) => source.busId === busId)) return;
    const next = toggleSourceVisibility(
      sources,
      { focusedId: resolveAnalogFocus(sources, this.analogFocusId), hidden: this.analogHidden },
      busId);
    this.analogHidden = next.hidden;
    this.analogFocusId = next.focusedId;
    this.relayout();
    this.renderPanels();
    this.dirty = true;
  }

  private setAnalogLayout(layout: AnalogLayout): void {
    if (layout === this.analogLayout) return;
    this.analogLayout = layout;
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
    this.dirty = true;
  }

  /**
   * The ADC clock noise filter: post-processing on the analog group's reconstructed
   * codes, like a gain declaration it changes no device state and no captured data. The
   * analysis caches and the capture measurement job carry the flag in their keys, so the
   * next frame recomputes every filtered view.
   */
  private setAnalogNoiseFilter(enabled: boolean): void {
    if (this.analogNoiseFilter === enabled) return;
    this.analogNoiseFilter = enabled;
    this.persistWorkspace();
    this.renderPanels();
    this.dirty = true;
  }

  private setAnalogFocus(busId: string): void {
    const entry = this.analogRowEntries().find((candidate) => candidate.source.busId === busId);
    if (!entry || entry.source.group < 0) return;
    const hiddenBus = this.analogHidden.has(busId);
    if (busId === this.analogFocusId && !hiddenBus) return;
    this.analogFocusId = busId;
    if (hiddenBus) {
      const hidden = new Set(this.analogHidden);
      hidden.delete(busId);
      this.analogHidden = hidden;
    }
    this.relayout();
    this.renderPanels();
    this.dirty = true;
  }

  private analogRowEntries(): AnalogRowEntry[] {
    const entries: AnalogRowEntry[] = [];
    const lastChannel = Math.max(0, this.store.channelCount - 1);
    this.busViews.forEach((bus, index) => {
      if (busOutOfWidth(bus.spec, this.renderChannelCount())) return;
      entries.push({
        channel: Math.min(bus.spec.bits[0] ?? 0, lastChannel),
        bus: index,
        source: {
          busId: bus.id,
          group: bus.analogGroup ?? -1,
          start: channelBankStart(bus.spec.bits[0] ?? 0),
          name: bus.name,
          color: bus.color,
          heightCss: this.rowHeightOf(bus),
          gain: analogGainOf(bus),
          signature: JSON.stringify(busFrameSignatureParts(bus)),
        },
      });
    });
    return entries;
  }

  private referenceHiddenIds(): ReadonlySet<number> {
    const hiddenBuses = this.hiddenAnalogSources();
    const ids = new Set<number>();
    for (const trace of this.references) {
      if (hiddenBuses.has(trace.busId)) ids.add(trace.id);
    }
    return ids;
  }

  private referenceValidity(): ReadonlySet<string> {
    const groups = new Map<string, number>();
    for (const band of this.analogRowBands) {
      for (const source of band.sources) {
        if (source.group >= 0) groups.set(source.busId, source.group);
      }
    }
    const valid = new Set<string>();
    for (const trace of this.references) {
      if (groups.get(trace.busId) === trace.group) valid.add(trace.busId);
    }
    return valid;
  }

  private syncReferences(): void {
    this.referenceEntries = pruneReferences(this.references, this.referenceValidity());
    const hidden = this.referenceHiddenIds();
    const key = [
      this.references.map((trace) => trace.id).join(','),
      this.referenceEntries.map((entry) => (entry.available ? 1 : 0)).join(''),
      [...hidden].sort().join(','),
    ].join('|');
    if (key === this.referenceSigKey) return;
    this.referenceSigKey = key;
    this.referenceSig = referenceSignature(this.referenceEntries, hidden);
    this.referenceCache.clear();
  }

  private saveReference(bus: BusViewState): void {
    if (this.repeatShowingFront) {
      this.setFileNotice({ key: 'references.refusedPreviousWave' });
      return;
    }
    const store = this.captureStore;
    const view = this.stack.view;
    const plan = planReferenceSave({
      start: Math.floor(view.start), end: Math.ceil(view.end),
      storeLength: store.length, droppedSamples: store.droppedSamples,
    });
    if (plan.kind === 'refuse') {
      this.setFileNotice({ key: REFERENCE_SAVE_REFUSALS[plan.reason] });
      return;
    }
    if (!(store.samplerate > 0)) {
      this.setFileNotice({ key: REFERENCE_SAVE_REFUSALS.empty });
      return;
    }
    const group = bus.analogGroup ?? 0;
    const gain = analogGainOf(bus);
    const read = readMeasureSamples(
      store, { bits: bus.spec.bits, group, gain },
      { start: plan.start, end: plan.end, maxSamples: MAX_REFERENCE_SAMPLES,
        ...(this.analogNoiseFilter && bus.analogGroup !== undefined ? { noiseFilter: true } : {}) });
    if (read.analyzed === 0) {
      this.setFileNotice({ key: REFERENCE_SAVE_REFUSALS.empty });
      return;
    }
    const added = addReference(this.references, referenceTrace({
      id: this.referenceNextId,
      busId: bus.id,
      group,
      start: plan.absoluteStart,
      samplePeriod: 1 / store.samplerate,
      originSample: plan.start - (this.triggerSampleIndex ?? 0),
      gain,
      zeroCode: ADC_ZERO_CODE,
      voltsPerCode: analogVoltsPerCode(gain),
      codes: read.codes,
      unknown: read.unknown,
      color: bus.color,
      label: bus.name,
    }));
    if (added.kind === 'refuse') {
      this.setFileNotice({
        key: added.reason === 'limit' ? 'references.refusedLimit' : 'references.refusedId',
      });
      return;
    }
    this.referenceNextId += 1;
    this.references = added.list;
    this.syncReferences();
    this.setFileNotice(this.referenceSaveNotice(plan, read.analyzed, view, this.store.length));
    this.dirty = true;
  }

  private referenceSaveNotice(
    plan: ReferenceSavePlan, analyzed: number, view: { start: number; end: number },
    displayLength: number,
  ): { key: MessageKey; vars?: MessageVars } | null {
    if (plan.kind !== 'save') return null;
    const cropped = plan.start > Math.floor(view.start) ||
      plan.end < Math.ceil(Math.min(view.end, displayLength)) ||
      analyzed < plan.end - plan.start;
    if (!cropped) return null;
    return { key: 'references.partial', vars: { count: analyzed } };
  }

  private removeReference(id: number): void {
    const next = removeReference(this.references, id);
    if (next.length === this.references.length) return;
    this.references = next;
    this.syncReferences();
    this.dirty = true;
  }

  private referenceProjection(trace: ReferenceTrace): ReferenceProjection {
    const view = this.stack.view;
    const dpr = globalThis.devicePixelRatio || 1;
    const origin = this.displayOriginSample();
    const period = this.store.samplerate > 0 ? 1 / this.store.samplerate : 1;
    const key = `${view.start}:${view.end}:${this.stack.widthDevicePx}:${dpr}:${origin}:${period}`;
    const cached = this.referenceCache.get(trace.id);
    if (cached !== undefined && cached.key === key) return cached;
    const projection = projectReference(trace, {
      viewStart: view.start - origin, viewEnd: view.end - origin, samplePeriod: period,
    }, (sample) => this.toPx(origin + sample), view.widthPx / dpr);
    this.referenceCache.set(trace.id, { key, ...projection });
    return projection;
  }

  private referenceViews(visible: readonly AnalogBandSource[]): AnalogReferenceView[] {
    const drawable = visibleReferences(this.referenceEntries, this.referenceHiddenIds());
    if (drawable.length === 0) return [];
    const views: AnalogReferenceView[] = [];
    for (const entry of drawable) {
      const source = visible.find((candidate) => candidate.busId === entry.trace.busId);
      const bus = source ? this.busViews.find((candidate) => candidate.id === source.busId) : undefined;
      const scope = bus ? this.analogScopeView(bus) : undefined;
      if (!scope) continue;
      const projection = this.referenceProjection(entry.trace);
      if (projection.xs.length === 0) continue;
      views.push({
        xs: projection.xs, volts: projection.volts, color: entry.trace.color, scope,
      });
    }
    return views;
  }

  /**
   * Rebuild the row model.
   *
   * Rows auto-fit the plot: the stack fills the available height, so the base row height
   * is derived rather than a constant, and annotation lanes are subtracted first.
   */
  private relayout(): void {
    // Rows auto-fit the *visible* plot height (the scroll viewport minus the sticky
    // axis). When even minimum-height rows do not fit, the stack overflows and the
    // scroll area scrolls - phones get every channel instead of the first six.
    // Analog (parallel-bus) rows sit above the channels and take their height first.
    this.pruneAnalogFocus();
    const analogRows: RowSpec[] = this.analogRowSpecs();
    this.syncReferences();
    const analogH = analogRows.reduce((sum, r) => sum + r.heightCss, 0);
    this.overview.syncSize();
    const axisH = this.el.axis.offsetHeight || 30;
    const overviewH = this.el.overview.offsetHeight || 56;
    const plotH = Math.max(120, (this.el.scroll.clientHeight || 630) - axisH - overviewH - analogH);
    const enabled = this.visibleChannels();
    this.lanes = this.computeLanes(enabled);
    const channelColors = this.channels.map((channel) => channel.color);
    const filtered = this.idleFilteredRows();
    const shown = filtered.shown;
    this.channelList.renderIdleNote(filtered.hidden, () => this.showIdleChannels());

    if (shown.length === 0) {
      this.stack.setRows(analogRows, channelColors);
      this.channelList.render([]);
      this.channelList.renderBuses(this.busCells());
      this.renderAnalogSources();
      this.overlay.syncSize(this.el.plot.clientWidth, this.el.plot.clientHeight);
      this.dirty = true;
      return;
    }

    const base = computeChannelRowHeight(
      plotH, shown.length, this.lanes.length, this.compactRows, this.fitRows);

    const rows: RowSpec[] = [...analogRows];
    const cells: ChannelCell[] = [];
    for (const c of shown) {
      const mine = this.lanes.filter((l) => l.laneChannel === c.index);
      for (const l of mine) {
        rows.push({
          kind: 'lane', channel: c.index, heightCss: ROWS.laneHeight,
          analyzer: this.analyzers.indexOf(l.analyzer),
        });
      }
      rows.push(this.captured(c.index)
        ? { kind: 'channel', channel: c.index, heightCss: base }
        : { kind: 'blank', channel: 0, shows: c.index, heightCss: base });
      cells.push({
        channel: c,
        heightCss: base + mine.length * ROWS.laneHeight,
        laneCss: mine.length * ROWS.laneHeight,
        lanes: mine.map((l) => this.laneLabel(l)),
        analyzers: this.analyzers.filter((a) => this.chipChannels(a).includes(c.index)),
        trigger: {
          mode: this.settings.triggerModes[c.index] ?? DEFAULT_TRIGGER_MODE,
          armed: this.settings.triggerEnableMask && this.settings.triggerSource === 'digital' &&
            (this.settings.triggerModes[c.index] ?? DEFAULT_TRIGGER_MODE) !== 'dont-care',
          // A waiting matcher is retuned in place; a matched one keeps its trigger and
          // the edit is pending for the next acquisition. Only stopping refuses edits.
          disabled: this.stopping,
        },
      });
    }

    this.stack.setRows(rows, channelColors);
    this.channelList.render(cells);
    this.channelList.renderBuses(this.busCells());
    this.renderAnalogSources();
    this.overlay.syncSize(this.el.plot.clientWidth, this.el.plot.clientHeight);
    this.dirty = true;
  }

  /**
   * One lane per annotation row a decoder actually produced output in - with two rules.
   *
   * **Bit-level rows are dropped.** [CHOICE, with a reason] sigrok's decoders declare a
   * row per *bit* alongside the byte-level rows: i2c has `bits`, uart `rx-data-bits` and
   * `tx-data-bits`, spi `miso-bits` and `mosi-bits`. Those are one annotation per clock
   * and are unreadable at any zoom where a byte fits on screen, so we draw no
   * equivalent - `05-analyzer-annotations.png` shows I2C as a single lane of
   * "Setup Read to [0x20] + ACK" frames. Dropping them is a name match on `/bits$/`,
   * which is a heuristic and is called out as one; if a decoder has nothing else, its bit
   * rows are shown rather than showing nothing.
   *
   * **Capped at 3 lanes per analyzer.** Each lane costs 20 CSS px off every channel row,
   * and `uart` alone declares ten rows.
   */
  private computeLanes(enabled: readonly ChannelState[]): Lane[] {
    const out: Lane[] = [];
    const visible = new Set(enabled.map((c) => c.index));
    for (const a of this.analyzers) {
      if (!a.result || a.result.annotations.count === 0) continue;
      if (!visible.has(a.laneChannel)) continue;
      const info = getDecoder(a.decoderId);
      const rows = displayRows(info);
      const map = rowForClass(info);
      const used = new Set<number>();
      const cls = a.result.annotations.cls;
      for (let i = 0; i < a.result.annotations.count; i++) {
        const r = map[cls[i]!] ?? -1;
        used.add(r < 0 ? 0 : r);
      }
      const candidates = [...used].sort((x, y) => x - y);
      const isBitRow = (r: number) => /bits$/.test(rows[r]?.id ?? '');
      const kept = candidates.filter((r) => !isBitRow(r));
      const chosen = (kept.length ? kept : candidates).slice(0, 3);
      for (const r of chosen) {
        out.push({ analyzer: a, displayRow: r, laneChannel: a.laneChannel });
      }
    }
    return out;
  }

  /** The channel cell's name for a plot lane: its localized annotation row name. */
  private laneLabel(lane: Lane): ChannelLaneLabel {
    const info = getDecoder(lane.analyzer.decoderId);
    const row = displayRows(info)[lane.displayRow];
    const text = row ? decoderRowName(info, row) : '';
    return { text, title: `${lane.analyzer.label}: ${text}`, color: lane.analyzer.color };
  }

  /** Capture channels this analyzer should show a chip on: every channel it reads. */
  private chipChannels(a: AnalyzerState): number[] {
    return Object.values(a.channels).filter((v) => v >= 0);
  }

  private setChannelEnabled(index: number, enabled: boolean): void {
    if (index >= this.renderChannelCount()) return;
    const c = this.channels[index];
    if (!c) return;
    if (!enabled && lockedChannelBanks(this.busViews, this.renderChannelCount()).has(channelBankStart(index))) return;
    if (!enabled && this.enabledChannels().length <= 1) return;   // never zero rows
    c.enabled = enabled;
    this.afterChannelChange();
  }

  private setChannelWidth(channels: number): void {
    // Editable while running: the new width applies to the next capture; the current
    // acquisition keeps the width (and therefore the rows) it started with.
    if (this.stopping) return;
    if (!this.widthTiers().includes(channels)) return;
    if (!isChannelCount(channels)) return;
    if (!this.loadedCapture() && channels > this.channels.length) return;
    // A running capture keeps its rows; the width change is pending and the out-of-width
    // views are removed when the capture ends (finishCapture). A displayed file keeps its
    // rows too: the views address the file's channels, not the next capture's width.
    if (!this.running && !this.loadedCapture()) {
      this.busViews = this.busViews.filter((bus) => !busOutOfWidth(bus.spec, channels));
    }
    if (channels !== this.settings.channels) this.widthExplicit = true;
    this.applySettings({ ...this.settings, channels });
  }

  private afterChannelChange(): void {
    // Enabling the first analog bank clamps the *pending* rate to the ADC clock and
    // remembers the user's rate; disabling the last one gives it back (re-clamped)
    // unless the user picked a rate in between. Carry the duration so the next capture
    // keeps its length, and announce any rate that changed.
    const transition = {
      wasAnalog: this.analogRateActive,
      isAnalog: analogBankActive(this.busViews, this.settings.channels),
      rateBefore: this.settings.samplerate,
    };
    const before = analogRateBeforeClamp(this.analogRateMemory, transition);
    const next = carryCaptureDuration(this.settings,
      this.clampSettings({ ...this.settings, samplerate: before.rate }));
    const after = analogRateAfterClamp(before.memory, {
      ...transition, rateAfter: next.samplerate, restoring: before.restoring,
    });
    this.analogRateMemory = after.memory;
    this.analogRateActive = transition.isAnalog;
    this.rateChange = after.note;
    const triggerChanged = triggerSettingsChanged(this.settings, next);
    if (!this.running && !this.stopping && triggerChanged) {
      this.triggerState = 'off';
      this.clearTriggerSample();
      this.dirty = true;
    }
    this.settings = next;
    // Showing or hiding an ADC group drops or restores analog conditions, so it is a
    // trigger-configuration change too: retune a waiting matcher (or restart free-run)
    // instead of leaving the panel and the active matcher disagreeing.
    if (triggerChanged) this.syncActiveTrigger();
    this.reconcileEdgeChannels();
    this.measurementCache.clear();
    this.dropMeasurementCapture();
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
    // Enabling the first analog group needs the ADC module's clock; disabling the last
    // one must stop it again (EMI). The call is a no-op when the state already matches.
    void this.syncAdcClock();
  }

  private reorder(from: number, to: number): void {
    const enabled = this.rowChannels();
    const moving = enabled[from];
    const target = enabled[to];
    if (!moving || !target) return;
    const src = this.order.indexOf(moving.index);
    const dst = this.order.indexOf(target.index);
    this.order.splice(src, 1);
    this.order.splice(dst, 0, moving.index);
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
  }

  // ------------------------------------------------------------------ frame

  private frame = (): void => {
    requestAnimationFrame(this.frame);
    const now = performance.now();
    if (this.advanceQuickScroll(now)) this.dirty = true;
    const highRateLoop = this.running && this.captureIsLoop &&
      this.store.samplerate * bytesPerSampleForChannels(this.store.channelCount) >= LOOP_BUILD_SUSPEND_BYTES_PER_SEC;
    // Bus overviews are background work: skip them on the fastest loop streams so the
    // ingest path keeps the link, and let them finish after the capture stops.
    if (!highRateLoop) this.pumpBusBuilders();
    let persistencePanelDue = false;
    if (now - this.analysisPanelAt > 500) {
      this.analysisPanelAt = now;
      if (this.running && this.viewMode === 'fft') {
        this.fftPending = true;
        this.dirty = true;
      }
      if (this.running && this.viewMode === 'xy') {
        this.xyPending = true;
        this.dirty = true;
      }
      if (this.running && (this.measurePageShown() || this.measurementChipsWanted())) {
        const view = this.measurementView();
        if (this.measurePageShown()) {
          this.capturePanel.updateMeasurements(view);
          persistencePanelDue = true;
        }
      }
    }
    if (this.running && this.repeatWaveHolding && now - this.runningPanelAt > 500) {
      // A quiet Repeat wave holds the previous frame and progress until its data arrives,
      // but its own trigger state (the pre-fill countdown, then "waiting") is current:
      // refresh only that text.
      this.runningPanelAt = now;
      if (this.capturePageShown()) {
        this.capturePanel.updateTriggerStatus(this.triggerStatusView());
      }
    } else if (this.running && !this.repeatWaveHolding && now - this.runningPanelAt > 500) {
      this.runningPanelAt = now;
      if (this.capturePageShown()) {
        this.capturePanel.updateProgress(this.progressView());
        // A Repeat wave does not rebuild the panel; refresh the trigger state (waiting /
        // triggered / miss) as decided text instead of leaving the last wave's note up.
        this.capturePanel.updateTriggerStatus(this.triggerStatusView());
        // The loop's matcher/swap readout changes with arriving samples; update only its
        // text, never rebuild the panel (that would drop focus mid-edit).
        if (this.captureIsLoop) this.capturePanel.updateLoopMetrics(this.computeLoopMetrics());
      }
      // The hint bar is not part of the draw pass, and a live frame whose window
      // cannot change no longer reaches it, so refresh it on this clock instead.
      this.renderInteractionBar();
      this.renderCorner();
    }
    // Interactions (`dirty`) draw in the next frame. New samples (`livePending`) draw on
    // a cadence paced by the cost of the previous frame, instead of on every packet.
    // Even the fastest loop now shows a live view, at that cadence.
    // A Repeat wave that is still waiting for its trigger keeps the previous frame: its
    // pre-trigger samples are arriving, but there is nothing new to show yet. A user
    // gesture (`dirty`) still draws, using the held wave and its own T.
    let liveDue = false;
    const pending = this.pendingCaptureStore;
    if (pending !== null && captureStartHoldDue(pending.length)) {
      this.pendingCaptureStore = null;
      this.setDisplayStore(pending);
      this.dirty = true;
    }
    if (!this.dirty && !this.repeatWaveHolding) {
      liveDue = liveDrawDue(
        now, this.liveDrawAt, this.lastFrameCostMs, this.livePending, this.running);
      if (liveDue) {
        this.liveFramesPermitted += 1;
        if (!this.liveWindowRelevant()) {
          this.skipLiveFrame(now);
          return;
        }
      }
    }
    this.pumpMeasurementCapture();
    if (!this.dirty && !liveDue) return;
    const forced = this.dirty;
    this.dirty = false;
    if (forced && !this.running &&
        (this.measurePageShown() || this.measurementChipsWanted())) {
      const view = this.measurementView();
      if (this.measurePageShown()) this.capturePanel.updateMeasurements(view);
    }
    this.livePending = false;
    this.liveDrawAt = now;
    const drawStartedAt = performance.now();
    try {
      this.draw(forced);
    } catch (e) {
      this.fail('error.render', e);
    } finally {
      this.recordFrameCost(performance.now() - drawStartedAt, liveDue);
    }
    if (persistencePanelDue || (forced && !this.running && this.measurePageShown())) {
      this.capturePanel.updatePersistence(this.persistenceView());
    }
  };

  private startQuickScroll(velocity: number): void {
    this.quickScrollVelocity = velocity;
    this.quickScrollAt = performance.now();
    this.beginViewportGesture();
  }

  private stopQuickScroll(): void {
    this.quickScrollVelocity = null;
  }

  private advanceQuickScroll(now: number): boolean {
    const velocity = this.quickScrollVelocity;
    if (velocity === null) return false;
    const step = flingStep(velocity, now - this.quickScrollAt);
    this.quickScrollAt = now;
    const before = this.stack.view.start;
    this.stack.panPixels(step.panCss * (globalThis.devicePixelRatio || 1));
    this.quickScrollVelocity = step.done ? null : step.velocity;
    this.noteViewportIntent();
    const panned = this.stack.view.start !== before;
    if (step.panCss !== 0 && !panned) this.quickScrollVelocity = null;
    return panned;
  }

  private recordFrameCost(ms: number, live: boolean): void {
    this.lastFrameCostMs = ms;
    this.frameCost.push(ms);
    if (live) this.liveFramesDrawn += 1;
  }

  private liveWindowRelevant(): boolean {
    const view = this.stack.view;
    return liveWindowHasNewData(
      this.stack.followLatest, view.start, view.end,
      this.captureStore.length, this.store.droppedSamples, this.drawnWindow,
    );
  }

  private skipLiveFrame(now: number): void {
    this.livePending = false;
    this.liveDrawAt = now;
    this.liveFramesSkipped += 1;
    for (const layer of FRAME_LAYERS) {
      if (layer !== 'overview') this.layerSkips[layer] += 1;
    }
    this.renderOverview();
  }

  private recordDrawnWindow(): void {
    const view = this.stack.view;
    this.drawnWindow = {
      viewStart: view.start,
      viewEnd: view.end,
      dataLen: this.captureStore.length,
      dropped: this.store.droppedSamples,
    };
  }

  private frameStats(): FrameStatsSnapshot {
    return {
      permitted: this.liveFramesPermitted,
      drawn: this.liveFramesDrawn,
      skipped: this.liveFramesSkipped,
      statusRenders: this.statusRenders,
      lastCostMs: this.lastFrameCostMs,
      drawMs: {
        p50: this.frameCost.percentile(50),
        p95: this.frameCost.percentile(95),
        max: this.frameCost.max,
      },
      layers: {
        wave: { draws: this.layerDraws.wave, skips: this.layerSkips.wave },
        axis: { draws: this.layerDraws.axis, skips: this.layerSkips.axis },
        overlay: { draws: this.layerDraws.overlay, skips: this.layerSkips.overlay },
        bus: { draws: this.layerDraws.bus, skips: this.layerSkips.bus },
        overview: { draws: this.layerDraws.overview, skips: this.layerSkips.overview },
      },
      ingest: {
        blocks: this.ingestBlocks,
        p50Ms: this.ingestMsRing.percentile(50),
        p95Ms: this.ingestMsRing.percentile(95),
        maxMs: this.ingestMsRing.max,
      },
    };
  }

  private resetFrameStats(): void {
    this.frameCost.reset();
    this.ingestMsRing.reset();
    this.lastFrameCostMs = 0;
    this.liveFramesPermitted = 0;
    this.liveFramesDrawn = 0;
    this.liveFramesSkipped = 0;
    this.statusRenders = 0;
    this.ingestBlocks = 0;
    this.layerFingerprint = null;
    for (const layer of FRAME_LAYERS) {
      this.layerDraws[layer] = 0;
      this.layerSkips[layer] = 0;
    }
  }

  private draw(force = true): void {
    if (this.viewMode === 'fft') {
      this.el.hint.style.display = 'none';
      this.drawFftView();
      this.renderInteractionBar();
      return;
    }
    if (this.viewMode === 'xy') {
      this.el.hint.style.display = 'none';
      this.drawXyView();
      this.renderInteractionBar();
      return;
    }
    // A quiet Repeat wave keeps the previous frame until its first samples arrive; a
    // blank store would otherwise flash the plot and axis at every wave boundary.
    if (this.repeatWaveHolding && this.store.length === 0) return;
    // A pan/zoom gesture ran after the last draw; record the interval it produced.
    if (this.viewIntent) this.captureFixedView();
    const pendingViewport = this.pendingToolbarViewport;
    this.pendingToolbarViewport = null;
    const restorePending = pendingViewport !== null &&
      this.stack.view.start === pendingViewport.start && this.stack.view.end === pendingViewport.end;
    const rescaled = this.stack.syncSize().rescaled;
    if (restorePending && pendingViewport) {
      this.stack.setViewport(pendingViewport.start, pendingViewport.end);
      this.stack.setFollowLatest(pendingViewport.follow);
    }
    // A Repeat wave that now has something to show hands the plot over before the view
    // policy is resolved, so the first frame after the hand-over already uses the new
    // wave's origin and policy (no stale fixed/follow frame).
    this.releaseRepeatHold();
    this.applySessionView();
    this.applyTriggerViewAnchor(rescaled);
    // The policy is resolved: only a Fixed Repeat viewport needs the previous wave as a
    // second layer. Doing this after the resolve keeps FollowLive off the composite.
    this.updateRepeatDisplay();
    const wCss = this.el.plot.clientWidth;
    const hCss = this.el.plot.clientHeight;
    this.overlay.syncSize(wCss, hCss);
    const overlayInvalidation = this.overlay.consumeInvalidation();
    const persistenceLatched = this.persistenceLatched;
    this.persistenceLatched = false;
    const invalidated: LayerInvalidation = {
      wave: this.stack.consumeInvalidation(),
      axis: false,
      overlay: overlayInvalidation.overlay,
      bus: overlayInvalidation.bus || persistenceLatched,
    };
    this.el.hint.style.display = emptyHintVisible({
      displayedSamples: this.store.length,
      running: this.running,
      holdPending: this.pendingCaptureStore !== null,
    }) ? 'flex' : 'none';

    const boxes = this.stack.boxes();
    const repeatTints = this.repeatTintRegions();
    const before = this.stack.view;
    const wavePlan = planLayers(this.layerFingerprint, this.frameFingerprint(
      before.start, before.end, boxes, repeatTints, hCss, 0), force, invalidated);
    if (wavePlan.wave) {
      this.stack.render();
      this.layerDraws.wave += 1;
    } else {
      this.layerSkips.wave += 1;
    }
    const view = this.stack.view;
    this.syncScopeBars();
    const sr = this.store.samplerate;
    const timeOrigin = this.displayOriginSample();
    const ticks = computeTicks(
      ((view.start - timeOrigin) / sr) * 1e12,
      ((view.end - timeOrigin) / sr) * 1e12,
      wCss, sr, AXIS.minTickSpacing, this.axisLabelMetrics,
    );
    const fingerprint = this.frameFingerprint(
      view.start, view.end, boxes, repeatTints, hCss, this.tickSignature(ticks, wCss));
    const plan = planLayers(this.layerFingerprint, fingerprint, force, invalidated);

    if (plan.axis) {
      this.drawAxisCanvas(ticks, wCss);
      this.layerDraws.axis += 1;
    } else {
      this.layerSkips.axis += 1;
    }

    this.overlay.beginFrame(clearedCanvases(plan));

    if (plan.overlay) {
      this.layerDraws.overlay += 1;
      if (repeatTints) {
        // On the grid canvas, before its gridlines: the tint is the layer "behind" the
        // opaque waveform canvases. No vertical rule - the two surfaces are the signal.
        this.overlay.drawRegionTint(repeatTints, boxes);
      }
      this.overlay.drawGrid(ticks);
      this.drawLaneSurfaces(boxes, repeatTints);
      for (const b of boxes) {
        if (b.spec.kind === 'blank') {
          this.overlay.drawBlankRow(b.top, b.band, t('plot.notCaptured'), repeatTints);
        }
      }
      this.overlay.drawLevels(boxes.map((b) => ({
        top: b.top, band: b.band, isChannel: b.spec.kind === 'channel',
      })));
      this.drawLaneBubbles(boxes, wCss);
    } else {
      this.layerSkips.overlay += 1;
    }

    if (plan.bus) {
      beginAnalogFrameBudget();
      try {
        this.drawBusRows(boxes, repeatTints);
        this.layerDraws.bus += 1;
      } finally {
        endAnalogFrameBudget();
      }
    } else {
      this.layerSkips.bus += 1;
    }

    if (plan.overlay) {
      const triggerAt = this.displayTriggerSample();
      if (triggerAt !== null) {
        this.overlay.drawTrigger(this.toPx(triggerAt));
      }

      // The live edge belongs to the current wave, not to the composite's far end: a Fixed
      // Repeat viewport keeps old data beyond the frontier, and a held previous frame is
      // not live at all.
      const liveAt = this.repeatShowingFront ? null : this.captureStore.length;
      if (this.running && liveAt !== null && liveAt > 0) {
        this.overlay.drawLiveEdge(this.toPx(liveAt));
      }
      for (const cursor of this.cursors) cursor.marker.draw(this.overlay, (sample) => this.toPx(sample));
      if (this.hover) this.overlay.drawHover(this.hover);
    }
    this.layerFingerprint = fingerprint;
    this.renderOverview(force);
    this.syncCursorPlacementLock();
    this.renderInteractionBar();
    this.renderCorner();
    this.recordDrawnWindow();
  }

  private frameFingerprint(
    viewStart: number, viewEnd: number, boxes: readonly RowBox[],
    tints: readonly RegionTint[] | null, hCss: number, tickSig: number,
  ): FrameFingerprint {
    const dpr = globalThis.devicePixelRatio || 1;
    const rows: (string | number)[] = [];
    for (const box of boxes) {
      rows.push(box.spec.kind, box.spec.channel, box.spec.heightCss,
        box.spec.analyzer ?? -1, box.spec.bus ?? -1, box.spec.shows ?? -1, box.top, box.band);
    }
    for (const channel of this.channels) rows.push(channel.color);
    for (const lane of this.lanes) {
      rows.push(lane.laneChannel, lane.displayRow, lane.analyzer.id, lane.analyzer.color,
        lane.analyzer.result?.annotations.count ?? -1);
    }
    const tintParts: (string | number)[] = [];
    for (const tint of tints ?? []) tintParts.push(tint.startCss, tint.endCss, tint.color);
    return {
      viewStart,
      viewEnd,
      widthPx: this.stack.widthDevicePx,
      heightPx: Math.round(hCss * dpr),
      dataLen: this.store.length,
      dropped: this.store.droppedSamples,
      frontier: this.captureStore.length,
      storeSig: storeSignature(this.store),
      triggerSample: this.displayTriggerSample(),
      rowSig: fingerprintOf(rows),
      themeSig: this.paintedTheme,
      tickSig,
      busSig: this.busSignature(viewStart, viewEnd),
      tintSig: fingerprintOf(tintParts),
    };
  }

  private tickSignature(ticks: TickSet, wCss: number): number {
    const parts: (string | number)[] = [
      Math.round(wCss), ticks.minorPs, ticks.majorPs,
      ticks.pinned?.label ?? '', ticks.pinned?.x ?? -1,
    ];
    for (const tick of ticks.ticks) parts.push(tick.ps, tick.x, tick.major ? 1 : 0, tick.label);
    for (const cursor of this.cursors) {
      parts.push(cursor.marker.label, cursor.marker.sample ?? -1, cursor.marker.color);
    }
    return fingerprintOf(parts);
  }

  private busSignature(viewStart: number, viewEnd: number): number {
    const parts: (string | number | boolean)[] = [
      viewStart, viewEnd, this.stack.widthDevicePx, this.store.length,
      this.store.droppedSamples, this.captureStore.length, this.running,
      this.settings.triggerEnableMask, this.settings.triggerSource,
      JSON.stringify(this.settings.analogTriggers ?? {}),
      this.analogLayout, this.analogFocusId ?? '',
      this.analogLayout === 'merged' ? [...this.analogHidden].sort().join(',') : '',
      this.referenceSig,
      this.persistenceSignatureValue(),
    ];
    for (const bus of this.busViews) {
      parts.push(...busFrameSignatureParts(bus));
    }
    return fingerprintOf(parts);
  }

  private overviewState(): OverviewState {
    const overviewView = this.stack.viewport;
    const overviewWindow = this.overviewWindow();
    const originSample = this.displayOriginSample();
    const overviewRate = this.store.samplerate;
    const secondsAt = (sample: number): number =>
      overviewRate > 0 ? (sample - originSample) / overviewRate : 0;
    const triggerSample = this.displayTriggerSample();
    return {
      store: this.store,
      channels: this.enabledChannels().map((channel) => channel.index),
      viewport: overviewView,
      windowStart: overviewWindow.start,
      windowSpan: overviewWindow.span,
      triggerSample,
      // A Repeat composite's length includes the old wave; its density still changes as
      // the current wave's frontier advances, so key the cache on that frontier.
      dataEnd: this.captureStore.length,
      originLabel: t(triggerSample !== null
        ? 'overview.originTrigger' : 'overview.originStart'),
      viewportTitle: t('overview.viewport', {
        from: formatDuration(secondsAt(overviewView.start)),
        to: formatDuration(secondsAt(overviewView.end)),
      }),
      palette: this.palette,
    };
  }

  private renderOverview(force = false): void {
    const state = this.overviewState();
    if (!this.overview.due(state, performance.now(), force)) {
      this.layerSkips.overview += 1;
      return;
    }
    this.overview.render(state);
    this.layerDraws.overview += 1;
  }

  private drawAxisCanvas(ticks: TickSet, wCss: number): void {
    const dpr = globalThis.devicePixelRatio || 1;
    const c = this.el.axis;
    const hCss = c.clientHeight || 29;
    const w = Math.max(1, Math.round(wCss * dpr));
    const h = Math.max(1, Math.round(hCss * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d');
    if (!ctx) throw new DiagnosticError('ui.axisContext');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawAxis(ctx, ticks, wCss, hCss, this.palette);
    ctx.font = AXIS.markerChip.font;
    const placed = this.cursorChipPlacements(
      (label) => ctx.measureText(label).width + 2 * AXIS.markerChip.padX, wCss,
    );
    for (const chip of placed) {
      const cursor = this.cursorById(chip.id);
      if (cursor === null) continue;
      paintMarkerChip(
        ctx, { ...chip, color: cursor.marker.color }, wCss, hCss, this.palette,
      );
    }
  }

  private cursorChipPlacements(
    measure: (label: string) => number, width: number,
  ): PlacedCursorChip[] {
    const chips: CursorChip[] = [];
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample === null) continue;
      chips.push({ id: cursor.id, label: cursor.marker.label, cssX: this.toPx(sample) });
    }
    if (chips.length === 0) return [];
    return layoutCursorChips(chips, measure, width);
  }

  private drawLaneSurfaces(
    boxes: readonly RowBox[], tint: readonly RegionTint[] | null,
  ): void {
    for (const box of boxes) {
      if (box.spec.kind !== 'lane') continue;
      // The lane is a renderer row, so it currently holds a trace and a separator. Cover
      // it before drawing into it - NOTES.md section 2. The Repeat tint is painted on
      // the annotation canvas too, so the two-wave surface does not stop at this row.
      this.overlay.fillLane(box.top, box.height);
      if (tint) this.overlay.drawRegionTintOverlay(tint, [{ top: box.top, band: box.band }]);
    }
  }

  private drawLaneBubbles(boxes: readonly RowBox[], wCss: number): void {
    const view = this.stack.view;
    const measure = this.overlay.measureCtx;
    for (const box of boxes) {
      if (box.spec.kind !== 'lane') continue;
      const lane = this.laneFor(box);
      if (!lane || !lane.analyzer.result || !lane.analyzer.index) continue;
      const spans = this.spansFor(lane, view.start, view.end);
      if (spans.length === 0) continue;
      const bubbles: Bubble[] = layoutBubbles({
        spans, widthCss: wCss, measure, toPx: (s) => this.toPx(s),
      });
      this.overlay.drawBubbles(bubbles, box.top, lane.analyzer.color);
    }
  }

  private laneFor(box: { spec: RowSpec; top: number }): Lane | null {
    // Lanes are emitted in the same order they appear in `this.lanes` for a channel, so
    // matching on (channel, ordinal) is exact.
    let ordinal = 0;
    for (const b of this.stack.boxes()) {
      if (b.top === box.top) break;
      if (b.spec.kind === 'lane' && b.spec.channel === box.spec.channel) ordinal++;
    }
    const mine = this.lanes.filter((l) => l.laneChannel === box.spec.channel);
    return mine[ordinal] ?? null;
  }

  private spansFor(lane: Lane, startSample: number, endSample: number): AnnotationSpan[] {
    const a = lane.analyzer;
    if (!a.result || !a.index) return [];
    const info = getDecoder(a.decoderId);
    const map = rowForClass(info);
    const idx = a.index.query(0, Math.floor(startSample), Math.ceil(endSample));
    const { start, end, cls } = a.result.annotations;
    const out: AnnotationSpan[] = [];
    for (const i of idx) {
      const r = map[cls[i]!] ?? -1;
      if ((r < 0 ? 0 : r) !== lane.displayRow) continue;
      out.push({ start: start[i]!, end: end[i]!, texts: annotationTexts(a.result, i) });
    }
    return out;
  }

  /** Sample -> CSS px inside the plot. The renderer's transform is in device px. */
  private toPx(sample: number): number {
    const dpr = globalThis.devicePixelRatio || 1;
    return this.stack.view.sampleToPixel(sample) / dpr;
  }

  private toSample(cssX: number): number {
    const dpr = globalThis.devicePixelRatio || 1;
    return this.stack.view.pixelToSample(cssX * dpr);
  }

  // ------------------------------------------------------------------ input

  private wirePlot(): void {
    const plot = this.el.plot;

    // The wheel decision is `wheelAction` (wheelGesture.ts), shared with the overview strip
    // and the hint bar. A plain wheel lets the browser scroll the channel stack unless the
    // "wheel zooms" preference turns plain-wheel zoom on; Ctrl/⌘ zooms time either way and
    // Shift pans it.
    const wheelNavigate = (e: WheelEvent, left: number, target: 'rows' | 'fit' = 'rows'): void => {
      this.stopQuickScroll();
      const action = this.wheelActionFor(e, target);
      if (action === 'native') return;
      // The browser's own Ctrl+wheel page zoom must be stopped even before any capture
      // exists; only after that is it safe to treat an empty store as a no-op.
      e.preventDefault();
      if (action === 'block') return;
      if (this.store.length === 0) return;
      const dpr = globalThis.devicePixelRatio || 1;
      if (action === 'zoom') {
        if (e.deltaY === 0) return;
        // [SOURCE] one 120-unit notch is exactly sqrt(2).
        // [UNVERIFIED] telling a physical wheel from a trackpad: a large, quantised
        // deltaY with no deltaX is the usual signature; a browser does not report it.
        const physical = e.deltaX === 0 && Math.abs(e.deltaY) >= 100 && Number.isInteger(e.deltaY);
        this.stack.zoomAt((e.clientX - left) * dpr,
          wheelSpanFactor(e.deltaY, { isPhysicalWheel: physical, shift: false }));
      } else {
        const dx = e.deltaY !== 0 ? e.deltaY : e.deltaX;
        this.stack.panPixels(dx * dpr);
      }
      this.noteViewportIntent();
      this.dirty = true;
    };
    plot.addEventListener('wheel', (e) => {
      const left = plot.getBoundingClientRect().left;
      wheelNavigate(e, left);
      if (e.defaultPrevented && this.store.length > 0) this.syncMarkerCursor(e.clientX - left);
    }, { passive: false });
    this.el.axis.addEventListener('wheel', (e) => {
      const left = this.el.axis.getBoundingClientRect().left;
      wheelNavigate(e, left);
    }, { passive: false });
    // The corner Fit button zooms like the ruler, around the plot centre as +/- do: the
    // button is not on the time axis, so the pointer has no time of its own.
    this.el.cornerFit.addEventListener('wheel', (e) => {
      wheelNavigate(e, e.clientX - this.el.plot.clientWidth / 2, 'fit');
    }, { passive: false });
    this.el.overview.addEventListener('pointerdown', () => { this.stopQuickScroll(); }, true);
    this.el.overview.addEventListener('wheel', () => { this.stopQuickScroll(); },
      { capture: true, passive: true });

    // One pointer drags (pan) or grabs a cursor; two pointers pinch-zoom around their
    // midpoint. Touch is pointer events here too - #plot carries `touch-action: pan-y`,
    // so the browser keeps vertical scrolling and hands everything else to this code.
    const pointers = new Map<number, { x: number; y: number }>();
    let pinch: { dist: number; midX: number } | null = null;
    let dragging = false;
    let lastX = 0;
    let pressX = 0;
    let pinched = false;
    const quickSamples: QuickScrollSample[] = [];
    this.releaseMarkerPointer = () => {
      const cursor = this.draggingCursor();
      const id = cursor?.marker.pointerId ?? null;
      this.syncMarkerCursor(null);
      if (cursor === null || id === null) return;
      cursor.marker.cancelDrag();
      pointers.delete(id);
      if (plot.hasPointerCapture(id)) plot.releasePointerCapture(id);
      // An axis-chip drag holds the ruler's capture instead.
      if (this.el.axis.hasPointerCapture(id)) this.el.axis.releasePointerCapture(id);
      this.syncAxisCursor(null);
    };
    plot.addEventListener('pointerdown', (e) => {
      this.stopQuickScroll();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      plot.setPointerCapture(e.pointerId);
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
        this.cancelMarkerDrags();
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), midX: (a.x + b.x) / 2 };
        dragging = false;
        pinched = true;
        quickSamples.length = 0;
      } else if (pointers.size === 1) {
        this.syncPlotSize();
        const rect = plot.getBoundingClientRect();
        const grabbed = this.tryGrabMarker(e, rect);
        dragging = !grabbed;
        lastX = e.clientX;
        pressX = e.clientX;
        pinched = false;
        quickSamples.length = 0;
        quickSamples.push({ x: e.clientX, timeStamp: e.timeStamp });
        if (grabbed) {
          this.hover = null;
          this.syncMarkerCursor(e.clientX - rect.left);
          this.dirty = true;
        }
      }
    });
    plot.addEventListener('pointermove', (e) => {
      const rect = plot.getBoundingClientRect();
      this.syncMarkerCursor(e.clientX - rect.left);
      if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const cursor = this.draggingCursor();
      if (cursor !== null) {
        this.stack.syncSize();
        const sample = this.toSample(e.clientX - rect.left);
        const consumed = cursor.marker.move({
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          sample,
          captureLength: this.store.length,
          snap: this.snapContext(cursor.marker.channel, sample),
        });
        if (consumed) {
          if (cursor.marker.started) this.activeCursorId = cursor.id;
          if (this.measurePageShown()) this.capturePanel.updateCursors(this.cursorRows());
          if (this.measurePageShown()) this.capturePanel.updateCursorDistances(this.cursorDistanceRows());
          this.refreshAnalogVoltages();
          this.dirty = true; return;
        }
      }
      if (pinch && pointers.size >= 2) {
        const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        const midX = (a.x + b.x) / 2;
        if (this.store.length > 0 && dist > 0 && pinch.dist > 0) {
          const dpr = globalThis.devicePixelRatio || 1;
          // Fingers spreading = zoom in = a smaller sample span, anchored between them.
          this.stack.zoomAt((midX - rect.left) * dpr, pinch.dist / dist);
          this.stack.panPixels(-(midX - pinch.midX) * dpr);
          this.noteViewportIntent();
          this.dirty = true;
        }
        pinch = { dist, midX };
        return;
      }
      if (dragging) {
        const dpr = globalThis.devicePixelRatio || 1;
        const dx = e.clientX - lastX;
        lastX = e.clientX;
        this.stack.panPixels(-dx * dpr);
        quickSamples.push({ x: e.clientX, timeStamp: e.timeStamp });
        while (quickSamples.length > 1 &&
          quickSamples[0]!.timeStamp < e.timeStamp - 2 * QUICK_SCROLL_RECENT_MS) quickSamples.shift();
        // Any real pan ends a trigger-locked follow window; the lock itself only clamps
        // the user's ViewWindow inside the data window.
        this.noteViewportIntent();
        this.dirty = true;
        return;
      }
      this.updateHover(e.clientX - rect.left, e.clientY - rect.top);
    });
    const end = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      let markerEnded = false;
      for (const cursor of this.cursors) {
        if (cursor.marker.endDrag(e.pointerId)) markerEnded = true;
      }
      if (plot.hasPointerCapture(e.pointerId)) plot.releasePointerCapture(e.pointerId);
      this.syncMarkerCursor(e.clientX - plot.getBoundingClientRect().left);
      if (markerEnded) { this.renderPanels(); this.dirty = true; return; }
      if (pinch && pointers.size >= 2) {
        // Three fingers down and one lifted: the pinch pair changed identity, so the
        // baseline must be re-measured or the next move zooms by the pair difference.
        const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }];
        pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y), midX: (a.x + b.x) / 2 };
      } else if (pinch) {
        pinch = null;
        const rest = [...pointers.values()][0];
        if (rest) {
          dragging = true;
          lastX = rest.x;
          pressX = rest.x;
          pinched = true;
          quickSamples.length = 0;
        }
      }
      if (!dragging || pointers.size > 0) return;
      dragging = false;
      if (e.type !== 'pointerup' || pinched) { quickSamples.length = 0; return; }
      const travel = Math.abs(e.clientX - pressX);
      const velocity = releaseVelocity(
        [...quickSamples, { x: e.clientX, timeStamp: e.timeStamp }], e.timeStamp);
      quickSamples.length = 0;
      if (this.quickScroll && startsFling(travel, velocity)) this.startQuickScroll(velocity);
    };
    plot.addEventListener('pointerup', end);
    plot.addEventListener('pointercancel', end);
    plot.addEventListener('lostpointercapture', (e) => {
      const cursor = this.cursors.find((c) => c.marker.pointerId === e.pointerId);
      if (cursor === undefined) return;
      pointers.delete(e.pointerId);
      cursor.marker.cancelDrag();
      this.syncMarkerCursor(null);
      this.dirty = true;
    });
    plot.addEventListener('pointerleave', () => {
      this.hover = null;
      this.syncMarkerCursor(null);
      this.dirty = true;
    });
    plot.addEventListener('dblclick', (e) => {
      if (this.store.length === 0) return;
      const rect = plot.getBoundingClientRect();
      const raw = Math.round(this.toSample(e.clientX - rect.left));
      this.placeCursorAt(raw, e.clientY - rect.top);
    });

    // Dragging the axis pans, which is what a time ruler is for - except on a cursor's
    // numbered chip, which drags that cursor (DESIGN §6.3). The chip hit-test runs first
    // so a chip always wins over the pan; everywhere else the ruler pans as before.
    let axisDrag = false;
    let axisLast = 0;
    this.el.axis.addEventListener('pointerdown', (e) => {
      this.stopQuickScroll();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      this.el.axis.setPointerCapture(e.pointerId);
      if (this.draggingCursor() === null && this.tryGrabAxisChip(e)) {
        this.hover = null;
        this.syncAxisCursor(e);
        this.dirty = true;
        return;
      }
      axisDrag = true; axisLast = e.clientX;
    });
    this.el.axis.addEventListener('pointermove', (e) => {
      const cursor = this.draggingCursor();
      if (cursor !== null && cursor.marker.pointerId === e.pointerId) {
        this.stack.syncSize();
        const plotRect = this.el.plot.getBoundingClientRect();
        const sample = this.toSample(e.clientX - plotRect.left - this.axisChipOffset);
        // Over the axis there is no row to snap to; dragged down over a channel row,
        // the cursor snaps to that row's edges exactly like a plot drag.
        const row = e.clientY >= plotRect.top ? this.rowAt(e.clientY - plotRect.top) : null;
        const channel = row && row.spec.kind !== 'blank' ? row.spec.channel : null;
        const consumed = cursor.marker.move({
          pointerId: e.pointerId,
          clientX: e.clientX,
          clientY: e.clientY,
          sample,
          captureLength: this.store.length,
          snap: this.snapContext(channel, sample),
        });
        if (consumed) {
          if (cursor.marker.started) this.activeCursorId = cursor.id;
          if (this.measurePageShown()) this.capturePanel.updateCursors(this.cursorRows());
          if (this.measurePageShown()) this.capturePanel.updateCursorDistances(this.cursorDistanceRows());
          this.refreshAnalogVoltages();
          this.dirty = true;
        }
        return;
      }
      if (!axisDrag) { this.syncAxisCursor(e); return; }
      const dpr = globalThis.devicePixelRatio || 1;
      this.stack.panPixels(-(e.clientX - axisLast) * dpr);
      axisLast = e.clientX;
      this.noteViewportIntent();
      this.dirty = true;
    });
    const axisEnd = (e: PointerEvent) => {
      axisDrag = false;
      let markerEnded = false;
      for (const cursor of this.cursors) {
        if (cursor.marker.endDrag(e.pointerId)) markerEnded = true;
      }
      if (this.el.axis.hasPointerCapture(e.pointerId)) {
        this.el.axis.releasePointerCapture(e.pointerId);
      }
      this.syncAxisCursor(e.type === 'pointercancel' ? null : e);
      if (markerEnded) { this.renderPanels(); this.dirty = true; }
    };
    this.el.axis.addEventListener('pointerup', axisEnd);
    // Without this, a cancelled drag (tab switch, system gesture) leaves axisDrag
    // stuck on and every later hover over the ruler pans with no button held.
    this.el.axis.addEventListener('pointercancel', axisEnd);
    this.el.axis.addEventListener('lostpointercapture', (e) => {
      const cursor = this.cursors.find((c) => c.marker.pointerId === e.pointerId);
      if (cursor === undefined) return;
      cursor.marker.cancelDrag();
      this.syncAxisCursor(null);
      this.dirty = true;
    });
    this.el.axis.addEventListener('pointerleave', () => {
      if (this.draggingCursor() === null) this.syncAxisCursor(null);
    });

    window.addEventListener('keydown', (e) => {
      const chord = chordOf(e);
      if (chord === null) return;
      const id = actionOf(chord);
      if (id === null) return;
      if (WORK_ANYWHERE.has(id) && !this.shortcutBlockedByOverlay(e.target)) {
        if (this.runShortcut(id)) e.preventDefault();
        return;
      }
      // The rest belong to the plot. Typing anywhere else - a text field, the chat box,
      // a contenteditable, anything inside the assistant (whose buttons keep focus
      // after a click) or an open dialog - must not leak: Space would start a capture.
      const target = e.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement ||
          target instanceof HTMLTextAreaElement) return;
      if (target instanceof HTMLElement &&
          (target.isContentEditable ||
            target.closest('.select-field, .assistant-panel, .cursor-dist-popover') !== null ||
            target.closest('button, [role="button"], [role="slider"]') !== null)) return;
      if (target instanceof HTMLElement && target.closest('dialog[open]') !== null) return;
      if (this.runShortcut(id)) e.preventDefault();
    });

    // Drag and drop a capture file straight onto the window. While files are over the
    // page the plot shows a drop overlay; enter/leave fire for every child crossed, so
    // FileDragDepth counts them, and drop/dragend always clear it.
    window.addEventListener('dragenter', (e) => {
      this.showDropOverlay(this.fileDrag.enter(e.dataTransfer?.types));
    });
    window.addEventListener('dragleave', () => this.showDropOverlay(this.fileDrag.leave()));
    window.addEventListener('dragend', () => this.showDropOverlay(this.fileDrag.reset()));
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      this.showDropOverlay(this.fileDrag.reset());
      const files = [...(e.dataTransfer?.files ?? [])];
      if (files.length) void this.openFiles(files);
    });
  }

  private shortcutBlockedByOverlay(target: EventTarget | null): boolean {
    if (document.querySelector(`dialog[open]:not(#${SETTINGS_DIALOG_ID})`) !== null) return true;
    return target instanceof Element && target.closest('[role="dialog"]') !== null;
  }

  private runShortcut(id: ShortcutId): boolean {
    switch (id) {
      case 'capture.toggle':
        this.primaryAction();
        return true;
      case 'view.fit':
        this.stopQuickScroll();
        this.beginViewportGesture();
        if (!this.fitLockedViewport()) this.stack.zoomToFit();
        this.dirty = true;
        return false;
      case 'cursors.clear':
        if (document.querySelector('.cursor-dist-popover:popover-open') !== null) return false;
        if (this.cursorReadOnly()) return false;
        this.releaseMarkerPointer();
        this.clearCursors();
        this.renderPanels();
        this.dirty = true;
        return false;
      case 'view.cursorsZoom':
        this.zoomToCursorInterval();
        return true;
      case 'view.zoomIn':
        this.keyZoom(1);
        return true;
      case 'view.zoomOut':
        this.keyZoom(-1);
        return true;
      case 'view.panLeft':
        this.keyPan(-1, false);
        return true;
      case 'view.panRight':
        this.keyPan(1, false);
        return true;
      case 'view.panLeftPage':
        this.keyPan(-1, true);
        return true;
      case 'view.panRightPage':
        this.keyPan(1, true);
        return true;
      case 'theme.next': {
        const index = THEME_MODES.indexOf(getMode());
        setMode(THEME_MODES[(index + 1) % THEME_MODES.length]!);
        return true;
      }
      case 'file.open':
        if (this.settingsDialog.isOpen) this.settingsDialog.close();
        this.channelList.closeDialog();
        this.menuStack.closeOthers(this.openMenu, 'outside');
        this.openMenu.toggle(this.openItems());
        return true;
      case 'file.save':
        if (this.settingsDialog.isOpen) this.settingsDialog.close();
        this.channelList.closeDialog();
        this.menuStack.closeOthers(this.saveMenu, 'outside');
        this.saveMenu.toggle(this.saveItems());
        return true;
      case 'settings.open':
        if (this.settingsDialog.isOpen) {
          this.settingsDialog.close();
          return true;
        }
        this.channelList.closeDialog();
        this.menuStack.closeOthers(null, 'outside');
        this.settingsDialog.open(this.el.settings);
        return true;
      case 'sidebar.capture':
        this.applySidebar(selectSidebarPage(this.sidebar, 'capture'));
        return true;
      case 'sidebar.cursors':
        this.applySidebar(selectSidebarPage(this.sidebar, 'measure'));
        return true;
      case 'sidebar.decoders':
        this.applySidebar(selectSidebarPage(this.sidebar, 'decoders'));
        return true;
      case 'sidebar.toggle':
        if (this.sidebar.visible) this.handleCollapse();
        else this.handleExpand();
        return true;
      case 'decoders.add':
        this.selectPage('decoders');
        this.openAddDecoder();
        return true;
      default: {
        const unreachable: never = id;
        return unreachable;
      }
    }
  }

  private showDropOverlay(active: boolean): void {
    this.el.plot.classList.toggle('drop-active', active);
  }

  private rowAt(cssY: number): RowBox | null {
    for (const box of this.stack.boxes()) {
      if (cssY >= box.top && cssY < box.top + box.height) return box;
    }
    return null;
  }

  private tryGrabMarker(e: PointerEvent, rect: DOMRect): boolean {
    if (this.cursorReadOnly()) return false;
    const pointerCssX = e.clientX - rect.left;
    const candidate = nearestCursorGrab(this.grabCandidates(), pointerCssX);
    if (candidate === null) return false;
    const cursor = this.cursorById(candidate.id);
    if (cursor === null) return false;
    const row = this.rowAt(e.clientY - rect.top);
    const grabbed = cursor.marker.tryGrab({
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      pointerCssX,
      markerCssX: candidate.cssX,
      channel: row && row.spec.kind !== 'blank' ? row.spec.channel : null,
      captureLength: this.store.length,
    });
    return grabbed;
  }

  /** The measured chips as the axis painter places them (`drawAxisCanvas`). */
  private measuredAxisChips(): MeasuredCursorChip[] {
    const ctx = this.el.axis.getContext('2d');
    if (!ctx) return [];
    ctx.font = AXIS.markerChip.font;
    const measure = (label: string): number =>
      ctx.measureText(label).width + 2 * AXIS.markerChip.padX;
    return this.cursorChipPlacements(measure, this.el.plot.clientWidth)
      .map((chip) => ({ ...chip, width: measure(chip.label) }));
  }

  /**
   * The axis chip under a pointer event (`hitCursorChip`). The box is the painted one
   * (`paintMarkerChip`: `AXIS.markerChip` top/height/rowGap, centred on `boxX`); touch
   * grows each box to the 48 px target (DESIGN §3.2), and where grown boxes overlap the
   * nearest box centre wins. Outside every box this is null and the ruler pans.
   */
  private axisChipAt(e: PointerEvent): MeasuredCursorChip | null {
    const rect = this.el.axis.getBoundingClientRect();
    return hitCursorChip(
      this.measuredAxisChips(), e.clientX - rect.left, e.clientY - rect.top,
      e.pointerType === 'touch' ? TOUCH_TARGET_PX : null,
    );
  }

  /**
   * Grab the cursor whose axis chip is under the pointer, through the same
   * `WaveformMarker.tryGrab` path as a plot grab. The grab is on the chip, not on the
   * line, so it is requested at the line itself; the move keeps the pointer's offset
   * (`axisChipOffset`) so the cursor does not jump to the pointer.
   */
  private tryGrabAxisChip(e: PointerEvent): boolean {
    if (this.cursorReadOnly()) return false;
    if (this.store.length === 0) return false;
    const chip = this.axisChipAt(e);
    if (chip === null) return false;
    const cursor = this.cursorById(chip.id);
    if (cursor === null) return false;
    const pointerCssX = e.clientX - this.el.plot.getBoundingClientRect().left;
    const grabbed = cursor.marker.tryGrab({
      pointerId: e.pointerId,
      clientX: e.clientX,
      clientY: e.clientY,
      pointerCssX: chip.anchorX,
      markerCssX: chip.anchorX,
      channel: null,
      captureLength: this.store.length,
    });
    if (grabbed) this.axisChipOffset = pointerCssX - chip.anchorX;
    return grabbed;
  }

  /** The ruler's pointer: grab over a chip, grabbing while one drags, else ew-resize. */
  private syncAxisCursor(e: PointerEvent | null): void {
    const dragging = e !== null && this.draggingCursor()?.marker.pointerId === e.pointerId;
    const locked = this.cursorReadOnly();
    const over = !dragging && !locked && e !== null && e.pointerType !== 'touch' &&
      this.store.length > 0 && this.axisChipAt(e) !== null;
    this.el.axis.classList.toggle('marker-grabbing', dragging);
    this.el.axis.classList.toggle('marker-grab', over);
  }

  private snapContext(channel: number | null, center: number): MarkerSnapContext | null {
    const store = this.store;
    if (channel === null) return null;
    if (!Number.isInteger(channel) || channel < 0 || channel >= store.channelCount) return null;
    if (this.channels[channel]?.enabled !== true) return null;
    if (!Number.isFinite(center) || center < 0 || center > store.length - 1) return null;
    const radii = markerSnapRadii(
      globalThis.devicePixelRatio || 1, this.stack.view.samplesPerPixel,
    );
    if (radii === null) return null;
    return {
      exactRadiusSamples: radii.exactRadiusSamples,
      queryRadiusSamples: radii.queryRadiusSamples,
      readEdges: (lo, hi) => store.edges(channel, lo, hi),
    };
  }

  private cursorReadOnly(): boolean {
    return cursorsLocked({ running: this.running, stopping: this.stopping });
  }

  private placeCursorAt(raw: number, cssY: number): void {
    if (this.cursorReadOnly()) return;
    this.addCursor(this.snapPlacement(raw, cssY) ?? raw);
  }

  private snapPlacement(raw: number, cssY: number): number | null {
    const snap = this.snapContext(this.rowAt(cssY)?.spec.channel ?? null, raw);
    if (snap === null) return null;
    const window = markerEdgeWindow(raw, snap.queryRadiusSamples, this.store.length);
    if (window === null) return null;
    return nearestMarkerEdge(
      snap.readEdges(window.lo, window.hi), raw, snap.exactRadiusSamples,
    );
  }

  private grabCandidates(): CursorGrabCandidate[] {
    const candidates: CursorGrabCandidate[] = [];
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample === null) continue;
      candidates.push({ id: cursor.id, cssX: this.toPx(sample) });
    }
    return candidates;
  }

  private cursorById(id: number | null): CursorLine | null {
    if (id === null) return null;
    return this.cursors.find((cursor) => cursor.id === id) ?? null;
  }

  private activeCursor(): CursorLine | null {
    return this.cursorById(this.activeCursorId);
  }

  private draggingCursor(): CursorLine | null {
    return this.cursors.find((cursor) => cursor.marker.isDragging) ?? null;
  }

  private renumberCursors(): void {
    const labels = cursorLabels(this.cursors.length);
    for (let index = 0; index < this.cursors.length; index++) {
      this.cursors[index]!.marker.setLabel(labels[index]!);
      this.cursors[index]!.marker.setColor(cursorColor(index));
    }
  }

  private addCursor(sample: number): void {
    const marker = new WaveformMarker('', cursorColor(this.cursors.length));
    marker.setSample(sample, this.store.length);
    if (marker.sample === null) return;
    const id = this.nextCursorId++;
    this.cursors.push({ id, marker });
    this.renumberCursors();
    this.activeCursorId = id;
    if (this.cursors.length === 2) {
      const seeded = seedDistanceRow(
        this.distanceRows, this.nextDistanceRowId, this.defaultCursorPair() ?? [],
      );
      if (seeded !== null) {
        this.distanceRows = seeded;
        this.nextDistanceRowId++;
      }
    }
    this.renderPanels();
    this.dirty = true;
  }

  /** A new measurement row starts on the two latest cursors, earlier first (B - A > 0). */
  private defaultCursorPair(): [number, number] | null {
    return defaultCursorPair(this.cursors.map((cursor) => ({ id: cursor.id, sample: cursor.marker.sample })));
  }

  private addDistanceRow(): void {
    if (this.cursorReadOnly()) return;
    const rows = appendDistanceRow(this.distanceRows, this.nextDistanceRowId, this.defaultCursorPair());
    if (rows === this.distanceRows) return;
    this.distanceRows = rows;
    this.nextDistanceRowId++;
    this.renderPanels();
  }

  private removeDistanceRow(rowId: number): void {
    if (this.cursorReadOnly()) return;
    this.distanceRows = dropDistanceRow(this.distanceRows, rowId);
    this.renderPanels();
  }

  private zoomDistanceRow(rowId: number): void {
    const row = this.distanceRows.find((candidate) => candidate.id === rowId);
    if (row === undefined || row.a === null || row.b === null) return;
    this.zoomToCursorInterval([row.a, row.b]);
  }

  private pickDistanceCursor(rowId: number, side: DistanceSide, cursorId: number): void {
    if (this.cursorReadOnly()) return;
    this.distanceRows = assignDistanceCursor(this.distanceRows, rowId, side, cursorId);
    this.renderPanels();
    const invoker = document.getElementById(cursorDistanceSideId(rowId, side));
    if (invoker !== null) invoker.focus();
  }

  private cursorDistanceRows(): CursorDistanceRowView[] {
    const labels = cursorLabels(this.cursors.length);
    const sides = new Map<number, CursorDistanceSideView>();
    for (let index = 0; index < this.cursors.length; index++) {
      const cursor = this.cursors[index]!;
      sides.set(cursor.id, { id: cursor.id, label: labels[index]!, color: cursorColor(index) });
    }
    const samples = new Map<number, number>();
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample !== null && Number.isFinite(sample)) samples.set(cursor.id, sample);
    }
    const samplePeriod = 1 / this.store.samplerate;
    return this.distanceRows.map((row, index) => ({
      id: row.id,
      row: index + 1,
      a: row.a === null ? null : sides.get(row.a) ?? null,
      b: row.b === null ? null : sides.get(row.b) ?? null,
      delta: distanceCell(row, samples, samplePeriod),
    }));
  }

  private edgeChannels(): number[] {
    return this.enabledChannels().map((channel) => channel.index);
  }

  private edgeChannelOptions(): CursorEdgeChannelView[] {
    return this.enabledChannels().map((channel) => ({ index: channel.index, name: channel.name }));
  }

  private reconcileEdgeChannels(): void {
    this.edgeRows = pruneEdgeChannels(this.edgeRows, new Set(this.edgeChannels()));
  }

  private addEdgeRow(): void {
    if (this.cursorReadOnly()) return;
    const rows = appendEdgeRow(
      this.edgeRows, this.nextEdgeRowId, this.edgeChannels()[0] ?? null, this.defaultCursorPair());
    if (rows === this.edgeRows) return;
    this.edgeRows = rows;
    this.nextEdgeRowId++;
    this.renderPanels();
  }

  private removeEdgeRow(rowId: number): void {
    if (this.cursorReadOnly()) return;
    this.edgeRows = dropEdgeRow(this.edgeRows, rowId);
    this.renderPanels();
  }

  private pickEdgeCursor(rowId: number, side: DistanceSide, cursorId: number): void {
    if (this.cursorReadOnly()) return;
    this.edgeRows = assignEdgeCursor(this.edgeRows, rowId, side, cursorId);
    this.renderPanels();
    const invoker = document.getElementById(cursorEdgeSideId(rowId, side));
    if (invoker !== null) invoker.focus();
  }

  private pickEdgeChannel(rowId: number, channel: number | null): void {
    if (this.cursorReadOnly()) return;
    this.edgeRows = assignEdgeChannel(this.edgeRows, rowId, channel);
    this.renderPanels();
  }

  private cursorRows(): CursorRowView[] {
    const origin = this.triggerSampleIndex ?? 0;
    const rows: Omit<CursorRowView, 'time'>[] = [];
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample === null) continue;
      rows.push({
        id: cursor.id,
        label: cursor.marker.label,
        color: cursor.marker.color,
        seconds: (sample - origin) / this.store.samplerate,
        sample,
      });
    }
    const times = formatCursorTimes(rows, 1 / this.store.samplerate);
    return rows.map((row, index) => ({ ...row, time: times[index]! }));
  }

  private cursorEdgeRows(): CursorEdgeRowView[] {
    const labels = cursorLabels(this.cursors.length);
    const sides = new Map<number, CursorDistanceSideView>();
    const samples = new Map<number, number>();
    for (let index = 0; index < this.cursors.length; index++) {
      const cursor = this.cursors[index]!;
      sides.set(cursor.id, { id: cursor.id, label: labels[index]!, color: cursorColor(index) });
      const sample = cursor.marker.sample;
      if (sample !== null && Number.isFinite(sample)) samples.set(cursor.id, sample);
    }
    const channels = new Set(this.edgeChannels());
    const locked = this.cursorReadOnly();
    return this.edgeRows.map((row, index) => {
      let result = CURSOR_EDGE_EMPTY_RESULT;
      const aSample = row.a === null ? undefined : samples.get(row.a);
      const bSample = row.b === null ? undefined : samples.get(row.b);
      if (locked) {
        result = CURSOR_EDGE_DEFERRED_RESULT;
      } else if (this.store.length > 0 && row.channel !== null && channels.has(row.channel) &&
          aSample !== undefined && bSample !== undefined &&
          aSample <= this.store.length && bSample <= this.store.length) {
        result = countCursorEdges(this.store, row.channel, aSample, bSample).cell;
      }
      return {
        id: row.id,
        row: index + 1,
        a: row.a === null ? null : sides.get(row.a) ?? null,
        b: row.b === null ? null : sides.get(row.b) ?? null,
        channel: row.channel !== null && channels.has(row.channel) ? row.channel : null,
        result,
      };
    });
  }

  private focusCursor(id: number): void {
    this.stopQuickScroll();
    const cursor = this.cursorById(id);
    const sample = cursor?.marker.sample ?? null;
    if (sample === null) return;
    this.noteViewportIntent();
    const span = this.stack.viewport.end - this.stack.viewport.start;
    this.stack.setViewport(sample - span / 2, sample + span / 2);
    this.activeCursorId = id;
    this.renderPanels();
    this.dirty = true;
  }

  private removeCursor(id: number): void {
    if (this.cursorReadOnly()) return;
    const index = this.cursors.findIndex((cursor) => cursor.id === id);
    if (index < 0) return;
    this.cursors.splice(index, 1);
    if (this.activeCursorId === id) {
      const last = this.cursors[this.cursors.length - 1];
      this.activeCursorId = last === undefined ? null : last.id;
    }
    this.renumberCursors();
    this.distanceRows = pruneDistancePairs(
      this.distanceRows, new Set(this.cursors.map((cursor) => cursor.id)),
    );
    this.edgeRows = pruneEdgeCursors(
      this.edgeRows, new Set(this.cursors.map((cursor) => cursor.id)),
    );
    this.renderPanels();
    this.dirty = true;
  }

  private clearCursors(): void {
    this.cursors = [];
    this.activeCursorId = null;
    this.distanceRows = clearDistancePairs(this.distanceRows);
    this.edgeRows = clearEdgeCursors(this.edgeRows);
  }

  private cancelMarkerDrags(): void {
    for (const cursor of this.cursors) cursor.marker.cancelDrag();
  }

  /**
   * [CHOSEN] : hovering a digital pulse produces measurements with no
   * clicking at all - width and period brackets plus a readout of duty, frequency and
   * 1/width. Matching it is explicitly "not optional".
   */
  private updateHover(cssX: number, cssY: number): void {
    this.hover = null;
    const store = this.store;
    if (store.length === 0) { this.dirty = true; return; }

    const box = this.rowAt(cssY);
    if (!box || box.spec.kind === 'lane' || box.spec.kind === 'blank') { this.dirty = true; return; }
    if (box.spec.kind === 'analog') {
      const bv = this.busViews[box.spec.bus ?? -1];
      const s = Math.round(this.toSample(cssX));
      if (bv && s >= 0 && s < store.length && validateBusSpec(bv.spec, store.channelCount).length === 0) {
        const v = busValueAtFiltered(store, bv, s, this.analogNoiseFilter);
        const raw = Number.isNaN(v) ? t('bus.unknown') : busLabel(bv, v);
        const codeText = Number.isInteger(v) ? String(v) : v.toPrecision(4);
        this.hover = {
          pointerX: cssX, rowTop: box.top, rowBand: box.band, color: bv.color,
          widthX0: null, widthX1: null, periodX0: null, periodX1: null,
          lines: [`${bv.name} = ${raw}`, ...(bv.fullScaleV !== null && !Number.isNaN(v) ? [`${t('bus.code')} ${codeText}`] : [])],
        };
      }
      this.dirty = true;
      return;
    }

    const ch = box.spec.channel;
    const s = Math.round(this.toSample(cssX));
    if (s < 0 || s >= store.length) { this.dirty = true; return; }

    // Look outward in widening windows rather than scanning the whole capture: edges() is
    // a linear scan, and on a dense channel over 100M samples that is a 200 MB answer.
    const spp = Math.max(1, this.stack.view.samplesPerPixel);
    let win = Math.max(64, Math.ceil(spp * 200));
    let prev = -1;
    let next = -1;
    let next2 = -1;
    for (let attempt = 0; attempt < 8; attempt++) {
      const lo = Math.max(0, s - win);
      const hi = Math.min(store.length, s + win * 2);
      const e = store.edges(ch, lo, hi);
      prev = -1; next = -1; next2 = -1;
      for (let i = 0; i < e.length; i++) {
        if (e[i]! <= s) prev = e[i]!;
        else if (next < 0) next = e[i]!;
        else if (next2 < 0) { next2 = e[i]!; break; }
      }
      if (prev >= 0 && next >= 0 && next2 >= 0) break;
      if (lo === 0 && hi === store.length) break;
      win *= 4;
    }

    const sr = store.samplerate;
    const lines: string[] = [];
    let widthX0: number | null = null;
    let widthX1: number | null = null;
    let periodX0: number | null = null;
    let periodX1: number | null = null;

    if (prev >= 0 && next >= 0) {
      const width = (next - prev) / sr;
      widthX0 = this.toPx(prev);
      widthX1 = this.toPx(next);
      lines.push(t('hover.width', { duration: formatDuration(width) }));
      lines.push(t('hover.widthInv', { freq: formatFreq(1 / width) }));
      if (next2 >= 0) {
        const period = (next2 - prev) / sr;
        periodX0 = this.toPx(prev);
        periodX1 = this.toPx(next2);
        lines.unshift(t('hover.freq', { freq: formatFreq(1 / period) }));
        lines.unshift(t('hover.duty', { pct: ((width / period) * 100).toFixed(2) }));
      }
    } else {
      lines.push(t('hover.noTransition'));
    }

    this.hover = {
      pointerX: cssX,
      rowTop: box.top,
      rowBand: box.band,
      color: this.channels[ch]?.color ?? channelColor(ch),
      widthX0, widthX1, periodX0, periodX1,
      lines,
    };
    this.dirty = true;
  }

  private setFollow(on: boolean): void {
    this.stack.setFollowLatest(on);
  }

  /** Forget the trigger position and any window it owned. Used by every T reset. */
  private clearTriggerSample(): void {
    this.triggerSampleIndex = null;
    this.triggerViewPending = false;
    this.triggerViewOffsetStart = 0;
    this.triggerViewOffsetEnd = 0;
    this.triggerViewLock = null;
    this.triggerViewLost = false;
    this.triggerAutoDisarmed = false;
  }

  /** Bookkeeping shared by every viewport gesture. */
  /** The shared wheel decision for the plot, axis and overview strip right now. */
  private wheelActionFor(e: WheelModifiers, target: 'rows' | 'fit' = 'rows'): WheelAction {
    // The corner Fit button is a zoom control, not a row surface (DESIGN §3.4).
    if (target === 'fit') return fitWheelAction(e, this.store.length > 0);
    return wheelAction(e, { wheelZooms: this.wheelZooms, hasCapture: this.store.length > 0 });
  }

  /** `+`/`-`: zoom one wheel notch around the centre of the plot. */
  private keyZoom(direction: 1 | -1): void {
    if (this.store.length === 0) return;
    this.stopQuickScroll();
    this.stack.zoomAt(this.stack.widthDevicePx / 2, direction > 0 ? Math.SQRT1_2 : Math.SQRT2);
    this.noteViewportIntent();
    this.dirty = true;
  }

  /** Arrows: pan a tenth of the visible span; with Shift, half of it. */
  private keyPan(direction: 1 | -1, big: boolean): void {
    if (this.store.length === 0) return;
    this.stopQuickScroll();
    this.stack.panPixels(direction * this.stack.widthDevicePx * (big ? 0.5 : 0.1));
    this.noteViewportIntent();
    this.dirty = true;
  }

  private beginViewportGesture(): void {
    if (this.session) this.viewIntent = true;
    this.setFollow(false);
    this.clearPersistence('display-change');
  }

  /**
   * A viewport gesture finished. The trigger owns the DurationWindow, not the view: the
   * gesture may pan/zoom the user's ViewWindow anywhere inside D, but it never moves T,
   * never resets V to T, and never releases the lock. Clamping V into D is the only
   * coupling.
   */
  private noteViewportIntent(): void {
    this.beginViewportGesture();
    this.clampLockView();
  }

  /** Keep the ViewWindow inside the DurationWindow; T and the lock are untouched. */
  private clampLockView(): void {
    const lock = this.triggerViewLock;
    if (!lock || this.triggerSampleIndex === null) return;
    const D = this.loopRetentionLen;
    if (!(D > 0)) return;
    const view = this.stack.view;
    const clamped = clampLoopViewOffsets(
      view.start - this.triggerSampleIndex,
      view.end - this.triggerSampleIndex,
      lock.fraction, D,
    );
    this.triggerViewOffsetStart = clamped.start;
    this.triggerViewOffsetEnd = clamped.end;
    this.placeLockViewport();
  }

  /** Place the user's ViewWindow at its stored offsets from the current T. */
  private placeLockViewport(): void {
    if (this.triggerSampleIndex === null) return;
    const start = this.triggerSampleIndex + this.triggerViewOffsetStart;
    const end = this.triggerSampleIndex + this.triggerViewOffsetEnd;
    if (end > start) this.stack.restoreViewport(start, end);
  }

  /** Explicit viewport command (assistant/screenshot driver): clamp like a gesture. */
  private noteExplicitViewport(): void {
    this.stopQuickScroll();
    this.beginViewportGesture();
    this.clampLockView();
  }

  /**
   * Fit resets the user's ViewWindow to the whole DurationWindow. It is a view command
   * only: the data window, T and the trigger lock are untouched.
   */
  private fitViewport(): void {
    this.stopQuickScroll();
    this.beginViewportGesture();
    if (!this.fitLockedViewport()) this.stack.zoomToFit();
    this.dirty = true;
  }

  /**
   * Fit a held Loop view to its data window. Returns false when no lock owns the view,
   * so the caller can fall back to the ordinary zoom-to-fit.
   */
  private fitLockedViewport(): boolean {
    const lock = this.triggerViewLock;
    if (lock && this.triggerSampleIndex !== null && this.loopRetentionLen > 0) {
      this.triggerViewOffsetStart = -lock.fraction * this.loopRetentionLen;
      this.triggerViewOffsetEnd = (1 - lock.fraction) * this.loopRetentionLen;
      this.placeLockViewport();
      return true;
    }
    return false;
  }

  private zoomToCursorInterval(pair?: readonly [number, number]): void {
    const plan = planCursorZoom(
      this.cursors.map((cursor) => ({ cursorId: cursor.id, sample: cursor.marker.sample })), pair);
    if (plan.kind === 'refuse') {
      this.setFileNotice({ key: CURSOR_ZOOM_REFUSALS[plan.reason] });
      return;
    }
    this.stack.setViewport(plan.start, plan.end);
    this.noteExplicitViewport();
    const view = this.stack.view;
    const exact = view.start === plan.start && view.end === plan.end;
    const noticeFree = this.fileNotice === null || CURSOR_ZOOM_NOTICES.has(this.fileNotice.key);
    if (noticeFree) this.setFileNotice(exact ? null : { key: 'notice.cursorZoomLoopLimited' });
    this.dirty = true;
  }

  /**
   * The extent the overview strip represents. A running loop shows its loop window, not
   * the retained length: a locked view maps the true data window [T - f*L, T + (1-f)*L]
   * (a local roll can leave the store front up to 63 samples before that start, so the
   * front is NOT the window origin), and a free run shows the newest window. Keeping the
   * span fixed is what stops the strip's scale and frame from shrinking and scrolling as
   * the store grows and drops.
   */
  private overviewWindow(): { start: number; span: number } {
    return loopOverviewWindow({
      loop: this.captureIsLoop,
      length: this.store.length,
      retention: this.loopRetentionLen,
      lockFraction: this.triggerViewLock?.fraction ?? null,
      triggerSample: this.triggerSampleIndex,
    });
  }

  /** Overview click/drag: put the viewport's center on `sample`, preserving its span. */
  private centerOverview(sample: number): void {
    if (this.store.length <= 0) return;
    const view = this.stack.viewport;
    const span = view.end - view.start;
    this.stack.setViewport(sample - span / 2, sample + span / 2);
    this.clampLockView();
    this.dirty = true;
  }

  /** Overview horizontal wheel: move the viewport by `samples`, preserving its span. */
  private panOverview(samples: number): void {
    if (this.store.length <= 0) return;
    const view = this.stack.viewport;
    this.stack.setViewport(view.start + samples, view.end + samples);
    this.clampLockView();
    this.dirty = true;
  }

  /** Overview wheel zoom: keep `anchor` fixed while the visible span scales by `factor`. */
  private zoomOverview(anchor: number, factor: number): void {
    if (this.store.length <= 0 || !(factor > 0) || !Number.isFinite(factor)) return;
    const view = this.stack.viewport;
    if (!(view.end > view.start)) return;
    const span = view.end - view.start;
    const start = anchor - (anchor - view.start) * factor;
    this.stack.setViewport(start, start + span * factor);
    this.clampLockView();
    this.dirty = true;
  }

  /** The gesture changed the view; store it as this session's fixed T-relative interval. */
  private captureFixedView(): void {
    this.viewIntent = false;
    const session = this.session;
    const sr = this.store.samplerate;
    if (!session || !(sr > 0)) return;
    // The displayed origin, not just the current wave's T: while a Repeat wave waits,
    // the previous wave's T anchors the view the user is actually moving.
    const origin = this.displayOriginSample();
    const view = this.stack.view;
    if (!(view.end > view.start)) return;
    this.session = sessionWithManualView(session,
      (view.start - origin) / sr, (view.end - origin) / sr);
  }

  /**
   * The current sweep's retained range, in seconds relative to T (or to the sweep start
   * when it has no trigger). `triggerActive` is true only once a trigger sample exists.
   * The window is the sweep's configured/expected range, not the live store: a Fixed
   * view that the sweep will cover later is not stale yet.
   */
  private sessionRetainedSeconds(): {
    startSec: number; endSec: number; triggerActive: boolean;
  } {
    const sr = this.store.samplerate;
    if (!(sr > 0)) return { startSec: 0, endSec: 0, triggerActive: false };
    const triggerActive = this.triggerSampleIndex !== null;
    if (this.captureUsesSoftwareTrigger && this.captureTriggerBase) {
      const pre = this.captureTriggerBase.preTriggerSamples / sr;
      const post = Math.max(0,
        this.captureLimitSamples - this.captureTriggerBase.preTriggerSamples) / sr;
      return { startSec: -pre, endSec: post, triggerActive };
    }
    return { startSec: 0, endSec: this.captureLimitSamples / sr, triggerActive };
  }

  /**
   * Resolve and apply the session's view policy for the current sweep.
   *
   * FollowLive keeps the renderer's right-edge pin; Fixed restores the stored T-relative
   * interval; a Fixed interval that no longer fits the sweep's retained range falls back
   * to the mode default (never an automatic Fit). The Loop trigger lock still owns the
   * Loop viewport in this stage, so Loop is skipped here.
   */
  private applySessionView(): void {
    const session = this.session;
    if (!session || this.settings.mode === 'loop') return;
    // While the previous Repeat wave is still on screen, its own T and the previous
    // policy are what the user sees; the new wave's policy applies once it owns the plot.
    if (this.repeatShowingFront) return;
    // While a sweep waits for its trigger, the previous display and view stay valid.
    if (this.captureUsesSoftwareTrigger && this.triggerSampleIndex === null) return;
    const sr = this.store.samplerate;
    if (!(sr > 0)) return;
    const retained = this.sessionRetainedSeconds();
    const resolved = resolveSessionView(session, {
      triggerActive: retained.triggerActive,
      retained: { startSec: retained.startSec, endSec: retained.endSec },
      fraction: this.triggerViewFraction,
    });
    this.session = resolved.session;
    if (resolved.policy.kind === 'fixed') {
      const range = secondsRangeToSamples(resolved.view, sr);
      const origin = this.triggerSampleIndex ?? 0;
      const start = origin + range.start;
      const end = origin + range.end;
      const view = this.stack.view;
      if (Math.abs(view.start - start) > 0.5 || Math.abs(view.end - end) > 0.5) {
        this.stack.restoreViewport(start, end);
      }
      if (this.stack.followLatest) this.setFollow(false);
      return;
    }
    // FollowLive (the default, and the Fixed-out-of-range fallback): keep the current
    // span and pin its right edge to the newest sample.
    if (!this.stack.followLatest) this.setFollow(true);
  }

  /**
   * Choose what the Repeat display shows: the current wave alone (FollowLive, or no old
   * layer), the previous wave while the current one waits for its trigger, or the
   * two-layer composite that keeps a Fixed viewport filled while the new wave advances.
   *
   * Called after the session policy is resolved, because only a Fixed viewport needs the
   * old layer: FollowLive always looks at the newest samples and never past them.
   */
  private updateRepeatDisplay(): void {
    if (!this.repeatSession || this.settings.mode !== 'repeat' || !this.waveStore) return;
    if (this.repeatShowingFront) return;
    if (this.pendingCaptureStore !== null) return;
    const back = this.waveStore;
    const front = this.repeatFront;
    const fixed = this.session?.policy.kind === 'fixed';
    if (fixed && front && front.store !== back &&
        (back.length > 0 || front.store.length > 0)) {
      const origin = this.triggerSampleIndex ?? 0;
      if (!this.repeatComposite ||
          this.repeatComposite.front !== front.store ||
          this.repeatComposite.back !== back ||
          this.repeatComposite.frontOrigin !== front.origin) {
        this.repeatComposite = new RepeatCompositeStore(back, origin, front);
      } else {
        this.repeatComposite.setBackOrigin(origin);
      }
      if (this.storeRef.target !== this.repeatComposite) this.setDisplayStore(this.repeatComposite);
      this.applyPendingCursorDelta();
      return;
    }
    this.repeatComposite = null;
    this.setDisplayStore(back);
    this.applyPendingCursorDelta();
  }

  /**
   * Apply the previous-wave-to-current-wave cursor offset after a display hand-over.
   * A cursor whose old-layer sample has no counterpart in the new store is dropped,
   * with the same policy the tool used before the cursor list replaced marker A.
   */
  private applyPendingCursorDelta(): void {
    const delta = this.pendingCursorDelta;
    if (delta === null) return;
    this.pendingCursorDelta = null;
    let changed = false;
    const survivors: CursorLine[] = [];
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample === null || cursor.marker.isDragging) {
        // A live drag's sample comes from the pointer; the next pointermove re-derives
        // it against the new display, so translating it mid-gesture would fight it.
        survivors.push(cursor);
        continue;
      }
      const remapped = remapRepeatSample(sample, delta, this.store.length);
      if (remapped === null) { changed = true; continue; }
      cursor.marker.setSample(remapped, this.store.length);
      changed = true;
      survivors.push(cursor);
    }
    if (!changed) return;
    const before = this.cursors.length;
    this.cursors = survivors;
    if (this.cursors.length !== before) {
      if (this.activeCursorId !== null && this.cursorById(this.activeCursorId) === null) {
        const last = this.cursors[this.cursors.length - 1];
        this.activeCursorId = last === undefined ? null : last.id;
      }
      this.renumberCursors();
      this.distanceRows = pruneDistancePairs(
        this.distanceRows, new Set(this.cursors.map((cursor) => cursor.id)),
      );
      this.edgeRows = pruneEdgeCursors(
        this.edgeRows, new Set(this.cursors.map((cursor) => cursor.id)),
      );
      // A dropped cursor changes the row list; a pure shift only rewrites its cells.
      this.renderPanels();
    } else if (this.capturePageShown()) {
      this.capturePanel.updateCursors(this.cursorRows());
      this.capturePanel.updateCursorDistances(this.cursorDistanceRows());
      this.capturePanel.updateCursorEdges(this.cursorEdgeRows());
    }
    this.dirty = true;
  }

  /**
   * The previous wave stops owning the plot as soon as this one can show something: its
   * first samples when trigger-free, or its trigger's data block. Called before the
   * session view is resolved so the same frame uses the new display origin.
   */
  private releaseRepeatHold(): void {
    if (!this.repeatShowingFront) return;
    const back = this.waveStore;
    if (!back) return;
    if (!repeatHoldReleased({
      showingFront: this.repeatShowingFront,
      backLength: back.length,
      softwareTrigger: this.captureUsesSoftwareTrigger,
      triggerState: this.triggerState,
      triggerSampleIndex: this.triggerSampleIndex,
    })) return;
    const front = this.repeatFront;
    if (front && this.cursors.some((cursor) =>
      cursor.marker.sample !== null && !cursor.marker.isDragging)) {
      // The plot is moving from the old store's coordinates to the current wave's. The
      // offset is the same one the composite uses for the old layer.
      this.pendingCursorDelta = (this.triggerSampleIndex ?? 0) - front.origin;
    }
    this.repeatShowingFront = false;
    this.repeatHeldTrigger = null;
    this.refreshAnalogVoltages();
  }

  /** The displayed store's T: the current wave's trigger, or the held old wave's T. */
  private displayTriggerSample(): number | null {
    if (this.repeatShowingFront) return this.repeatHeldTrigger;
    return this.triggerSampleIndex ?? this.repeatHeldTrigger;
  }

  /** The displayed store's T: the current wave's trigger, or the held old wave's T. */
  private displayOriginSample(): number {
    return this.displayTriggerSample() ?? 0;
  }

  /**
   * Repeat background tints: the old span(s) and the current wave's span in the viewport.
   * Only requested while the composite is displayed and an old region is actually
   * visible; the two surfaces are the whole signal (no vertical rule).
   */
  private repeatTintRegions(): RegionTint[] | null {
    const composite = this.repeatComposite;
    if (!composite || this.storeRef.target !== composite) return null;
    const rate = composite.samplerate;
    if (!(rate > 0)) return null;
    const view = this.stack.view;
    const origin = composite.backOrigin;
    const surface = repeatSurfacePixels(composite, {
      startSec: (view.start - origin) / rate,
      endSec: (view.end - origin) / rate,
    }, this.el.plot.clientWidth);
    if (!surface || surface.old.length === 0) return null;
    const tints: RegionTint[] = surface.old.map((span) => ({
      startCss: span.x0, endCss: span.x1, color: this.palette.repeatPreviousSurface,
    }));
    if (surface.current) {
      tints.push({
        startCss: surface.current.x0, endCss: surface.current.x1,
        color: this.palette.repeatCurrentSurface,
      });
    }
    return tints;
  }

  private clearRepeatLayers(): void {
    // A session ended while the two-layer composite was displayed: the previous wave is
    // not part of this capture, so hand the plot back to the current store. (A running
    // wave reaching this path has already been stopped; a partial capture may therefore
    // show blank time beyond its end, which is the truth.)
    if (this.repeatComposite && this.storeRef.target === this.repeatComposite && this.waveStore) {
      this.setDisplayStore(this.waveStore);
    }
    // A cursor placed on old-layer time may sit past a partial current capture. Same
    // policy as a hand-over: drop it rather than pull it to the end of a shorter wave.
    const wave = this.waveStore;
    if (wave) this.settleCursorsForStore(wave.length);
    this.pendingCursorDelta = null;
    this.repeatFront = null;
    this.repeatComposite = null;
    this.repeatShowingFront = false;
    this.repeatHeldTrigger = null;
    this.refreshAnalogVoltages();
  }

  /**
   * Drop cursors whose samples do not exist in a store of `length`. A live drag keeps
   * its pointer-derived sample because the next pointermove re-derives it.
   */
  private settleCursorsForStore(length: number): void {
    const before = this.cursors.length;
    this.cursors = this.cursors.filter((cursor) => {
      const sample = cursor.marker.sample;
      return sample === null || cursor.marker.isDragging || (sample >= 0 && sample < length);
    });
    if (this.cursors.length === before) return;
    if (this.activeCursorId !== null && this.cursorById(this.activeCursorId) === null) {
      const last = this.cursors[this.cursors.length - 1];
      this.activeCursorId = last === undefined ? null : last.id;
    }
    this.renumberCursors();
    this.distanceRows = pruneDistancePairs(
      this.distanceRows, new Set(this.cursors.map((cursor) => cursor.id)),
    );
    this.edgeRows = pruneEdgeCursors(
      this.edgeRows, new Set(this.cursors.map((cursor) => cursor.id)),
    );
    this.renderPanels();
  }

  private settleHeldCaptureStart(): void {
    const pending = this.pendingCaptureStore;
    if (pending === null) return;
    this.pendingCaptureStore = null;
    this.setDisplayStore(pending);
  }

  /**
   * A stopped/ended Repeat session whose current wave never showed anything keeps the
   * previous completed wave on screen. Make that wave the capture as well, so the plot,
   * the status, Save and the assistant all describe the same samples. Called before the
   * display layers are cleared.
   */
  private settleHeldRepeatWave(): void {
    if (!this.repeatShowingFront) return;
    const front = this.repeatFront;
    if (!front) return;
    this.waveStore = front.store;
    this.triggerSampleIndex = front.hasTrigger ? front.origin : null;
    this.triggerState = front.hasTrigger ? 'triggered' : front.forced ? 'forced' : 'off';
    this.settledHeldCapture = true;
    this.setDisplayStore(front.store);
    this.repeatShowingFront = false;
    this.repeatHeldTrigger = null;
    this.repeatComposite = null;
    this.pendingCursorDelta = null;
    this.refreshAnalogVoltages();
  }

  /**
   * Settle a held previous wave and give it the capture label its samples deserve. The
   * stopped-session paths that do not go through `finishCapture` use this; otherwise a
   * miss's "0 samples / no trigger" label would sit on top of the adopted wave.
   */
  private settleAndLabelHeldWave(): void {
    this.settleHeldRepeatWave();
    if (!this.settledHeldCapture) return;
    const captured = this.captureStore;
    // The settled wave keeps its own trigger state (a forced Auto wave stays "Auto"),
    // so the title says the same thing as the panel.
    this.captureLabel = finishedCaptureLabel(this.triggerState, captured.length, captured.samplerate);
  }

  /**
   * Swap what the renderer reads without touching the capture. A Repeat wave boundary
   * moves between the current store, the previous wave and their composite; those are
   * the same samples in the same coordinate space, so the marker and the view survive.
   * Capture replacement still uses `storeRef.set` and releases the marker pointer first.
   */
  private setDisplayStore(store: SampleStore): void {
    if (this.storeRef.target === store) return;
    this.storeRef.set(store);
  }

  /**
   * Place the initial trigger view. After that the lock is never re-applied by a frame:
   * the local roll updates T and the stored ViewWindow offsets keep V in place. A
   * plot-width change only re-clamps V; `syncSize` has already preserved the time scale.
   */
  private applyTriggerViewAnchor(rescaled: boolean): void {
    if (this.triggerViewPending) {
      // A pending placement belongs to an armed acquisition. A disabled trigger (mask
      // off, or a disarmed capture) must never pin a view from a late match message.
      if (!this.captureUsesSoftwareTrigger || !this.settings.triggerEnableMask) {
        this.triggerViewPending = false;
        this.triggerSampleIndex = null;
        return;
      }
      // The trigger message can precede the coalesced transport block that carries the
      // sample (it is posted as soon as the matcher matches). Place the view only once
      // the store actually holds T, so the first locked frame is not a blank future
      // window; the pending flag survives until then.
      if (this.triggerSampleIndex === null || this.triggerSampleIndex >= this.store.length) return;
      this.triggerViewPending = false;
      const D = this.triggerRollSpan();
      const fraction = this.triggerViewFraction;
      this.triggerViewOffsetStart = -fraction * D;
      this.triggerViewOffsetEnd = (1 - fraction) * D;
      this.triggerViewLock = {
        fraction,
        resumeFollow: this.stack.followLatest,
      };
      this.triggerAutoDisarmed = false;
      // The scanner runs before the block is appended, so it may already have reported
      // crossings after T in this same block. Keep the latest real edge; resetting to T
      // would shorten the quiet window and release the lock early.
      this.lastAnalogCrossingAbs = Math.max(
        this.lastAnalogCrossingAbs,
        this.droppedTotal + this.triggerSampleIndex,
      );
      this.placeLockViewport();
      return;
    }
    if (!rescaled) return;
    this.clampLockView();
  }

  /**
   * The DurationWindow length in samples. It is the base for the local roll budget and
   * for the initial T fraction; the user's ViewWindow span is independent of it.
   */
  private triggerRollSpan(): number {
    if (this.captureIsLoop && this.loopRetentionLen > 0) return this.loopRetentionLen;
    const view = this.stack.view;
    return Math.max(1, view.end - view.start);
  }

  /**
   * Stack size sync from a pointer handler. A plot-width change rescales the sample range,
   * so a trigger-locked viewport must be re-placed now: the next draw's `syncSize()` would
   * already see the new width and report no rescale.
   */
  private syncPlotSize(): void {
    if (this.stack.syncSize().rescaled) this.applyTriggerViewAnchor(true);
  }

  private syncMarkerCursor(pointerCssX: number | null): void {
    const locked = this.cursorReadOnly();
    const nearest = pointerCssX === null || locked
      ? null : nearestCursorGrab(this.grabCandidates(), pointerCssX);
    const next = markerPointerCursor(
      pointerCssX, nearest?.cssX ?? null, this.draggingCursor() !== null,
    );
    if (next === this.markerCursor) return;
    this.markerCursor = next;
    this.el.plot.classList.toggle('marker-grab', next === 'grab');
    this.el.plot.classList.toggle('marker-grabbing', next === 'grabbing');
  }

  // ------------------------------------------------------------------ toolbar

  /**
   * Track the hovered interaction area for the bottom hint bar. Passive and area-
   * granular: moving inside one area does no work, and the bar only rebuilds when the
   * area (or the capture state, checked in renderInteractionBar) actually changes.
   * The bar itself is excluded so reaching down to read it does not reset the hints.
   */
  private wireInteractionHints(): void {
    document.addEventListener('pointermove', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target !== null && this.el.interactionBar.contains(target)) return;
      const area = interactionAreaOf(target);
      if (area === this.hoveredInteractionArea) return;
      this.hoveredInteractionArea = area;
      this.renderInteractionBar();
    }, { passive: true });
  }

  private wireToolbar(): void {
    this.el.connect.addEventListener('click', () => {
      // Connected: a device-info menu, not a second chooser. Idle: the WebUSB chooser.
      if (!this.device) { void this.connect(); return; }
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.deviceMenu, 'outside');
      this.deviceMenu.toggle(this.deviceMenuItems());
    });
    this.el.transport.addEventListener('click', () => this.primaryAction());
    must<HTMLButtonElement>('btn-open').addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.openMenu, 'outside');
      this.openMenu.toggle(this.openItems());
    });
    this.el.fileInput.addEventListener('change', () => {
      const files = [...(this.el.fileInput.files ?? [])];
      // Already confirmed (or nothing to lose) before the chooser opened.
      if (files.length) void this.openFiles(files, true);
    });
    must<HTMLButtonElement>('btn-save').addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.saveMenu, 'outside');
      this.saveMenu.toggle(this.saveItems());
    });
    must<HTMLButtonElement>('btn-fullscreen').addEventListener('click', () => void this.toggleFullscreen());
    document.addEventListener('fullscreenchange', () => this.renderToolbarState());
    must<HTMLButtonElement>('btn-settings').addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(null, 'outside');
      this.settingsDialog.open(this.el.settings);
    });
    this.el.agent.addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.agentMenu, 'outside');
      this.agentMenu.toggle();
    });
    this.el.language.addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.languageMenu, 'outside');
      this.languageMenu.toggle(this.languageItems());
    });
    this.el.theme.addEventListener('click', () => {
      this.channelList.closeDialog();
      this.menuStack.closeOthers(this.themeMenu, 'outside');
      this.themeMenu.toggle(this.themeItems());
    });
    this.el.errorDismiss.addEventListener('click', () => {
      this.statusError = null;
      this.renderErrorBanner();
      this.relayout();
    });
    this.el.errorRetry.addEventListener('click', () => void this.retryAcquire());
    this.el.fileNoticeDismiss.addEventListener('click', () => this.setFileNotice(null));
    this.el.platformNoticeDismiss.addEventListener('click', () => {
      this.platformNoticeDismissed = true;
      try { sessionStorage.setItem(PLATFORM_NOTICE_DISMISSED_KEY, '1'); } catch { /* per-tab convenience only */ }
      this.renderPlatformNotice();
      this.relayout();
    });
    this.el.errorAction.addEventListener('click', () => {
      const action = this.statusError?.action;
      if (!action || this.stopping) return;
      // The remedy edits the next capture's rate through the one settings path; the user
      // starts that capture with Capture/Stop, as always.
      this.applySettings({ ...this.settings, samplerate: action.samplerate });
      this.statusError = null;
      this.renderErrorBanner();
      this.relayout();
    });
  }

  private async toggleFullscreen(): Promise<void> {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
    }
  }

  private setDetailedLabels(on: boolean): void {
    const { start, end } = this.stack.view;
    const follow = this.stack.followLatest;
    this.pendingToolbarViewport = { start, end, follow };
    this.detailedLabels = on;
    this.reflectDetailedLabels();
    this.persistWorkspace();
    this.relayout();
  }

  private setQuickScroll(on: boolean): void {
    this.quickScroll = on;
    this.persistWorkspace();
    if (!on) this.stopQuickScroll();
  }

  private setWheelZooms(on: boolean): void {
    this.wheelZooms = on;
    this.persistWorkspace();
    this.renderInteractionBar(true);
  }

  private setFitRows(on: boolean): void {
    this.fitRows = on;
    this.persistWorkspace();
    this.relayout();
  }

  private setCompactRows(on: boolean): void {
    this.compactRows = on;
    this.persistWorkspace();
    this.relayout();
  }

  private setHideIdle(on: boolean): void {
    this.hideIdleChannels = on;
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
  }

  private setDeveloperTools(on: boolean): void {
    this.developerTools = on;
    this.persistWorkspace();
    this.renderPanels();
  }

  private async clearCache(): Promise<void> {
    if (this.resetting) return;
    this.channelList.closeDialog();
    this.menuStack.closeAll('outside');
    if (this.settingsDialog.isOpen) this.settingsDialog.close();
    const confirmed = await this.confirmDialog.ask({
      title: t('reset.title'),
      body: t('reset.body'),
      confirm: t('reset.confirm'),
      cancel: t('reset.cancel'),
    }, this.el.settings);
    if (!confirmed) {
      this.settingsDialog.open(this.el.settings);
      return;
    }
    this.resetting = true;
    try {
      if (this.running || this.repeatTimer.pending) await this.stopCapture('manual');
      if (this.stopPending) await this.stopPending;
      this.endPendingRepeatSession();
      const report = await clearUserData({
        beforeReload: () => {
          if (this.unloadGuard === null) return;
          window.removeEventListener('beforeunload', this.unloadGuard);
          this.unloadGuard = null;
        },
      });
      if (!report.ok) {
        this.failClearCache(report.failures.length > 0
          ? report.failures[0]!.error
          : report.remaining.join(', '));
      }
    } catch (e) {
      this.failClearCache(e);
    }
  }

  private failClearCache(e: unknown): void {
    this.resetting = false;
    this.syncUnloadGuard();
    this.lastWorkspaceSnapshot = null;
    this.fail('error.clearCache', e, undefined, { notice: { key: 'error.clearCacheNotice' } });
  }

  private deviceMenuItems(): SettingsMenuItem[] {
    const device = this.device;
    if (!device) return [];
    return deviceMenuItems({ name: device.name, serial: device.serial }, {
      disconnect: () => void this.disconnectDevice(),
      connectAnother: () => void this.connect(),
      firmwareUpdate: () => {
        // The updater needs the board for itself: release it here first, and open the
        // page from this click so the popup is not blocked.
        window.open(FIRMWARE_UPDATE_URL, '_blank', 'noopener');
        void this.disconnectDevice();
      },
    });
  }

  /**
   * The user's Disconnect: stop a running capture the normal way, then release the
   * board. The grant is kept, so the next page load still reconnects silently; a replug
   * in this session does not, because nothing is awaiting a reconnect.
   */
  private async disconnectDevice(): Promise<void> {
    try {
      if (this.running) await this.stopCapture('manual');
      if (this.stopPending) await this.stopPending;
      this.endPendingRepeatSession();
    } catch (e) {
      this.fail('error.stopCapture', e);
    }
    if (!this.device) return;
    this.awaitingReconnect = false;
    this.lostSerial = '';
    this.detachDevice();
    this.renderPanels();
  }

  /** The banner's Retry: the granted device first, then the chooser (this is a click). */
  private async retryAcquire(): Promise<void> {
    const hadDevice = this.device !== null;
    this.statusError = null;
    this.renderErrorBanner();
    this.relayout();
    if (!hadDevice) await this.reconnectGranted();
    if (this.statusError === null && (hadDevice || this.device === null)) await this.connect();
  }

  private setFileNotice(notice: { key: MessageKey; vars?: MessageVars } | null): void {
    if (notice === null && this.fileNotice === null) return;
    this.fileNotice = notice;
    this.renderFileNotice();
    this.relayout();
  }

  private renderFileNotice(): void {
    const notice = this.fileNotice;
    this.el.fileNoticeText.textContent = notice ? t(notice.key, notice.vars) : '';
    this.el.fileNotice.hidden = notice === null;
  }

  private renderPlatformNotice(): void {
    const key = platformNoticeKey(this.deviceSupport);
    const show = key !== null && !this.platformNoticeDismissed;
    this.el.platformNoticeText.textContent = show ? t(key) : '';
    this.el.platformNotice.hidden = !show;
  }

  private languageItems(): SettingsMenuItem[] {
    return LOCALES.map((l) => ({
      label: LOCALE_LABELS[l],
      checked: l === getLocale(),
      onPick: () => { void setLocale(l).then((r) => {
        if (r === 'failed') this.fail('error.localeLoad', new DiagnosticError('ui.localeLoad', { locale: l }));
      }); },
    }));
  }

  private reflectDetailedLabels(): void {
    if (this.detailedLabels) document.documentElement.removeAttribute('data-toolbar-labels');
    else document.documentElement.setAttribute('data-toolbar-labels', 'off');
    applyToolbarHints(document, this.detailedLabels);
  }

  private workspaceSnapshot(): WorkspaceSnapshotV1 {
    return {
      version: WORKSPACE_SCHEMA_VERSION,
      detailedLabels: this.detailedLabels,
      wheelZooms: this.wheelZooms,
      developerTools: this.developerTools,
      compactRows: this.compactRows,
      hideIdleChannels: this.hideIdleChannels,
      analogNoiseFilter: this.analogNoiseFilter,
      fitRows: this.fitRows,
      quickScroll: this.quickScroll,
      analogLayout: this.analogLayout,
      // An opened file's rows are the viewed capture; the device layout is what persists.
      channels: (this.deviceLayout?.channels ?? this.channels)
        .map(({ name, color, enabled }) => ({ name, color, enabled })),
      order: [...(this.deviceLayout?.order ?? this.order)],
      capture: {
        channels: this.settings.channels,
        widthExplicit: this.widthExplicit,
        samplerate: this.settings.samplerate,
        samplerateExplicit: this.samplerateExplicit,
        thresholdVolts: this.settings.thresholdVolts,
        mode: this.settings.mode,
        seconds: this.settings.seconds,
        repeatIntervalSeconds: this.settings.repeatIntervalSeconds,
        loopSamples: this.settings.loopSamples,
        testMode: this.settings.testMode,
        triggerEnableMask: this.settings.triggerEnableMask,
        triggerModes: { ...this.settings.triggerModes },
        analogTriggers: { ...this.settings.analogTriggers },
        triggerSource: this.settings.triggerSource,
        preTriggerPercent: this.settings.preTriggerPercent,
      },
      busViews: this.busViews.map((bus) => cloneBusConfig(bus)),
      analyzers: this.analyzers.map((a): PersistedAnalyzer => ({
        id: a.id,
        decoderId: a.decoderId,
        label: a.label,
        ordinal: a.ordinal,
        color: a.color,
        channels: { ...a.channels },
        options: { ...a.options },
        laneChannel: a.laneChannel,
      })),
      sidebar: { page: this.sidebar.page, visible: this.sidebar.visible },
    };
  }

  private persistWorkspace(): void {
    if (this.resetting) return;
    const snapshot = this.workspaceSnapshot();
    const serialized = serializeWorkspaceSnapshot(snapshot);
    if (serialized === this.lastWorkspaceSnapshot) return;
    if (writeWorkspaceSnapshot(snapshot)) this.lastWorkspaceSnapshot = serialized;
  }

  private themeItems(): SettingsMenuItem[] {
    return THEME_MODES.map((m) => ({
      label: t(THEME_MODE_LABEL_KEYS[m]),
      checked: m === getMode(),
      onPick: () => setMode(m),
    }));
  }

  private capturePageShown(): boolean {
    const s = this.sidebar;
    return s.visible && s.page === 'capture';
  }

  private measurePageShown(): boolean {
    const s = this.sidebar;
    return s.visible && s.page === 'measure';
  }

  /**
   * The analog rows paint measurement chips whenever the time view shows a traced
   * analog group, independent of the sidebar page: a scope's on-trace readouts do not
   * disappear because another panel is open. The measurement view is still only built
   * at its own cadence (or on a forced redraw), not per frame.
   */
  private measurementChipsWanted(): boolean {
    if (this.viewMode !== 'time') return false;
    const hidden = this.hiddenAnalogSources();
    return this.busViews.some((bus) =>
      bus.analogGroup !== undefined && !hidden.has(bus.id));
  }

  private decodersPageShown(): boolean {
    const s = this.sidebar;
    return s.visible && s.page === 'decoders';
  }

  private applySidebar(next: SidebarState): void {
    this.sidebar = next;
    this.persistWorkspace();
    this.renderPanels();
    this.relayout();
  }

  private selectPanel(p: 'device' | 'analyzers' | null): void {
    if (p === null) {
      this.applySidebar(hideSidebar(this.sidebar));
      return;
    }
    this.applySidebar(selectSidebarPage(this.sidebar, p === 'device' ? 'capture' : 'decoders'));
  }

  private selectPage(page: SidebarPage): void {
    this.applySidebar(selectSidebarPage(this.sidebar, page));
  }

  private handleCollapse(): void {
    this.applySidebar(toggleSidebarVisible(this.sidebar));
    this.sidebarHost.focusAfterCollapse();
  }

  private handleExpand(): void {
    this.applySidebar(toggleSidebarVisible(this.sidebar));
    this.sidebarHost.focusAfterExpand();
  }

  private mountSidebarPage(page: SidebarPage, container: HTMLElement): void {
    if (page === 'capture') {
      this.capturePanel = new CapturePanel({
        capture: container,
        cursors: this.sidebarHost.containerFor('measure'),
      }, {
        onSettings: (s) => this.applySettings(s),
        onToggleChannel: (i, on) => this.setChannelEnabled(i, on),
        onToggleAnalog: (start) => this.toggleAnalog(start),
        onAnalogGain: (start, gain) => this.configureAnalogGain(start, gain),
        onAnalogGainConfirmed: (start, gain) => this.confirmAnalogGain(start, gain),
        onAnalogNoiseFilter: (enabled) => this.setAnalogNoiseFilter(enabled),
        onChannelWidth: (n) => this.setChannelWidth(n),
        onUsbControl: (command) => this.usbControl(command),
        onTemperatureOpen: (open) => this.setTemperatureOpen(open),
        onTemperatureRate: (ms) => this.setTemperatureRate(ms),
        onRemoveCursor: (id) => this.removeCursor(id),
        onFocusCursor: (id) => this.focusCursor(id),
        onAddCursorDistance: () => this.addDistanceRow(),
        onRemoveCursorDistance: (rowId) => this.removeDistanceRow(rowId),
        onPickCursorDistance: (rowId, side, cursorId) =>
          this.pickDistanceCursor(rowId, side, cursorId),
        onZoomCursorDistance: (rowId) => this.zoomDistanceRow(rowId),
        onAddCursorEdge: () => this.addEdgeRow(),
        onRemoveCursorEdge: (rowId) => this.removeEdgeRow(rowId),
        onPickCursorEdge: (rowId, side, cursorId) => this.pickEdgeCursor(rowId, side, cursorId),
        onPickCursorEdgeChannel: (rowId, channel) => this.pickEdgeChannel(rowId, channel),
        onPickMeasurementFilter: (start) => this.pickMeasurementFilter(start),
        onPickMeasurementRange: (kind) => this.pickMeasurementRange(kind),
        onPickViewMode: (mode) => this.setViewMode(mode),
        onPickFftSource: (start) => this.setFftSource(start),
        onPickFftWindow: (kind) => this.setFftWindow(kind),
        onPickFftMinHz: (hz) => this.setFftMinHz(hz),
        onResetFftBounds: () => this.resetFftView(),
        onPickXySource: (axis, start) => this.setXySource(axis, start),
        onPickXyFit: (fit) => this.setXyFit(fit),
        onPickMeasurementCursor: (side, cursorId) => this.pickMeasurementCursor(side, cursorId),
        onToggleMeasurementRow: (start, parameter) =>
          this.toggleMeasurementParameter(start, parameter),
        onRemoveMeasurementRow: (id) => this.removeMeasurementRowById(id),
        onClearMeasurementRows: (invoker) => this.clearMeasurementRows(invoker),
        onUndoMeasurementRows: () => this.undoMeasurementRows(),
        onCancelMeasurementCapture: () => this.cancelMeasurementCapture(),
        onRestartMeasurementCapture: () => this.restartMeasurementCapture(),
        onResetMeasurementStats: (rowId) => this.resetMeasurementStatsRow(rowId),
        onResetAllMeasurementStats: () => this.resetAllMeasurementStatsRows(),
        onPickPersistence: (raw) => this.setPersistence(raw),
        onClearPersistence: () => this.clearPersistence('clear'),
      });
      return;
    }
    if (page === 'decoders') {
      const analyzerRoot = document.createElement('div');
      analyzerRoot.className = 'side-body';
      const resultsRoot = document.createElement('div');
      resultsRoot.className = 'side-body';
      const busRoot = document.createElement('div');
      busRoot.className = 'side-body';
      container.append(analyzerRoot, resultsRoot, busRoot);
      this.analyzerPanel = new AnalyzerPanel(analyzerRoot, {
        onAttach: (id, ch, opts, name) => void this.attachAnalyzer(id, ch, opts, name),
        onUpdate: (id, ch, opts) => void this.updateAnalyzer(id, ch, opts),
        onSelect: (id) => { this.selectedAnalyzer = id; this.renderPanels(); },
        onRemove: (id) => this.removeAnalyzer(id),
        onRedecode: (id) => void this.runDecode(id),
        onCancel: () => this.abort?.abort(),
        onAutoDecode: (on) => { this.autoDecode = on; this.renderPanels(); },
        onDismissNote: () => { this.droppedAnalyzersNote = null; this.renderPanels(); },
      });
      this.decodeResultsPanel = new DecodeResultsPanel(resultsRoot, {
        onSelect: (id) => { this.selectedAnalyzer = id; this.renderPanels(); },
        onJump: (id, ann) => this.panToAnnotation(id, ann),
        viewRange: () => {
          const view = this.stack.view;
          return [Math.floor(view.start), Math.ceil(view.end)];
        },
      });
      this.busPanel = new BusPanel(busRoot, {
        onAdd: (cfg) => this.addBus(cfg),
        onEdit: (id) => this.editBus(id),
        onUpdate: (id, cfg) => this.updateBus(id, cfg),
        onRemove: (id) => this.removeBus(id),
        onOpenDialog: () => {
          this.menuStack.closeAll('outside');
          this.channelList.closeDialog();
        },
      });
    }
  }

  /** Re-render every string in the shell after a locale change. */
  private retranslate(): void {
    this.menuStack.closeAll('retranslate');
    this.channelList.closeDialog();
    applyStaticI18n(document);
    if (this.settingsDialog.isOpen) this.settingsDialog.renderStrings();
    this.relayout();       // channel cells rebuild with the new strings
    this.renderPanels();   // side panels + toolbar chrome
    this.renderInteractionBar(true);  // hint text follows the locale
    this.renderCorner();              // corner strings are part of the view, keyed by text
    this.renderErrorBanner();
    this.renderPlatformNotice();
    this.renderFileNotice();
    this.dirty = true;     // canvas labels (the overview origin, tick units) re-render
  }

  /**
   * Loop display instrumentation, computed from the same parameters the block planner
   * uses. This is a readout, not a control: the auto-roll advances one scanned crossing
   * at a time, and the block is what the frame budget could carry if a swap were made.
   */
  /** The fields the trigger-state notes need, for their text-only refresh path. */
  private triggerStatusView(): TriggerStatusView {
    return {
      mode: this.settings.mode,
      running: this.running,
      stopping: this.stopping,
      triggerState: this.triggerState,
      triggerViewLost: this.triggerViewLost,
      triggerViewPending: this.triggerViewPending,
      triggerLocked: this.triggerViewLock !== null,
      triggerAnalogRolling: this.analogScanner !== null,
      triggerArmed: this.captureUsesSoftwareTrigger && this.running && !this.stopping,
      triggerAutoDisarmed: this.triggerAutoDisarmed,
      settingsArmed: this.triggerSettingsArmed(),
      repeatMissed: this.repeatMissed,
      triggerPreObtainedSec: this.triggerPreObtainedSec(),
      triggerPreFill: this.triggerPreFillView(),
    };
  }

  /** The running matcher's pre-fill holdoff progress, or null once it can fire. */
  private triggerPreFillView(): PreTriggerFill | null {
    const base = this.captureTriggerBase;
    const armedAt = this.triggerStreamArmedAt;
    return preTriggerFill({
      triggerState: this.triggerState,
      triggerArmed: this.captureUsesSoftwareTrigger && this.running && !this.stopping &&
        base !== null,
      // The effective (already capped) window sent to the matcher, not the percentage.
      preTriggerSamples: base?.preTriggerSamples ?? 0,
      samplerate: this.lastCaptureRate,
      streamMs: armedAt === null ? null : performance.now() - armedAt,
    });
  }

  /** Seconds of pre-trigger the current capture holds when short of its configured
   * window, else null. The host matcher's pre-fill holdoff makes this null on every
   * normal software-trigger capture; see `preTriggerShortfall`. */
  private triggerPreObtainedSec(): number | null {
    const sr = this.store.samplerate;
    if (!(sr > 0)) return null;
    const obtained = preTriggerShortfall({
      // The mode this capture ran with: a mode edit after it is pending configuration
      // and must not re-classify the held capture (Loop is excluded by design).
      mode: this.captureMode,
      triggerState: this.triggerState,
      // Compared against the effective window the matcher was armed with, which is
      // already capped (post budget - 1, the prefix-byte cap), not the raw percentage.
      configuredSamples: this.captureUsesSoftwareTrigger && this.captureTriggerBase
        ? this.captureTriggerBase.preTriggerSamples : null,
      triggerSampleIndex: this.triggerSampleIndex,
    });
    return obtained === null ? null : obtained / sr;
  }

  /** Whether the current settings request a trigger with at least one in-width condition. */
  private triggerSettingsArmed(): boolean {
    if (!this.settings.triggerEnableMask) return false;
    const channels = this.store.channelCount;
    if (!isChannelCount(channels)) return false;
    const plan = this.triggerPlan(this.settings);
    return plan.digital.some((condition) => condition.channel < channels) ||
      plan.analog.some((trigger) => trigger.start + CHANNEL_BANK_SIZE <= channels);
  }

  private computeLoopMetrics(): LoopDisplayMetrics | null {
    if (!this.captureIsLoop || !this.analogScanner) return null;
    const store = this.store;
    const rate = store.samplerate;
    const channels = store.channelCount;
    if (!(rate > 0) || !isChannelCount(channels)) return null;
    const liveAbs = store.length + this.droppedTotal;
    const D = this.loopRetentionLen > 0 ? this.loopRetentionLen : 1;
    // The local roll's budget is based on the fresh data beyond the DurationWindow's
    // right edge, not on the user's (possibly zoomed) ViewWindow span.
    const triggerAbs = this.triggerSampleIndex === null
      ? null : this.droppedTotal + this.triggerSampleIndex;
    const fraction = this.triggerViewLock?.fraction ?? 0;
    const available = triggerAbs === null
      ? Math.max(0, liveAbs - this.loopSwapCursorAbs)
      : Math.max(0, liveAbs - (triggerAbs + (1 - fraction) * D));
    const plan = planLoopSwap({
      samplerate: rate,
      channels,
      availableSamples: available,
      windowSamples: Math.max(1, D),
      // A local update should not repaint the whole window: at most a quarter of it,
      // unless the frame budget already makes the block smaller.
      maxWindowFraction: 0.25,
      ...(this.loopPeriodSamples >= 1 ? { periodSamples: this.loopPeriodSamples } : {}),
    });
    const bytesPerSample = bytesPerSampleForChannels(channels);
    return {
      samplerateHz: rate,
      stride: this.analogScanner.stride,
      scanRateHz: rate / this.analogScanner.stride,
      periodSamples: this.loopPeriodSamples,
      anchorStepSamples: this.loopLastAnchorStep,
      blockSamples: plan.blockSamples,
      blockBytes: plan.blockBytes,
      refreshHz: plan.estimatedRefreshHz,
      retainedBytes: this.loopRetentionLen * bytesPerSample,
      fullWindow: plan.fullWindow,
    };
  }

  private progressView(): NonNullable<CapturePanelView['progress']> {    const loop = this.captureIsLoop;
    // Acquisition progress is the current wave's, not the Repeat display composite's.
    const captured = this.captureStore;
    return {
      seconds: this.captureStart > 0 ? (performance.now() - this.captureStart) / 1000 : 0,
      samples: loop ? captured.length + this.droppedTotal : captured.length,
      bytes: loop
        ? captured.length * bytesPerSampleForChannels(captured.channelCount)
        : this.captureBytes,
      lost: this.lostSamples,
      dropped: this.droppedTotal,
      kept: captured.length,
      samplerateHz: captured.samplerate,
      limit: loop ? loopStoreLimit(
        this.loopRetentionLen,
        (this.triggerViewLock !== null || this.triggerViewPending) && this.analogScanner !== null,
        this.loopTriggerSlackSamples,
      ) : 0,
      // A request the ceiling cut runs into the memory ceiling: the panel shows it and the
      // time left at this rate, refreshed on the 500 ms panel clock.
      memory: !loop && this.captureMemoryBound &&
        isChannelCount(captured.channelCount)
        ? captureMemoryReadout(captured.length, captured.channelCount, captured.samplerate)
        : null,
    };
  }

  private renderPanels(): void {
    this.syncSidebar();
    this.renderSidebarContent();
    this.refreshAnalogVoltages();
  }

  private syncSidebar(): void {
    this.sidebarHost.show(this.sidebar);
    this.resizer.setHidden(!this.sidebar.visible);
    this.renderToolbarState();
  }

  private renderSidebarContent(): void {
    this.renderSidebarPage();
    if (this.sidebar.visible) refreshPanelMinWidth(this.el.side);
  }

  private renderSidebarPage(): void {
    // An open bus editor follows the buses whatever page is shown: it keeps its draft,
    // and closes when its bus goes away.
    if (this.busPanel?.isOpen && !(this.sidebar.visible && this.sidebar.page === 'decoders')) {
      this.busPanel.render(this.busPanelView());
    }
    if (!this.sidebar.visible) return;
    if (this.sidebar.page === 'capture' || this.sidebar.page === 'measure') {
      this.capturePanel.render(this.capturePanelView());
      return;
    }
    this.analyzerPanel.render({
      channels: this.channels.slice(0, this.displayChannelCount()),
      analyzers: this.analyzers,
      captureChannels: this.captureStore.channelCount,
      hasCapture: this.captureStore.length > 0,
      busy: this.decodeBusy,
      selectedId: this.selectedAnalyzer,
      autoDecode: this.autoDecode,
      droppedNote: this.droppedAnalyzersNote,
    });
    this.decodeResultsPanel.update({
      analyzers: this.analyzers,
      selectedId: this.selectedAnalyzer,
      originSample: this.displayOriginSample(),
      samplerate: this.captureStore.samplerate,
    });
    this.busPanel.render(this.busPanelView());
  }

  private busPanelView(): BusPanelView {
    return {
      buses: this.busViews, channelCount: this.displayChannelCount(),
      testMode: this.settings.testMode,
      captureLocked: this.stopping,
    };
  }

  private capturePanelView(): CapturePanelView {
    return {
      settings: this.settings,
      channels: this.channels.slice(0, this.displayChannelCount()),
      widthOptions: this.widthTiers(),
      buses: this.busViews,
      analogLevelClamped: this.analogLevelClamped,
      analogGainPrompts: new Set(this.busViews
        .filter((bus) => bus.analogGroup !== undefined &&
          !this.analogGainConfirmed.has(bus.analogGroup * CHANNEL_BANK_SIZE))
        .map((bus) => bus.analogGroup! * CHANNEL_BANK_SIZE)),
      rateChange: this.rateChange,
      savePercent: this.savePercent,
      analogNoiseFilter: this.analogNoiseFilter,
      analogGroups: this.analogGroups(),
      softwareTestAvailable: this.deviceHasAnalogModule(),
      softwareTestOffered: this.deviceHasAnalogModule() ||
        this.settings.testMode === SOFTWARE_TEST_MODE,
      deviceName: this.device?.name ?? null,
      temperature: this.tempText,
      tempRateMs: this.tempRateMs,
      adcClock: this.adcClockView(),
      developerTools: this.developerTools,
      running: this.running,
      stopping: this.stopping,
      repeatPending: this.repeatTimer.pending,
      progress: this.running ? this.progressView() : null,
      maxSamplerateHz: this.rateCeilings,
      recommendedSamplerateHz: this.rateRecommendations,
      triggerState: this.triggerState,
      cursors: this.cursorRows(),
      cursorDistances: this.cursorDistanceRows(),
      cursorEdges: this.cursorEdgeRows(),
      measurement: this.measurementView(),
      persistence: this.persistenceView(),
      cursorEdgeChannels: this.edgeChannelOptions(),
      triggerViewLost: this.triggerViewLost,
      triggerViewPending: this.triggerViewPending,
      triggerLocked: this.triggerViewLock !== null,
      triggerRetuneRejected: this.triggerRetuneRejected,
      triggerAnalogRolling: this.analogScanner !== null,
      triggerArmed: this.captureUsesSoftwareTrigger && this.running && !this.stopping,
      triggerAutoDisarmed: this.triggerAutoDisarmed,
      settingsArmed: this.triggerSettingsArmed(),
      loopMetrics: this.running && this.captureIsLoop ? this.computeLoopMetrics() : null,
      repeatMissed: this.repeatMissed,
      triggerPreObtainedSec: this.triggerPreObtainedSec(),
      triggerPreFill: this.triggerPreFillView(),
    };
  }


  private primaryAction(): void {
    if (this.stopping) {
      // An automatic trigger restart is waiting for this stop; cancel its start so the
      // user's Stop is not overridden by a capture they did not ask for.
      this.cancelPendingTriggerRestart();
      return;
    }
    if (this.running || this.repeatTimer.pending) void this.stopCapture();
    else void this.startCapture();
  }

  /** A Stop during an automatic trigger restart cancels the pending start. */
  private cancelPendingTriggerRestart(): boolean {
    if (!this.stopping || !this.triggerRestartPending) return false;
    this.triggerRestartCancelled = true;
    return true;
  }

  /** A pending agent approval marks the Agent button that opens the dropdown. */
  private syncAgentBadge(): void {
    const pending = agentSession.snapshot().approvals.length > 0;
    this.el.agent.classList.toggle('agent-pending', pending);
  }

  /**
   * The toolbar transport is the only Start/Stop in the shell - the capture panel used to
   * carry a second pair wired to the same two methods, and the two disagreed about when a
   * capture may start.
   *
   * Always clickable while running, so a capture can be stopped even if the device
   * vanished mid-run.
   */
  private renderToolbarState(): void {
    // Start/stop, open and save all re-render the toolbar: the unload guard follows them.
    this.syncUnloadGuard();
    const repeatPending = this.repeatTimer.pending;
    const showStop = this.running || repeatPending;
    this.renderDeviceCommand();
    this.el.open.setAttribute('aria-label', t('toolbar.open'));
    this.el.save.setAttribute('aria-label', t('toolbar.save'));
    const full = !!document.fullscreenElement;
    const fullscreenUnavailable = document.fullscreenEnabled === false ||
      typeof document.documentElement.requestFullscreen !== 'function';
    this.el.fullscreen.disabled = fullscreenUnavailable;
    this.el.fullscreen.setAttribute('aria-pressed', String(full));
    this.el.fullscreen.setAttribute('aria-label', t('toolbar.fullscreen'));
    this.el.fullscreen.title = fullscreenUnavailable ? t('toolbar.fullscreenUnavailable')
      : full ? t('toolbar.exitFullscreenTitle') : t('toolbar.enterFullscreenTitle');
    this.el.settings.setAttribute('aria-label', t('settings.title'));
    this.el.language.setAttribute('aria-label', t('toolbar.languageTitle'));
    this.el.agent.setAttribute('aria-label', t('toolbar.agentTitle'));
    this.el.agent.title = t('toolbar.agentTitle');
    this.el.theme.setAttribute('aria-label', t('toolbar.themeTitle'));

    const btn = this.el.transport;
    btn.setAttribute('aria-label', this.stopping ? t('toolbar.stopping')
      : showStop ? t('toolbar.stop') : t('toolbar.start'));
    const label = btn.querySelector<HTMLElement>('.toolbar-item-label');
    if (label) {
      label.textContent = this.stopping ? t('toolbar.shortStopping')
        : showStop ? t('toolbar.shortStop') : t('toolbar.shortStart');
    }
    // Disconnected, the Device command is the highlighted call to action instead.
    btn.classList.toggle('primary', !showStop && this.device !== null);
    btn.classList.toggle('danger', showStop);
    btn.disabled = (this.stopping && !this.triggerRestartPending) ||
      (this.device === null && !showStop);
    btn.title = this.stopping ? t('toolbar.stoppingTitle')
      : showStop ? t('toolbar.stopTitle')
        : this.device ? t('toolbar.startTitle') : t('toolbar.connectHint');
    applyToolbarHints(document, this.detailedLabels);
  }

  /**
   * The corner cell (DESIGN §3.4). Called from the draw pass, the running-panel clock and
   * a locale change; the strings are compared with what was last written, so a frame
   * whose summary, span and locale did not change touches no DOM.
   */
  private renderCorner(): void {
    const cap = this.captureStore;
    const shown = this.store;
    const view = this.stack.view;
    const next = cornerView(
      cap.length > 0
        ? { samples: cap.length, samplerate: cap.samplerate, channels: cap.channelCount } : null,
      { storeSamples: shown.length, spanSamples: view.end - view.start, samplerate: shown.samplerate },
    );
    const last = this.renderedCorner;
    if (last !== null && cornerViewEqual(last, next)) return;
    this.renderedCorner = next;
    const el = this.el;
    el.cornerSummaryText.textContent = next.summary;
    el.cornerSummary.title = next.summaryTitle;
    el.cornerFitSpan.textContent = next.span;
    el.cornerFit.disabled = next.fitDisabled;
    el.cornerFit.title = next.fitTitle;
    el.cornerFit.setAttribute('aria-label', next.fitLabel);
    el.cornerAddText.textContent = next.addDecoder;
    el.cornerAddDecoder.title = next.addDecoderTitle;
    el.cornerAddDecoder.setAttribute('aria-label', next.addDecoderLabel);
    el.cornerTrigger.title = next.triggerTitle;
    el.corner.setAttribute('aria-label', next.groupLabel);
  }

  /** Corner clicks: Fit is the `F` action, the summary and + Decoder open their panels. */
  private wireCorner(): void {
    this.el.cornerFit.addEventListener('click', () => {
      this.fitViewport();
    });
    this.el.cornerSummary.addEventListener('click', () => this.selectPanel('device'));
    this.el.cornerAddDecoder.addEventListener('click', () => this.openAddDecoder());
    this.renderCorner();
  }

  /**
   * + Decoder: the Decoders panel with its picker focused, in Add mode. It works without a
   * capture - attached analyzers run when data arrives. The panel mounts on first show,
   * so the focus request is repeated once it exists.
   */
  private openAddDecoder(): void {
    (this.analyzerPanel as AnalyzerPanel | undefined)?.requestPickerFocus();
    this.selectPanel('analyzers');
    (this.analyzerPanel as AnalyzerPanel | undefined)?.requestPickerFocus();
  }

  private syncCursorPlacementLock(): void {
    const locked = this.cursorReadOnly();
    if (locked === this.placementLocked) return;
    this.placementLocked = locked;
    if (locked) {
      this.syncMarkerCursor(null);
      this.syncAxisCursor(null);
    }
    this.el.plot.classList.toggle('cursor-locked', locked);
  }

  /**
   * The bottom bar: the area under the pointer and only the gestures its handlers
   * implement. The area/capture guard is the "update only on change" rule - the draw
   * pass may call this freely, but pointer movement inside one area touches no DOM.
   */
  private renderInteractionBar(force = false): void {
    // Counted per refresh attempt (the live-window bench gates on it), not per rebuild.
    this.statusRenders += 1;
    const area = this.hoveredInteractionArea;
    const hasCapture = this.store.length > 0;
    const locked = this.cursorReadOnly();
    const wheelZooms = this.wheelZooms;
    if (!force && area === this.renderedInteractionArea &&
        hasCapture === this.renderedInteractionHasCapture &&
        locked === this.renderedInteractionLocked) return;
    this.renderedInteractionArea = area;
    this.renderedInteractionHasCapture = hasCapture;
    this.renderedInteractionLocked = locked;
    this.el.interactionArea.textContent = t(interactionAreaLabelKey(area));
    const hints = interactionHints(area, {
      hasCapture, running: this.running, stopping: this.stopping, wheelZooms,
    });
    this.el.interactionHints.replaceChildren(
      ...hints.map((spec) => this.interactionHintItem(spec)));
  }

  /** One hint: optional Ctrl/Shift keycaps, a mouse glyph with the used part lit, text. */
  private interactionHintItem(spec: HintSpec): HTMLLIElement {
    const item = document.createElement('li');
    item.className = 'interaction-hint';
    let first = true;
    const separate = (): void => {
      if (!first) item.appendChild(hintPlus());
      first = false;
    };
    for (const modifier of spec.modifiers) {
      separate();
      const key = document.createElement('kbd');
      key.className = 'hint-key';
      key.textContent = modifier;
      item.appendChild(key);
    }
    if (spec.mouse !== 'none') {
      separate();
      item.appendChild(this.interactionMouseIcon(spec.mouse));
    }
    const text = document.createElement('span');
    text.className = 'interaction-hint-text';
    text.textContent = t(spec.key);
    item.appendChild(text);
    return item;
  }

  /** The inline mouse glyph; `part` is the button or wheel the hint uses. */
  private interactionMouseIcon(part: Exclude<MousePart, 'none'>): SVGElement {
    const svg = svgNode('svg', {
      viewBox: '0 0 24 24',
      class: 'hint-mouse',
      role: 'img',
      'aria-label': t(MOUSE_PART_LABEL_KEYS[part]),
      focusable: 'false',
    });
    const active = (mouse: MousePart): string => (mouse === part ? ' active' : '');
    svg.appendChild(svgNode('rect', {
      class: 'hint-mouse-body', x: '6', y: '2', width: '12', height: '20', rx: '6',
    }));
    svg.appendChild(svgNode('path', {
      class: `hint-mouse-part hint-mouse-left${active('left')}`,
      d: 'M6 9V8a6 6 0 0 1 6-6v7H6Z',
    }));
    svg.appendChild(svgNode('path', {
      class: `hint-mouse-part hint-mouse-right${active('right')}`,
      d: 'M18 9V8a6 6 0 0 0-6-6v7h6Z',
    }));
    svg.appendChild(svgNode('rect', {
      class: `hint-mouse-part hint-mouse-wheel${active('wheel')}`,
      x: '11', y: '4', width: '2', height: '5', rx: '1',
    }));
    return svg;
  }

  /**
   * The Device command, the device menu's lifetime and the empty-state line that depends
   * on the connection (deviceChrome.ts holds the per-state copy).
   */
  private renderDeviceCommand(): void {
    const view = deviceToolbarView(this.device?.name ?? null, this.deviceSupport);
    const button = this.el.connect;
    if (!view.connected) {
      this.deviceMenu.close('outside');
      button.removeAttribute('aria-expanded');
      button.removeAttribute('aria-haspopup');
    } else {
      button.setAttribute('aria-haspopup', 'true');
    }
    button.setAttribute('aria-label', view.ariaLabel);
    button.disabled = view.disabled;
    button.title = view.title;
    button.classList.toggle('connected', view.connected);
    button.classList.toggle('primary', view.primary);
    const label = button.querySelector<HTMLElement>('.toolbar-item-label');
    const text = view.state === null ? view.label : `${view.label} · ${view.state}`;
    if (label && label.textContent !== text) {
      const model = document.createElement('span');
      model.textContent = view.label;
      if (view.state === null) {
        label.replaceChildren(model);
      } else {
        const state = document.createElement('span');
        state.className = 'toolbar-device-state';
        state.textContent = ` · ${view.state}`;
        label.replaceChildren(model, state);
      }
    }
    const detail = t(emptyHintKey(view.connected, this.deviceSupport), { device: view.label });
    if (this.el.hintDetail.textContent !== detail) this.el.hintDetail.textContent = detail;
  }

  /**
   * The only rendering of `statusError`, in the full-width banner above the main row.
   * The bottom bar is interaction hints, not a status summary; dismissing the banner
   * clears the same state the debug snapshot reports.
   */
  private renderErrorBanner(): void {
    const err = this.statusError;
    // Fill the alert before revealing it, so a screen reader announces the message
    // rather than an empty live region.
    const notice = err?.notice;
    this.el.errorBannerText.textContent = err === null ? ''
      : notice ? t(notice.key, notice.vars) : formatStatusError(err);
    // With a plain conclusion on top, the diagnostic stays one click away.
    this.el.errorDetails.hidden = !notice;
    if (!notice) this.el.errorDetails.open = false;
    this.el.errorDetailText.textContent = err !== null && notice ? formatStatusError(err) : '';
    const guidance = err?.guidance;
    this.el.errorGuidance.textContent = guidance === undefined ? '' : t(guidance);
    this.el.errorGuidance.hidden = guidance === undefined;
    this.el.errorRetry.hidden = err?.retry !== true;
    const action = err?.action;
    this.el.errorAction.hidden = !action;
    this.el.errorAction.textContent = action
      ? t('error.lowerRate', { rate: formatRate(action.samplerate) }) : '';
    this.el.errorBanner.hidden = err === null;
  }

  /**
   * A failed device acquisition: the ordinary banner error plus the typed remedy
   * (connectFailure.ts) and Retry. A busy interface is then narrowed to "another
   * slogicweb tab" if one answers the presence probe while the banner still shows it.
   */
  private failAcquire(what: MessageKey, e: unknown): void {
    this.fail(what, e);
    const err = this.statusError;
    if (err === null) return;
    const kind = classifyConnectFailure(e);
    const typed: StatusError = {
      ...err,
      ...(kind === null ? {} : { guidance: connectGuidanceKey(kind) }),
      ...(connectFailureRetryable(kind) ? { retry: true } : {}),
    };
    this.statusError = typed;
    this.renderErrorBanner();
    if (kind !== 'busy') return;
    void this.tabPresence.probe().then((peers) => {
      const refined = refineWithPeerTabs(kind, peers.length > 0);
      if (this.statusError !== typed || refined === null || refined === kind) return;
      this.statusError = { ...typed, guidance: connectGuidanceKey(refined) };
      this.renderErrorBanner();
    });
  }

  private fail(
    what: MessageKey, e: unknown, vars?: MessageVars,
    extra?: Pick<StatusError, 'notice' | 'action'>,
  ): void {
    // A recognised non-overload failure leads with a plain sentence; its diagnostic moves
    // under "Technical details" (failureNotice.ts). An explicit notice wins.
    const kind = extra?.notice ? null : classifyFailureNotice(what, e);
    const notice = kind === null ? undefined
      : { notice: { key: failureNoticeKey(kind), ...(vars ? { vars } : {}) } };
    this.statusError = {
      what, ...(vars ? { vars } : {}), detail: statusDetailOf(e), ...notice, ...extra,
    };
    // The console prefix is the stable message KEY, not the translated text -
    // greppable in every locale.
    console.error(`[ui] ${what}`, e);
    // Failures that abort a draw still have to show the user something, so the banner
    // is updated on the error path itself.
    this.renderErrorBanner();
    this.dirty = true;
  }

  /**
   * A fatal error from the device's read loop. The stream is already dead at this
   * point, so a capture still marked as running would sit there displaying samples
   * that can never grow - the 32U3 underrun abort (device layer) is the common case.
   * stop() re-throws the same error, which fail() reports once more, so the message
   * the user reads is the read loop's, not a teardown artefact.
   */
  private deviceFailed(e: unknown): void {
    // A capture the failure ended is reported as aborted, not completed (`captureAbort`).
    const extra = this.running && !this.stopping ? this.noteCaptureAbort(e) : undefined;
    if (this.stopping || this.device === null) { this.fail('error.device', e, undefined, extra); return; }
    this.deviceLost(e, true, extra);
  }

  /**
   * Cap a non-Loop capture's store budget at the memory ceiling for its width. Loop keeps
   * its own window budget (`maxLoopSamples`) and is untouched.
   */
  private applyCaptureMemoryCeiling(isLoop: boolean, channels: ChannelCount): void {
    if (isLoop) { this.captureMemoryBound = false; return; }
    const budget = captureStoreBudget(this.captureLimitSamples, channels);
    this.captureLimitSamples = budget.samples;
    this.captureMemoryBound = budget.memoryBound;
  }

  /**
   * The store reached its budget. A request the memory ceiling cut short ends as a typed
   * 'memory' abort, and a Repeat session does not run another wave into the same ceiling;
   * otherwise this is the ordinary completed capture.
   */
  private captureFilled(): void {
    if (!this.running || this.stopping) return;
    if (this.captureMemoryBound && !this.captureIsLoop) {
      this.noteMemoryAbort();
      void this.stopCapture(this.repeatSession ? 'manual' : 'completed');
      return;
    }
    void this.stopCapture('completed');
  }

  /**
   * An allocation failure in the append path: stop the capture cleanly as a typed memory
   * abort, with the banner's plain conclusion, instead of letting the RangeError kill the
   * read loop (or the tab). Returns false for any other error, which the caller rethrows.
   */
  private captureOutOfMemory(e: unknown): boolean {
    if (!isAllocationFailure(e)) return false;
    if (this.captureAbort?.cause !== 'memory') {
      this.noteMemoryAbort();
      this.fail('error.captureMemory', e, undefined, {
        notice: { key: 'error.captureMemoryNotice' },
      });
    }
    if (this.running && !this.stopping) {
      void this.stopCapture(this.repeatSession ? 'manual' : 'completed');
    }
    return true;
  }

  private noteMemoryAbort(): void {
    this.captureAbort = {
      cause: 'memory',
      channels: this.lastCaptureChannels,
      samplerate: this.lastCaptureRate,
    };
  }

  /** Record why the running capture ended, and the banner's conclusion and remedy. */
  private noteCaptureAbort(e: unknown): Pick<StatusError, 'notice' | 'action'> | undefined {
    const abort: CaptureAbort = {
      cause: captureAbortCause(e),
      channels: this.lastCaptureChannels,
      samplerate: this.lastCaptureRate,
    };
    this.captureAbort = abort;
    if (abort.cause !== 'hostOverload') return undefined;
    const ceiling = this.rateCeilings[abort.channels] ?? abort.samplerate;
    const lower = lowerSamplerate(abort, SAMPLERATES_HZ.filter((hz) => hz <= ceiling),
      this.rateRecommendations[abort.channels]);
    return {
      notice: {
        key: 'error.hostOverloadNotice',
        vars: { channels: abort.channels, rate: formatRate(abort.samplerate) },
      },
      ...(lower !== null ? { action: { kind: 'lowerRate' as const, samplerate: lower } } : {}),
    };
  }

  // ------------------------------------------------------------------ captures

  /**
   * Open: ask before the chooser when the capture is unsaved. Clicking the dialog's
   * confirm button is itself a user activation, so the file input may open after it.
   */
  private async pickFiles(): Promise<void> {
    if (!(await this.confirmDiscardCapture())) return;
    this.el.fileInput.value = '';
    this.el.fileInput.click();
  }

  /** True when there is nothing unsaved to lose, or the user agreed to discard it. */
  private async confirmDiscardCapture(): Promise<boolean> {
    if (!this.hasUnsavedCapture()) return true;
    this.menuStack.closeAll('outside');
    this.channelList.closeDialog();
    return this.confirmDialog.ask({
      title: t('unsaved.title'),
      body: t('unsaved.openBody'),
      confirm: t('unsaved.discard'),
      cancel: t('unsaved.cancel'),
    }, this.el.open);
  }

  /** The unsaved-capture rule (fileGuards.ts) for the displayed capture. */
  private hasUnsavedCapture(): boolean {
    const store = this.captureStore;
    return captureUnsaved({
      labelKind: this.captureLabel.kind,
      length: store.length,
      running: this.running || this.stopping,
      savedLength: this.savedCaptures.lengthOf(store),
    });
  }

  /**
   * Keep `beforeunload` registered exactly while there is something to lose: a page
   * with the listener is excluded from the back/forward cache, so it is not left on.
   */
  private syncUnloadGuard(): void {
    const want = this.running || this.stopping || this.hasUnsavedCapture();
    if (want && this.unloadGuard === null) {
      this.unloadGuard = (event) => {
        if (!this.hasUnsavedCapture()) return;
        event.preventDefault();
        // Older Chromium/Safari still need returnValue set to show the prompt.
        event.returnValue = '';
      };
      window.addEventListener('beforeunload', this.unloadGuard);
    } else if (!want && this.unloadGuard !== null) {
      window.removeEventListener('beforeunload', this.unloadGuard);
      this.unloadGuard = null;
    }
  }

  /** `confirmed`: the caller already asked (Open button) before the chooser opened. */
  private async openFiles(files: File[], confirmed = false): Promise<void> {
    if (!confirmed && !(await this.confirmDiscardCapture())) return;
    try {
      this.statusError = null;
      this.renderErrorBanner();
      // An opened capture replaces the store the running sink appends to; stop first so
      // the sink cannot keep dropping/retaining the imported data. A Repeat wave in
      // teardown or between waves can still arm the next interval, so end it before and
      // after the load.
      if (this.running) await this.stopCapture('manual');
      if (this.stopPending) await this.stopPending;
      this.endPendingRepeatSession();
      const t0 = performance.now();
      const cap = await loadFiles(files);
      if (this.running) await this.stopCapture('manual');
      if (this.stopPending) await this.stopPending;
      this.endPendingRepeatSession();
      this.adoptCapture(cap.store, cap.channelNames,
        { kind: 'loaded', source: cap.sourceDescription, ms: Math.round(performance.now() - t0) });
      this.captureOrigin = { model: null, fileName: cap.fileName ?? null };
      const probes = cap.droppedProbes;
      this.setFileNotice(probes ? {
        key: 'notice.srProbesDropped',
        vars: {
          file: cap.fileName ?? '', declared: probes.declared, loaded: probes.loaded,
          dropped: probes.declared - probes.loaded,
        },
      } : null);
    } catch (e) {
      this.fail('error.openCapture', e);
    }
  }

  /**
   * End a Repeat session that is between waves (or whose teardown is still settling) and
   * adopt a held previous wave if that is what the display shows. Used by the file-open
   * path, which must not let a timer start a device sweep behind an import.
   */
  private endPendingRepeatSession(): void {
    if (this.running) return;
    const betweenWaves = this.repeatTimer.pending ||
      (this.session !== null && this.repeatSession);
    if (!betweenWaves) return;
    this.repeatTimer.cancel();
    this.settleAndLabelHeldWave();
    this.session = null;
    this.repeatWaveHolding = false;
    this.repeatMissed = false;
    this.clearRepeatLayers();
    this.relayout();
    this.renderPanels();
    this.dirty = true;
  }

  private adoptCapture(store: SampleStore, names: string[], label: CaptureLabel): void {
    this.stopQuickScroll();
    this.repeatTimer.cancel();
    this.settleHeldCaptureStart();
    this.discardDecodeState();
    this.releaseMarkerPointer();
    this.storeRef.set(store);
    this.waveStore = store;
    this.repeatMissed = false;
    this.captureSessionId += 1;
    this.measurementStats = emptyMeasurementStats();
    this.clearPersistence('capture-replacement');
    this.settledHeldCapture = false;
    this.clearRepeatLayers();
    // The first file over device data sets the device layout aside; a second file keeps
    // the one already set aside, never the previous file's rows.
    if (!this.loadedCapture()) this.deviceLayout = { channels: this.channels, order: this.order };
    this.channels = defaultChannels(store.channelCount);
    for (let i = 0; i < this.channels.length; i++) {
      // Keep real names ("SDA"); drop auto-generated ones that would just repeat the
      // D-tag next to them ("D3", "Channel 3", "3").
      const n = (names[i] ?? '').trim();
      if (n && n !== defaultChannelName(i) && n !== `Channel ${i}` && n !== String(i)) {
        this.channels[i]!.name = n;
      }
    }
    this.order = this.channels.map((c) => c.index);
    // Annotations belong to a capture; a new one invalidates them. An analyzer that maps a
    // channel this file lacks is dropped and named in the panel; the rest re-decode below.
    for (const a of this.analyzers) {
      a.result = null; a.index = null; a.status = 'idle'; a.note = { kind: 'pending' };
    }
    const { kept, dropped } = reconcileAnalyzers(this.analyzers, store.channelCount);
    this.analyzers = kept;
    this.droppedAnalyzersNote = dropped.length
      ? dropped.map((a) => `${a.label} (${Object.values(a.channels).filter((c) => c >= 0)
        .map((c) => `D${c}`).join(', ')})`).join(', ')
      : null;
    if (this.selectedAnalyzer !== null && !kept.some((a) => a.id === this.selectedAnalyzer)) {
      this.selectedAnalyzer = null;
    }
    this.autoDecodeGen++;
    this.resetBusBuilds();
    this.clearCursors();
    this.triggerState = 'off';
    this.clearTriggerSample();
    this.session = null;
    this.analogScanner = null;
    this.analogCrossings = [];
    this.loopTriggerSlackSamples = 0;
    this.triggerRetuneRejected = false;
    this.captureUsesSoftwareTrigger = false;
    this.captureTriggerBase = null;
    this.droppedTotal = 0;
    this.captureIsLoop = false;
    this.captureAbort = null;
    this.captureLabel = label;
    // The file is the viewed capture only: the next capture's settings (width, rate,
    // trigger, widthExplicit) are not clamped to it or persisted from it. The rows shown
    // follow the file through displayChannelCount() while the label is `loaded`.
    this.busViews = this.busViews.filter((bus) => !busOutOfWidth(bus.spec, this.displayChannelCount()));
    this.reconcileEdgeChannels();
    this.persistWorkspace();
    this.relayout();
    this.stack.zoomToFit();
    this.renderPanels();
    this.dirty = true;
    this.scheduleAutoDecode();
    // A displayed file is not a device session. If the view still holds analog groups
    // from the device layout, the ADC clock has nothing to sample for and must go off.
    void this.syncAdcClock();
  }

  /** One Open entry point: a file from disk first, then the bundled example capture. */
  private openItems(): SettingsMenuItem[] {
    return [
      { label: t('open.file'), hint: t('open.fileHint'), onPick: () => void this.pickFiles() },
      { label: t('open.example'), hint: t('open.exampleHint'), onPick: () => void this.openExample() },
    ];
  }

  /**
   * Open the bundled example (fixtures/uart.sr) through the ordinary file path, so it
   * stops a running capture, replaces the view and auto-decodes like any opened file.
   */
  private async openExample(): Promise<void> {
    let file: File;
    try {
      file = await exampleCaptureFile(exampleCaptureUrl);
    } catch (e) {
      this.fail('error.openCapture', e);
      return;
    }
    await this.openFiles([file]);
  }

  /**
   * One Save entry point: a format menu - `.lwcap` first (ours, lossless), `.sr` for
   * sigrok, then the text exports `.vcd` and `.csv` (textExport.ts). Every format except
   * `.lwcap` writes the enabled digital channels.
   */
  private saveItems(): SettingsMenuItem[] {
    return [
      { label: t('save.lwcap'), hint: t('save.lwcapHint'), onPick: () => void this.save('lwcap') },
      { label: t('save.sr'), hint: t('save.srHint'), onPick: () => void this.save('sr') },
      { label: t('save.vcd'), hint: t('save.vcdHint'), onPick: () => void this.save('vcd') },
      { label: t('save.csv'), hint: t('save.csvHint'), onPick: () => void this.save('csv') },
    ];
  }

  /** `.sr`/`.vcd`/`.csv` channels: the enabled channels the capture holds, in channel order. */
  private srProbes(store: SampleStore): SrProbe[] {
    return this.enabledChannels()
      .filter((c) => c.index < store.channelCount)
      .sort((a, b) => a.index - b.index)
      .map((c) => ({ index: c.index, name: c.name }));
  }

  /**
   * The file body for a non-`.lwcap` format, snapshotted NOW (a live capture keeps
   * appending): bounded parts generated on demand - never one concatenated buffer of the
   * whole export. `.lwcap` goes through `writeLwcapWithProgress` instead.
   */
  private exportBody(
    format: Exclude<CaptureFileFormat, 'lwcap'>, store: SampleStore, now: Date,
  ): AsyncIterable<Uint8Array<ArrayBuffer>> | Iterable<Uint8Array<ArrayBuffer>> {
    switch (format) {
      case 'sr': return srExportParts(store, this.srProbes(store), { modified: localDateParts(now) });
      case 'vcd': return vcdExportParts(store, this.srProbes(store), { date: now.toISOString() });
      case 'csv': return csvExportParts(store, this.srProbes(store));
    }
  }

  private async save(format: CaptureFileFormat): Promise<void> {
    try {
      const store = this.captureStore;
      if (store.length === 0) throw new DiagnosticError('io.nothingToSave');
      const probes = this.srProbes(store);
      const now = new Date();
      const nameFor = (f: CaptureFileFormat): string => captureFileName({
        model: this.captureOrigin.model,
        channels: f === 'lwcap' ? store.channelCount : probes.length,
        samplerateHz: store.samplerate,
        when: localDateParts(now),
        sourceFileName: this.captureOrigin.fileName,
      }, f);

      const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
      if (detectCapabilities().saveFilePicker && picker) {
        let handle: SaveFileHandle;
        try {
          handle = await picker.call(window, {
            suggestedName: nameFor(format),
            types: saveFilePickerTypes(format, {
              lwcap: t('save.lwcapType'), sr: t('save.srType'),
              vcd: t('save.vcdType'), csv: t('save.csvType'),
            }),
          });
        } catch (e) {
          if (e instanceof DOMException && e.name === 'AbortError') return; // user cancelled
          throw e;
        }
        const chosen = formatForFileName(handle.name, format);
        // Snapshot before the first await on the file: a live capture keeps appending.
        const savedLength = store.length;
        const writable = await handle.createWritable();
        try {
          // Streamed: bounded parts straight to the file, never one whole-file buffer.
          // .lwcap goes through the progress writer; the rest are generated on demand.
          if (chosen === 'lwcap') {
            const plan = planLwcap(store, this.channels.map((c) => c.name));
            await this.writeLwcapWithProgress(plan, (part) => writable.write(part));
          } else {
            for await (const p of this.exportBody(chosen, store, now)) await writable.write(p);
          }
          await writable.close();
        } catch (e) {
          await writable.abort().catch(() => undefined);
          throw e;
        }
        this.noteCaptureSaved(store, savedLength);
        return;
      }

      const savedLength = store.length;
      let blob: Blob;
      if (format === 'lwcap') {
        // The download fallback still never builds one buffer: the Blob holds the bounded
        // parts, which the browser may keep on disk.
        const plan = planLwcap(store, this.channels.map((c) => c.name));
        const blobParts: BlobPart[] = [];
        await this.writeLwcapWithProgress(plan, (part) => { blobParts.push(part); });
        blob = new Blob(blobParts, { type: 'application/octet-stream' });
      } else {
        blob = await partsBlob(this.exportBody(format, store, now), EXPORT_MIME[format]);
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = nameFor(format);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      // A download cannot report failure back; handing the file over is the save.
      this.noteCaptureSaved(store, savedLength);
    } catch (e) {
      // "Array buffer allocation failed" is not something to show raw: say the save ran
      // out of memory and what to do, with the diagnostic collapsed under it.
      this.fail('error.save', e, undefined, saveFailureNotice(e));
    }
  }

  /**
   * Write a planned .lwcap part by part. Saves of SAVE_PROGRESS_MIN_BYTES and more show
   * "Saving... x%" in the capture panel and yield between parts so it can paint.
   */
  private async writeLwcapWithProgress(
    plan: LwcapPlan, write: (part: Uint8Array<ArrayBuffer>) => Promise<void> | void,
  ): Promise<void> {
    const show = plan.totalBytes >= SAVE_PROGRESS_MIN_BYTES;
    let last = -1;
    if (show) this.setSaveProgress(0);
    try {
      await writeLwcap(plan, async (part) => {
        await write(part);
        if (show) await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      }, (written, total) => {
        if (!show) return;
        const percent = Math.floor(written / total * 100);
        if (percent !== last) { last = percent; this.setSaveProgress(percent); }
      });
    } finally {
      if (show) this.setSaveProgress(null);
    }
  }

  private setSaveProgress(percent: number | null): void {
    this.savePercent = percent;
    if (this.capturePageShown()) this.capturePanel.updateSaveProgress(percent);
  }

  /** Bring back the device layout an opened file set aside (no-op when none was). */
  private restoreDeviceLayout(): void {
    const layout = this.deviceLayout;
    if (layout === null) return;
    this.deviceLayout = null;
    this.channels = layout.channels;
    this.order = layout.order;
  }

  /** A save in any format wrote `length` samples of `store`: it is no longer unsaved. */
  private noteCaptureSaved(store: SampleStore, length: number): void {
    this.savedCaptures.mark(store, length);
    this.syncUnloadGuard();
  }

  // ------------------------------------------------------------------ device

  private discardDevice(): number {
    this.repeatTimer.cancel();
    this.settleHeldCaptureStart();
    const device = this.device;
    const source = this.captureSource;
    this.captureSource = null;
    this.deviceEpoch += 1;
    if (source !== null && source !== device) void source.stop();
    if (device) {
      this.device = null;
      device.onError = null;
      device.terminate();
      this.adcClock = null;
      this.adcClockError = null;
    }
    return this.deviceEpoch;
  }

  private detachDevice(): number {
    const epoch = this.discardDevice();
    if (this.running || this.stopping) {
      this.running = false;
      this.stopping = false;
      this.finishCapture();
    } else if (this.session && this.repeatSession) {
      // Lost during a Repeat retry interval: there is no running capture to finish, but
      // the session must still end and a held previous wave must become the capture.
      this.settleAndLabelHeldWave();
      this.session = null;
      this.repeatWaveHolding = false;
      this.repeatMissed = false;
      this.clearRepeatLayers();
      this.relayout();
      this.renderPanels();
      this.dirty = true;
    }
    return epoch;
  }

  private installDevice(d: Device, epoch: number): boolean {
    this.repeatTimer.cancel();
    if (epoch !== this.deviceEpoch && this.device !== null) {
      d.terminate();
      return false;
    }
    const previous = this.device;
    this.deviceEpoch += 1;
    if (previous && previous !== d) {
      const source = this.captureSource;
      this.captureSource = null;
      if (source !== null && source !== previous) void source.stop();
      this.device = null;
      previous.onError = null;
      previous.terminate();
      if (this.running || this.stopping) {
        this.running = false;
        this.stopping = false;
        this.finishCapture();
      }
    }
    d.onError = (e) => this.deviceFailed(e);
    this.device = d;
    this.awaitingReconnect = false;
    this.lostSerial = '';
    this.noteTransport();
    this.adcClock = null;
    this.adcClockError = null;
    this.adoptDeviceChannels(d);
    // The transport already turned the clock off during open; this puts it back on if
    // the restored workspace has an analog group, and never leaves a stale state behind.
    void this.syncAdcClock(true);
    this.renderPanels();
    return true;
  }

  private usbDisconnected(usb: USBDevice): void {
    const device = this.device;
    if (!device || !sameUsbDevice(device.serial, usb)) return;
    const error = new DiagnosticError('device.disconnected', { device: device.name });
    if (this.running && !this.stopping) this.noteCaptureAbort(error);
    this.deviceLost(error);
  }

  private deviceLost(
    error: unknown, report = true, extra?: Pick<StatusError, 'notice' | 'action'>,
  ): void {
    if (this.device === null) return;
    this.lostSerial = this.device.serial;
    this.awaitingReconnect = true;
    if (report) this.fail('error.device', error, undefined, extra);
    this.detachDevice();
    this.renderPanels();
    void this.recoverDevice();
  }

  private userCanPrompt(): boolean {
    return navigator.userActivation?.isActive === true;
  }

  private async recoverDevice(): Promise<void> {
    if (this.reacquiring || this.device !== null) return;
    this.reacquiring = true;
    try {
      await this.reconnectGranted();
      if (this.device === null && this.userCanPrompt()) await this.connect();
    } finally {
      this.reacquiring = false;
    }
  }

  private usbConnected(usb: USBDevice): void {
    if (this.device !== null || !this.awaitingReconnect || this.reacquiring) return;
    if (!sameUsbDevice(this.lostSerial, usb)) return;
    void this.reconnectGranted();
  }

  private async reconnectGranted(): Promise<void> {
    try {
      if (!navigator.usb) return;
      let epoch = this.deviceEpoch;
      let d = await acquireGranted();
      if (!d) {
        if (this.device !== null) epoch = this.detachDevice();
        d = await acquireGranted();
      }
      if (d) this.installDevice(d, epoch);
    } catch (e) {
      // Not fatal: the device may be claimed by sigrok-cli, or unplugged.
      this.failAcquire('error.reconnect', e);
    }
  }

  private async connect(): Promise<AcquireOutcome> {
    try {
      this.statusError = null;
      this.renderErrorBanner();
      let epoch = this.deviceEpoch;
      let d: Device;
      try {
        d = await requestDeviceOnBestThread();
      } catch (error) {
        if (cancelledByUser(error)) return 'cancelled';
        if (this.device === null) throw error;
        epoch = this.detachDevice();
        try {
          d = await requestDeviceOnBestThread();
        } catch (retry) {
          if (cancelledByUser(retry)) return 'cancelled';
          throw retry;
        }
      }
      return this.installDevice(d, epoch) ? 'connected' : 'failed';
    } catch (e) {
      this.failAcquire('error.connect', e);
      return 'failed';
    }
  }

  /**
   * The worker is the transport that keeps a re-arm from waiting on this thread, so a
   * silent fall back to the page is worth saying out loud - it is the difference between
   * a capture that survives a 30 ms garbage collection at 800 MB/s and one that does not.
   */
  private noteTransport(): void {
    if (!(this.device instanceof WorkerSlogicDevice) && workerTransport.lastFallbackReason) {
      console.warn(
        '[slogic] capturing on the page thread: the worker transport could not open the ' +
        `device (${workerTransport.lastFallbackReason})`,
      );
    }
  }

  private async usbControl(command: string): Promise<string> {
    if (!this.device) throw new DiagnosticError('device.notConnected');
    if (!this.device.usbControl) throw new DiagnosticError('device.noConsole');
    return this.device.usbControl(command);
  }

  /** One die-temperature read; null when the transport or image has no register. */
  private async readTemperature(): Promise<DieTemperatureReading | null> {
    const device = this.device;
    if (!device?.readTemperature) return null;
    return device.readTemperature();
  }

  /** Pulse the DDR3 recalibration reset. Allowed while a capture runs. */
  private async recalibrateDdr(): Promise<void> {
    const device = this.device;
    if (!device) throw new DiagnosticError('device.notConnected');
    if (!device.recalibrateDdr) throw new DiagnosticError('device.noConsole');
    await device.recalibrateDdr();
  }

  /**
   * Whether the 100 MHz ADC module clock must be running.
   *
   * The external ADC module samples only while its clock runs, so any active analog
   * group needs it on; every other session keeps it off, because the pin is a measured
   * EMI source (firmware S/N 202611241007+ gates it for exactly that reason). The
   * software test synthesizes analog codes on the host and must not enable real
   * hardware, and a displayed file has no device behind it.
   */
  private adcClockWanted(): boolean {
    if (this.adcClockCaptureWant !== null) return this.adcClockCaptureWant;
    if (!this.device) return false;
    if (this.running || this.stopping) {
      // The running capture's own width and source decide: a pending width edit belongs
      // to the next capture and must not stop the clock this one is sampling with.
      if (this.lastCaptureTestMode === SOFTWARE_TEST_MODE) return false;
      return analogBankActive(this.busViews, this.lastCaptureChannels);
    }
    if (this.loadedCapture()) return false;
    if (this.settings.testMode === SOFTWARE_TEST_MODE) return false;
    return analogBankActive(this.busViews, this.settings.channels);
  }

  /**
   * Bring the ADC module clock to `adcClockWanted()`. Serialized: a quick analog
   * toggle can queue several calls, and each one recomputes the wanted state when it
   * runs, so the last state wins. A pre-gate firmware answers `supported: false` and
   * is left alone. This never rejects; the failure is kept for `startCapture`, which
   * refuses an analog capture whose clock it could not enable.
   */
  private syncAdcClock(force = false): Promise<void> {
    this.adcClockSync = this.adcClockSync.then(() => this.applyAdcClock(force));
    return this.adcClockSync;
  }

  private async applyAdcClock(force: boolean): Promise<void> {
    const device = this.device;
    if (!device) {
      if (this.adcClock !== null) {
        this.adcClock = null;
        this.adcClockError = null;
        this.renderPanels();
      }
      return;
    }
    if (!device.setAdcClock) return;
    // A pre-gate firmware has nothing to switch; it was detected once for this device.
    if (this.adcClock?.supported === false) return;
    const want = this.adcClockWanted();
    if (!force && this.adcClock?.supported === true && this.adcClock.enabled === want) return;
    let next: AdcClockReading;
    try {
      next = await device.setAdcClock(want);
    } catch (e) {
      // A board that was swapped or lost meanwhile has its own state; this one's is gone.
      if (this.device !== device) return;
      this.adcClockError = e instanceof Error ? e.message : String(e);
      console.warn('[slogic] switching the ADC clock failed:', e);
      // The previous state is no longer known after a failed write; say so instead of
      // leaving a stale "on" or "off" on screen.
      this.adcClock = null;
      this.publishAdcClock();
      return;
    }
    if (this.device !== device) return;
    const changed = this.adcClock === null ||
      this.adcClock.supported !== next.supported ||
      this.adcClock.enabled !== next.enabled ||
      this.adcClock.alive !== next.alive;
    this.adcClock = next;
    this.adcClockError = null;
    if (changed) this.publishAdcClock();
    // The alive bit clears while the USB3 link idles and can take a moment to set after
    // enabling; one delayed read lets the panel show the real activity during a capture.
    if (want && next.supported && !next.alive) {
      window.setTimeout(() => void this.refreshAdcClockAlive(), 250);
    }
  }

  private async refreshAdcClockAlive(): Promise<void> {
    const device = this.device;
    if (!device?.readAdcClock || !this.adcClockWanted()) return;
    try {
      const next = await device.readAdcClock();
      if (this.device !== device) return;
      const changed = this.adcClock === null ||
        this.adcClock.supported !== next.supported ||
        this.adcClock.enabled !== next.enabled ||
        this.adcClock.alive !== next.alive;
      this.adcClock = next;
      if (changed) this.publishAdcClock();
    } catch {
      // A readback racing a disconnect is not interesting; the next sync reports state.
    }
  }

  /**
   * Rewrite the mounted clock readback in place. The panel renders the Capture and Measure
   * pages together, so the row exists (possibly hidden) whichever page is shown; a clock
   * write that lands after a render must not leave it describing the previous state.
   */
  private publishAdcClock(): void {
    const view = this.adcClockView();
    if (view !== null) this.capturePanel?.updateAdcClock(view);
  }

  /** The Advanced row's view of the clock, or null when no analog-capable device is up. */
  private adcClockView(): CapturePanelAdcClockView | null {
    if (!this.device || !this.deviceHasAnalogModule()) return null;
    const state = this.adcClock;
    return {
      supported: state?.supported ?? true,
      enabled: state?.enabled ?? false,
      alive: state?.alive ?? false,
      known: state !== null,
      required: this.adcClockWanted(),
      error: this.adcClockError !== null,
    };
  }

  /** The Advanced section owns the temperature poll's visibility, not its timer. */
  private setTemperatureOpen(open: boolean): void {
    this.tempPanelOpen = open;
    if (open) this.startTemperaturePoll();
    else this.stopTemperaturePoll();
  }

  private setTemperatureRate(ms: number): void {
    this.tempRateMs = ms === 100 ? 100 : 1000;
    if (this.tempPanelOpen) this.startTemperaturePoll();
  }

  private startTemperaturePoll(): void {
    this.stopTemperaturePoll();
    this.tempLastCounter = null;
    const tick = async (): Promise<void> => {
      const reading = await this.readTemperature().catch(() => null);
      if (reading === null) {
        this.tempText = t('capturePanel.tempUnavailable');
        this.tempLastCounter = null;
      } else if (!reading.valid) {
        this.tempText = t('capturePanel.tempUnsupported');
        this.tempLastCounter = null;
      } else {
        const previous = this.tempLastCounter;
        this.tempLastCounter = reading.counter;
        const stalled = previous !== null && reading.counter === previous;
        this.tempText = `${reading.celsius.toFixed(2)} °C` +
          (stalled ? ` ${t('capturePanel.tempCounterStalled')}` : '');
      }
      this.capturePanel?.updateTemperature(this.tempText);
    };
    void tick();
    this.tempTimer = window.setInterval(() => void tick(), this.tempRateMs);
  }

  private stopTemperaturePoll(): void {
    if (this.tempTimer !== null) {
      window.clearInterval(this.tempTimer);
      this.tempTimer = null;
    }
  }

  /** Grow the channel model when a wider SLogic board is connected. */
  private adoptDeviceChannels(device: Device): void {
    this.rateCeilings = device.maxSamplerateHz ?? MAX_SAMPLERATE_HZ;
    this.rateRecommendations = device.recommendedSamplerateHz ?? {};
    const max = device.maxChannels ?? this.channels.length;
    if (!isChannelCount(max)) {
      throw new DiagnosticError('device.unknownWidth', { channels: max });
    }
    const width = this.widthExplicit && this.settings.channels < max ? this.settings.channels : max;
    const samplerate = connectSamplerate({
      current: this.settings.samplerate,
      explicit: this.samplerateExplicit,
      channels: width,
      ceilings: this.rateCeilings,
      recommended: this.rateRecommendations,
    });
    if (this.store.length === 0 && max !== this.store.channelCount) {
      // The empty store is still rendered before Start is pressed. Grow it together with
      // the channel rows; otherwise row 16 of a newly-connected 32U3 is queried against
      // the initial 16-channel placeholder and WaveformRenderer rejects it as out of range.
      this.releaseMarkerPointer();
      this.storeRef.set(createSampleStore(max, samplerate));
      this.waveStore = this.storeRef.target;
    }
    if (this.store.length === 0 && max !== this.channels.length) {
      this.channels = carryChannelState(this.channels, max);
      this.order = restoreOrder(this.order, this.channels.length);
    }
    // A device without the ADC module cannot read a restored analog bank; dropping the
    // view keeps the panel from offering a channel this board has no converter for.
    if (this.deviceAnalogGroups() === 0) {
      this.busViews = this.busViews.filter((bus) => bus.analogGroup === undefined);
    }
    const softwareTestClamp = !this.deviceHasAnalogModule() &&
      this.settings.testMode === SOFTWARE_TEST_MODE ? { testMode: 0 as const } : {};
    // A board change may clamp the rate; keep a loop window's duration across it.
    const adopted = this.clampSettings({
      ...this.settings, ...softwareTestClamp, channels: width, samplerate,
    });
    this.settings = carryCaptureDuration(this.settings, adopted);
    this.busViews = this.busViews.filter((bus) => !busOutOfWidth(bus.spec, this.displayChannelCount()));
    this.reconcileEdgeChannels();
    this.persistWorkspace();
    this.relayout();
  }

  private async startCapture(origin: CaptureStartOrigin = 'manual'): Promise<void> {
    this.stopQuickScroll();
    if (this.resetting || this.running || this.stopping || this.repeatTimer.pending) return;
    // A start that is still switching the ADC clock owns this click.
    if (this.startPreparing) return;
    this.settledHeldCapture = false;
    this.pendingCaptureStore = null;
    if (!this.device) {
      // Start with no board opens the chooser: the click is the user gesture WebUSB
      // requires, and cancelling simply leaves the app idle. There is no demo fallback.
      if (origin !== 'manual') return;
      if (await this.connect() !== 'connected' || !this.device) return;
    }
    if (this.resetting) return;
    const device = this.device;
    const softwareTest = this.settings.testMode === SOFTWARE_TEST_MODE;
    const generation = ++this.captureGeneration;
    this.captureWaveGeneration = generation;
    try {
      this.statusError = null;
      this.renderErrorBanner();
      this.startMutatedCapture = false;
      const cfg: CaptureConfig = {
        channels: this.settings.channels,
        samplerate: this.settings.samplerate,
        thresholdVolts: this.settings.thresholdVolts,
        testMode: deviceTestMode(this.settings.testMode),
      };
      const analogGroups = softwareTest ? analogGroupCount(cfg.channels) : 0;
      if (softwareTest && analogGroups === 0) {
        throw new Error('Software test requires the 32-channel board');
      }
      const sourceDevice: Device = softwareTest
        ? softwareTestDevice(device, { analogGroups, zeroCode: ADC_ZERO_CODE })
        : device;
      // The device layer maps volts to a DAC code; check it lands somewhere sane before
      // the capture rather than discovering a clipped threshold in the data.
      const code = vrefCode(cfg.thresholdVolts);
      if (code === 0 || code === 1023) {
        throw new DiagnosticError('device.thresholdClips', { volts: cfg.thresholdVolts, code });
      }
      // The external ADC module only samples while its 100 MHz clock runs. Do this before
      // any capture state is mutated so a refusal is a plain start failure, not a
      // transport loss, and so the first samples are never recorded unclocked.
      const captureNeedsAdcClock = !softwareTest &&
        analogBankActive(this.busViews, cfg.channels);
      this.adcClockCaptureWant = captureNeedsAdcClock;
      this.startPreparing = true;
      try {
        await this.syncAdcClock();
      } finally {
        this.adcClockCaptureWant = null;
        this.startPreparing = false;
      }
      // The device went away (or a reset began) while the clock was being switched; the
      // loss path has already reported it, and nothing of this capture was armed yet.
      if (this.device !== device || this.resetting) return;
      if (captureNeedsAdcClock) {
        if (this.adcClockError !== null) {
          throw new DiagnosticError('device.adcClockUnavailable', {
            detail: this.adcClockError,
          });
        }
        if (this.adcClock?.supported === true && !this.adcClock.enabled) {
          throw new DiagnosticError('device.adcClockUnavailable', {
            detail: 'the enable bit did not stick',
          });
        }
      }
      const mode = this.settings.mode;
      const isLoop = mode === 'loop';
      // A Repeat session owns one Capture→Stop period: the first (manual) start renders
      // the panel once, and the interval waves that follow keep the same layout, panel and
      // previous frame until their data arrives. Without this the panel/DOM is rebuilt and
      // the screen flashes at every Capture→Stop wave.
      const quietRepeat = origin === 'repeat' && this.repeatSession && mode === 'repeat' &&
        cfg.channels === this.lastCaptureChannels && cfg.samplerate === this.lastCaptureRate &&
        this.settings.testMode === this.lastCaptureTestMode;
      const newSession = origin !== 'repeat' || this.session === null ||
        this.session.mode !== mode;
      const session = newSession || !this.session ? createSession(mode) : this.session;
      // Every device RUN is one sweep; a Repeat session keeps its policy across them.
      this.session = beginSweep(session);
      this.viewIntent = false;
      if (newSession) {
        this.repeatMissed = false;
        this.captureSessionId += 1;
        this.measurementStats = emptyMeasurementStats();
        this.clearPersistence('capture-session');
      }
      this.lastCaptureChannels = cfg.channels;
      this.lastCaptureRate = cfg.samplerate;
      this.lastCaptureTestMode = this.settings.testMode;
      this.repeatWaveHolding = quietRepeat;
      const store = createSampleStore(cfg.channels, cfg.samplerate);
      this.waveStore = store;
      this.discardDecodeState();
      this.releaseMarkerPointer();
      this.resetBusBuilds();
      // The capture replaces a displayed file: its rows give way to the device layout.
      this.restoreDeviceLayout();
      if (!quietRepeat) {
        const model = Math.max(cfg.channels, this.device?.maxChannels ?? this.channels.length);
        this.channels = carryChannelState(this.channels, model);
        this.order = restoreOrder(this.order, this.channels.length);
        this.reconcileEdgeChannels();
        this.persistWorkspace();
      }
      for (const a of this.analyzers) {
        a.result = null; a.index = null; a.status = 'idle'; a.note = { kind: 'pending' };
      }
      this.autoDecodeGen++;
      this.captureBytes = 0;
      this.lostSamples = 0;
      this.droppedTotal = 0;
      this.captureIsLoop = isLoop;
      this.captureMode = mode;
      this.triggerStreamArmedAt = null;
      this.clearTriggerSample();
      this.captureUsesSoftwareTrigger = false;
      this.captureTriggerBase = null;
      this.triggerRetuneRequested = false;
      this.triggerRetuneRejected = false;
      this.triggerSyncDeferred = false;
      this.captureArming = false;
      const plan = this.triggerPlan(this.settings);
      const analogTriggers = plan.analog.filter((trigger) =>
        trigger.start + CHANNEL_BANK_SIZE <= cfg.channels);
      const softwareTrigger = !softwareTest && this.settings.triggerEnableMask &&
        (plan.digital.length > 0 || analogTriggers.length > 0);
      this.captureUsesSoftwareTrigger = softwareTrigger;
      // Loop + trigger freezes the viewport on T. The pre-trigger percentage is then the
      // trigger's horizontal position (0% = the 0 s left edge); single/repeat keep using
      // the ordinary live viewport rules.
      this.triggerViewFraction = captureLocksTriggerView(mode, softwareTrigger)
        ? triggerViewFraction(this.settings.preTriggerPercent) : 0;
      this.captureStart = softwareTrigger ? 0 : performance.now();
      const postTriggerSamples = capturePostTriggerSamples(this.settings);
      this.captureLimitSamples = isLoop ? MAX_SAMPLES - 1 : postTriggerSamples;
      this.applyCaptureMemoryCeiling(isLoop, cfg.channels);
      this.captureAbort = null;
      this.startMutatedCapture = true;
      this.triggerState = softwareTrigger ? 'waiting' : 'off';
      // A Repeat wave with a trigger waits for its match; meanwhile the previous completed
      // wave stays on screen with its own T, so the view never falls into a vacuum. A
      // trigger-free wave can show the new layer immediately (the composite fills the
      // part it has not reached from the old one).
      const front = quietRepeat && this.repeatFront &&
        this.repeatFront.store.channelCount === cfg.channels &&
        this.repeatFront.store.samplerate === cfg.samplerate ? this.repeatFront : null;
      this.repeatFront = front;
      this.repeatComposite = null;
      this.repeatShowingFront = false;
      this.repeatHeldTrigger = null;
      this.pendingCursorDelta = null;
      if (front) {
        // The previous wave stays the displayed store until this one can show something:
        // its first sample (trigger-free) or its trigger match. That is what removes the
        // vacuum from a Fixed viewport at the wave boundary.
        this.repeatShowingFront = true;
        this.repeatHeldTrigger = front.hasTrigger ? front.origin : null;
        this.refreshAnalogVoltages();
      } else {
        const hold = planCaptureStartDisplay({
          displayedSamples: this.store.length,
          displayedChannels: this.store.channelCount,
          captureChannels: cfg.channels,
          quietRepeat,
        }) === 'hold-previous';
        this.releaseMarkerPointer();
        if (hold) this.pendingCaptureStore = store;
        else this.storeRef.set(store);
      }
      this.captureLabel = { kind: 'capturing', channels: cfg.channels, rate: cfg.samplerate };
      this.setFileNotice(null);
      this.captureOrigin = { model: this.device?.name ?? null, fileName: null };
      // A quiet wave does not rebuild the panel or plot, but the trigger note must
      // stop describing the previous wave's completed capture and show this interval.
      if (quietRepeat) {
        if (this.capturePageShown()) {
          this.capturePanel.updateTriggerStatus(this.triggerStatusView());
        }
      }
      this.running = true;
      this.runningPanelAt = 0;
      this.analysisPanelAt = 0;
      if (!quietRepeat) this.relayout();
      if (origin !== 'repeat' || newSession) {
        // A new session starts in FollowLive with the default live window. Repeat waves
        // keep the view the session policy resolved last time; the next draw applies it.
        const span = Math.max(1000, Math.round(cfg.samplerate * 0.05));
        this.stack.restoreViewport(0, span);
        this.setFollow(true);
      }

      const bytesPerSample = bytesPerSampleForChannels(cfg.channels);
      this.loopRetentionLen = isLoop
        ? clampLoopSamples(this.settings.loopSamples, cfg.channels)
        : 0;
      // A locked loop analog trigger advances its window on later crossings. Detection
      // runs on the page's raw chunks (strided, so its cost follows the rate, not the
      // data volume); the device matcher still owns the first match and every other
      // trigger mode.
      const analogStart = isLoop && softwareTrigger ? analogTriggers[0] : undefined;
      this.analogScanner = null;
      this.analogCrossings = [];
      this.lastAnalogCrossingAbs = Number.NEGATIVE_INFINITY;
      this.pendingRelockAbs = null;
      this.loopTriggerSlackSamples = 0;
      this.loopPeriodEstimates = [];
      this.loopPeriodSamples = 0;
      this.loopSwapCursorAbs = 0;
      this.loopLastAnchorStep = 0;
      if (analogStart) {
        this.analogScanner = new AnalogCrossingScanner({
          channels: cfg.channels,
          condition: {
            start: analogStart.start,
            kind: analogStart.kind,
            level: analogCodeFromVolts(analogStart.volts, analogStart.gain),
          },
          // About twenty million byte reads per second at any sample rate.
          stride: Math.max(1, Math.ceil(cfg.samplerate / 20e6)),
          // The same qualified crossing as the device matcher (hysteresis + persistence).
          ...analogTriggerQualification(cfg.samplerate),
        });
        this.loopTriggerSlackSamples = triggerSlackSamples(
          this.loopRetentionLen, cfg.samplerate, bytesPerSample);
      }
      // Rendered after the loop scanner exists so the panel's first frame already carries
      // the display-matcher/block readout (arming included, not only after the trigger).
      if (!quietRepeat) this.renderPanels();
      if (!quietRepeat) this.draw();
      this.el.hint.style.display = 'none';
      const triggerConditions = plan.digital;
      // The pre-trigger ring is a percent of the capture's own budget: the timer/free
      // post-trigger length, or the loop window (the trigger's position inside it).
      const preTriggerBase = isLoop ? this.loopRetentionLen : postTriggerSamples;
      const preTriggerSamples = softwareTrigger ? Math.min(
        Math.max(0, preTriggerBase - 1),
        Math.max(0, Math.floor(preTriggerBase * this.settings.preTriggerPercent / 100)),
        Math.floor(MAX_SOFTWARE_TRIGGER_PREFIX_BYTES / bytesPerSampleForChannels(cfg.channels)),
      ) : 0;
      if (softwareTrigger && !isLoop) {
        // Timer duration starts at the trigger sample. The store budget therefore
        // includes the retained prefix plus the requested post-trigger duration.
        // In free-run mode `post` is already the store ceiling, so this clamp trims
        // the post-trigger window, not the prefix - the trigger keeps its full ring.
        this.captureLimitSamples = Math.min(MAX_SAMPLES - 1, postTriggerSamples + preTriggerSamples);
        this.applyCaptureMemoryCeiling(isLoop, cfg.channels);
      }
      // A Repeat sweep's match window is one sweep's sample budget, after the pre-fill
      // holdoff (added to the limit): a missing trigger then reports not-found, which B1 turns into a miss + next-Interval retry. Single
      // waits indefinitely for its one trigger and Loop is unbounded.
      const triggerSearchLimit = triggerSearchSamples(mode, this.captureLimitSamples, preTriggerSamples);
      // An analog source sweeps in Auto (Single and Repeat): after one capture window
      // (`pre + post`, the store budget) without a qualified crossing the matcher forces
      // the capture and reports 'forced'. Digital conditions and Loop stay Normal.
      const autoAfterSamples = softwareTrigger ? triggerAutoAfterSamples({
        mode,
        analogSource: analogTriggers.length > 0 && plan.digital.length === 0,
        captureWindowSamples: isLoop ? this.loopRetentionLen : this.captureLimitSamples,
      }) : undefined;
      // A live retune may change conditions but not these: the ring was sized here and
      // the emitted-stream budget fixes the store's stop point.
      this.captureTriggerBase = softwareTrigger ? {
        preTriggerSamples,
        maxSamples: isLoop ? Number.POSITIVE_INFINITY : this.captureLimitSamples,
        searchLimitSamples: triggerSearchLimit,
        autoWindowSamples: isLoop ? this.loopRetentionLen : this.captureLimitSamples,
      } : null;
      // Display re-lock is optional work; when a Loop sink overruns its slice, skip the
      // next two scans so the data path (store append/drop) keeps the USB consumer
      // ahead. One skipped chunk was not enough: a scan chunk measured ~60 ms and a
      // store-only chunk ~20 ms, so a 1-in-2 ratio still averaged over the 40 ms
      // delivery interval and the backlog grew until the transport had to drop
      // (NOTES 8.29). A skipped chunk resets the scanner's continuity, so no edge is
      // invented across it, and the lock-release check waits for the pending scan.
      this.loopScanSkip = 0;
      this.loopScanCrossed = false;
      this.loopGapPending = false;
      this.loopScanStride = 0;
      this.loopSinkMsAvg = 0;
      let lastLoopSinkMs = 0;
      this.captureArming = true;
      this.captureSource = sourceDevice;
      await sourceDevice.start(cfg, (chunk) => {
        // A late message from a superseded acquisition must never touch the new store.
        if (generation !== this.captureGeneration) return;
        // Chunks arriving while `stopping` are the drained tail of this capture - the
        // reads that had already completed when stop began, plus the flushed coalescing
        // block. Dropping them truncated every manually stopped capture by up to one
        // sink block (~10 ms at 32ch/200M).
        if (!this.running && !this.stopping) return;
        if (chunk.length > 0 && !(this.repeatShowingFront &&
            this.captureUsesSoftwareTrigger && this.triggerState === 'waiting')) {
          // A Repeat wave waiting for its trigger has already received pre-trigger
          // samples; those must not end the old-frame hold. Its trigger does.
          this.repeatWaveHolding = false;
        }
        if (isLoop) {
          const sinkStarted = performance.now();
          // Scan before appending: the chunk's first sample has this absolute position in
          // the emitted stream, the same numbering the trigger index uses.
          // Scan while the trigger owns the view (before placement, and while a lock is
          // active) and after a release: new edges are what take the lock again. A
          // disabled trigger never scans, so a stale condition cannot re-lock the view.
          const phase: TriggerReconcilePhase = triggerReconcilePhase(this.triggerState);
          const waitingForTrigger = this.captureIsLoop && this.captureUsesSoftwareTrigger &&
            this.triggerState === 'waiting';
          const mayRelock = mayReanchor({
            running: this.running,
            stopping: this.stopping,
            loop: this.captureIsLoop,
            captureArmed: this.captureUsesSoftwareTrigger,
            phase,
            mask: this.settings.triggerEnableMask,
            locked: this.triggerViewLock !== null,
            pending: this.triggerViewPending,
          });
          const scanWanted = this.analogScanner !== null && chunk.length > 0 &&
            this.settings.triggerEnableMask &&
            (this.triggerViewLock !== null || this.triggerViewPending ||
             waitingForTrigger || mayRelock);
          // A chunk longer than the window replaces the window outright; 'miss' means
          // that path already scanned and a held lock found no edge.
          const replace = scanWanted && !waitingForTrigger
            ? this.replaceLoopWindow(store, chunk, mayRelock) : 'skip';
          if (replace !== 'replaced') {
            const skipScan = this.loopScanSkip > 0;
            if (skipScan) {
              this.loopScanSkip -= 1;
              this.analogScanner?.resetContinuity();
            }
            const sampleBytes = bytesPerSampleForChannels(store.channelCount);
            const chunkSamples = Math.floor(chunk.length / sampleBytes);
            let scanCrossed = false;
            let scanned = false;
            if (!skipScan && replace === 'skip' && scanWanted && this.analogScanner) {
              // Absolute positions are stream positions: `droppedTotal` also counts what
              // was never materialized (a replaced window's prefix, a long gap).
              const base = store.length + this.droppedTotal;
              const gap = Math.max(1, Math.floor(this.loopRetentionLen / 64));
              const record = (abs: number): void => {
                scanCrossed = true;
                this.recordAnalogCrossing(abs);
              };
              // The newest half million samples first, the rest only on a miss and only
              // while the sink has time: a dense signal made a whole 8 MiB chunk cost
              // ~45 ms to scan, more than the 40 ms it arrives in (NOTES 8.29).
              const from = Math.max(0, chunkSamples - 524_288);
              if (from > 0) this.analogScanner.resetContinuity();
              this.analogScanner.scan(
                from > 0 ? chunk.subarray(from * sampleBytes) : chunk, base + from, record, gap);
              if (!scanCrossed && from > 0 && this.loopSinkMsAvg < 24) {
                this.analogScanner.resetContinuity();
                this.analogScanner.scan(chunk.subarray(0, from * sampleBytes), base, record, gap);
              }
              scanned = true;
            }
            if (scanned) {
              this.loopScanCrossed = scanCrossed;
              this.loopScanSkip = this.loopScanStride;
            }
            // A trigger lock that would need more than the store's hard sample budget has
            // already lost the retention race: bounded memory wins over an anchor that can
            // no longer be kept. The guard is before append so the store can never throw.
            if (this.captureUsesSoftwareTrigger &&
                store.length + chunkSamples > LOOP_STORE_HARD_SAMPLES) {
              this.disableRunningTrigger(true);
              const drop = loopDropSamples(store.length, this.loopRetentionLen);
              if (drop > 0) this.dropLoopFront(store, drop);
            }
            if (this.loopGapPending && !this.markLoopGap(store)) return;
            try {
              store.append(chunk);
            } catch (e) {
              if (this.captureOutOfMemory(e)) return;
              throw e;
            }
            this.captureBytes += chunk.length;
            this.enforceLoopRetention(store);
          }
          this.livePending = true;
          lastLoopSinkMs = performance.now() - sinkStarted;
          // Keep the sink under the delivery interval by trading display update rate for
          // scan work. The stride follows the moving average, not one chunk: a scan chunk
          // is expected to be slow and is paid for by the skipped chunks after it.
          this.loopSinkMsAvg = this.loopSinkMsAvg === 0
            ? lastLoopSinkMs
            : this.loopSinkMsAvg * 0.9 + lastLoopSinkMs * 0.1;
          if (this.loopSinkMsAvg > 32) {
            this.loopScanStride = Math.min(this.loopScanStride + 1, 8);
          } else if (this.loopSinkMsAvg < 24 && this.loopScanStride > 0) {
            this.loopScanStride -= 1;
          }
          return;
        }
        const room = (this.captureLimitSamples - store.length) * bytesPerSample;
        if (room <= 0) { this.captureFilled(); return; }
        try {
          store.append(room < chunk.length ? chunk.subarray(0, room) : chunk);
        } catch (e) {
          // An allocation the tab cannot make ends the capture as a typed memory abort;
          // everything appended before it stays.
          if (this.captureOutOfMemory(e)) return;
          throw e;
        }
        // Count what is actually kept: a truncated tail chunk must not inflate the
        // progress readout past the capture.
        this.captureBytes += Math.min(room, chunk.length);
        this.livePending = true;
        if (store.length >= this.captureLimitSamples) this.captureFilled();
      }, (pos, missing) => {
        if (generation !== this.captureGeneration) return;
        // A transfer the device could not fill. Append filler for the lost samples so
        // store time keeps tracking device time, then mark that span untrusted.
        //
        // The anchor is `store.length`, not `pos`. They are the same number by
        // construction - onDropout fires after deliver(), which has already handed the
        // short transfer's payload to the sink above - but the store's own length is the
        // invariant that has to hold, and the two cases where they can diverge are both
        // already handled: the sink returns early when !running (checked here too) and
        // when the capture is full (appendLostSamples then finds no room and returns 0).
        if (!this.running && !this.stopping) return;
        // `pos` is not the anchor, but it is a free cross-check on the invariant, and a
        // silent divergence here would misplace every gap in the capture. Reported once.
        if (pos !== store.length + this.droppedTotal && this.lostSamples === 0) {
          this.fail('error.dropoutAccounting',
            new DiagnosticError('device.sampleAccounting', {
              counted: pos, stored: store.length + this.droppedTotal,
            }));
        }
        if (isLoop) {
          // A Loop keeps only its newest window, and the transport's lag governor skips
          // ahead when the consumer falls behind (NOTES 8.29). That is discarded data,
          // like everything else older than the window: not a loss, no filler, and no
          // reason to touch what is on screen. The current window stays until the next
          // chunk replaces it or is appended behind a gap marker. While the matcher is
          // still waiting nothing has been emitted, so positions do not move either.
          if (!(softwareTrigger && this.triggerState === 'waiting')) {
            this.droppedTotal += missing;
            this.loopGapPending = true;
            this.analogCrossings.length = 0;
            this.pendingRelockAbs = null;
            this.analogScanner?.resetContinuity();
          }
          return;
        }
        // Waiting for a software trigger, the store holds nothing yet; filler would
        // shift every later sample away from the device timeline. (The transport does
        // not report dropouts yet; when it does, its trigger must also noteGap.) Count
        // the loss for the status only.
        if (softwareTrigger && this.triggerState === 'waiting') {
          this.lostSamples += missing;
          this.livePending = true;
          return;
        }
        let n: number;
        try {
          n = appendLostSamples(store, missing, this.captureLimitSamples);
        } catch (e) {
          if (this.captureOutOfMemory(e)) return;
          throw e;
        }
        if (n === 0) return;
        this.lostSamples += n;
        this.livePending = true;
        // A crossing across the gap is unknowable; restart the scan from the next chunk.
        this.analogScanner?.resetContinuity();
        if (store.length >= this.captureLimitSamples) this.captureFilled();
      }, softwareTrigger ? {
        // A loop capture windows the triggered stream downstream of the trigger: the
        // trigger's budget is unbounded (maxSamples Infinity), the store drops the
        // front, and the trigger marker shifts with each drop until it falls off.
        ...(isLoop ? { loop: true } : {}),
        // The transport says when bounded delivery is complete (trigger budget emitted,
        // or finite host budget delivered). This is the stop signal that does not depend
        // on this side's sample arithmetic agreeing with the transport's to the sample.
        onEnd: () => {
          if (generation !== this.captureGeneration) return;
          if (this.running) this.captureFilled();
        },
        softwareTrigger: {
          channels: cfg.channels,
          conditions: triggerConditions.map((c) => ({
            channel: Math.min(c.channel, cfg.channels - 1), kind: c.kind, level: c.level,
          })),
          ...(triggerConditions[0] ? {
            channel: Math.min(triggerConditions[0].channel, cfg.channels - 1),
            kind: triggerConditions[0].kind,
            level: triggerConditions[0].level,
          } : {}),
          analog: analogTriggers.map((a) => ({
            start: a.start, kind: a.kind, level: analogCodeFromVolts(a.volts, a.gain),
          })),
          // Qualified, never raw: arming hysteresis and a transition-glitch window derived from
          // this capture's rate. Passed even for a digital trigger, so a live retune to an
          // analog source finds the ring already sized for it.
          ...analogTriggerQualification(cfg.samplerate),
          preTriggerSamples,
          maxSamples: isLoop ? Number.POSITIVE_INFINITY : this.captureLimitSamples,
          searchLimitSamples: triggerSearchSamples(mode, this.captureLimitSamples, preTriggerSamples),
          ...autoSweepOption(autoAfterSamples),
        },
        onTriggerState: (state, triggerSampleIndex) => {
          // A superseded acquisition or a disarmed trigger must not pin the view.
          if (generation !== this.captureGeneration) return;
          if (!this.captureUsesSoftwareTrigger || !this.settings.triggerEnableMask) return;
          // A manual stop settles the held previous wave, then the device drain reports
          // its still-waiting matcher as not-found. That is teardown noise, not a result
          // for the captured previous wave; overwriting it would label N samples as
          // "nothing recorded".
          if (state === 'not-found' && this.settledHeldCapture &&
              (this.stopping || !this.running)) return;
          this.triggerState = state;
          if (state === 'forced') {
            // Analog Auto sweep: the matcher captured one window at the current sample
            // with no qualified crossing. Real data, but no T: no marker, no lock, no
            // viewport anchor, and never a miss. The capture completes like an
            // untriggered one (onEnd -> captureFilled).
            this.clearTriggerSample();
            this.captureStart = performance.now();
            if (this.repeatSession && this.settings.mode === 'repeat') {
              // A forced wave is a normal wave: let the hand-over show it.
              this.repeatWaveHolding = false;
            }
            if (this.repeatMissed) {
              this.repeatMissed = false;
              this.renderPanels();
            }
          }
          if (state === 'triggered' && triggerSampleIndex !== undefined) {
            // The device reports the index in the emitted stream, but the sink may have
            // dropped front samples during the same transfer that produced the match.
            // The plot, the marker and the retention shift all speak store-relative
            // positions, so convert once here.
            const sample = relativeTriggerSample(triggerSampleIndex, this.droppedTotal);
            this.triggerSampleIndex = sample;
            this.captureStart = performance.now();
            if (sample !== null && isLoop && softwareTrigger) {
              this.triggerViewPending = true;
              // Session bookkeeping: a matched Loop owns the view by phase lock. This is
              // the same transition the fixed/follow policy uses; the lock itself is
              // still applied by applyTriggerViewAnchor (Loop is not resolved per draw).
              if (this.session) {
                this.session = sessionAfterTrigger(this.session, this.triggerViewFraction);
              }
            } else if (sample === null && isLoop && softwareTrigger) {
              // The post-match remainder of one transfer was longer than the loop window,
              // so the trigger sample was already evicted. Say so: the plot keeps
              // following and cannot pin a sample it no longer has.
              this.triggerViewLost = true;
            }
            if (this.repeatSession && this.settings.mode === 'repeat') {
              // Repeat: let the per-frame hand-over decide when the new wave has data.
              // The trigger message can precede the block that carries T (coalescing), so
              // `store.length` here is not evidence either way; `releaseRepeatHold` and
              // `updateRepeatDisplay` re-check it on every draw.
              this.repeatWaveHolding = false;
              this.dirty = true;
            }
            // A miss note belongs to the previous Interval; this wave found its trigger.
            if (this.repeatMissed) {
              this.repeatMissed = false;
              this.renderPanels();
            }
          }
          this.dirty = true;
          if (!this.repeatSession) {
            this.relayout();
            this.renderPanels();
          } else if (this.capturePageShown()) {
            // The panel stays put during a Repeat session; only the state notes change.
            this.capturePanel.updateTriggerStatus(this.triggerStatusView());
          }
          // B1: a Repeat wave that finds no trigger is one missed sweep, not the end of
          // the session. Ending it as "completed" lets finishCapture schedule the next
          // Interval while the panel reports the miss. Single keeps its own rule.
          if (state === 'not-found') {
            const repeatMiss = this.repeatSession && this.settings.mode === 'repeat';
            if (repeatMiss) {
              // The note must outlive this quiet wave's stop (which does not rebuild the
              // panel): keep it until a later wave actually triggers.
              this.repeatMissed = true;
              this.renderPanels();
            }
            void this.stopCapture(repeatMiss ? 'completed' : 'manual');
          }
        },
      } : {
        // Timer and non-loop free captures use a host-side sample budget known before
        // RUN. Software-trigger mode cannot use it: where the trigger will land is not
        // known when the device is armed, and a finite budget could end the capture
        // before the trigger arrives. A loop capture is unbounded too - and opts out
        // of the first-byte and underrun watchdogs, ending only on a manual stop or a
        // device error (HSync semantics).
        ...(isLoop ? { loop: true } : { deviceSampleLimit: this.captureLimitSamples }),
        onEnd: () => {
          if (generation !== this.captureGeneration) return;
          if (this.running) this.captureFilled();
        },
      });
      this.captureArming = false;
      // start() resolves once the read loop is armed: the matcher observes the stream from
      // about here, so the pre-fill holdoff readout counts from now.
      if (softwareTrigger && generation === this.captureGeneration) {
        this.triggerStreamArmedAt = performance.now();
      }
      // An edit made while the device was still arming could not reach its matcher.
      // Re-evaluate the current settings and trigger state, not a stored action: the
      // user may have changed it back, and the matcher may have fired meanwhile.
      if (this.triggerSyncDeferred || this.triggerRetuneRequested) {
        this.triggerSyncDeferred = false;
        this.triggerRetuneRequested = false;
        if (this.running && !this.stopping) this.syncActiveTrigger();
      }
      if (!this.running) {
        if (this.stopPending) await this.stopPending;
        else if (this.device === device) await this.teardownDevice(device);
      }
    } catch (e) {
      this.captureArming = false;
      this.captureGeneration++;
      this.triggerSyncDeferred = false;
      // No sink of this failed start survives; do not leave a loop detector behind.
      this.analogScanner = null;
      this.analogCrossings = [];
      this.loopTriggerSlackSamples = 0;
      this.loopPeriodEstimates = [];
      this.loopPeriodSamples = 0;
      this.repeatWaveHolding = false;
      this.session = null;
      this.repeatTimer.cancel();
        const armed = this.startMutatedCapture;
      if (armed && this.device === device) this.deviceLost(e, false);
      this.running = false;
      this.settleHeldCaptureStart();
      if (this.startMutatedCapture) {
        this.startMutatedCapture = false;
        this.triggerState = 'off';
        this.clearTriggerSample();
      }
      this.relayout();
      this.fail('error.startCapture', e);
      if (!armed && e instanceof TransportDeadError && this.device === device) {
        this.deviceLost(e, false);
      }
      this.renderPanels();
    }
  }

  /** Lock the view on a crossing seen while no lock was active (re-lock). */
  private lockFromCrossing(rel: number, abs: number): void {
    const D = this.loopRetentionLen;
    if (!(D > 0) || rel < 0) return;
    const fraction = this.triggerViewFraction;
    this.triggerSampleIndex = rel;
    // A re-lock starts from the whole data window, like the initial device match: the
    // view was free-running and its span may not fit the new window. Fit/zoom/pan still
    // never release a held lock.
    this.triggerViewOffsetStart = -fraction * D;
    this.triggerViewOffsetEnd = (1 - fraction) * D;
    this.triggerViewLock = { fraction, resumeFollow: this.stack.followLatest };
    this.triggerAutoDisarmed = false;
    this.lastAnalogCrossingAbs = abs;
    this.pendingRelockAbs = null;
    this.triggerViewPending = false;
    this.triggerViewLost = false;
    // A Loop that started as an Auto sweep (no crossing within its first window) has now
    // locked on a real qualified crossing: it is triggered from here on.
    if (this.triggerState === 'forced') this.triggerState = 'triggered';
    this.placeLockViewport();
    this.renderPanels();
    this.dirty = true;
  }

  /** The current data + configuration no longer triggers: release the viewport. */
  private releaseLoopTrigger(): void {
    const lock = this.triggerViewLock;
    if (!lock) return;
    this.triggerViewLock = null;
    this.triggerSampleIndex = null;
    this.triggerViewPending = false;
    this.pendingRelockAbs = null;
    if (this.session?.policy.kind === 'triggerLocked') {
      this.session = { ...this.session, policy: { kind: 'follow' } };
    }
    if (resumeTriggerFollow(lock.resumeFollow, this.running)) this.setFollow(true);
    this.renderPanels();
    this.dirty = true;
  }

  /**
   * The stream skipped ahead since the retained data (see the Loop dropout handler).
   * Put a short marked gap at the junction before new data is appended behind it, so
   * the two sides are never drawn as one continuous trace. The filler stands in for
   * skipped samples in the stream count; it does not add to it.
   */
  private markLoopGap(store: SampleStore): boolean {
    this.loopGapPending = false;
    if (store.length === 0) return true;
    try {
      this.droppedTotal -= appendLostSamples(
        store, DROP_FRONT_QUANTUM, this.captureLimitSamples);
    } catch (e) {
      if (this.captureOutOfMemory(e)) return false;
      throw e;
    }
    return true;
  }

  /**
   * Whole-window replacement for a Loop chunk that carries more than one window.
   *
   * At 16ch/100M the worker delivers 4 M samples every 40 ms. Appending all of them only
   * to drop most again, after scanning every one for crossings, cost the main thread more
   * than the delivery interval; the backlog filled every ~2 s and the transport dropped
   * (NOTES 8.29). When the window is shorter than the chunk, only the newest
   * `window + search` samples can reach the screen. So: scan that tail for the newest
   * qualified crossing with a whole post-trigger window after it, append only the tail
   * and move T there. The skipped prefix is data the retention would have dropped; it is
   * counted in `droppedTotal`, which is why absolute positions use that and not the
   * store's own drop count.
   *
   * Returns 'skip' when the chunk must take the ordinary path untouched, and 'miss' when
   * a held lock found no crossing: the ordinary path then keeps the old window and owns
   * the release rule, without scanning again.
   */
  private replaceLoopWindow(
    store: SampleStore, chunk: Uint8Array, mayRelock: boolean,
  ): 'replaced' | 'miss' | 'skip' {
    const scanner = this.analogScanner;
    const lock = this.triggerViewLock;
    if (!scanner || this.triggerViewPending || (lock === null && !mayRelock)) return 'skip';
    const bps = bytesPerSampleForChannels(store.channelCount);
    const n = Math.floor(chunk.length / bps);
    const D = this.loopRetentionLen;
    // How far back from the newest full window an edge is looked for: one window, but at
    // least 2.6 ms and at most 5.2 ms of 100 MS/s, so the scan stays a few milliseconds.
    const search = Math.min(Math.max(D, 262_144), 524_288);
    if (!(D > 0) || chunk.length !== n * bps || n < D + search + DROP_FRONT_QUANTUM) {
      return 'skip';
    }
    const fraction = lock ? lock.fraction : this.triggerViewFraction;
    const pre = Math.floor(fraction * D);
    // The last index that still has a whole post-trigger window after it.
    const newest = n - (D - pre);
    const base = store.length + this.droppedTotal;
    const gap = Math.max(1, Math.floor(D / 64));
    let tailStart = n - (D + search);
    let anchor = -1;
    const scan = (from: number, to: number, floor: number): void => {
      // The slice does not continue whatever was scanned last: no run is carried in.
      scanner.resetContinuity();
      scanner.scan(chunk.subarray(from * bps, to * bps), base + from, (abs) => {
        const at = abs - base;
        if (at >= floor && at <= newest) anchor = at;
      }, gap);
    };
    // One quantum of margin keeps the anchor in the store when the cut below rounds up.
    scan(tailStart, Math.min(n, newest + 4096), tailStart + DROP_FRONT_QUANTUM);
    if (anchor < 0 && this.loopSinkMsAvg < 24) {
      // Slower than the search range: look through the rest while the sink has time.
      scan(0, tailStart, 0);
      if (anchor >= 0) tailStart = Math.max(0, anchor - pre - DROP_FRONT_QUANTUM);
    }
    this.loopScanCrossed = anchor >= 0;
    this.loopScanSkip = 0;
    if (anchor < 0 && lock !== null) return 'miss';
    const before = store.length;
    try {
      store.append(tailStart > 0 ? chunk.subarray(tailStart * bps) : chunk);
    } catch (e) {
      if (this.captureOutOfMemory(e)) return 'replaced';
      throw e;
    }
    this.captureBytes += chunk.length;
    const index = anchor < 0 ? -1 : before + anchor - tailStart;
    if (index >= 0) {
      if (lock !== null) {
        // Same lock, same ViewWindow offsets: only T moves, exactly as a roll does.
        this.triggerSampleIndex = index;
        this.placeLockViewport();
        this.triggerViewLost = false;
      } else {
        this.pendingRelockAbs = base + anchor;
      }
      this.lastAnalogCrossingAbs = base + anchor;
    }
    this.analogCrossings.length = 0;
    // Drop the old window, rounding up into the tail so nothing stale stays in front.
    const q = DROP_FRONT_QUANTUM;
    const cut = Math.min(
      Math.ceil(before / q) * q, Math.floor((index >= 0 ? index : store.length) / q) * q);
    if (cut > 0) this.dropLoopFront(store, cut);
    this.droppedTotal += tailStart;
    this.loopGapPending = false;
    this.enforceLoopRetention(store);
    return 'replaced';
  }

  /**
   * Loop retention. With a locked analog trigger the store may carry a bounded excess
   * (the slack) so the front can stay put until a new crossing arrives; each local step
   * moves the window to a real edge's phase, which is what makes a periodic waveform
   * stand still instead of sliding. Without such a lock this is the ordinary drop-to-
   * retention rule.
   */
  private enforceLoopRetention(store: SampleStore): void {
    // A loop software trigger emits its first block *before* the worker posts the
    // 'triggered' message (the sink fills the block first). Dropping to the loop window
    // here would evict the trigger sample, which is why a 1 ms window used to come up
    // free-running even though the matcher had fired. Hold that block (bounded) until
    // the message arrives and the lock is placed.
    const awaitingTrigger = this.running && this.captureIsLoop &&
      this.captureUsesSoftwareTrigger && this.triggerState === 'waiting';
    if (awaitingTrigger || this.triggerViewPending) {
      const bytes = bytesPerSampleForChannels(store.channelCount);
      const pendingLimit = loopPendingLimit(
        this.loopRetentionLen, this.loopTriggerSlackSamples, bytes);
      const drop = loopDropSamples(store.length, pendingLimit);
      if (drop > 0) this.dropLoopFront(store, drop);
      else this.hover = null;
      return;
    }
    // Re-lock on an edge seen while the view was free. The scan happens before the chunk
    // is appended, so wait until the data is actually in the store.
    if (!this.triggerViewLock && !this.triggerViewPending && this.pendingRelockAbs !== null) {
      const rel = this.pendingRelockAbs - this.droppedTotal;
      if (rel >= 0 && rel < store.length) {
        this.lockFromCrossing(rel, this.pendingRelockAbs);
      }
    }
    // One local, phase-aligned step per arrival: choose an edge inside the current
    // window's prefix (bounded by the fresh data) instead of replacing the whole window
    // or jumping to the newest available crossing.
    const lock = this.triggerViewLock;
    if (lock && this.analogScanner) {
      this.rollLoopWindow(store);
      const liveAbs = this.droppedTotal + store.length;
      if (this.triggerViewLock && this.loopScanSkip === 0 && !this.loopScanCrossed &&
          liveAbs - this.lastAnalogCrossingAbs >
            this.loopRetentionLen + this.loopTriggerSlackSamples) {
        // Release only after a scan examined the window and found no edge, and the last
        // edge is more than the slack behind. Distance alone is wrong: an 8 MiB chunk can
        // hold its last edge near its start and still contain dozens of edges, and
        // releasing there re-locked on the next edge at a different sample - the view
        // alternated between live and trigger (NOTES 8.29). A slower-than-window signal
        // is held through the slack, which is memory the store already carries while
        // locked; the sink's hard sample guard still caps an absent signal. While a scan
        // is deferred the window has not been examined, so the release waits for it.
        this.releaseLoopTrigger();
      }
    }
    // While the lock is being placed (the trigger message may still be ahead of the
    // coalesced block carrying T), keep the same slack: a sink block landing before the
    // next draw must not evict the sample the deferred placement is waiting for.
    const limit = loopStoreLimit(
      this.loopRetentionLen,
      (this.triggerViewLock !== null || this.triggerViewPending) && this.analogScanner !== null,
      this.loopTriggerSlackSamples,
    );
    const drop = loopDropSamples(store.length, limit);
    if (drop <= 0) { this.hover = null; return; }
    // The clamp belongs to the analog roll protocol: the roll advances T by dropping
    // exactly up to the new window start. With no scanner there is no roll, and a device
    // match places T at most f*L into the store, so this clamp would reduce every drop
    // to zero and grow the store without bound. Let the excess go; dropLoopFront
    // translates T and releases the view once T is evicted.
    const lockedView = this.analogScanner !== null ? this.triggerViewLock : null;
    let safeDrop = drop;
    if (lockedView && this.triggerSampleIndex !== null) {
      const windowStart = this.triggerSampleIndex - lockedView.fraction * this.loopRetentionLen;
      const beforeWindow = Math.floor(Math.max(0, windowStart) / DROP_FRONT_QUANTUM) *
        DROP_FRONT_QUANTUM;
      safeDrop = Math.min(drop, beforeWindow);
    }
    if (safeDrop <= 0) { this.hover = null; return; }
    this.dropLoopFront(store, safeDrop);
  }

  /**
   * One local roll of the DurationWindow. The budget is a local block (whole periods,
   * at most a quarter of D, at most the fresh data); the chosen edge is the LATEST one
   * in `(T, T + budget]`, searched back from T + budget. The oldest part of the window
   * is dropped and the same number of new samples fills the tail; the rest of the new
   * data waits for the next roll. V's offsets are untouched.
   */
  private rollLoopWindow(store: SampleStore): void {
    const lock = this.triggerViewLock;
    const T = this.triggerSampleIndex;
    if (!lock || T === null) return;
    const D = this.loopRetentionLen;
    const channels = store.channelCount;
    if (!(D > 0) || !isChannelCount(channels)) return;
    const front = this.droppedTotal;
    const live = front + store.length;
    const triggerAbs = front + T;
    const fraction = lock.fraction;
    const fresh = live - (triggerAbs + (1 - fraction) * D);
    if (!(fresh > 0)) return;
    const plan = planLoopSwap({
      samplerate: store.samplerate,
      channels,
      availableSamples: fresh,
      windowSamples: D,
      // A local update should not repaint the whole window.
      maxWindowFraction: 0.25,
      ...(this.loopPeriodSamples >= 1 ? { periodSamples: this.loopPeriodSamples } : {}),
    });
    let budget = plan.blockSamples;
    // If the store carries more waiting new data than the lock's slack, the step must
    // reach further forward: otherwise the backlog could exceed the retention bound and
    // the only way to shrink the store would be to drop past T. The local block remains
    // the normal target; this catch-up grows only when one arrival is larger than slack.
    budget = Math.max(budget, fresh - this.loopTriggerSlackSamples);
    if (!(budget > 0)) return;
    // A long-period signal still deserves one step: let the budget reach the next real
    // edge, never past the fresh data.
    const next = this.analogCrossings.find((c) => c > triggerAbs);
    if (next !== undefined) budget = Math.max(budget, Math.min(fresh, next - triggerAbs));
    budget = Math.min(budget, fresh);
    const step = planLocalTriggerStep({
      triggerAbs,
      frontAbs: front,
      liveAbs: live,
      windowSamples: D,
      fraction,
      blockSamples: Math.min(budget, fresh),
      crossings: this.analogCrossings,
      viewOffsetStart: this.triggerViewOffsetStart,
      viewOffsetEnd: this.triggerViewOffsetEnd,
    });
    if (!step) return;
    // Keep the old T alive across the drop; the final T is assigned from the step.
    this.triggerSampleIndex = step.anchorAbs - front;
    if (step.drop > 0) this.dropLoopFront(store, step.drop);
    this.triggerSampleIndex = step.triggerSample;
    this.stack.restoreViewport(step.viewStart, step.viewEnd);
    while (this.analogCrossings.length > 0 && this.analogCrossings[0]! <= step.anchorAbs) {
      this.analogCrossings.shift();
    }
    this.loopLastAnchorStep = step.step;
    this.loopSwapCursorAbs = step.anchorAbs;
    this.triggerViewPending = false;
    this.triggerViewLost = false;
    this.dirty = true;
  }

  /** Translate the store and every store-relative cursor by `drop`. */
  private dropLoopFront(store: SampleStore, drop: number): void {
    if (drop <= 0) return;
    store.dropFront(drop);
    this.droppedTotal += drop;
    // Bus builders need no reset: their frontier is absolute (BusBuilder skips ahead past
    // the drop), and analogFrame's cache key carries store.droppedSamples, so a stale
    // frame can never alias a new generation at the same length.
    const lock = this.triggerViewLock;
    const hadTrigger = this.triggerSampleIndex !== null;
    if (hadTrigger) {
      // T is a sample cursor in the DurationWindow. It translates with the front drop;
      // the ViewWindow (stored as offsets from T) rides along, so the trigger phase and
      // the user's window keep their pixels.
      const next = this.triggerSampleIndex! - drop;
      this.triggerSampleIndex = next >= 0 && next < store.length ? next : null;
    }
    if (this.triggerSampleIndex === null) {
      // The trigger message can precede the coalesced block that carries T (see
      // applyTriggerViewAnchor). If that block is then evicted before the deferred lock
      // is placed, the view never locked at all: report it rather than clearing the
      // pending flag silently. A lock that already existed takes the release path below.
      if (hadTrigger && this.triggerViewPending && this.triggerViewLock === null) {
        if (!this.triggerViewLost) {
          this.triggerViewLost = true;
          // The data path does not redraw the panel; publish the state change now
          // without a full rebuild (the cursor branch below may do one anyway).
          if (this.capturePageShown()) {
            this.capturePanel.updateTriggerStatus(this.triggerStatusView());
          }
        }
      }
      this.triggerViewPending = false;
      if (hadTrigger) this.pendingRelockAbs = null;
    }
    while (this.analogCrossings.length > 0 && this.analogCrossings[0]! < this.droppedTotal) {
      this.analogCrossings.shift();
    }
    if (lock && hadTrigger) {
      // The ViewWindow's absolute samples do not change when the front drops: shifting
      // by the same amount keeps T's pixel and the user's window exactly where they were.
      const view = this.stack.view;
      this.stack.restoreViewport(view.start - drop, view.end - drop);
      if (this.triggerSampleIndex === null) {
        // T left the retained data: there is no edge left to anchor to.
        this.triggerViewLock = null;
        this.pendingRelockAbs = null;
        if (this.session?.policy.kind === 'triggerLocked') {
          this.session = { ...this.session, policy: { kind: 'follow' } };
        }
        if (resumeTriggerFollow(lock.resumeFollow, this.running)) this.setFollow(true);
        // The one-shot digital lock is now spent; refresh the released status and the
        // notes without waiting for an unrelated full render.
        if (this.capturePageShown()) {
          this.capturePanel.updateTriggerStatus(this.triggerStatusView());
        }
      }
    }
    let shifted = false;
    for (const cursor of this.cursors) {
      const sample = cursor.marker.sample;
      if (sample === null || cursor.marker.isDragging) continue;
      cursor.marker.setSample(sample - drop >= 0 ? sample - drop : null, store.length);
      if (cursor.marker.sample !== sample) shifted = true;
    }
    const beforeDrop = this.cursors.length;
    this.cursors = this.cursors.filter((cursor) => cursor.marker.sample !== null);
    if (this.cursors.length !== beforeDrop) {
      if (this.activeCursorId !== null && this.cursorById(this.activeCursorId) === null) {
        const last = this.cursors[this.cursors.length - 1];
        this.activeCursorId = last === undefined ? null : last.id;
      }
      this.renumberCursors();
      this.distanceRows = pruneDistancePairs(
        this.distanceRows, new Set(this.cursors.map((cursor) => cursor.id)),
      );
      this.edgeRows = pruneEdgeCursors(
        this.edgeRows, new Set(this.cursors.map((cursor) => cursor.id)),
      );
      this.renderPanels();
    } else if (shifted && this.measurePageShown()) {
      this.capturePanel.updateCursors(this.cursorRows());
      this.capturePanel.updateCursorDistances(this.cursorDistanceRows());
      this.capturePanel.updateCursorEdges(this.cursorEdgeRows());
    }
    this.hover = null;
  }

  /**
   * Remember one scanned crossing for the display anchor. The scanner already spaces
   * reports by the loop window's 1/64 (a real crossing each), so sixty-four entries cover
   * one window and a periodic signal's phase is unaffected by which one is chosen.
   */
  private recordAnalogCrossing(abs: number): void {
    // Adjacent reported crossings are separated by the scan's minimum gap, which is a
    // whole number of signal periods (a subset of the real crossings). Their median is
    // therefore a phase-aligned block size, not necessarily the signal period itself.
    const last = this.analogCrossings[this.analogCrossings.length - 1];
    if (last !== undefined && abs > last) {
      // Keep the window chronological; the median uses a reused scratch array so the
      // ingest path does not allocate per crossing.
      this.loopPeriodEstimates.push(abs - last);
      if (this.loopPeriodEstimates.length > 8) this.loopPeriodEstimates.shift();
      this.loopPeriodSamples = medianOfRecent(
        this.loopPeriodEstimates, this.loopPeriodScratch);
    }
    this.analogCrossings.push(abs);
    if (this.analogCrossings.length > 128) this.analogCrossings.shift();
    this.lastAnalogCrossingAbs = abs;
    // The current data still produces edges. If the view was released (no edge for a
    // whole window, or a configuration change that stopped triggering), a later edge
    // re-locks automatically; the lock is a data/configuration state, not a user action.
    // A disabled trigger is the exception: it must never re-lock on a stale condition.
    const phase: TriggerReconcilePhase = triggerReconcilePhase(this.triggerState);
    if (mayReanchor({
      running: this.running,
      stopping: this.stopping,
      loop: this.captureIsLoop,
      captureArmed: this.captureUsesSoftwareTrigger,
      phase,
      mask: this.settings.triggerEnableMask,
      locked: this.triggerViewLock !== null,
      pending: this.triggerViewPending,
    })) {
      this.pendingRelockAbs = abs;
    }
  }

  private async stopCapture(reason: CaptureStopReason = 'manual'): Promise<void> {
    this.stopQuickScroll();
    if (!this.running && !this.stopping && this.repeatTimer.pending) {
      this.repeatTimer.cancel();
      // A miss leaves the previous wave held while the retry timer runs; stopping here
      // must adopt it just like stopping a running wave, or the plot would keep showing
      // a wave that the capture no longer represents (and Save would refuse it).
      this.settleAndLabelHeldWave();
      this.session = null;
      this.repeatWaveHolding = false;
      this.repeatMissed = false;
      this.clearRepeatLayers();
      this.setFollow(false);
      this.relayout();
      this.renderPanels();
      return;
    }
    if (!this.running || this.stopping) return;
    // A Repeat session's interval waves stop and restart internally; the visible session
    // stays "Capturing" with the Stop button. Only a user/manual stop changes the panel.
    const quietRepeatWave = this.repeatSession && this.settings.mode === 'repeat' &&
      reason === 'completed';
    if (reason === 'manual') {
      this.repeatTimer.cancel();
      this.session = null;
      this.repeatWaveHolding = false;
      this.repeatMissed = false;
      this.settleHeldRepeatWave();
      this.clearRepeatLayers();
      this.triggerSyncDeferred = false;
      this.triggerAutoDisarmed = false;
      this.setFollow(false);
    }
    this.running = false;
    this.stopping = true;
    this.renderInteractionBar();
    if (!quietRepeatWave) this.renderPanels();
    const pending = this.teardownDevice(this.device);
    this.stopPending = pending;
    try {
      await pending;
    } finally {
      this.stopping = false;
      this.stopPending = null;
    }
    this.finishCapture(reason);
  }

  private async teardownDevice(device: Device | null): Promise<void> {
    this.stopQuickScroll();
    const source = this.captureSource;
    this.captureSource = null;
    try {
      if (source !== null) await source.stop();
      else await device?.stop();
    } catch (e) {
      if (stopFailureIsSilent(e)) {
        console.warn('[ui] the capture stop closed the transport; reconnecting:', e);
      } else {
        this.fail('error.stopCapture', e);
      }
      if (this.device === device) {
        this.lostSerial = device?.serial ?? '';
        this.awaitingReconnect = true;
        this.discardDevice();
        void this.recoverDevice();
      }
    }
  }

  private finishCapture(reason: CaptureStopReason = 'manual'): void {
    this.settleHeldCaptureStart();
    // No more data will be scanned; the locked frame itself stays on screen.
    this.analogScanner = null;
    this.analogCrossings = [];
    this.lastAnalogCrossingAbs = Number.NEGATIVE_INFINITY;
    this.pendingRelockAbs = null;
    this.loopTriggerSlackSamples = 0;
    this.triggerRetuneRejected = false;
    this.triggerAutoDisarmed = false;
    // A pending width/board change becomes effective now: drop out-of-width buses and
    // their trigger settings, and clamp the capture settings to the new width.
    this.busViews = this.busViews.filter(
      (bus) => !busOutOfWidth(bus.spec, this.displayChannelCount()));
    this.settings = this.clampSettings({ ...this.settings });
    const stickyWave = this.repeatSession && this.settings.mode === 'repeat' &&
      reason === 'completed' && this.device !== null;
    // Direct end paths (transport loss) do not pass through stopCapture; settle the held
    // previous wave before the labels and capture store are read.
    if (!stickyWave) this.settleHeldRepeatWave();
    if (!stickyWave) this.persistWorkspace();
    const captured = this.captureStore;
    const sr = captured.samplerate;
    // A Single that completed while following shows the whole capture (see the rule).
    const fitsCapture = this.session !== null && !this.captureIsLoop && !this.repeatSession &&
      sweepEndFitsCapture(this.session, reason, this.viewIntent || !this.stack.followLatest);
    this.captureLabel = finishedCaptureLabel(this.triggerState, captured.length, sr);
    if (this.repeatSession && reason === 'completed' &&
        this.settings.mode === 'repeat' && this.device !== null) {
      this.repeatTimer.schedule(this.settings.repeatIntervalSeconds, () => { void this.startCapture('repeat'); });
    }
    if (stickyWave) {
      // The session stays in its Capturing state; only the waveform data changes.
      if (captured.length > 0 && this.triggerState !== 'not-found') {
        // This wave becomes the old layer for the next one. Displaying it alone is right
        // now: the view policy was resolved against this wave's retained range, so no
        // surviving Fixed viewport needs the previous layer.
        if (this.repeatShowingFront && this.repeatFront &&
            this.cursors.some((cursor) =>
              cursor.marker.sample !== null && !cursor.marker.isDragging)) {
          // A wave can complete before the next draw released the held front; remap the
          // cursors into this wave's coordinates as the hand-over would have.
          this.pendingCursorDelta = (this.triggerSampleIndex ?? 0) - this.repeatFront.origin;
        }
        this.repeatFront = {
          store: captured,
          origin: this.triggerSampleIndex ?? 0,
          hasTrigger: this.triggerSampleIndex !== null,
          forced: this.triggerState === 'forced',
        };
        this.repeatComposite = null;
        this.repeatShowingFront = false;
        this.repeatHeldTrigger = null;
        this.setDisplayStore(captured);
        this.applyPendingCursorDelta();
        // The composite can be longer than this wave (a shorter budget was selected
        // while it ran), so old-layer-only positions must not survive the swap.
        this.settleCursorsForStore(captured.length);
      }
      // A missed trigger keeps the previous wave (and its T) on screen; the panel
      // reports the miss and the next Interval retries.
      this.repeatWaveHolding = false;
      this.dirty = true;
      if (this.capturePageShown()) {
        // The wave stopped naturally; the text-only state note must not keep saying it
        // is still recording while the Interval runs.
        this.capturePanel.updateTriggerStatus(this.triggerStatusView());
      }
    } else {
      this.session = null;
      this.repeatWaveHolding = false;
      this.repeatMissed = false;
      this.clearRepeatLayers();
      if (fitsCapture) {
        this.setFollow(false);
        this.stack.zoomToFit();
      }
      this.relayout();
      this.renderPanels();
      this.dirty = true;
      // After the capture stopped, never during ingest. Repeat waves between intervals are
      // not decoded (the next wave would cancel it); the session's last wave is.
      this.scheduleAutoDecode();
    }
    this.syncUnloadGuard();
    this.recordMeasurementWave(reason);
    this.submitPersistenceWave(reason);
    // The ended capture no longer pins the ADC clock: a width or analog edit made while
    // it ran may have turned the requirement off, and an idle board must not radiate.
    void this.syncAdcClock();
    const waiters = this.captureWaiters;
    this.captureWaiters = [];
    for (const w of waiters) w();
  }

  // ------------------------------------------------------------------ analyzers

  private discardDecodeState(): void {
    this.abort?.abort();
    this.abort = null;
    this.decodeBusy = false;
  }

  private async attachAnalyzer(
    decoderId: string, channels: Record<number, number>, options: Record<string, string | number>,
    name: string,
  ): Promise<void> {
    await hydrateDecoders();
    const info = getDecoder(decoderId);
    const laneChannel = analyzerLaneChannel(channels);
    const ordinal = nextAnalyzerOrdinal(this.analyzers, decoderId);
    const a: AnalyzerState = {
      id: `${decoderId}-${this.nextAnalyzer++}`,
      decoderId,
      label: analyzerLabelFrom(name, info.name, ordinal),
      ordinal,
      color: analyzerColor(this.analyzers.length),
      channels,
      options,
      laneChannel,
      result: null,
      index: null,
      status: 'idle',
      note: { kind: 'pending' },
    };
    this.analyzers.push(a);
    this.persistWorkspace();
    this.renderPanels();
    await this.runDecode(a.id);
  }

  /**
   * Re-decode every attached analyzer against the current capture, one after another,
   * on a later macrotask so the capture-stop / file-load frame paints first. The pass
   * stops as soon as a new capture or file replaces the store (`autoDecodeGen`), or a
   * capture starts. Decoding itself runs in the decode worker; only the edge extraction
   * of each runDecode is on this thread, and it runs after acquisition ended.
   */
  private scheduleAutoDecode(): void {
    if (!this.autoDecode || this.analyzers.length === 0) return;
    const gen = this.autoDecodeGen;
    const store = this.captureStore;
    setTimeout(() => {
      void (async () => {
        for (const a of [...this.analyzers]) {
          if (gen !== this.autoDecodeGen || this.captureStore !== store || store.length === 0 ||
              this.running || this.stopping || !this.analyzers.includes(a)) return;
          if (a.result || a.status === 'decoding') continue;
          await this.runDecode(a.id);
        }
      })();
    }, 0);
  }

  /** Apply an edited mapping and options; the old result is dropped and re-decoded. */
  private async updateAnalyzer(
    id: string, channels: Record<number, number>, options: Record<string, string | number>,
  ): Promise<void> {
    const a = this.analyzers.find((x) => x.id === id);
    if (!a) return;
    if (a.status === 'decoding') this.abort?.abort();
    a.channels = channels;
    a.options = options;
    a.laneChannel = analyzerLaneChannel(channels);
    a.result = null;
    a.index = null;
    a.status = 'idle';
    a.note = { kind: 'pending' };
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
    if (this.captureStore.length > 0) await this.runDecode(a.id);
  }

  /** Bring an annotation into view (results list selection), keeping the zoom when it fits. */
  private panToAnnotation(id: string, ann: number): void {
    const a = this.analyzers.find((x) => x.id === id);
    if (!a?.result || ann < 0 || ann >= a.result.annotations.count) return;
    const s = a.result.annotations.start[ann]!;
    const e = Math.max(a.result.annotations.end[ann]!, s + 1);
    const view = this.stack.view;
    const width = view.end - view.start;
    if (e - s <= width * 0.8) {
      const mid = (s + e) / 2;
      this.stack.setViewport(mid - width / 2, mid + width / 2);
    } else {
      const pad = (e - s) * 0.25;
      this.stack.setViewport(s - pad, e + pad);
    }
    this.noteExplicitViewport();
    this.dirty = true;
  }

  private removeAnalyzer(id: string): void {
    this.analyzers = this.analyzers.filter((a) => a.id !== id);
    if (this.selectedAnalyzer === id) this.selectedAnalyzer = null;
    this.persistWorkspace();
    this.relayout();
    this.renderPanels();
  }

  private async runDecode(id: string): Promise<void> {
    const a = this.analyzers.find((x) => x.id === id);
    if (!a) return;
    const store = this.captureStore as CountingStore;
    const controller = new AbortController();
    const stale = (): boolean => this.captureStore !== store || !this.analyzers.includes(a);
    try {
      this.statusError = null;
      this.renderErrorBanner();
      const { used, outside } = mappedCaptureChannels(a.channels, store.channelCount);
      if (outside !== null) {
        throw new DiagnosticError('decode.channelOutOfRange', {
          channel: outside, channels: store.channelCount,
        });
      }
      if (store.length === 0) throw new DiagnosticError('decode.noCapture');
      // A loop capture decodes as a snapshot: the edge extraction below is one
      // synchronous pass on this thread, so no append or drop can interleave, and
      // the result is labelled as not tracking the still-running capture. The flag is
      // read here, not when the note is built: a decode that starts against a running
      // window and finishes after the user stops is still a snapshot of an older window
      // (`running`/`stopping` are both false by then, and the window slid meanwhile).
      const snapshotDecode = this.captureIsLoop && (this.running || this.stopping);
      // [src/decode/limits.ts] annotation spans are Int32Array, so 2^31-1 is a hard
      // ceiling - 10.7 s at 200 MSa/s, which this bench can actually reach.
      if (store.length > MAX_SAMPLE) {
        throw new DiagnosticError(
          this.captureIsLoop ? 'decode.tooLongLoop' : 'decode.tooLong',
          {
            samples: formatCount(store.length),
            max: formatCount(MAX_SAMPLE),
            window: formatDuration(MAX_SAMPLE / 200e6),
          });
      }
      let edgeTotal = 0;
      for (const c of used) {
        edgeTotal += store.edgeCount
          ? store.edgeCount(c, 0, store.length)
          : store.edges(c, 0, store.length).length;
      }
      // [src/decode/limits.ts] past ~80 M edges Pyodide corrupts rather than failing, so
      // the budget stops at 48 M where refusing is still possible.
      if (edgeTotal > EDGE_BUDGET) {
        throw new DiagnosticError(
          this.captureIsLoop ? 'decode.edgeBudgetLoop' : 'decode.edgeBudget',
          { edges: formatCount(edgeTotal), budget: formatCount(EDGE_BUDGET) });
      }

      a.status = 'decoding';
      a.note = { kind: 'edges', count: edgeTotal };
      this.decodeBusy = true;
      this.abort = controller;
      this.renderPanels();

      // [src/decode] only channels the stack maps are read; supplying real edge lists for
      // the rest was 34% of wall time on a 16-channel 2 M-edge capture.
      const empty: ChannelEdges = { edges: new Int32Array(0), initial: 0 };
      const chans: ChannelEdges[] = Array.from({ length: store.channelCount }, () => empty);
      for (const c of used) {
        chans[c] = { edges: store.edges(c, 0, store.length), initial: levelAt(store, c, 0) };
      }
      const req: DecodeRequest = {
        samplerate: store.samplerate,
        length: store.length,
        channels: chans,
        stack: [{ id: a.decoderId, instanceId: a.id, channels: a.channels, options: a.options }],
      };
      const t0 = performance.now();
      const result: DecodeResult = await this.decodeClient.decode(
        req, { timeoutMs: 120_000, signal: controller.signal });
      if (stale()) return;
      a.result = result;
      a.index = new AnnotationIndex(result);
      a.status = 'done';
      a.note = {
        kind: 'stats',
        anns: result.annotations.count,
        decodeMs: result.decodeMs,
        wallMs: performance.now() - t0,
        ...(snapshotDecode ? { snapshot: true as const } : {}),
        // The decoder's own first error is diagnostic payload: appended raw.
        ...(result.errors.length ? { firstError: result.errors[0]! } : {}),
      };
    } catch (e) {
      if (stale()) return;
      a.status = 'error';
      const diag = diagnosticOf(e);
      a.note = e instanceof DecodeTimeoutError ? { kind: 'timeout' as const }
        : e instanceof DecodeCancelledError ? { kind: 'cancelled' as const }
          : {
            kind: 'error' as const,
            detail: diag?.payload ?? (e instanceof Error ? e.message : String(e)),
            ...(diag ? { diag } : {}),
          };
      this.fail('error.decode', e, { id: a.decoderId });
    } finally {
      if (this.abort === controller) {
        this.decodeBusy = false;
        this.abort = null;
      }
      this.relayout();
      this.renderPanels();
      this.dirty = true;
    }
  }

  // ------------------------------------------------------------------ assistant

  /** Enable exactly `list`, ignoring channels the device lacks. */
  private setEnabledChannels(list: number[]): void {
    const want = new Set(list.filter((i) => i >= 0 && i < this.renderChannelCount()));
    if (want.size === 0) return;   // never zero rows
    const locked = lockedChannelBanks(this.busViews, this.renderChannelCount());
    for (const c of this.channels) {
      if (c.index >= this.renderChannelCount()) continue;
      c.enabled = want.has(c.index) || locked.has(channelBankStart(c.index));
    }
    this.afterChannelChange();
  }

  /**
   * The app as the assistant sees it (src/assistant/tools.ts). Every method routes through
   * the path a button or `debug` already uses, so a tool cannot reach a state the UI
   * could not.
   */
  private assistantHost(): AssistantHost {
    return {
      snapshot: () => ({
        connected: this.device !== null,
        device: this.device?.name ?? null,
        running: this.running,
        stopping: this.stopping,
        repeatPending: this.repeatTimer.pending,
        error: this.statusError ? formatStatusError(this.statusError) : '',
        label: formatCaptureLabel(this.captureLabel),
        samples: this.running && this.captureIsLoop
          ? this.captureStore.length + this.droppedTotal : this.captureStore.length,
        dropped: this.droppedTotal,
        samplerate: this.captureStore.samplerate,
        channelCount: this.captureStore.channelCount,
        triggerState: this.triggerState,
        triggerSampleIndex: this.triggerSampleIndex,
        settings: this.settings,
        rateCeilings: this.rateCeilings,
        widthTiers: this.widthTiers(),
        enabledChannels: this.enabledChannels().map((c) => c.index),
        channelNames: this.channels.map((c) => c.name),
        view: { start: this.stack.view.start, end: this.stack.view.end },
        decoderReady: this.decodeWarm,
      }),
      store: () => this.captureStore,
      analyzers: () => this.analyzers.map((a) => ({
        decoderId: a.decoderId,
        channels: a.channels,
        options: a.options,
        status: a.status,
        note: formatAnalyzerNote(a.note),
        result: a.result,
      })),
      setChannelWidth: (channels) => this.setChannelWidth(channels),
      applySettings: (patch, enabled) => {
        if (enabled) this.setEnabledChannels(enabled);
        this.debug.setSettings(patch);
      },
      startAndWait: async (timeoutMs, signal): Promise<CaptureOutcome> => {
        const finished = new Promise<void>((r) => this.captureWaiters.push(r));
        await this.startCapture();
        if (!this.running) {
          this.captureWaiters = [];
          return 'not-started';
        }
        const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
        let timer = 0;
        const outcome = await Promise.race([
          finished.then(() => 'finished' as const),
          new Promise<'timeout'>((r) => { timer = window.setTimeout(() => r('timeout'), limit); }),
          new Promise<'timeout'>((r) => signal?.addEventListener('abort', () => r('timeout'), { once: true })),
        ]);
        window.clearTimeout(timer);
        return outcome;
      },
      stop: () => { this.cancelPendingTriggerRestart(); return this.stopCapture(); },
      attach: (id, channels, options) => this.attachAnalyzer(id, channels, options, ''),
      removeAnalyzer: (index) => {
        const a = this.analyzers[index];
        if (!a) return false;
        this.removeAnalyzer(a.id);
        return true;
      },
      setViewportSeconds: (a, b) => this.debug.setViewportSeconds(a, b),
      zoomToAnnotation: (analyzer, n) => this.debug.zoomToAnnotation(analyzer, n),
      levelAt: (channel, sample) => levelAt(this.captureStore, channel, sample),
      // The same paths the bus panel uses.
      buses: () => this.busViews.map((b) => ({ config: b, built: b.builder?.done ?? false })),
      addBus: (cfg) => {
        if (this.addBus(cfg) === null) throw new DiagnosticError('ui.captureLocked');
      },
      updateBus: (index, cfg) => {
        const b = this.busViews[index];
        if (b && !this.updateBus(b.id, cfg)) throw new DiagnosticError('ui.captureLocked');
      },
      removeBus: (index) => {
        const b = this.busViews[index];
        if (b && !this.removeBus(b.id)) throw new DiagnosticError('ui.captureLocked');
      },
    };
  }

  /**
   * The agent-facing host with the connection session in front. Read/view calls pass
   * through; capture/decoder actions wait for the panel in `ask` mode; settings and bus
   * edits are synchronous, so they run and are logged (read-only still refuses them).
   * The session is a UX rail, not a security boundary: a CDP client can already run JS.
   */
  private gatedAgentHost(): AssistantHost {
    const host = this.assistantHost();
    agentSession.touch();
    const sync = <T>(tool: string, run: () => T): T => agentSession.guardSync(tool, run);
    const act = <T>(tool: string, summary: string, run: () => Promise<T>): Promise<T> =>
      agentSession.guardAsync(tool, summary, run);
    return {
      ...host,
      setChannelWidth: (channels) => sync('setChannelWidth', () => host.setChannelWidth(channels)),
      applySettings: (patch, enabled) => sync('applySettings', () => host.applySettings(patch, enabled)),
      startAndWait: (timeoutMs, signal) =>
        act('startAndWait', t('agent.actionStart'), () => host.startAndWait(timeoutMs, signal)),
      stop: () => act('stop', t('agent.actionStop'), () => host.stop()),
      attach: (id, channels, options) =>
        act('attach', `${t('agent.actionAttach')} (${id})`, () => host.attach(id, channels, options)),
      removeAnalyzer: (index) => sync('removeAnalyzer', () => host.removeAnalyzer(index)),
      addBus: (cfg) => sync('addBus', () => host.addBus(cfg)),
      updateBus: (index, cfg) => sync('updateBus', () => host.updateBus(index, cfg)),
      removeBus: (index) => sync('removeBus', () => host.removeBus(index)),
    };
  }

  // ------------------------------------------------------------------ test surface

  /**
   * What `src/ui/tools/run-ui.mjs` drives. It exists so the evidence in NOTES.md is
   * produced by a re-runnable script rather than by a screenshot somebody took once, and
   * so that script does not have to reach into private fields.
   *
   * Every method here is one a button also calls, so driving it exercises the shipping
   * path rather than a parallel one built for the test.
   */
  readonly debug = {
    /**
     * The tool-facing view of the app (src/assistant/tools.ts), for an AI agent driving
     * the page over CDP. There is no chat column; this accessor is the replacement.
     * Actions pass through the Agent connection session and its approval mode.
     */
    agentHost: () => this.gatedAgentHost(),
    /** The external agent introduces itself; the toolbar Agent dropdown shows it. */
    agentHello: (name: string) => agentSession.hello(name),
    /** Keep-alive; the Agent dropdown marks a session stale after 20 s without one. */
    agentPing: () => agentSession.ping(),
    connect: () => this.connect(),
    setLocale: (l: Locale) => setLocale(l),
    getLocale: () => getLocale(),
    setTheme: (id: ThemeId) => setMode(id === 'default' ? 'dark' : id),
    getTheme: () => getTheme(),
    getMode: () => getMode(),
    start: () => this.startCapture(),
    stop: () => { this.cancelPendingTriggerRestart(); return this.stopCapture(); },
    attach: (id: string, ch: Record<number, number>, opts: Record<string, string | number> = {}) =>
      this.attachAnalyzer(id, ch, opts, ''),
    setSettings: (s: Partial<CaptureSettings>) => {
      this.applySettings({ ...this.settings, ...s });
    },
    /** R32_ADC_TEMP, live (202610300413+). */
    readTemperature: () => this.readTemperature(),
    /** Pulse R32_DBG_CTRL[1] (DDR3 recalibration); works during a capture. */
    recalibrateDdr: () => this.recalibrateDdr(),
    frameStats: (): FrameStatsSnapshot => this.frameStats(),
    resetFrameStats: (): void => this.resetFrameStats(),
    /** Add a parallel-bus view; missing fields take the panel's defaults. */
    addBus: (cfg: Partial<BusViewConfig> & { spec: BusViewConfig['spec'] }) =>
      this.addBus({ ...defaultBusConfig(this.displayChannelCount(), this.settings.testMode), ...cfg }),
    removeBus: (id: string) => this.removeBus(id),
    setAnalogLayout: (layout: AnalogLayout) => this.setAnalogLayout(layout),
    setAnalogNoiseFilter: (enabled: boolean) => this.setAnalogNoiseFilter(enabled),
    getAnalogNoiseFilter: () => this.analogNoiseFilter,
    focusAnalog: (busId: string) => this.setAnalogFocus(busId),
    buses: () => this.busViews.map((b) => ({
      id: b.id, name: b.name, color: b.color, summary: busSummary(b.spec), hideSources: b.hideSources,
      built: b.builder?.done ?? false, progress: b.builder?.progress ?? 0,
    })),
    references: () => this.referenceEntries.map((entry) => ({
      id: entry.trace.id,
      busId: entry.trace.busId,
      group: entry.trace.group,
      label: entry.trace.label,
      start: entry.trace.start,
      samples: entry.trace.codes.length,
      originSample: entry.trace.originSample,
      samplePeriod: entry.trace.samplePeriod,
      available: entry.available,
      hidden: this.referenceHiddenIds().has(entry.trace.id),
      signature: this.referenceSig,
    })),
    saveReference: (busId: string) => {
      const bus = this.busViews.find((candidate) => candidate.id === busId);
      if (bus) this.saveReference(bus);
    },
    removeReference: (id: number) => this.removeReference(id),
    persistence: () => ({
      frames: this.persistenceFrames,
      effective: this.effectivePersistenceFrames(),
      loop: this.persistenceLoop(),
      clear: this.persistenceClearReason,
      lastWaveKey: this.persistenceLastWaveKey,
      pendingWaveKey: this.persistencePendingKey,
      signature: this.persistenceSignatureValue(),
      surfaces: this.persistenceTrail.views(),
    }),
    setPersistence: (raw: unknown) => this.setPersistence(raw),
    clearPersistence: () => this.clearPersistence('clear'),
    setViewMode: (mode: AnalysisViewMode): void => this.setViewMode(mode),
    setXySource: (axis: XyAxis, start: number | null) => this.setXySource(axis, start),
    setXyFit: (fit: boolean) => this.setXyFit(fit),
    xy: () => {
      const view = this.xySectionView();
      const analysis = view.analysis;
      return {
        mode: view.mode,
        sourceX: view.sourceX,
        sourceY: view.sourceY,
        fit: view.fit,
        status: analysis?.status ?? 'idle',
        requested: analysis?.requestedSamples ?? 0,
        analyzed: analysis?.analyzedSamples ?? 0,
        truncated: analysis?.truncated ?? false,
        plotted: analysis?.summary?.plotted ?? 0,
        paired: analysis?.summary?.paired ?? 0,
        gapExcluded: analysis?.summary?.gapExcluded ?? 0,
        stride: analysis?.summary?.stride ?? 1,
        clipped: analysis?.clipped ?? false,
        windowStart: analysis?.windowStart ?? 0,
        windowEnd: analysis?.windowEnd ?? 0,
        rangeX: analysis?.summary?.rangeX ?? null,
        rangeY: analysis?.summary?.rangeY ?? null,
        summary: xySummaryLines(view),
      };
    },
    fft: () => {
      const view = this.fftSectionView();
      const analysis = view.analysis;
      const spectrum = analysis?.spectrum ?? null;
      return {
        mode: view.mode,
        source: view.source,
        window: view.window,
        status: analysis?.status ?? 'idle',
        minHz: analysis?.minHz ?? null,
        maxHz: analysis?.maxHz ?? null,
        n: spectrum?.n ?? 0,
        binHz: spectrum?.binHz ?? 0,
        enbwBins: spectrum?.enbwBins ?? 0,
        rbwHz: spectrum?.rbwHz ?? 0,
        nyquistHz: spectrum?.nyquistHz ?? 0,
        analyzed: analysis?.analyzedSamples ?? 0,
        requested: analysis?.requestedSamples ?? 0,
        truncated: analysis?.truncated ?? false,
        clipped: analysis?.clipped ?? false,
        gapAt: analysis?.gapAt ?? null,
        dcDbfs: spectrum?.dcDbfs ?? null,
        quantizationFloorDbfs: spectrum?.quantizationFloorDbfs ?? null,
        peak: spectrum?.peak ?? null,
        summary: fftSummaryLines(view),
      };
    },
    setPanel: (p: 'device' | 'analyzers' | null) => {
      this.selectPanel(p);
    },
    setViewportSeconds: (a: number, b: number) => {
      const sr = this.store.samplerate;
      this.stack.setViewport(a * sr, b * sr);
      this.noteExplicitViewport();
      this.dirty = true;
    },
    zoomToCursors: (pair?: readonly [number, number]) => this.zoomToCursorInterval(pair),
    setMarker: (sample: number | null) => {
      this.releaseMarkerPointer();
      this.clearCursors();
      if (sample === null) this.renderPanels();
      else this.addCursor(sample);
      this.dirty = true;
    },
    marker: () => {
      const cursor = this.activeCursor();
      return {
        id: cursor?.id ?? null,
        label: cursor?.marker.label ?? null,
        color: cursor?.marker.color ?? null,
        sample: cursor?.marker.sample ?? null,
        dragging: cursor?.marker.isDragging ?? false,
        started: cursor?.marker.started ?? false,
        pointerId: cursor?.marker.pointerId ?? null,
        channel: cursor?.marker.channel ?? null,
        cursor: this.markerCursor,
      };
    },
    cursors: () => this.cursors.map((cursor) => ({
      id: cursor.id,
      label: cursor.marker.label,
      color: cursor.marker.color,
      sample: cursor.marker.sample,
      active: cursor.id === this.activeCursorId,
    })),
    addCursor: (sample: number) => this.addCursor(sample),
    removeCursor: (id: number) => this.removeCursor(id),
    cursorChips: (): Array<PlacedCursorChip & { width: number }> => this.measuredAxisChips(),
    edges: (channel: number, lo: number, hi: number) => {
      const store = this.store;
      if (!Number.isInteger(channel) || channel < 0 || channel >= store.channelCount) return [];
      if (!Number.isInteger(lo) || !Number.isInteger(hi)) return [];
      const start = Math.max(0, lo);
      const end = Math.min(store.length, hi);
      if (start >= end) return [];
      return Array.from(store.edges(channel, start, end));
    },
    hoverAt: (cssX: number, cssY: number) => this.updateHover(cssX, cssY),
    measurement: () => this.measurementView(),
    setMeasurement: (patch: {
      range?: MeasurementRange;
      filter?: number | null;
      add?: readonly { start: number; parameter: MeasurementParameter }[];
      remove?: readonly number[];
    }) => this.setMeasurement(patch),
    resetMeasurement: () => this.resetMeasurement(),
    toggleChannel: (i: number, on: boolean) => this.setChannelEnabled(i, on),
    rename: (i: number, name: string) => {
      const current = this.channels[i];
      if (current) {
        this.configureChannel(i, {
          name, mode: this.settings.triggerModes[i] ?? DEFAULT_TRIGGER_MODE,
          color: current.color,
        });
      }
    },
    setTriggerMode: (channel: number, mode: TriggerMode) => {
      const current = this.channels[channel];
      if (current) {
        this.configureChannel(channel, { name: current.name, mode, color: current.color });
      }
    },
    reorder: (from: number, to: number) => this.reorder(from, to),
    /**
     * Save this capture as `.lwcap` and load it straight back, comparing every channel's
     * edge list. The format stores transitions rather than samples, so a round trip is
     * the only thing that proves the replay reconstructs the stream - a file that writes
     * and reads consistently but reconstructs wrongly would otherwise look fine.
     */
    roundTripLwcap: async () => {
      const store = this.captureStore;
      const before = { n: store.channelCount, sr: store.samplerate, len: store.length };
      const blob = saveLwcap(store, this.channels.map((c) => c.name));
      const back = loadLwcap(await blob.arrayBuffer(), 'round-trip');
      const problems: string[] = [];
      if (back.store.channelCount !== before.n) problems.push('channelCount');
      if (back.store.samplerate !== before.sr) problems.push('samplerate');
      if (back.store.length !== before.len) problems.push(`length ${back.store.length} != ${before.len}`);
      let edges = 0;
      for (let c = 0; c < before.n && problems.length === 0; c++) {
        const a = store.edges(c, 0, before.len);
        const b = back.store.edges(c, 0, before.len);
        edges += a.length;
        if (a.length !== b.length) { problems.push(`ch${c} edge count ${a.length} != ${b.length}`); break; }
        for (let i = 0; i < a.length; i++) {
          if (a[i] !== b[i]) { problems.push(`ch${c} edge ${i}: ${a[i]} != ${b[i]}`); break; }
        }
      }
      return { bytes: blob.size, edges, ok: problems.length === 0, problems };
    },
    /** Centre the view on the nth annotation of an analyzer, with `pad` spans either side.
     *  Used by the screenshot driver so a shot lands on real traffic instead of on luck. */
    zoomToAnnotation: (analyzerIndex: number, n: number, pad = 3) => {
      // -1 means "the last analyzer that actually has a result", which is what a driver
      // wants after a new capture cleared the earlier ones.
      const a = analyzerIndex >= 0
        ? this.analyzers[analyzerIndex]
        : [...this.analyzers].reverse().find((x) => x.result);
      if (!a?.result || a.result.annotations.count <= n) return false;
      const { start, end } = a.result.annotations;
      const s = start[n]!;
      const e = Math.max(end[n]!, s + 1);
      const w = (e - s) * (1 + 2 * pad);
      this.stack.setViewport(s - (e - s) * pad, s - (e - s) * pad + w);
      this.noteExplicitViewport();
      this.dirty = true;
      return true;
    },
    snapshot: () => ({
      label: formatCaptureLabel(this.captureLabel),
      theme: getTheme(),
      error: this.statusError ? formatStatusErrorDebug(this.statusError) : '',
      running: this.running,
      stopping: this.stopping,
      device: this.device?.name ?? null,
      transport: this.device instanceof WorkerSlogicDevice ? 'worker' : 'page',
      transportFallback: workerTransport.lastFallbackReason,
      warm: this.decodeWarm,
      samples: this.running && this.captureIsLoop
        ? this.captureStore.length + this.droppedTotal : this.captureStore.length,
      dropped: this.droppedTotal,
      samplerate: this.captureStore.samplerate,
      channels: this.captureStore.channelCount,
      triggerState: this.triggerState,
      triggerSampleIndex: this.triggerSampleIndex,
      trigger: {
        enabled: this.settings.softwareTrigger,
        enableMask: this.settings.triggerEnableMask,
        preTriggerPercent: this.settings.preTriggerPercent,
        modes: { ...this.settings.triggerModes },
        conditions: this.settings.triggerConditions,
      },
      enabled: this.enabledChannels().map((c) => c.index),
      rows: this.stack.rowSpecs.map((r) => `${r.kind}:${r.channel}:${r.heightCss}`),
      lanes: this.lanes.length,
      view: { start: this.stack.view.start, end: this.stack.view.end },
      analyzers: this.analyzers.map((a) => ({
        id: a.id,
        decoder: a.decoderId,
        status: a.status,
        message: formatAnalyzerNote(a.note),
        annotations: a.result?.annotations.count ?? 0,
        laneChannel: a.laneChannel,
      })),
    }),
  };
}

/**
 * Settings are clamped, not rejected: every field here has a hard limit the device or the
 * store enforces anyway, and a value the user cannot reach is better than an error at
 * Start.
 *
 * Every MAX_SAMPLERATE_HZ value is itself in SAMPLERATES_HZ, so the clamp always lands on
 * a rate the device supports. With an analog bank active the ADC module additionally
 * needs a sample clock divided from its 800 MHz PLL (HSync adc.rs), so the rate moves to
 * the fastest allowed rate at or below the requested one - the same choice HSync's
 * `reconcile_channels` makes.
 *
 * At-risk combination: the ADC minimum (100 MS/s) can sit above the profile's sustainable
 * rate for the width (`recommendedHz`; 50 MS/s at 32 ch on a 5 Gbit/s link), so 32 ch plus
 * an analog group runs at 400 MB/s, which aborted on hardware. The clamp keeps the user's
 * width; the capture panel warns instead (`rateAdvice.ts`, DESIGN.md §9).
 */
function clampCaptureSettings(
  s: CaptureSettings, ceilings: Readonly<Record<number, number>> = MAX_SAMPLERATE_HZ,
  analog = false, triggerChannels: number = s.channels,
  analogGains: Readonly<Record<number, number>> = {},
): CaptureSettings {
  const ceiling = ceilings[s.channels] ?? 200e6;
  let samplerate = Math.min(s.samplerate, ceiling);
  if (analog) {
    const allowed = analogSamplerates(SAMPLERATES_HZ.filter((rate) => rate <= ceiling));
    if (allowed.length > 0 && !allowed.includes(samplerate)) {
      const below = allowed.filter((rate) => rate <= samplerate);
      samplerate = below[below.length - 1] ?? allowed[0]!;
    }
  }
  const savedModes = s.triggerModes ?? {};
  const configuredConditions = Object.keys(savedModes).length ? modesToConditions(savedModes)
    : s.triggerConditions.length ? s.triggerConditions : s.softwareTrigger
      ? [{ channel: s.triggerChannel, kind: s.triggerKind, level: s.triggerLevel }]
      : [];
  const triggerConditions = configuredConditions
    .filter((c) => c.channel >= 0 && c.channel < triggerChannels)
    .map((c) => ({ ...c }));
  const triggerModes: Record<number, TriggerMode> = { ...savedModes };
  for (const c of triggerConditions) {
    triggerModes[c.channel] = triggerModeFromCondition(c);
  }
  const loopSamples = clampLoopSamples(s.loopSamples ?? DEFAULT_LOOP_SAMPLES, s.channels);
  const analogTriggers: Record<number, AnalogTriggerSetting> = {};
  for (const [key, value] of Object.entries(s.analogTriggers ?? {})) {
    const start = Number(key);
    if (!Number.isInteger(start) || start % CHANNEL_BANK_SIZE !== 0 ||
        start + CHANNEL_BANK_SIZE > triggerChannels) continue;
    if (value.kind !== 'rising' && value.kind !== 'falling') continue;
    const volts = Number(value.volts);
    if (!Number.isFinite(volts)) continue;
    // Snapped to the group's code grid at its declared gain, inside what codes 0..255 read.
    const gain = analogGains[start] ?? ANALOG_GAIN_DEFAULT;
    analogTriggers[start] = {
      kind: value.kind,
      volts: analogTriggerVolts(value.kind, clampAnalogVolts(volts, gain), gain),
    };
  }
  return {
    ...s, samplerate,
    // One duration concept: in Loop mode it is the window's duration, so switching modes
    // or changing the rate carries the same value (see carryCaptureDuration). The loop
    // window may be shorter than Single's 1 ms minimum, so it is not clamped here.
    seconds: s.mode === 'loop'
      ? loopDurationSeconds([s.seconds], loopSamples, samplerate, s.channels)
      : clampCaptureSeconds(s.seconds, samplerate),
    repeatIntervalSeconds: clampRepeatIntervalSeconds(s.repeatIntervalSeconds),
    loopSamples,
    // An analog source with no analog condition left (its group was turned off) cannot
    // match anything; fall back to digital so the per-channel modes are not silently dead.
    triggerSource: s.triggerSource === 'analog' && Object.keys(analogTriggers).length === 0
      ? 'digital' : s.triggerSource,
    triggerEnableMask: s.triggerEnableMask ?? true,
    // Enable Mask is the sole global gate. Turning it off must not erase the
    // per-channel modes; turning it back on must restore the same conditions.
    softwareTrigger: s.triggerEnableMask !== false && (
      s.triggerSource === 'analog'
        ? Object.keys(analogTriggers).length > 0
        : triggerConditions.length > 0),
    analogTriggers,
    triggerModes,
    triggerChannel: Math.max(0, Math.min(s.triggerChannel, triggerChannels - 1)),
    triggerConditions,
    preTriggerPercent: Math.max(0, Math.min(75, s.preTriggerPercent)),
  };
}

/**
 * The matcher's analog Auto-sweep option as a spreadable fragment: absent (Normal) when
 * `triggerAutoAfterSamples` says the acquisition does not sweep in Auto.
 */
function autoSweepOption(autoAfterSamples: number | undefined): { autoAfterSamples?: number } {
  return autoAfterSamples === undefined ? {} : { autoAfterSamples };
}

/** Configuration edits describe a future capture; they must not leave the previous
 * capture's T origin and relative axis attached to a newly selected trigger. */
function triggerSettingsChanged(a: CaptureSettings, b: CaptureSettings): boolean {
  if (a.triggerSource !== b.triggerSource ||
      a.softwareTrigger !== b.softwareTrigger || a.triggerEnableMask !== b.triggerEnableMask ||
      a.triggerChannel !== b.triggerChannel || a.triggerKind !== b.triggerKind ||
      a.triggerLevel !== b.triggerLevel || a.preTriggerPercent !== b.preTriggerPercent ||
      a.triggerConditions.length !== b.triggerConditions.length) return true;
  const am = a.triggerModes ?? {};
  const bm = b.triggerModes ?? {};
  const modeKeys = new Set([...Object.keys(am), ...Object.keys(bm)]);
  for (const key of modeKeys) if (am[Number(key)] !== bm[Number(key)]) return true;
  const aa = a.analogTriggers ?? {};
  const ba = b.analogTriggers ?? {};
  const analogKeys = new Set([...Object.keys(aa), ...Object.keys(ba)]);
  for (const key of analogKeys) {
    const x = aa[Number(key)];
    const y = ba[Number(key)];
    if (!x || !y || x.kind !== y.kind || x.volts !== y.volts) return true;
  }
  return a.triggerConditions.some((x, i) => {
    const y = b.triggerConditions[i];
    return !y || x.channel !== y.channel || x.kind !== y.kind || x.level !== y.level;
  });
}

async function acquireGranted(): Promise<Device | undefined> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const found = (await getGrantedDevicesOnBestThread())[0];
      if (found) return found;
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  return undefined;
}

function cancelledByUser(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

/** True when any code sits on the ADC rails: the input exceeded the selected range. */
function codesTouchRail(codes: ArrayLike<number>): boolean {
  for (let i = 0; i < codes.length; i++) {
    if (codes[i] === 0 || codes[i] === 255) return true;
  }
  return false;
}

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`index.html is missing #${id}`);
  return el as T;
}

function mustQuery<T extends HTMLElement>(selector: string): T {
  const el = document.querySelector<T>(selector);
  if (!el) throw new Error(`index.html is missing ${selector}`);
  return el;
}

export { COLORS };

/** The File System Access save picker, structurally (not in the DOM lib). */
interface SaveFileWritable {
  write(data: Blob | BufferSource): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}
interface SaveFileHandle {
  readonly name: string;
  createWritable(): Promise<SaveFileWritable>;
}
type SaveFilePicker = (options: {
  suggestedName: string;
  types: Array<{ description: string; accept: Record<string, string[]> }>;
}) => Promise<SaveFileHandle>;
