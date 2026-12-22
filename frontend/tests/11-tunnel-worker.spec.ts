import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { expect, test, type Page } from '@playwright/test';
import { startTunnelPeer } from './tunnel-peer';
import {
  createTestServer, createTunnelSecrets, dist, findWorkerFile, isAssetPath, sendJson, serveAsset, serveTestPage,
  startTestServer, stopTestServer, type TestServer, type TunnelKeys,
} from './worker_helpers';

// Playwright starts the encrypted peer automatically. Build the frontend before
// running the browser suite, as for the other built-worker regression tests.
const profiles: Record<string, {
  web_address: string; charger_address: string; ipv6_supported?: boolean;
  ipv4_fallback?: { web_address: string; charger_address: string };
}> = {
  v4: { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32' },
  'v4-loss': { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32', ipv6_supported: false },
  v6: { web_address: 'fd00::3/64', charger_address: 'fd00::2/128' },
  'v6-discovery': { web_address: 'fd00::3/128', charger_address: 'ff02::1/128' },
  auto: { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32' },
  'token-fallback': { web_address: 'fd00::3/128', charger_address: 'ff02::1/128',
    ipv4_fallback: { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32' } },
  legacy: { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32', ipv6_supported: false },
  'legacy-token': { web_address: 'fd00::3/128', charger_address: 'ff02::1/128', ipv6_supported: false,
    ipv4_fallback: { web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32' } },
};

const cases: Array<[host: string, profile: string, target?: string]> = [
  ['127.0.0.1', 'v4'], ['[::1]', 'v4'], ['[::1]', 'v6'],
  ['[::1]', 'v6-discovery'], ['[::1]', 'v6-discovery'],
  ['[::1]', 'auto', 'v4'], ['[::1]', 'auto', 'v6-discovery'], ['[::1]', 'auto', 'v4'],
  ['[::1]', 'token-fallback', 'v6-discovery'], ['[::1]', 'token-fallback', 'v4'],
  ['127.0.0.1', 'legacy', 'v4'], ['[::1]', 'legacy-token', 'v4'],
  ['127.0.0.1', 'v4-loss'],
];

// The real HTTP and WebSocket flows must work without fast interval polling.
const fastPollingGuard = `
  const originalSetInterval = self.setInterval.bind(self);
  self.setInterval = (callback, delay, ...args) => {
    if (delay < 100) throw new Error('The tunnel worker started a fast polling interval');
    return originalSetInterval(callback, delay, ...args);
  };
`;

type RelayControl = {
  peerPort: number; autoPeer: string; delayReplacementHandshake: boolean; reconnectSocket?: Duplex;
  // Requests that device frames must not be able to send.
  probes: string[];
};
type ReconnectState = { ready: number; http: string[]; websocket: number; errors: unknown[] };
type ReconnectWindow = typeof window & { reconnectState: ReconnectState };
type TunnelRun = { workerFile: string; profile: string; secret: number[]; expectIpv6: boolean; exerciseQueuedFetches: boolean };

async function serveRelayRequest(
  req: IncomingMessage, res: ServerResponse, workerFile: string, baseKeys: TunnelKeys & { ipv6_supported: boolean }, control: RelayControl,
) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/api/probe')) {
    control.probes.push(url.pathname);
    res.end();
  } else if (url.pathname === '/api/charger/get_key') {
    const id = url.searchParams.get('cid');
    assert.ok(id && profiles[id]);
    sendJson(res, { ...baseKeys, ...profiles[id], id });
  } else if (url.pathname === '/device-frame.html') {
    res.setHeader('Content-Type', 'text/html');
    res.end(await readFile(new URL('device-frame.html', dist)));
  } else if (isAssetPath(url.pathname)) {
    await serveAsset(res, url.pathname, url.pathname === `/assets/${workerFile}` ? fastPollingGuard : '');
  } else {
    serveTestPage(res, 'Tunnel worker test');
  }
}

/** Forward a relay WebSocket to the encrypted peer profile selected by its key ID. */
function bridgeToPeer(req: IncomingMessage, socket: Duplex, head: Buffer, control: RelayControl) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/api/probe')) control.probes.push(url.pathname);
  const id = url.searchParams.get('key_id');
  if (!id || !profiles[id]) { socket.destroy(); return; }
  const target = id.startsWith('legacy') ? 'v4' : id === 'auto' || id === 'token-fallback' ? control.autoPeer : id;
  const upstream = connect(control.peerPort, '::1', () => {
    upstream.write(`GET /${target} HTTP/1.1\r\n` + req.rawHeaders.reduce((text, header, index) =>
      text + (index % 2 === 0 ? `${header}: ` : `${header}\r\n`), '') + '\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    if (id === 'auto') control.reconnectSocket = socket;
    if (id === 'auto' && control.delayReplacementHandshake) {
      control.delayReplacementHandshake = false;
      // Simulate a relay accepting the WebSocket before the rebooted
      // device can receive WireGuard traffic. Drop early initiations.
      socket.resume();
      const timer = setTimeout(() => socket.pipe(upstream), 22_000);
      socket.once('close', () => clearTimeout(timer));
    } else {
      socket.pipe(upstream);
    }
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
}

/** Run HTTP and WebSocket traffic through the worker and return its pcapng capture. */
function captureTunnelTraffic(page: Page, run: TunnelRun) {
  return page.evaluate(({ workerFile, profile, secret, expectIpv6, exerciseQueuedFetches }) => new Promise<number[]>((resolve, reject) => {
    const worker = new Worker(`/assets/${workerFile}`, { type: 'module' });
    const expectedResponses = exerciseQueuedFetches ? ['status', 'queued', 'digest'] : ['status'];
    const timer = setTimeout(() => finish(new Error(
      `Worker tunnel timed out (${profile}; started=${started}, ready=${ready}, pending=${expectedResponses}, ws=${ws})`
    )), 12000);
    let started = false, ready = false, ws = false, downloading = false;
    function finish(error: Error | null, capture?: number[]) {
      clearTimeout(timer); worker.postMessage('close'); worker.terminate();
      if (error) reject(error); else if (capture) resolve(capture);
    }
    worker.onerror = event => finish(new Error(event.message));
    worker.onmessage = ({ data }) => {
      if (data === 'started') { started = true; worker.postMessage({ type: 4, data: {
        apiBase: '/api', chargerID: profile, port: 80, mtu: 1420, secret: new Uint8Array(secret), debugMode: true,
      } }); }
      if (data === 'ready' && !ready) {
        ready = true;
        worker.postMessage('connect');
        worker.postMessage({ type: 2, id: 'status', data: {
          method: 'GET', headers: [], url: `${location.origin}/status`,
        } });
        if (exerciseQueuedFetches) {
          worker.postMessage({ type: 2, id: 'queued', data: {
            method: 'GET', headers: [], url: `${location.origin}/status`,
          } });
          worker.postMessage({ type: 2, id: 'digest', data: {
            method: 'POST', headers: [], url: `${location.origin.replace('://', '://test:password@')}/digest`,
            body: new TextEncoder().encode('retry body'),
          } });
        }
      }
      if (data.type === 5 || data.unresolved) finish(new Error(JSON.stringify(data)));
      if (data.type === 3) {
        const id = expectedResponses.shift();
        if (data.id !== id) {
          finish(new Error(`Expected HTTP response ${id}, received ${data.id}`)); return;
        }
        const expected = id === 'digest' ? 'authenticated' : expectIpv6 ? 'peer-v6' : 'peer-v4';
        if (data.data.status !== 200 || new TextDecoder().decode(data.data.body) !== expected) {
          finish(new Error(`Unexpected HTTP response for ${id}`)); return;
        }
      }
      if (data.type === 0 && data.data === 'peer-ws') ws = true;
      if (!expectedResponses.length && ws && !downloading) { downloading = true; worker.postMessage('download'); }
      if (data.type === 1) finish(null, Array.from(data.data as Uint8Array));
    };
  }), run);
}

/** Walk the pcapng blocks, checking each packet and collecting the inner traffic seen. */
function analyzeCapture(pcap: number[], expectIpv6: boolean) {
  const bytes = Buffer.from(pcap);
  let interfaces = 0, packets = 0, discoverySource: string | undefined, discoveryPeer: string | undefined;
  const tcpPairs: Array<[string, string]> = [];
  let httpRequests = 0, wsRequests = 0;
  for (let offset = 0; offset < bytes.length;) {
    const type = bytes.readUInt32LE(offset), length = bytes.readUInt32LE(offset + 4);
    assert.ok(length >= 12 && offset + length <= bytes.length);
    if (type === 1) { interfaces++; assert.equal(bytes.readUInt16LE(offset + 8), 101); }
    if (type === 6) {
      packets++;
      const ip = bytes.subarray(offset + 28, offset + 28 + bytes.readUInt32LE(offset + 20));
      const ipv6 = (ip[0] >> 4) === 6;
      const protocol = ip[ipv6 ? 6 : 9];
      if (protocol === 6) {
        assert.equal(ip[0] >> 4, expectIpv6 ? 6 : 4, 'TCP selected the wrong address family');
        const source = ip.subarray(ipv6 ? 8 : 12, ipv6 ? 24 : 16).toString('hex');
        const destination = ip.subarray(ipv6 ? 24 : 16, ipv6 ? 40 : 20).toString('hex');
        tcpPairs.push([source, destination]);
        const ipHeader = ipv6 ? 40 : (ip[0] & 15) * 4;
        const payload = ip.subarray(ipHeader + (ip[ipHeader + 12] >> 4) * 4);
        if (payload.includes('GET /status ')) httpRequests++;
        if (payload.includes('GET /ws ')) wsRequests++;
      }
      if (ipv6 && protocol === 58 && ip[40] === 128) {
        discoverySource = ip.subarray(8, 24).toString('hex');
        assert.equal(ip.subarray(24, 40).toString('hex'), 'ff020000000000000000000000000001');
        assert.equal(ip[7], 1, 'Multicast discovery must stay on the tunnel link');
      }
      if (ipv6 && protocol === 58 && ip[40] === 129) {
        discoveryPeer = ip.subarray(8, 24).toString('hex');
      }
    }
    offset += length;
  }
  return { interfaces, packets, tcpPairs, httpRequests, wsRequests, discoverySource, discoveryPeer };
}

type DeviceFrameState = { fetches: number; loaded: boolean; errors: unknown[] };
type DeviceFrameWindow = typeof window & { deviceFrames: Record<string, DeviceFrameState> };

// Written into each sandboxed frame like a device web interface. It reports what it could reach.
const DEVICE_HTML = `<!doctype html><html><body><script>
(async () => {
  const out = { charger: new URLSearchParams(location.search).get('charger'), origin: self.origin };
  try { localStorage.length; out.storage = 'open'; } catch { out.storage = 'blocked'; }
  try { out.app = top.document.title; } catch { out.app = 'blocked'; }
  out.sibling = 'blocked';
  for (let i = 0; i < top.frames.length; i++) {
    if (top.frames[i] !== window) {
      try { top.frames[i].document.title; out.sibling = 'open'; } catch {}
    }
  }
  const connection = new Promise((resolve) => window.addEventListener('message', (event) => {
    if (event.data && event.data.connection_id) resolve(event.data.connection_id);
  }));
  window.parent.postMessage('webinterface_loaded');
  out.connection = await connection;
  out.fetch = await (await fetch(location.origin + '/status', { headers: { 'X-Connection-Id': out.connection } })).text();
  const xhr = (method, path, body, username, password) => new Promise((resolve) => {
    const request = new XMLHttpRequest();
    request.onloadend = () => resolve(request.status + ' ' + request.responseText);
    request.open(method, path, true, username, password);
    request.send(body);
  });
  out.xhr = await xhr('GET', '/status');
  out.digest = await xhr('POST', location.protocol + '//' + location.host + '/digest', 'retry body', 'test', 'password');
  out.websocket = await new Promise((resolve) => {
    window.addEventListener('message', (event) => { if (typeof event.data === 'string') resolve(event.data); });
    window.parent.postMessage('initIFrame', '*');
  });
  new Image().src = '/api/probe-image';
  try { new WebSocket(location.origin.replace('http', 'ws') + '/api/probe-socket'); } catch {}
  try { navigator.sendBeacon('/api/probe-beacon', 'x'); } catch {}
  await new Promise((resolve) => setTimeout(resolve, 500));
  document.body.dataset.result = JSON.stringify(out);
})();
</script></body></html>`;

function readReconnectState(page: Page) {
  return page.evaluate(() => (window as ReconnectWindow).reconnectState);
}

test.describe('built worker tunnels', () => {
  // Preserve the original sequence, including fresh discovery addresses and
  // firmware changes with the same stored addresses, key ID and key material.
  test.describe.configure({ mode: 'serial' });
  let relay: TestServer | undefined;
  let peer: Awaited<ReturnType<typeof startTunnelPeer>> | undefined;
  let workerFile: string;
  let secret: number[];
  let port: number;
  let previousDiscoverySource: string | undefined;
  const control: RelayControl = { peerPort: 0, autoPeer: 'v4', delayReplacementHandshake: false, probes: [] };

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    peer = await startTunnelPeer();
    control.peerPort = peer.port;
    const tunnel = await createTunnelSecrets();
    workerFile = await findWorkerFile();
    secret = tunnel.secret;
    const baseKeys = { ipv6_supported: true, ...tunnel.keys };
    const server = createTestServer((req, res) => serveRelayRequest(req, res, workerFile, baseKeys, control));
    server.on('upgrade', (req, socket, head) => bridgeToPeer(req, socket, head, control));
    relay = await startTestServer(server, '::');
    port = relay.port;
    previousDiscoverySource = undefined;
  });

  test.afterAll(async () => {
    try {
      if (relay) await stopTestServer(relay);
    } finally {
      await peer?.stop();
    }
  });

  for (const [index, [host, profile, target = profile]] of cases.entries()) {
    test(`${index + 1}: ${profile} -> ${target} over ${host}`, async ({ page }) => {
      control.autoPeer = target;
      const expectIpv6 = target.startsWith('v6');
      const exerciseQueuedFetches = index === 0;
      await page.goto(`http://${host}:${port}/`);
      const pcap = await captureTunnelTraffic(page, { workerFile, profile, secret, expectIpv6, exerciseQueuedFetches });
      const {
        interfaces, packets, tcpPairs, httpRequests, wsRequests, discoverySource, discoveryPeer,
      } = analyzeCapture(pcap, expectIpv6);
      assert.equal(interfaces, 1); assert.ok(packets > 0);
      assert.ok(tcpPairs.length > 0, 'Capture must contain inner TCP traffic');
      assert.ok(httpRequests > 0 && wsRequests > 0, 'Both HTTP and inner WebSocket must use TCP');
      if (profile.startsWith('legacy') || profile === 'v4-loss') {
        assert.equal(discoverySource, undefined, 'Older firmware must not receive IPv6 discovery probes');
      } else {
        assert.ok(discoverySource?.startsWith('fe80000000000000'));
        assert.notEqual(discoverySource, previousDiscoverySource);
        assert.notEqual(discoverySource, 'fd000000000000000000000000000003', 'Saved IPv6 local address must be ignored');
      }
      if (expectIpv6) {
        assert.ok(discoveryPeer?.startsWith('fe80000000000000'));
        assert.notEqual(discoveryPeer, 'fd000000000000000000000000000002', 'Saved IPv6 peer must be ignored');
      }
      const local = expectIpv6 ? discoverySource : '0a7b0103';
      const remote = expectIpv6 ? discoveryPeer : '0a7b0102';
      for (const [source, destination] of tcpPairs) {
        assert.ok((source === local && destination === remote) || (source === remote && destination === local),
          'TCP must use the selected address pair in both directions');
      }
      previousDiscoverySource = discoverySource;
    });
  }

  test('an open IPv6 tunnel recovers after a slow replacement WireGuard handshake', async ({ page }) => {
    test.setTimeout(60_000);
    control.autoPeer = 'v6-discovery';
    await page.goto(`http://127.0.0.1:${port}/`);

    await page.evaluate(({ workerFile, secret }) => {
      const worker = new Worker(`/assets/${workerFile}`, { type: 'module' });
      const state: ReconnectState = { ready: 0, http: [], websocket: 0, errors: [] };
      (window as ReconnectWindow).reconnectState = state;
      worker.onerror = event => state.errors.push(event.message);
      worker.onmessage = ({ data }) => {
        if (data === 'started') worker.postMessage({ type: 4, data: {
          apiBase: '/api', chargerID: 'auto', port: 80, mtu: 1420, secret: new Uint8Array(secret), debugMode: false,
        } });
        if (data === 'ready') {
          state.ready++;
          worker.postMessage('connect');
          worker.postMessage({ type: 2, id: String(state.ready), data: {
            method: 'GET', headers: [], url: `${location.origin}/status`,
          } });
        }
        if (data.type === 0 && data.data === 'peer-ws') state.websocket++;
        if (data.type === 3 && data.data.status === 200 && new TextDecoder().decode(data.data.body) === 'peer-v6') {
          state.http.push(data.id);
        }
        if (data.type === 5 || data.unresolved) state.errors.push(data);
      };
    }, { workerFile, secret });

    await expect.poll(() => readReconnectState(page)).toEqual({ ready: 1, http: ['1'], websocket: 1, errors: [] });
    assert.ok(control.reconnectSocket);
    control.delayReplacementHandshake = true;
    control.reconnectSocket.write(Buffer.from('\x81\x09reconnect', 'latin1'));
    await expect.poll(() => readReconnectState(page), { timeout: 40_000 }).toEqual({
      ready: 2, http: ['1', '2'], websocket: 2, errors: [],
    });
  });

  test('sandboxed device frames reach only their own tunnel', async ({ page }) => {
    test.setTimeout(60_000);
    control.autoPeer = 'v4';
    control.probes = [];
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.evaluate(({ workerFile, secret, deviceHtml }) => {
      const state: Record<string, DeviceFrameState> = {};
      (window as DeviceFrameWindow).deviceFrames = state;
      // Two profiles so that each frame has its own tunnel to the peer.
      for (const [name, profile] of [['first', 'v4'], ['second', 'legacy']]) {
        const status: DeviceFrameState = state[name] = { fetches: 0, loaded: false, errors: [] };
        const worker = new Worker(`/assets/${workerFile}`, { type: 'module' });
        const iframe = document.createElement('iframe');
        iframe.name = name;
        iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals allow-downloads');
        document.body.append(iframe);
        let port: MessagePort | undefined;
        const pending = new Map<string, number>();
        window.addEventListener('message', (event) => {
          if (event.source !== iframe.contentWindow || event.origin !== 'null' || event.data?.type !== 'device_frame_ready') return;
          const channel = new MessageChannel();
          port = channel.port1;
          port.onmessage = ({ data }) => {
            if (data.type === 'fetch') {
              status.fetches++;
              const url = new URL(data.url, location.origin);
              if (data.username) { url.username = data.username; url.password = data.password ?? ''; }
              const id = crypto.randomUUID();
              pending.set(id, data.id);
              worker.postMessage({ type: 2, id, data: {
                method: data.method, headers: data.headers, body: data.body, url: data.username ? url.href : data.url,
              } });
            } else if (data.type === 'connect') {
              worker.postMessage('connect');
            } else if (data.type === 'loaded') {
              status.loaded = true;
            }
          };
          iframe.contentWindow!.postMessage({ type: 'device_frame_attach' }, '*', [channel.port2]);
          port.postMessage({ type: 'document', html: deviceHtml });
        });
        worker.onerror = (event) => status.errors.push(event.message);
        worker.onmessage = ({ data }) => {
          if (data === 'started') {
            worker.postMessage({ type: 4, data: {
              apiBase: '/api', chargerID: profile, port: 80, mtu: 1420, secret: new Uint8Array(secret), debugMode: false,
            } });
          } else if (data === 'ready') {
            iframe.src = `/device-frame.html?charger=${name}`;
          } else if (data.type === 3) {
            port?.postMessage({ type: 'response', id: pending.get(data.id), response: data.data });
          } else if (data.type === 0) {
            port?.postMessage({ type: 'websocket', data: data.data });
          } else if (data.type === 5 || data.unresolved) {
            status.errors.push(data);
          }
        };
      }
    }, { workerFile, secret, deviceHtml: DEVICE_HTML });

    for (const name of ['first', 'second']) {
      const body = page.frameLocator(`iframe[name="${name}"]`).locator('body');
      await expect(body).toHaveAttribute('data-result', /.+/, { timeout: 30_000 });
      expect(JSON.parse(await body.getAttribute('data-result') ?? '')).toEqual({
        charger: name, origin: 'null', storage: 'blocked', app: 'blocked', sibling: 'blocked',
        connection: 'device-frame', fetch: 'peer-v4', xhr: '200 peer-v4', digest: '200 authenticated', websocket: 'peer-ws',
      });
    }
    expect(await page.evaluate(() => (window as DeviceFrameWindow).deviceFrames)).toEqual({
      first: { fetches: 3, loaded: true, errors: [] },
      second: { fetches: 3, loaded: true, errors: [] },
    });
    expect(control.probes, 'Device frames must not reach the network directly').toEqual([]);
  });
});
