import { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import { detectToolchain, resolveEnv } from '../env';
import { log } from '../log';
import { MobileCliServer } from '../mobilecli/server';
import {
  DeviceState,
  DeviceType,
  HardwareButton,
  LaunchTarget,
  OverlayPoint,
  Platform,
  SpecialKey,
  ToolchainStatus,
  UnifiedDevice,
} from '../shared/protocol';
import { adbShell, AdbTracker } from './adb';
import { discoverLocalAvds, LocalAvd, spawnLocalAvd } from './avd';
import { detectLaunchTargets, killLaunchProcess, spawnLaunch } from './launch';

interface RawMobilecliDevice {
  id: string;
  name?: string;
  platform?: string;
  type?: string;
  state?: string;
  version?: string;
  model?: string;
}

export interface ScreenElement {
  ref?: string;
  type: string;
  label?: string;
  text?: string;
  name?: string;
  value?: string;
  placeholder?: string;
  identifier?: string;
  key?: string;
  enabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  focused?: boolean;
  clickable?: boolean;
  rect: { x: number; y: number; width: number; height: number };
  children?: ScreenElement[];
}

export type DeviceOrientation = 'portrait' | 'landscape';

export interface InstallAppResult {
  message: string;
  path: string;
  app?: {
    name?: string;
    bundleId?: string;
    version?: string;
  };
}

export interface ScreenRecordStartResult {
  status: string;
  output: string;
  recordingId: string;
}

export interface ScreenRecordStopItem {
  recordingId?: string;
  output?: string;
  frameCount?: number;
  duration?: string;
  endReason?: string;
  error?: string;
}

function flattenElements(elements: ScreenElement[]): ScreenElement[] {
  const out: ScreenElement[] = [];
  const walk = (list: ScreenElement[]) => {
    for (const el of list) {
      out.push(el);
      if (el.children && el.children.length > 0) {
        walk(el.children);
      }
    }
  };
  walk(elements);
  return out;
}

export function formatElementsText(elements: ScreenElement[]): string {
  const lines: string[] = [];
  const walk = (list: ScreenElement[], depth: number) => {
    const indent = '  '.repeat(depth);
    for (const el of list) {
      const parts = [`${el.ref ?? ''} [${el.type}]`.trim()];
      const desc = [el.text, el.label, el.name, el.value, el.placeholder].find(
        (v): v is string => typeof v === 'string' && v.length > 0,
      );
      if (desc !== undefined) {
        parts.push(JSON.stringify(desc));
      }
      if (el.identifier) {
        parts.push(`#${el.identifier}`);
      }
      const states: string[] = [];
      if (el.enabled === false) {
        states.push('disabled');
      }
      if (el.checked === true) {
        states.push('checked');
      }
      if (el.selected === true) {
        states.push('selected');
      }
      if (el.focused === true) {
        states.push('focused');
      }
      if (states.length > 0) {
        parts.push(`(${states.join(', ')})`);
      }
      lines.push(`${indent}${parts.join(' ')}`);
      if (el.children && el.children.length > 0) {
        walk(el.children, depth + 1);
      }
    }
  };
  walk(elements, 0);
  return lines.join('\n');
}

function matchByRef(elements: ScreenElement[], refQuery: string): ScreenElement | undefined {
  const q = refQuery.trim();
  const normalized = q.startsWith('@') ? q : `@${q}`;
  const bare = q.replace(/^@/, '');
  return flattenElements(elements).find(
    (el) => el.ref === q || el.ref === normalized || el.ref === bare,
  );
}

function matchByText(elements: ScreenElement[], query: string): ScreenElement | undefined {
  const q = query.trim().toLowerCase();
  if (!q) {
    return undefined;
  }
  const all = flattenElements(elements);
  const candidates = (el: ScreenElement) =>
    [el.label, el.text, el.name, el.value, el.identifier, el.key, el.placeholder]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim().toLowerCase());

  return (
    all.find((el) => candidates(el).some((v) => v === q)) ??
    all.find((el) => candidates(el).some((v) => v.includes(q)))
  );
}

function resolveHostPath(inputPath: string): string {
  if (path.isAbsolute(inputPath)) {
    return inputPath;
  }
  const wsRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return path.resolve(wsRoot ?? os.tmpdir(), inputPath);
}

export interface CrashSummary {
  id: string;
  processName?: string;
  timestamp?: string;
}

export interface CrashReportContent extends CrashSummary {
  content: string;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function normalizeDevice(raw: RawMobilecliDevice): UnifiedDevice {
  const platform: Platform = raw.platform === 'ios' ? 'ios' : 'android';
  const type: DeviceType =
    raw.type === 'emulator' || raw.type === 'simulator' || raw.type === 'real'
      ? raw.type
      : platform === 'ios'
        ? 'simulator'
        : 'emulator';
  const state: DeviceState = raw.state === 'online' ? 'online' : 'offline';
  return {
    id: raw.id,
    name: raw.name || raw.id,
    platform,
    type,
    state,
    ...(raw.version ? { version: raw.version } : {}),
    ...(raw.model ? { model: raw.model } : {}),
  };
}

export class DeviceManager extends EventEmitter implements vscode.Disposable {
  public devices: UnifiedDevice[] = [];
  public launchTargets: LaunchTarget[] = [];
  public activeId: string | null = null;
  public toolchain: ToolchainStatus = { adb: false, xcrun: false, mobilecli: false };
  public busy: string | null = null;

