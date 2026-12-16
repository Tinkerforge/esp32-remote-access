import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import sodium from 'libsodium-wrappers';

export const dist = new URL('../dist/', import.meta.url);

export type TunnelKeys = { charger_pub: string; web_private: number[]; psk: number[] };
export type TestServer = { server: Server; sockets: Set<Duplex>; port: number };

export async function findWorkerFile() {
  const workerFile = (await readdir(new URL('assets/', dist))).find(name => /^worker-.*\.js$/.test(name));
  assert.ok(workerFile, 'Build the frontend first');
  return workerFile;
}

function base64Key(fill: number) {
  return sodium.to_base64(new Uint8Array(32).fill(fill), sodium.base64_variants.ORIGINAL);
}

function seal(text: string, publicKey: Uint8Array) {
  return Array.from(sodium.crypto_box_seal(new TextEncoder().encode(text), publicKey));
}

/** Create a browser secret and the fixed tunnel key material sealed for it. */
export async function createTunnelSecrets(): Promise<{ secret: number[]; keys: TunnelKeys }> {
  await sodium.ready;
  const secret = sodium.randombytes_buf(32);
  const publicKey = sodium.crypto_scalarmult_base(secret);
  return {
    secret: Array.from(secret),
    keys: {
      charger_pub: sodium.to_base64(sodium.crypto_scalarmult_base(new Uint8Array(32).fill(2)), sodium.base64_variants.ORIGINAL),
      web_private: seal(base64Key(1), publicKey),
      psk: seal(base64Key(3), publicKey),
    },
  };
}

export function createTestServer(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  return createServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) { res.statusCode = 500; res.end(String(error)); }
  });
}

export async function startTestServer(server: Server, host: string): Promise<TestServer> {
  const sockets = new Set<Duplex>();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, sockets, port: address.port };
}

export async function stopTestServer({ server, sockets }: TestServer) {
  for (const socket of sockets) socket.destroy();
  if (server.listening) {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

export function sendJson(res: ServerResponse, body: unknown) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

export function isAssetPath(path: string) {
  return path.startsWith('/assets/') && !path.includes('..');
}

export async function serveAsset(res: ServerResponse, path: string, prefix = '') {
  res.setHeader('Content-Type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
  const asset = await readFile(new URL(path.slice(1), dist));
  if (prefix) res.write(prefix);
  res.end(asset);
}

export function serveTestPage(res: ServerResponse, title: string) {
  res.setHeader('Content-Type', 'text/html');
  res.end(`<!doctype html><title>${title}</title>`);
}
