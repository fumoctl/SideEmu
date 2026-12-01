import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { AdbTracker, adbShell } from '../devices/adb';
import { parseIniKV } from '../devices/avd';
import { DeviceManager } from '../devices/deviceManager';
import { getNixFlakeGuide } from '../docs/nixFlakeGuide';
import { executeStep } from '../mcp/tools';
import type { MobileCliServer } from '../mobilecli/server';
import { MjpegParser } from '../shared/mjpeg';
import { StreamBridge } from '../stream/bridge';

test('MjpegParser extracts split frames and JSON-RPC preamble', () => {
  const frames: Uint8Array[] = [];
  const preambles: string[] = [];
  const parser = new MjpegParser(
    (f) => frames.push(f),
    (p) => preambles.push(Buffer.from(p).toString('utf8')),
  );

  const preamble = Buffer.from('{"jsonrpc":"2.0","params":{"message":"starting"}}\n', 'utf8');
  const frame1 = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0x00, 0xff, 0xd9]);
  const frame2 = Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0xaa, 0xff, 0xd9]);

  // Split across SOI (FF | D8 FF) and EOI (FF | D9) boundaries
  parser.push(preamble);
  parser.push(frame1.subarray(0, 1));
  parser.push(frame1.subarray(1, 9));
  parser.push(Uint8Array.from([0xd9, ...frame2]));

  assert.equal(preambles.length, 1);
  assert.match(preambles[0]!, /starting/);
  assert.equal(frames.length, 2);
  assert.deepEqual(Array.from(frames[0]!), Array.from(frame1));
  assert.deepEqual(Array.from(frames[1]!), Array.from(frame2));
});

test('parseIniKV parses AVD ini files and ignores comments/sections', () => {
  const parsed = parseIniKV(
    [
      '# header comment',
      '; semicolon comment',
      '[section]',
      'avd.ini.displayname = Pixel 6 API 34',
      'image.sysdir.1=system-images/android-34/google_apis/x86_64/',
      'path.rel = avd/Pixel_6.avd',
      'invalid_line_without_equals',
    ].join('\n'),
  );

  assert.deepEqual(parsed, {
    'avd.ini.displayname': 'Pixel 6 API 34',
    'image.sysdir.1': 'system-images/android-34/google_apis/x86_64/',
    'path.rel': 'avd/Pixel_6.avd',
  });
});

test('adbShell handles split TCP status headers and FAIL errors', async () => {
  let mode: 'ok' | 'fail' = 'ok';
  const srv = net.createServer((sock) => {
    let data = '';
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data === '0014host:transport:emu-1') {
        data = '';
        sock.write('OK');
        setTimeout(() => sock.write('AY'), 5);
      } else if (data === '0020shell:getprop sys.boot_completed') {
        if (mode === 'ok') {
          sock.write('OKAY1\n');
          sock.end();
        } else {
          sock.write('FAIL0009bad shell');
          sock.end();
        }
      }
    });
  });

  // Bind to ephemeral port and monkeypatch net.connect target port for isolated test
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  const origConnect = net.connect;
  (net as unknown as { connect: typeof net.connect }).connect = ((
    _p: unknown,
    host: unknown,
  ) => origConnect(port, host as string)) as typeof net.connect;

  try {
    const out = await adbShell('emu-1', 'getprop sys.boot_completed', 2000);
    assert.equal(out.trim(), '1');

    mode = 'fail';
    await assert.rejects(
      () => adbShell('emu-1', 'getprop sys.boot_completed', 2000),
      /ADB error: bad shell/,
    );
  } finally {
    (net as unknown as { connect: typeof net.connect }).connect = origConnect;
    srv.close();
  }
});