  private readonly screenSizes = new Map<string, { width: number; height: number }>();
  private readonly orientations = new Map<string, DeviceOrientation>();
  private readonly lastSnapshots = new Map<string, ScreenElement[]>();
  private lastFrame: { width: number; height: number } | null = null;
  private readonly bootedBySidemu = new Set<string>();
  private readonly launchedProcs = new Map<string, ChildProcess>();
  private localAvds: LocalAvd[] = [];

  private lastResolvedEnv: NodeJS.ProcessEnv | null = null;
  private hasInitialSnapshot = false;
  private prevOnlineIds = new Set<string>();
  private refreshInFlight: Promise<void> | null = null;
  private pendingResolveEnv = false;
  private debounceTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    private readonly server: MobileCliServer,
    private readonly adbTracker: AdbTracker,
  ) {
    super();
  }

  setLastFrameSize(width: number, height: number): void {
    if (width <= 0 || height <= 0) {
      return;
    }
    const prev = this.lastFrame;
    this.lastFrame = { width, height };
    const nextOrient: DeviceOrientation = width > height ? 'landscape' : 'portrait';
    if (this.activeId) {
      const prevOrient = this.orientations.get(this.activeId);
      const flipped =
        (prev !== null && prev.width > prev.height !== width > height) ||
        (prevOrient !== undefined && prevOrient !== nextOrient);
      this.orientations.set(this.activeId, nextOrient);
      if (flipped) {
        this.screenSizes.delete(this.activeId);
        this.lastSnapshots.delete(this.activeId);
      }
    }
  }

