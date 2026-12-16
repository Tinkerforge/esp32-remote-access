import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import sodium from 'libsodium-wrappers';
import { startTunnelPeer } from './tunnel-peer';

// Playwright starts the encrypted peer automatically. Build the frontend before
// running the browser suite, as for the other built-worker regression tests.
const dist = new URL('../dist/', import.meta.url);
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

test.describe('built worker tunnels', () => {
  // Preserve the original sequence, including fresh discovery addresses and
  // firmware changes with the same stored addresses, key ID and key material.
  test.describe.configure({ mode: 'serial' });
  let server: Server | undefined;
  let peer: Awaited<ReturnType<typeof startTunnelPeer>> | undefined;
  const connections = new Set<Socket>();
  let workerFile: string;
  let secret: number[];
  let port: number;
  let autoPeer = 'v4';
  let previousDiscoverySource: string | undefined;
  let reconnectSocket: Duplex | undefined;
  let delayReplacementHandshake = false;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    peer = await startTunnelPeer();
    await sodium.ready;
    const filename = (await readdir(new URL('assets/', dist))).find(name => /^worker-.*\.js$/.test(name));
    assert.ok(filename, 'Build the frontend first');
    workerFile = filename;
    const secretBytes = sodium.randombytes_buf(32);
    secret = Array.from(secretBytes);
    const publicKey = sodium.crypto_scalarmult_base(secretBytes);
    const seal = (text: string) => Array.from(sodium.crypto_box_seal(new TextEncoder().encode(text), publicKey));
    const baseKeys = {
      ipv6_supported: true,
      charger_pub: sodium.to_base64(sodium.crypto_scalarmult_base(new Uint8Array(32).fill(2)), sodium.base64_variants.ORIGINAL),
      web_private: seal(sodium.to_base64(new Uint8Array(32).fill(1), sodium.base64_variants.ORIGINAL)),
      psk: seal(sodium.to_base64(new Uint8Array(32).fill(3), sodium.base64_variants.ORIGINAL)),
    };
    const relay = createServer(async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname === '/api/charger/get_key') {
          const id = url.searchParams.get('cid');
          assert.ok(id && profiles[id]);
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ...baseKeys, ...profiles[id], id }));
        } else if (url.pathname === '/api/webinterface') {
          switch (url.searchParams.get('charger')) {
            case 'disconnected':
              res.destroy();
              break;
            case 'stalled':
              break;
            case 'invalid-gzip':
              res.end('invalid gzip');
              break;
            default:
              res.setHeader('Content-Type', 'text/html');
              res.end(gzipSync('<p>cached webinterface</p>'));
          }
        } else if (url.pathname === '/sw.js') {
          res.setHeader('Content-Type', 'text/javascript');
          res.end(await readFile(new URL('sw.js', dist)));
        } else if (url.pathname.startsWith('/assets/') && !url.pathname.includes('..')) {
          res.setHeader('Content-Type', url.pathname.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
          const asset = await readFile(new URL(url.pathname.slice(1), dist));
          if (url.pathname === `/assets/${workerFile}`) {
            // The real HTTP and WebSocket flows must work without fast interval polling.
            res.write(`
              const originalSetInterval = self.setInterval.bind(self);
              self.setInterval = (callback, delay, ...args) => {
                if (delay < 100) throw new Error('The tunnel worker started a fast polling interval');
                return originalSetInterval(callback, delay, ...args);
              };
            `);
          }
          res.end(asset);
        } else {
          res.setHeader('Content-Type', 'text/html');
          res.end('<!doctype html><title>Tunnel worker test</title>');
        }
      } catch (error) { res.statusCode = 500; res.end(String(error)); }
    });
    server = relay;
    relay.on('connection', socket => {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
    });
    relay.on('upgrade', (req, socket, head) => {
      const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('key_id');
      if (!id || !profiles[id]) { socket.destroy(); return; }
      const target = id.startsWith('legacy') ? 'v4' : id === 'auto' || id === 'token-fallback' ? autoPeer : id;
      const upstream = connect(peer!.port, '::1', () => {
        upstream.write(`GET /${target} HTTP/1.1\r\n` + req.rawHeaders.reduce((text, header, index) =>
          text + (index % 2 === 0 ? `${header}: ` : `${header}\r\n`), '') + '\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(socket);
        if (id === 'auto') reconnectSocket = socket;
        if (id === 'auto' && delayReplacementHandshake) {
          delayReplacementHandshake = false;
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
    });
    await new Promise<void>((resolve, reject) => {
      relay.once('error', reject);
      relay.listen(0, '::', resolve);
    });
    const address = relay.address();
    assert.ok(address && typeof address !== 'string');
    port = address.port;
    previousDiscoverySource = undefined;
  });

  test.afterAll(async () => {
    try {
      for (const socket of connections) socket.destroy();
      if (server?.listening) {
        await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
      }
    } finally {
      await peer?.stop();
    }
  });

  const cases: Array<[host: string, profile: string, target?: string]> = [
    ['127.0.0.1', 'v4'], ['[::1]', 'v4'], ['[::1]', 'v6'],
    ['[::1]', 'v6-discovery'], ['[::1]', 'v6-discovery'],
    ['[::1]', 'auto', 'v4'], ['[::1]', 'auto', 'v6-discovery'], ['[::1]', 'auto', 'v4'],
    ['[::1]', 'token-fallback', 'v6-discovery'], ['[::1]', 'token-fallback', 'v4'],
    ['127.0.0.1', 'legacy', 'v4'], ['[::1]', 'legacy-token', 'v4'],
    ['127.0.0.1', 'v4-loss'],
  ];
  for (const [index, [host, profile, target = profile]] of cases.entries()) {
    test(`${index + 1}: ${profile} -> ${target} over ${host}`, async ({ page }) => {
      autoPeer = target;
      const expectIpv6 = target.startsWith('v6');
      const exerciseQueuedFetches = index === 0;
      await page.goto(`http://${host}:${port}/`);
      const pcap = await page.evaluate(({ workerFile, profile, secret, expectIpv6, exerciseQueuedFetches }) => new Promise<number[]>((resolve, reject) => {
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
      }), { workerFile, profile, secret, expectIpv6, exerciseQueuedFetches });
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
      for (const [source, destination] of tcpPairs) {
        const local = expectIpv6 ? discoverySource : '0a7b0103';
        const peer = expectIpv6 ? discoveryPeer : '0a7b0102';
        assert.ok((source === local && destination === peer) || (source === peer && destination === local),
          'TCP must use the selected address pair in both directions');
      }
      previousDiscoverySource = discoverySource;
    });
  }

  test('an open IPv6 tunnel recovers after a slow replacement WireGuard handshake', async ({ page }) => {
    test.setTimeout(60_000);
    autoPeer = 'v6-discovery';
    await page.goto(`http://127.0.0.1:${port}/`);
    type ReconnectState = { ready: number; http: string[]; websocket: number; errors: unknown[] };
    type ReconnectWindow = typeof window & { reconnectState: ReconnectState };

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

    const readState = () => page.evaluate(() => (window as ReconnectWindow).reconnectState);
    await expect.poll(readState).toEqual({ ready: 1, http: ['1'], websocket: 1, errors: [] });
    assert.ok(reconnectSocket);
    delayReplacementHandshake = true;
    reconnectSocket.write(Buffer.from('\x81\x09reconnect', 'latin1'));
    await expect.poll(readState, { timeout: 40_000 }).toEqual({
      ready: 2, http: ['1', '2'], websocket: 2, errors: [],
    });
  });

  test('iframe uses cached HTML or falls back to the tunnel', async ({ page }) => {
    const caches = ['disconnected', 'stalled', 'invalid-gzip', 'valid'];
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.evaluate(async ({ workerFile, secret, caches }) => {
      const serviceWorker = navigator.serviceWorker;
      await serviceWorker.register('/sw.js', { type: 'module' });
      if (!serviceWorker.controller) {
        await new Promise<void>(resolve => {
          serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
        });
      }
      const worker = new Worker(`/assets/${workerFile}`, { type: 'module' });
      serviceWorker.addEventListener('message', ({ data }) => {
        if (data.receiver_id === 'test-frame') worker.postMessage(data);
      });
      worker.onmessage = ({ data }) => {
        if (data === 'started') worker.postMessage({ type: 4, data: {
          apiBase: '/api', chargerID: 'legacy', port: 80, mtu: 1240, secret: new Uint8Array(secret), debugMode: true,
        } });
        if (data === 'ready') {
          for (const cache of caches) {
            const iframe = document.createElement('iframe');
            iframe.name = cache;
            iframe.src = `/wg-test-frame/status?charger=${cache}`;
            document.body.append(iframe);
          }
        }
        if (data.type === 3) serviceWorker.controller?.postMessage(data);
      };
    }, { workerFile, secret, caches });
    await Promise.all(caches.map(cache => page.frameLocator(`iframe[name="${cache}"]`)
      .getByText(cache === 'valid' ? 'cached webinterface' : 'peer-v4').waitFor({ timeout: 8000 })));
  });
});