test('DeviceManager tracks rotation, toggles orientation, and guards shutdown', async () => {
  let currentOrientation = 'portrait';
  let shutdownShouldFail = false;

  const fakeServer = {
    async rpc(method: string, params?: Record<string, unknown>) {
      if (method === 'device.info') {
        // Android wm size stays 1080x2400 even when rotated
        return { device: { platform: 'android', screenSize: { width: 1080, height: 2400 } } };
      }
      if (method === 'device.io.orientation.get') {
        return { orientation: currentOrientation };
      }
      if (method === 'device.io.orientation.set') {
        currentOrientation = String(params?.orientation);
        return {};
      }
      if (method === 'device.dump.ui') {
        return {
          elements: [{ ref: '@e1', type: 'Button', text: 'Login', rect: { x: 10, y: 20, width: 100, height: 40 } }],
        };
      }
      if (method === 'device.shutdown') {
        if (shutdownShouldFail) {
          throw new Error('simctl shutdown failed');
        }
        return {};
      }
      if (method === 'devices.list') {
        return { devices: [] };
      }
      return {};
    },
    async ensure() {},
  } as unknown as MobileCliServer;

  const dm = new DeviceManager(fakeServer, new AdbTracker());
  dm.devices = [
    { id: 'emulator-5554', name: 'Pixel', platform: 'android', type: 'emulator', state: 'online' },
    { id: 'usb-phone', name: 'Phone', platform: 'android', type: 'real', state: 'online' },
  ];
  dm.activeId = 'emulator-5554';

  // Portrait baseline
  assert.deepEqual(await dm.screenSize('emulator-5554'), { width: 1080, height: 2400 });
  await dm.uiElements('emulator-5554');

  // In-app landscape rotation via live frame flips screenSize and clears cached UI snapshot
  dm.setLastFrameSize(960, 440);
  assert.deepEqual(await dm.screenSize('emulator-5554'), { width: 2400, height: 1080 });
  assert.deepEqual(await dm.toDevicePoint('emulator-5554', 0.5, 0.5, 960, 440), {
    x: 1200,
    y: 540,
  });

  // toggleOrientation flips landscape -> portrait -> landscape
  currentOrientation = 'landscape';
  assert.equal(await dm.toggleOrientation('emulator-5554'), 'portrait');
  assert.deepEqual(await dm.screenSize('emulator-5554'), { width: 1080, height: 2400 });
  assert.equal(await dm.toggleOrientation('emulator-5554'), 'landscape');
  assert.deepEqual(await dm.screenSize('emulator-5554'), { width: 2400, height: 1080 });

  // Physical device shutdown is rejected
  await assert.rejects(() => dm.shutdown('usb-phone'), /Cannot shut down physical device/);

  // RPC shutdown failure is surfaced when no local process exists
  shutdownShouldFail = true;
  await assert.rejects(() => dm.shutdown('emulator-5554'), /simctl shutdown failed/);

  dm.dispose();
});

test('StreamBridge rejects bad tokens and destroys superseded upstream streams', async () => {
  const upstreams: Array<PassThrough & { headers: Record<string, string> }> = [];
  let pendingResolvers: Array<() => void> = [];

  const fakeMobilecli = {
    openStream: () =>
      new Promise<http.IncomingMessage>((resolve) => {
        const stream = Object.assign(new PassThrough(), {
          headers: { 'content-type': 'multipart/x-mixed-replace' },
        });
        upstreams.push(stream);
        pendingResolvers.push(() => resolve(stream as unknown as http.IncomingMessage));
      }),
  } as unknown as MobileCliServer;

  const dm = new DeviceManager(fakeMobilecli, new AdbTracker());
  dm.devices = [
    { id: 'emu-1', name: 'Pixel', platform: 'android', type: 'emulator', state: 'online' },
  ];

  const bridge = new StreamBridge(fakeMobilecli, dm);
  const port = await bridge.start();

  try {
    const badRes = await fetch(`http://127.0.0.1:${port}/stream?token=wrong&device=emu-1`);
    assert.equal(badRes.status, 403);

    const goodUrl = bridge.url('emu-1');
    const abort1 = new AbortController();
    const abort2 = new AbortController();
    const req1 = fetch(goodUrl, { signal: abort1.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 20));
    const req2 = fetch(goodUrl, { signal: abort2.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(pendingResolvers.length, 2);
    // Resolve older openStream after newer request already started
    pendingResolvers[0]!();
    pendingResolvers[1]!();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(upstreams[0]!.destroyed, true);
    assert.equal(upstreams[1]!.destroyed, false);

    abort1.abort();
    abort2.abort();
    await Promise.all([req1, req2]);
  } finally {
    bridge.dispose();
    dm.dispose();
  }
});

test('executeStep enforces per-action durationMs bounds and getNixFlakeGuide loads README', async () => {
  const dm = new DeviceManager({} as MobileCliServer, new AdbTracker());

  await assert.rejects(
    () => executeStep(dm, 'emu-1', { action: 'swipe', direction: 'up', durationMs: 10 }),
    /between 50 and 5000/,
  );
  await assert.rejects(
    () => executeStep(dm, 'emu-1', { action: 'long_press', x: 10, y: 10, durationMs: 20 }),
    /between 100 and 10000/,
  );

  const guide = getNixFlakeGuide();
  assert.match(guide, /mkSidebarEmulator/);
  assert.match(guide, /Option C: ADB-Only Flake/);

  dm.dispose();
});