  scheduleRefresh(delayMs = 300): void {
    if (this.disposed) {
      return;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.refresh({ resolveEnvironment: false });
    }, delayMs);
  }

  async refresh(opts: { resolveEnvironment: boolean; force?: boolean }): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (opts.resolveEnvironment) {
      this.pendingResolveEnv = true;
    }
    if (this.refreshInFlight) {
      await this.refreshInFlight;
      if (!this.pendingResolveEnv && !opts.force) {
        return;
      }
      while (this.refreshInFlight) {
        await this.refreshInFlight;
      }
    }

    const runResolveEnv = opts.resolveEnvironment || this.pendingResolveEnv;
    this.pendingResolveEnv = false;

    const promise = this._refresh(runResolveEnv);
    this.refreshInFlight = promise;
    try {
      await promise;
    } finally {
      if (this.refreshInFlight === promise) {
        this.refreshInFlight = null;
      }
    }
  }

  private async _refresh(resolveEnvironment: boolean): Promise<void> {
    if (this.disposed) {
      return;
    }

    try {
      if (resolveEnvironment || !this.lastResolvedEnv) {
        const env = await resolveEnv();
        this.lastResolvedEnv = env;
        const tc = await detectToolchain(env);
        this.toolchain = {
          ...tc,
          mobilecli: this.toolchain.mobilecli,
          mobilecliError: this.toolchain.mobilecliError,
        };
        this.launchTargets = await detectLaunchTargets(env);
        this.localAvds = await discoverLocalAvds(env);
        await this.server.ensure(env);
        this.toolchain = { ...tc, mobilecli: true };
      }

      const res = await this.server.rpc<{ devices?: RawMobilecliDevice[] }>('devices.list', {
        includeOffline: true,
      });
      this.toolchain = { ...this.toolchain, mobilecli: true, mobilecliError: undefined };

      const normalized = (res.devices ?? []).map(normalizeDevice);
      for (const avd of this.localAvds) {
        const alreadyPresent = normalized.some(
          (d) => d.platform === 'android' && (d.id === avd.id || d.id === avd.avdId),
        );
        if (!alreadyPresent) {
          normalized.push({
            id: avd.id,
            name: avd.name,
            platform: 'android',
            type: 'emulator',
            state: 'offline',
            ...(avd.version ? { version: avd.version } : {}),
          });
        }
      }
      this.devices = normalized;

      const currentOnlineIds = new Set(
        normalized.filter((d) => d.state === 'online').map((d) => d.id),
      );

      for (const cachedId of this.screenSizes.keys()) {
        if (!currentOnlineIds.has(cachedId)) {
          this.screenSizes.delete(cachedId);
        }
      }
      for (const cachedId of this.orientations.keys()) {
        if (!currentOnlineIds.has(cachedId)) {
          this.orientations.delete(cachedId);
        }
      }
      for (const cachedId of this.lastSnapshots.keys()) {
        if (!currentOnlineIds.has(cachedId)) {
          this.lastSnapshots.delete(cachedId);
        }
      }

      if (!this.hasInitialSnapshot) {
        this.hasInitialSnapshot = true;
        if (!this.activeId) {
          const firstOnline = normalized.find((d) => d.state === 'online');
          if (firstOnline) {
            this.activeId = firstOnline.id;
          }
        }
      } else {
        if (this.activeId && this.prevOnlineIds.has(this.activeId) && !currentOnlineIds.has(this.activeId)) {
          this.emit('activeOffline', this.activeId);
        }
        for (const dev of normalized) {
          if (dev.state === 'online' && !this.prevOnlineIds.has(dev.id)) {
            this.emit('cameOnline', dev);
          }
        }
      }

      this.prevOnlineIds = currentOnlineIds;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`Device refresh failed: ${msg}`);
      this.toolchain = {
        ...this.toolchain,
        mobilecli: false,
        mobilecliError: msg,
      };
    }

    this.emit('changed');
  }

  async refreshLaunchTargets(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const env = this.lastResolvedEnv ?? (await resolveEnv());
    this.lastResolvedEnv = env;
    this.launchTargets = await detectLaunchTargets(env);
    this.emit('changed');
  }

  selectDevice(id: string): void {
    const next = id || null;
    if (this.activeId !== next) {
      this.activeId = next;
      this.lastFrame = null;
      this.emit('changed');
    }
  }

  resolveTargetDeviceId(deviceId?: string): string {
    if (deviceId) {
      return deviceId;
    }
    if (this.activeId) {
      const activeOnline = this.devices.find(
        (d) => d.id === this.activeId && d.state === 'online',
      );
      if (activeOnline) {
        return activeOnline.id;
      }
    }
    const firstOnline = this.devices.find((d) => d.state === 'online');
    if (firstOnline) {
      return firstOnline.id;
    }
    throw new Error('No online device available. Boot an emulator/simulator or connect a device first.');
  }

  async getPlatform(deviceId: string): Promise<Platform> {
    const known = this.devices.find((d) => d.id === deviceId);
    if (known) {
      return known.platform;
    }
    const info = await this.server.rpc<{ device?: { platform?: string } }>('device.info', {
      deviceId,
    });
    return info.device?.platform === 'ios' ? 'ios' : 'android';
  }

  private async rawScreenSize(deviceId: string): Promise<{ width: number; height: number }> {
    const cached = this.screenSizes.get(deviceId);
    if (cached) {
      return cached;
    }
    const info = await this.server.rpc<{
      device?: { screenSize?: { width?: number; height?: number } };
    }>('device.info', { deviceId });

    const width = info.device?.screenSize?.width ?? 0;
    const height = info.device?.screenSize?.height ?? 0;
    if (width <= 0 || height <= 0) {
      throw new Error(`Invalid screen size reported for device "${deviceId}"`);
    }
    const size = { width, height };
    this.screenSizes.set(deviceId, size);
    return size;
  }

  async screenSize(
    deviceId: string,
    frameW?: number,
    frameH?: number,
  ): Promise<{ width: number; height: number }> {
    const raw = await this.rawScreenSize(deviceId);
    let landscape: boolean;
    if (frameW && frameH && frameW > 0 && frameH > 0) {
      landscape = frameW > frameH;
    } else if (deviceId === this.activeId && this.lastFrame) {
      landscape = this.lastFrame.width > this.lastFrame.height;
    } else {
      let orient = this.orientations.get(deviceId);
      if (!orient) {
        try {
          const current = await this.getOrientation(deviceId);
          if (current.startsWith('landscape')) {
            orient = 'landscape';
          } else if (current.startsWith('portrait')) {
            orient = 'portrait';
          }
          if (orient) {
            this.orientations.set(deviceId, orient);
          }
        } catch {
          // Fall back to raw screen dimensions
        }
      }
      landscape = orient ? orient === 'landscape' : raw.width > raw.height;
    }
    const rawLandscape = raw.width > raw.height;
    return landscape !== rawLandscape ? { width: raw.height, height: raw.width } : raw;
  }

  async toDevicePoint(
    deviceId: string,
    nx: number,
    ny: number,
    frameW: number,
    frameH: number,
  ): Promise<{ x: number; y: number }> {
    const size = await this.screenSize(deviceId, frameW, frameH);
    return {
      x: Math.round(clamp(nx, 0, 1) * size.width),
      y: Math.round(clamp(ny, 0, 1) * size.height),
    };
  }

  async toNormalized(deviceId: string, x: number, y: number): Promise<OverlayPoint> {
    const size = await this.screenSize(deviceId);
    return {
      x: clamp(x / size.width, 0, 1),
      y: clamp(y / size.height, 0, 1),
    };
  }

  async tap(
    deviceId: string,
    x: number,
    y: number,
    source: 'agent' | 'user',
  ): Promise<void> {
    await this.server.rpc('device.io.tap', { deviceId, x, y });
    try {
      const pt = await this.toNormalized(deviceId, x, y);
      this.emit('overlay', { kind: 'tap', points: [pt], source });
    } catch {
      // Ignore overlay math error if device info is temporarily unavailable
    }
  }

  async doubleTap(
    deviceId: string,
    x: number,
    y: number,
    intervalMs = 60,
    source: 'agent' | 'user' = 'agent',
  ): Promise<void> {
    await this.tap(deviceId, x, y, source);
    if (intervalMs > 0) {
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    await this.tap(deviceId, x, y, source);
  }

  async longpress(
    deviceId: string,
    x: number,
    y: number,
    duration: number | undefined,
    source: 'agent' | 'user',
  ): Promise<void> {
    await this.server.rpc('device.io.longpress', {
      deviceId,
      x,
      y,
      ...(duration !== undefined ? { duration } : {}),
    });
    try {
      const pt = await this.toNormalized(deviceId, x, y);
      this.emit('overlay', { kind: 'longpress', points: [pt], source });
    } catch {
      // Ignore
    }
  }

  async swipe(
    deviceId: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    duration: number | undefined,
    source: 'agent' | 'user',
  ): Promise<void> {
    await this.server.rpc('device.io.swipe', {
      deviceId,
      x1,
      y1,
      x2,
      y2,
      ...(duration !== undefined ? { duration } : {}),
    });
    try {
      const [p1, p2] = await Promise.all([
        this.toNormalized(deviceId, x1, y1),
        this.toNormalized(deviceId, x2, y2),
      ]);
      this.emit('overlay', { kind: 'swipe', points: [p1, p2], source });
    } catch {
      // Ignore
    }
  }

  async drag(
    deviceId: string,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts: { holdMs?: number; durationMs?: number },
    source: 'agent' | 'user' = 'agent',
  ): Promise<void> {
    const hold = opts.holdMs ?? 500;
    const duration = opts.durationMs ?? 500;
    await this.server.rpc('device.io.gesture', {
      deviceId,
      actions: [
        { type: 'pointerMove', x: x1, y: y1, button: 0 },
        { type: 'pointerDown', button: 0 },
        ...(hold > 0 ? [{ type: 'pause', duration: hold, button: 0 }] : []),
        { type: 'pointerMove', x: x2, y: y2, duration, button: 0 },
        { type: 'pointerUp', button: 0 },
      ],
    });
    try {
      const [p1, p2] = await Promise.all([
        this.toNormalized(deviceId, x1, y1),
        this.toNormalized(deviceId, x2, y2),
      ]);
      this.emit('overlay', { kind: 'swipe', points: [p1, p2], source });
    } catch {
      // Ignore
    }
  }

  async typeText(deviceId: string, text: string): Promise<void> {
    await this.server.rpc('device.io.text', { deviceId, text });
  }

  async fillText(deviceId: string, text: string): Promise<void> {
    await this.server.rpc('device.io.fill', { deviceId, text });
  }

  async sendKeys(deviceId: string, keys: string[]): Promise<void> {
    await this.server.rpc('device.io.keys', { deviceId, keys });
  }

  async getClipboard(deviceId: string): Promise<string> {
    const res = await this.server.rpc<
      string | { text?: string; content?: string; value?: string }
    >('device.clipboard.get', { deviceId });
    if (typeof res === 'string') {
      return res;
    }
    return res?.text ?? res?.content ?? res?.value ?? '';
  }

  async setClipboard(deviceId: string, text: string): Promise<void> {
    await this.server.rpc('device.clipboard.set', { deviceId, text });
  }

  async pasteText(deviceId: string, text: string): Promise<void> {
    await this.setClipboard(deviceId, text);
    const platform = await this.getPlatform(deviceId);
    await this.sendKeys(deviceId, [platform === 'ios' ? 'cmd+v' : 'ctrl+v']);
  }

  async copyFromDevice(deviceId: string, triggerCopyKey = false): Promise<string> {
    if (triggerCopyKey) {
      const platform = await this.getPlatform(deviceId);
      await this.sendKeys(deviceId, [platform === 'ios' ? 'cmd+c' : 'ctrl+c']);
      await new Promise((r) => setTimeout(r, 150));
    }
    return this.getClipboard(deviceId);
  }

  async cutFromDevice(deviceId: string): Promise<string> {
    const platform = await this.getPlatform(deviceId);
    await this.sendKeys(deviceId, [platform === 'ios' ? 'cmd+x' : 'ctrl+x']);
    await new Promise((r) => setTimeout(r, 150));
    return this.getClipboard(deviceId);
  }

  async selectAll(deviceId: string): Promise<void> {
    const platform = await this.getPlatform(deviceId);
    await this.sendKeys(deviceId, [platform === 'ios' ? 'cmd+a' : 'ctrl+a']);
  }

  async pressButton(
    deviceId: string,
    button: HardwareButton | 'ENTER' | 'BACKSPACE',
  ): Promise<void> {
    const platform = await this.getPlatform(deviceId);
    if (platform === 'ios' && (button === 'BACK' || button === 'APP_SWITCH')) {
      throw new Error(`Button "${button}" is only supported on Android devices.`);
    }
    if (platform === 'ios' && button === 'BACKSPACE') {
      await this.server.rpc('device.io.keys', { deviceId, keys: ['backspace'] });
      return;
    }
    await this.server.rpc('device.io.button', { deviceId, button });
  }

  async pressSpecialKey(deviceId: string, key: SpecialKey): Promise<void> {
    const platform = await this.getPlatform(deviceId);
    switch (key) {
      case 'ENTER':
        await this.pressButton(deviceId, 'ENTER');
        return;
      case 'BACKSPACE':
        await this.pressButton(deviceId, 'BACKSPACE');
        return;
      case 'ESCAPE':
        if (platform === 'android') {
          await this.pressButton(deviceId, 'BACK');
        }
        return;
      case 'UP':
      case 'DOWN':
      case 'LEFT':
      case 'RIGHT':
      case 'TAB':
        await this.server.rpc('device.io.keys', { deviceId, keys: [key.toLowerCase()] });
        return;
    }
  }

  async screenshot(
    deviceId: string,
    opts: { format: 'png' | 'jpeg'; maxSize?: number; quality?: number },
  ): Promise<{ format: 'png' | 'jpeg'; base64: string }> {
    const res = await this.server.rpc<{ format?: string; data: string }>('device.screenshot', {
      deviceId,
      format: opts.format,
      ...(opts.maxSize !== undefined ? { maxSize: opts.maxSize } : {}),
      ...(opts.quality !== undefined && opts.format === 'jpeg' ? { quality: opts.quality } : {}),
    });
    const base64 = res.data.replace(/^data:[^,]*,/, '');
    return {
      format: res.format === 'png' ? 'png' : 'jpeg',
      base64,
    };
  }

  async uiText(deviceId: string, full = false): Promise<string> {
    const elements = await this.uiElements(deviceId, full);
    return formatElementsText(elements);
  }

  async uiElements(deviceId: string, full = false): Promise<ScreenElement[]> {
    const res = await this.server.rpc<{ elements?: ScreenElement[] }>('device.dump.ui', {
      deviceId,
      format: 'json',
      full,
    });
    const elements = res.elements ?? [];
    this.lastSnapshots.set(deviceId, elements);
    return elements;
  }

  async resolveElement(
    deviceId: string,
    query: { ref?: string; text?: string; full?: boolean },
  ): Promise<ScreenElement> {
    if (query.ref !== undefined) {
      let elements = this.lastSnapshots.get(deviceId);
      if (!elements) {
        elements = await this.uiElements(deviceId, Boolean(query.full));
      }
      const found = matchByRef(elements, query.ref);
      if (!found) {
        throw new Error(
          `No UI element found with ref "${query.ref}" in the latest snapshot. Call get_ui_elements to refresh refs.`,
        );
      }
      return found;
    }
    if (query.text !== undefined) {
      const elements = await this.uiElements(deviceId, Boolean(query.full));
      const found = matchByText(elements, query.text);
      if (!found) {
        throw new Error(`No UI element found matching "${query.text}".`);
      }
      return found;
    }
    throw new Error('Either ref or text must be provided to resolve a UI element.');
  }

  async openUrl(deviceId: string, url: string): Promise<void> {
    await this.server.rpc('device.url', { deviceId, url });
  }

  async installApp(
    deviceId: string,
    opts: {
      path: string;
      forceResign?: boolean;
      provisioningProfile?: string;
      signingIdentity?: string;
    },
  ): Promise<InstallAppResult> {
    const resolvedPath = resolveHostPath(opts.path.trim());
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`App bundle/package does not exist at "${resolvedPath}".`);
    }
    const res = await this.server.rpc<{
      message?: string;
      app?: { name?: string; bundleId?: string; version?: string };
    }>('device.apps.install', {
      deviceId,
      path: resolvedPath,
      ...(opts.forceResign ? { forceResign: true } : {}),
      ...(opts.provisioningProfile ? { provisioningProfile: opts.provisioningProfile } : {}),
      ...(opts.signingIdentity ? { signingIdentity: opts.signingIdentity } : {}),
    });
    return {
      message: res?.message ?? `Installed "${resolvedPath}" on ${deviceId}.`,
      path: resolvedPath,
      ...(res?.app ? { app: res.app } : {}),
    };
  }

  async uninstallApp(deviceId: string, bundleId: string): Promise<void> {
    await this.server.rpc('device.apps.uninstall', { deviceId, bundleId });
  }

  async launchApp(
    deviceId: string,
    opts: { bundleId: string; activity?: string; locales?: string[] },
  ): Promise<void> {
    await this.server.rpc('device.apps.launch', {
      deviceId,
      bundleId: opts.bundleId,
      ...(opts.activity ? { activity: opts.activity } : {}),
      ...(opts.locales && opts.locales.length > 0 ? { locales: opts.locales } : {}),
    });
  }

  async terminateApp(deviceId: string, bundleId: string): Promise<void> {
    await this.server.rpc('device.apps.terminate', { deviceId, bundleId });
  }

  async clearAppData(deviceId: string, bundleId: string): Promise<void> {
    await this.server.rpc('device.apps.clear', { deviceId, bundleId });
  }

  async getOrientation(deviceId: string): Promise<string> {
    const res = await this.server.rpc<{ orientation?: string }>('device.io.orientation.get', {
      deviceId,
    });
    return res.orientation ?? 'unknown';
  }

  async setOrientation(deviceId: string, orientation: DeviceOrientation): Promise<void> {
    await this.server.rpc('device.io.orientation.set', { deviceId, orientation });
    this.orientations.set(deviceId, orientation);
    this.screenSizes.delete(deviceId);
    this.lastSnapshots.delete(deviceId);
    if (
      deviceId === this.activeId &&
      this.lastFrame &&
      this.lastFrame.width > this.lastFrame.height !== (orientation === 'landscape')
    ) {
      this.lastFrame = null;
    }
  }

  async toggleOrientation(deviceId: string): Promise<DeviceOrientation> {
    let currentLandscape: boolean | undefined;
    try {
      const current = await this.getOrientation(deviceId);
      if (current.startsWith('landscape')) {
        currentLandscape = true;
      } else if (current.startsWith('portrait')) {
        currentLandscape = false;
      }
    } catch {
      // Fall back to frame or screen dimensions
    }
    if (currentLandscape === undefined) {
      if (deviceId === this.activeId && this.lastFrame) {
        currentLandscape = this.lastFrame.width > this.lastFrame.height;
      } else {
        const size = await this.screenSize(deviceId);
        currentLandscape = size.width > size.height;
      }
    }
    const next: DeviceOrientation = currentLandscape ? 'portrait' : 'landscape';
    await this.setOrientation(deviceId, next);
    return next;
  }

  async startScreenRecording(
    deviceId: string,
    opts: { outputPath?: string; timeLimitSec?: number; recordingId?: string },
  ): Promise<ScreenRecordStartResult> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rawOut = opts.outputPath?.trim() || `sidemu-recording-${stamp}.mp4`;
    const output = resolveHostPath(rawOut);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    return await this.server.rpc<ScreenRecordStartResult>('device.screenrecord', {
      deviceId,
      output,
      ...(opts.timeLimitSec !== undefined ? { timeLimit: opts.timeLimitSec } : {}),
      ...(opts.recordingId ? { recordingId: opts.recordingId } : {}),
    });
  }

  async stopScreenRecording(opts: {
    deviceId?: string;
    recordingId?: string;
  }): Promise<ScreenRecordStopItem[]> {
    const res = await this.server.rpc<
      ScreenRecordStopItem & { recordings?: ScreenRecordStopItem[] }
    >('device.screenrecord.stop', {
      ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
      ...(opts.recordingId ? { recordingId: opts.recordingId } : {}),
    });
    if (Array.isArray(res?.recordings) && res.recordings.length > 0) {
      return res.recordings;
    }
    return res ? [res] : [];
  }

  async crashLogs(deviceId: string, limit = 3): Promise<CrashReportContent[]> {
    const list = await this.server.rpc<CrashSummary[]>('device.crashes.list', { deviceId });
    if (!Array.isArray(list) || list.length === 0) {
      return [];
    }

    const sorted = [...list].sort((a, b) => {
      const ta = a.timestamp ? Date.parse(a.timestamp) : Number.NaN;
      const tb = b.timestamp ? Date.parse(b.timestamp) : Number.NaN;
      if (!Number.isNaN(ta) && !Number.isNaN(tb)) {
        return tb - ta;
      }
      return 0;
    });

    const picked = sorted.slice(0, limit);
    const reports: CrashReportContent[] = [];
    for (const item of picked) {
      const detail = await this.server.rpc<{ id?: string; content?: string }>('device.crashes.get', {
        deviceId,
        id: item.id,
      });
      reports.push({
        id: detail.id ?? item.id,
        processName: item.processName,
        timestamp: item.timestamp,
        content: detail.content ?? '',
      });
    }
    return reports;
  }

  async boot(idOrTarget: string, onFocus?: () => Promise<void>): Promise<string> {
    if (this.busy) {
      throw new Error(`Another device operation is already running: ${this.busy}`);
    }

    this.busy = `Booting ${idOrTarget}…`;
    this.emit('changed');

    try {
      const env = await resolveEnv();
      this.lastResolvedEnv = env;
      this.toolchain = { ...(await detectToolchain(env)), mobilecli: true };
      this.launchTargets = await detectLaunchTargets(env);
      await this.server.ensure(env);
      this.toolchain = { ...this.toolchain, mobilecli: true, mobilecliError: undefined };

      if (onFocus) {
        await onFocus();
      }

      if (idOrTarget.startsWith('launch:')) {
        const target = this.launchTargets.find((t) => t.id === idOrTarget);
        if (!target) {
          throw new Error(`Launch target "${idOrTarget}" is not available in this workspace.`);
        }
        return await this.bootLaunchTarget(target, env);
      }

      const existing = this.devices.find((d) => d.id === idOrTarget);
      if (existing && existing.state === 'online') {
        this.activeId = existing.id;
        return existing.id;
      }

      const localAvd = this.localAvds.find(
        (a) => a.id === idOrTarget || a.avdId === idOrTarget,
      );
      if (localAvd) {
        return await this.bootLocalAvd(localAvd, env);
      }

      await this.server.rpc('device.boot', { deviceId: idOrTarget });

      const deadline = Date.now() + 240_000;
      while (Date.now() < deadline) {
        await this.refresh({ resolveEnvironment: false, force: true });
        const nowOnline = this.devices.find(
          (d) => d.id === idOrTarget && d.state === 'online',
        );
        if (nowOnline) {
          this.bootedBySidemu.add(nowOnline.id);
          this.activeId = nowOnline.id;
          return nowOnline.id;
        }
        await new Promise((r) => setTimeout(r, 1000));
      }

      throw new Error(`Timed out waiting for "${idOrTarget}" to come online.`);
    } finally {
      this.busy = null;
      this.emit('changed');
    }
  }

  private async bootLaunchTarget(
    target: LaunchTarget,
    env: NodeJS.ProcessEnv,
  ): Promise<string> {
    return this.launchAndAwaitBoot({
      label: target.label,
      commandDesc: target.command,
      deadlineMs: 600_000,
      start: async () => spawnLaunch(target, env, this.server.shimDir),
    });
  }

  private async bootLocalAvd(avd: LocalAvd, env: NodeJS.ProcessEnv): Promise<string> {
    return this.launchAndAwaitBoot({
      label: `${avd.name} (${avd.id})`,
      commandDesc: `emulator -avd ${avd.id}`,
      deadlineMs: 300_000,
      preferredIds: [avd.id, avd.avdId],
      start: async () => spawnLocalAvd(avd, env),
    });
  }

  private async launchAndAwaitBoot(opts: {
    label: string;
    commandDesc: string;
    deadlineMs: number;
    preferredIds?: string[];
    start: () => Promise<{ child: ChildProcess; outputTail: () => string }>;
  }): Promise<string> {
    await this.refresh({ resolveEnvironment: false, force: true });
    const baselineOnlineIds = new Set(
      this.devices.filter((d) => d.platform === 'android' && d.state === 'online').map((d) => d.id),
    );
    const baselineAdbOnline = new Set<string>();
    for (const [serial, state] of this.adbTracker.getDevices()) {
      if (state === 'device') {
        baselineAdbOnline.add(serial);
      }
    }

    this.busy = `Launching ${opts.label}…`;
    this.emit('changed');

    const { child, outputTail } = await opts.start();
    const totalDeadline = Date.now() + opts.deadlineMs;

    let earlyExitErr: Error | null = null;
    const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const tail = outputTail();
      earlyExitErr = new Error(
        `Launch command "${opts.commandDesc}" exited before emulator booted (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `:\n${tail}` : ''}`,
      );
    };
    const onChildError = (err: Error) => {
      earlyExitErr = new Error(`Failed to spawn "${opts.commandDesc}": ${err.message}`);
    };
    child.once('exit', onChildExit);
    child.once('error', onChildError);

    try {
      this.busy = 'Waiting for emulator on ADB…';
      this.emit('changed');

      const newSerial = await this.waitForNewAdbSerial(
        baselineAdbOnline,
        totalDeadline,
        () => earlyExitErr,
      );

      this.busy = `Waiting for Android to finish booting (${newSerial})…`;
      this.emit('changed');

      while (Date.now() < totalDeadline) {
        if (earlyExitErr) {
          throw earlyExitErr;
        }
        try {
          const prop = await adbShell(newSerial, 'getprop sys.boot_completed', 3000);
          if (prop.trim() === '1') {
            break;
          }
        } catch {
          // Shell not ready yet
        }
        await new Promise((r) => setTimeout(r, 1000));
      }

      if (earlyExitErr) {
        throw earlyExitErr;
      }
      if (Date.now() >= totalDeadline) {
        throw new Error(`Timed out waiting for Android sys.boot_completed on ${newSerial}.`);
      }

      const listDeadline = Math.min(totalDeadline, Date.now() + 15_000);
      let bootedDevice: UnifiedDevice | undefined;
      while (Date.now() < listDeadline) {
        await this.refresh({ resolveEnvironment: false, force: true });
        bootedDevice =
          this.devices.find(
            (d) => d.platform === 'android' && d.state === 'online' && d.id === newSerial,
          ) ??
          (opts.preferredIds
            ? this.devices.find(
                (d) =>
                  d.platform === 'android' &&
                  d.state === 'online' &&
                  opts.preferredIds!.includes(d.id),
              )
            : undefined) ??
          this.devices.find(
            (d) => d.platform === 'android' && d.state === 'online' && !baselineOnlineIds.has(d.id),
          );
        if (bootedDevice) {
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }

      if (!bootedDevice) {
        const hint = !this.toolchain.adb
          ? ' mobilecli has no adb client in this environment; add Android platform-tools to your devShell or set ANDROID_HOME, then press Refresh.'
          : '';
        throw new Error(
          `Emulator (${newSerial}) booted on ADB, but did not appear in mobilecli devices list.${hint}`,
        );
      }

      child.removeListener('exit', onChildExit);
      child.removeListener('error', onChildError);

      this.launchedProcs.set(bootedDevice.id, child);
      child.once('exit', () => {
        if (this.launchedProcs.get(bootedDevice!.id) === child) {
          this.launchedProcs.delete(bootedDevice!.id);
        }
      });

      this.bootedBySidemu.add(bootedDevice.id);
      this.activeId = bootedDevice.id;
      return bootedDevice.id;
    } catch (err) {
      child.removeListener('exit', onChildExit);
      child.removeListener('error', onChildError);
      killLaunchProcess(child);
      throw err;
    }
  }

  private waitForNewAdbSerial(
    baselineOnline: Set<string>,
    deadline: number,
    getEarlyExit: () => Error | null,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const check = () => {
        const exitErr = getEarlyExit();
        if (exitErr) {
          cleanup();
          reject(exitErr);
          return;
        }
        for (const [serial, state] of this.adbTracker.getDevices()) {
          if (state === 'device' && !baselineOnline.has(serial)) {
            cleanup();
            resolve(serial);
            return;
          }
        }
        if (Date.now() >= deadline) {
          cleanup();
          const msg = !this.adbTracker.connected
            ? 'No ADB server is running on 127.0.0.1:5037, so the launched emulator could not be discovered. Make sure your launch command starts "adb start-server" (lib.mkSidebarEmulator does this) and that adb is in your devShell (e.g. add <emulator>.platformTools / set ANDROID_HOME).'
            : 'Timed out waiting for the launched emulator to appear on ADB.';
          reject(new Error(msg));
        }
      };

      const onChange = () => check();
      const pollTimer = setInterval(check, 500);
      this.adbTracker.on('change', onChange);

      const cleanup = () => {
        clearInterval(pollTimer);
        this.adbTracker.removeListener('change', onChange);
      };

      check();
    });
  }

  async shutdown(deviceId: string): Promise<void> {
    if (this.busy) {
      throw new Error(`Another device operation is already running: ${this.busy}`);
    }
    const known = this.devices.find((d) => d.id === deviceId);
    if (known?.type === 'real') {
      throw new Error(`Cannot shut down physical device "${deviceId}".`);
    }

    this.busy = `Shutting down ${deviceId}…`;
    this.emit('changed');

    try {
      let rpcErr: unknown;
      await this.server.rpc('device.shutdown', { deviceId }).catch((err: unknown) => {
        rpcErr = err;
        log.warn(`device.shutdown warning for ${deviceId}: ${String(err)}`);
      });
      const proc = this.launchedProcs.get(deviceId);
      if (proc) {
        killLaunchProcess(proc);
        this.launchedProcs.delete(deviceId);
      } else if (rpcErr !== undefined) {
        throw rpcErr instanceof Error ? rpcErr : new Error(String(rpcErr));
      }
      this.bootedBySidemu.delete(deviceId);
      this.orientations.delete(deviceId);
      this.screenSizes.delete(deviceId);
      this.lastSnapshots.delete(deviceId);
      await this.refresh({ resolveEnvironment: false, force: true });
    } finally {
      this.busy = null;
      this.emit('changed');
    }
  }

  async shutdownBootedDevices(maxMs = 3000): Promise<void> {
    const ids = Array.from(this.bootedBySidemu);
    const procs = Array.from(this.launchedProcs.values());

    if (ids.length === 0 && procs.length === 0) {
      return;
    }

    const work = (async () => {
      await Promise.allSettled(
        ids.map((id) => this.server.rpc('device.shutdown', { deviceId: id }, maxMs)),
      );
      for (const proc of procs) {
        killLaunchProcess(proc);
      }
    })();

    await Promise.race([work, new Promise<void>((r) => setTimeout(r, maxMs))]);
    this.bootedBySidemu.clear();
    this.launchedProcs.clear();
  }

  dispose(): void {
    this.disposed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.removeAllListeners();
  }
}
