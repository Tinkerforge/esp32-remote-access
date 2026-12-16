import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { test, expect, type Page } from '@playwright/test';
import {
  createTestServer, createTunnelSecrets, findWorkerFile, isAssetPath, sendJson, serveAsset, serveTestPage,
  startTestServer, stopTestServer, type TestServer,
} from './worker_helpers';

type ProtocolMessage = {
  type?: number;
  id?: string;
  data?: { status?: number };
  unresolved?: boolean;
  message?: string;
};
type WorkerMessage = ProtocolMessage | string;
type TestWindow = typeof window & {
  reconnectTest: { worker: Worker; messages: WorkerMessage[] };
};
type ReconnectRelay = TestServer & { keyRequests: number; heldKeys?: ServerResponse; tunnels: Duplex[] };

const isProtocolMessage = (message: WorkerMessage): message is ProtocolMessage => typeof message !== 'string';

function acceptWebSocket(req: IncomingMessage, socket: Duplex) {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
}

/** Serve keys and assets, holding back the second key response until the test releases it. */
async function startReconnectRelay(keys: object): Promise<ReconnectRelay> {
  const state: Omit<ReconnectRelay, keyof TestServer> = { keyRequests: 0, tunnels: [] };
  const server = createTestServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/api/charger/get_key') {
      if (++state.keyRequests === 2) state.heldKeys = res;
      else sendJson(res, keys);
    } else if (isAssetPath(path)) {
      await serveAsset(res, path);
    } else {
      serveTestPage(res, 'Worker reconnect test');
    }
  });
  server.on('upgrade', (req, socket) => {
    acceptWebSocket(req, socket);
    // Keep the WG handshake pending so commands must wait for readiness.
    socket.on('data', () => {});
    socket.on('error', () => {});
    state.tunnels.push(socket);
  });
  return Object.assign(state, await startTestServer(server, '127.0.0.1'));
}

function sendCommandsAndFetch(page: Page, commands: string[], id: string) {
  return page.evaluate(({ commands, id }) => {
    const { worker } = (window as TestWindow).reconnectTest;
    for (const command of commands) worker.postMessage(command);
    worker.postMessage({ type: 2, id, data: { method: 'GET', headers: [], url: `${location.origin}/status` } });
  }, { commands, id });
}

async function readProtocolMessages(page: Page) {
  return (await page.evaluate(() => (window as TestWindow).reconnectTest.messages)).filter(isProtocolMessage);
}

test('worker reconnect tolerates iframe traffic while replacement keys load', async ({ page }) => {
  // Exercise the built worker and real Wasm against a local relay fixture.
  // npm run build supplies the assets; no device or database is needed.
  const tunnel = await createTunnelSecrets();
  const workerFile = await findWorkerFile();
  const keys = {
    id: 'reconnect-key', ipv6_supported: false,
    ...tunnel.keys,
    web_address: '10.123.1.3/24', charger_address: '10.123.1.2/32',
  };
  const relay = await startReconnectRelay(keys);

  try {
    await page.goto(`http://127.0.0.1:${relay.port}/`);
    await page.evaluate(({ workerFile, secret }) => {
      const state = {
        messages: [] as WorkerMessage[],
        worker: new Worker(`/assets/${workerFile}`, { type: 'module' }),
      };
      (window as TestWindow).reconnectTest = state;
      state.worker.onerror = event => state.messages.push({ unresolved: true, message: event.message });
      state.worker.onmessage = ({ data }) => {
        state.messages.push(data);
        if (data === 'started') state.worker.postMessage({ type: 4, data: {
          apiBase: '/api', chargerID: 'charger', port: 80, mtu: 1420, secret: new Uint8Array(secret), debugMode: true,
        } });
      };
    }, { workerFile, secret: tunnel.secret });
    await expect.poll(() => relay.tunnels.length, { message: 'initial tunnel' }).toBe(1);
    relay.tunnels[0].destroy();
    await expect.poll(() => !!relay.heldKeys, { message: 'replacement key loading' }).toBe(true);
    await sendCommandsAndFetch(page, ['connect', 'pauseWS', 'connect', 'download'], 'gap');
    await page.waitForFunction(() => (window as TestWindow).reconnectTest.messages.some(message =>
      typeof message !== 'string' && (message.id === 'gap' || message.type === 5 || message.unresolved)));
    let messages = await readProtocolMessages(page);
    expect(messages.filter(message => message.type === 5 || message.unresolved), 'iframe traffic caused a fatal reconnect error').toEqual([]);
    expect(messages.find(message => message.id === 'gap')?.data?.status).toBe(503);
    assert.ok(relay.heldKeys);
    sendJson(relay.heldKeys, keys);
    await expect.poll(() => relay.tunnels.length, { message: 'replacement tunnel' }).toBe(2);
    await sendCommandsAndFetch(page, ['connect', 'pauseWS', 'connect'], 'pending');
    await page.waitForTimeout(50);
    await page.evaluate(() => (window as TestWindow).reconnectTest.worker.postMessage('close'));
    await page.waitForFunction(() => {
      const { messages } = (window as TestWindow).reconnectTest;
      return messages.includes('closed') && messages.some(message => typeof message !== 'string' && message.id === 'pending');
    });
    messages = await readProtocolMessages(page);
    expect(messages.filter(message => message.type === 5 || message.unresolved), 'commands reached an unready or disposed client').toEqual([]);
    expect(messages.find(message => message.id === 'pending')?.data?.status).toBe(503);
    expect(relay.keyRequests).toBe(2);
  } finally {
    await page.evaluate(() => (window as TestWindow).reconnectTest?.worker.terminate()).catch(() => {});
    await stopTestServer(relay);
  }
});
