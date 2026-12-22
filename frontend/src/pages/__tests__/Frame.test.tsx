import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { gzipSync } from 'node:zlib';
import { DecompressionStream } from 'node:stream/web';
import sodium from 'libsodium-wrappers';
import { Base64 } from 'js-base64';
import { Frame, toFetchMessage } from '../Frame';
import { showAlert } from '../../components/Alert';
import { Footer, connectedDeviceNote } from '../../components/Footer';
import { fetchClient, isActiveAccountValid, onActiveAccountInvalidated } from '../../utils';
import { reloadPage } from '../../navigation';
import { MessageType, type DeviceFrameCommand, type DeviceFrameRequest, type Message } from '../../types';
import type { components } from '../../schema';

vi.unmock('@preact/signals');

const { route, params, worker } = vi.hoisted(() => ({
  route: vi.fn(),
  params: { device: 'device-1', path: '' },
  worker: {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    instances: [] as { onmessage: ((e: MessageEvent) => void) | null }[],
  },
}));

vi.mock('preact-iso', () => ({
  useLocation: () => ({ route }),
  useRoute: () => ({ params }),
}));

vi.mock('../../accounts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../accounts')>(),
  activeAccount: { id: 'account-1' },
}));

vi.mock('../../worker?worker', () => ({
  default: class {
    postMessage = worker.postMessage;
    terminate = worker.terminate;
    onmessage: ((e: MessageEvent) => void) | null = null;
    constructor() {
      worker.instances.push(this);
    }
  },
}));

function confirmWorkerClosed() {
  worker.instances[worker.instances.length - 1]?.onmessage?.(new MessageEvent('message', { data: 'closed' }));
}

type ChargerInfo = components['schemas']['ChargerInfo'];

const info: ChargerInfo = {
  id: 'device-1',
  name: null,
  note: 'encrypted-note',
  configured_port: 80,
  connected: true,
  firmware_version: '2.0.0',
  mtu: 1240,
};

function View({ device = 'device-1' }: { device?: string }) {
  return <><Frame key={device} /><Footer /></>;
}

describe('connected device note', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    worker.instances.length = 0;
    params.device = 'device-1';
    connectedDeviceNote.value = '';
    vi.stubGlobal('navigator', {
      serviceWorker: { addEventListener: vi.fn() },
    });
    vi.mocked(fetchClient.POST).mockResolvedValue({ data: info, response: new Response() });
    vi.mocked(Base64.toUint8Array).mockReturnValue(new Uint8Array([1, 2, 3]));
    (sodium.crypto_box_seal_open as Mock).mockReturnValue(new TextEncoder().encode('Support: Müller\nDebugging device'));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('loads and decrypts the note on a direct device visit and clears it on exit', async () => {
    const { unmount } = render(<View />);

    expect(await screen.findByText('Support: Müller')).toBeInTheDocument();
    expect(fetchClient.POST).toHaveBeenCalledWith('/charger/info', { body: { charger: 'device-1' } });
    expect(Base64.toUint8Array).toHaveBeenCalledWith('encrypted-note');
    expect(screen.queryByText(/Debugging device/)).not.toBeInTheDocument();

    unmount();
    expect(connectedDeviceNote.value).toBe('');
    expect(worker.postMessage).toHaveBeenCalledWith('close');
    confirmWorkerClosed();
    expect(worker.terminate).toHaveBeenCalled();
  });

  it.each([null, '', undefined])('keeps the footer links without a note (%s)', async (note) => {
    vi.mocked(fetchClient.POST).mockResolvedValue({ data: { ...info, note }, response: new Response() });
    const { container } = render(<View />);

    await waitFor(() => expect(fetchClient.POST).toHaveBeenCalled());
    expect(container.querySelector('.footer-device-note')).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(3);
    expect(sodium.crypto_box_seal_open).not.toHaveBeenCalled();
  });

  it('shows the existing invalid-key message if the note cannot be decrypted', async () => {
    vi.mocked(sodium.crypto_box_seal_open).mockImplementation(() => { throw new Error('invalid key'); });
    render(<View />);

    expect(await screen.findByText('invalid_key')).toBeInTheDocument();
    expect(route).not.toHaveBeenCalled();
  });

  it('clears the old note when switching to a device without a note', async () => {
    const { rerender } = render(<View />);
    await screen.findByText('Support: Müller');

    vi.mocked(fetchClient.POST).mockResolvedValue({ data: { ...info, id: 'device-2', note: null }, response: new Response() });
    params.device = 'device-2';
    rerender(<View device="device-2" />);

    await waitFor(() => expect(fetchClient.POST).toHaveBeenCalledWith('/charger/info', { body: { charger: 'device-2' } }));
    expect(screen.queryByText('Support: Müller')).not.toBeInTheDocument();
    expect(connectedDeviceNote.value).toBe('');
  });

  it('ignores a device-info response that arrives after leaving the device', async () => {
    let resolveInfo!: (value: Awaited<ReturnType<typeof fetchClient.POST>>) => void;
    vi.mocked(fetchClient.POST).mockReturnValue(new Promise(resolve => { resolveInfo = resolve; }));
    const { unmount } = render(<View />);
    await waitFor(() => expect(fetchClient.POST).toHaveBeenCalled());

    unmount();
    await act(async () => {
      resolveInfo({ data: info, response: new Response() });
    });

    expect(connectedDeviceNote.value).toBe('');
    expect(sodium.crypto_box_seal_open).not.toHaveBeenCalled();
  });

  it('closes the tunnel once the account is invalidated', async () => {
    const { container } = render(<View />);
    await screen.findByText('Support: Müller');

    const invalidate = vi.mocked(onActiveAccountInvalidated).mock.lastCall![0];
    act(() => invalidate());

    expect(worker.postMessage).toHaveBeenCalledWith('close');
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('about:blank');

    confirmWorkerClosed();
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('terminates a worker that does not confirm the close', async () => {
    render(<View />);
    await screen.findByText('Support: Müller');
    vi.useFakeTimers();

    try {
      act(() => vi.mocked(onActiveAccountInvalidated).mock.lastCall![0]());
      expect(worker.terminate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2000);
      expect(worker.terminate).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not connect when the stored session changes while loading', async () => {
    let resolveInfo!: (value: Awaited<ReturnType<typeof fetchClient.POST>>) => void;
    vi.mocked(fetchClient.POST).mockReturnValue(new Promise(resolve => { resolveInfo = resolve; }));
    render(<View />);
    await waitFor(() => expect(fetchClient.POST).toHaveBeenCalled());

    vi.mocked(isActiveAccountValid).mockReturnValue(false);
    try {
      await act(async () => {
        resolveInfo({ data: info, response: new Response() });
      });
    } finally {
      vi.mocked(isActiveAccountValid).mockReturnValue(true);
    }

    expect(worker.instances).toHaveLength(0);
    expect(connectedDeviceNote.value).toBe('');
  });

  it('does not connect when the account is invalidated while loading', async () => {
    let resolveInfo!: (value: Awaited<ReturnType<typeof fetchClient.POST>>) => void;
    vi.mocked(fetchClient.POST).mockReturnValue(new Promise(resolve => { resolveInfo = resolve; }));
    render(<View />);
    await waitFor(() => expect(fetchClient.POST).toHaveBeenCalled());

    vi.mocked(onActiveAccountInvalidated).mock.lastCall![0]();
    await act(async () => {
      resolveInfo({ data: info, response: new Response() });
    });

    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(connectedDeviceNote.value).toBe('');
  });
});

type WorkerInstance = { onmessage: ((e: MessageEvent) => void) | null };

function fromWorker(instance: WorkerInstance, data: unknown) {
  act(() => instance.onmessage?.(new MessageEvent('message', { data })));
}

function body(text: string) {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}

describe('sandboxed device frame', () => {
  let ports: MessagePort[];

  beforeEach(() => {
    vi.clearAllMocks();
    worker.instances.length = 0;
    params.device = 'device-1';
    params.path = '';
    ports = [];
    vi.mocked(fetchClient.POST).mockResolvedValue({ data: { ...info, note: null }, response: new Response() });
    vi.mocked(fetchClient.GET).mockResolvedValue({ data: undefined, response: new Response(null, { status: 404 }) } as never);
  });

  afterEach(() => {
    for (const port of ports) port.close();
    cleanup();
    vi.unstubAllGlobals();
  });

  async function connect() {
    const view = render(<View />);
    await waitFor(() => expect(worker.instances).toHaveLength(1));
    const instance = worker.instances[0];
    fromWorker(instance, 'started');
    fromWorker(instance, 'ready');
    const iframe = view.container.querySelector('iframe')!;
    return { ...view, instance, iframe };
  }

  // Each navigation of the frame creates a new window.
  function spyOnFrame(iframe: HTMLIFrameElement) {
    const target = iframe.contentWindow!;
    return (vi.isMockFunction(target.postMessage) ? target.postMessage : vi.spyOn(target, 'postMessage').mockImplementation(() => {})) as Mock;
  }

  function announce(iframe: HTMLIFrameElement, init: MessageEventInit = {}) {
    const post = spyOnFrame(iframe);
    post.mockClear();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'device_frame_ready' }, origin: 'null', source: iframe.contentWindow, ...init,
      }));
    });
    const call = post.mock.calls[post.mock.calls.length - 1];
    if (!call) return undefined;
    const port = (call[2] as MessagePort[])[0];
    ports.push(port);
    const commands: DeviceFrameCommand[] = [];
    port.onmessage = (event) => commands.push(event.data);
    return { port, commands, send: (request: DeviceFrameRequest) => port.postMessage(request) };
  }

  function workerFetches() {
    return worker.postMessage.mock.calls.map(([message]) => message as Message).filter((message) => message?.type === MessageType.Fetch);
  }

  it('isolates the device interface in a sandbox without the origin of the application', async () => {
    const { iframe } = await connect();

    const sandbox = iframe.getAttribute('sandbox')!.split(' ');
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');
    expect(sandbox).not.toContain('allow-popups');
    expect(sandbox).not.toContain('allow-top-navigation');
    expect(iframe.getAttribute('src')).toBe('/device-frame.html?charger=device-1');
  });

  it('loads the cached web interface of the firmware into the frame', async () => {
    vi.stubGlobal('DecompressionStream', DecompressionStream);
    vi.mocked(fetchClient.GET).mockResolvedValue({
      data: new Response(gzipSync('<p>cached</p>')).body,
      response: new Response(null, { status: 200 }),
    } as never);
    const { iframe } = await connect();

    const frame = announce(iframe)!;
    expect(iframe.contentWindow!.postMessage).toHaveBeenCalledWith({ type: 'device_frame_attach' }, '*', [frame.port]);
    await waitFor(() => expect(frame.commands).toEqual([{ type: 'document', html: '<p>cached</p>' }]));
    expect(fetchClient.GET).toHaveBeenCalledWith('/webinterface', expect.objectContaining({
      params: { query: { charger: 'device-1' } }, parseAs: 'stream',
    }));
    expect(workerFetches()).toEqual([]);
  });

  it('loads the web interface from the device without a cached copy', async () => {
    const { instance, iframe } = await connect();

    const frame = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    const [request] = workerFetches();
    expect(request.data).toEqual({ method: 'GET', headers: [], url: '/' });

    fromWorker(instance, { type: MessageType.FetchResponse, id: request.id, data: { status: 200, statusText: 'OK', headers: [], body: body('<p>device</p>') } });
    await waitFor(() => expect(frame.commands).toEqual([{ type: 'document', html: '<p>device</p>' }]));
  });

  it('ignores announcements that are not from its sandboxed frame', async () => {
    const { iframe } = await connect();

    expect(announce(iframe, { origin: location.origin })).toBeUndefined();
    expect(announce(iframe, { source: window })).toBeUndefined();
    expect(announce(iframe, { data: { type: 'other' } })).toBeUndefined();
  });

  it('forwards requests of the frame through the tunnel and returns the responses', async () => {
    const { instance, iframe } = await connect();
    const frame = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    worker.postMessage.mockClear();

    frame.send({ type: 'fetch', id: 7, method: 'PUT', url: '/evse/config?x=1', headers: [['content-type', 'application/json']] });
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    const [request] = workerFetches();
    expect(request.data).toEqual({ method: 'PUT', url: '/evse/config?x=1', headers: [['content-type', 'application/json']], body: undefined });

    const response = { status: 200, statusText: 'OK', headers: [['content-type', 'text/plain']], body: body('done') };
    fromWorker(instance, { type: MessageType.FetchResponse, id: request.id, data: response });
    await waitFor(() => expect(frame.commands).toContainEqual({ type: 'response', id: 7, response: expect.objectContaining({ status: 200 }) }));
  });

  it('answers invalid requests of the frame without forwarding them', async () => {
    const { iframe } = await connect();
    const frame = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    worker.postMessage.mockClear();

    frame.send({ type: 'fetch', id: 1, method: 'GET', url: 'https://example.com/', headers: [] });
    frame.send({ type: 'fetch', id: 2, method: 'GET', url: '//example.com/', headers: [] });
    frame.send({ type: 'fetch', id: 3, method: 'GET /x', url: '/', headers: [] });
    frame.send({ type: 'fetch', id: 4, method: 'GET', url: '/', headers: [['a']] } as never);

    await waitFor(() => expect(frame.commands.filter((command) => command.type === 'response')).toEqual([
      { type: 'response', id: 1 }, { type: 'response', id: 2 }, { type: 'response', id: 3 }, { type: 'response', id: 4 },
    ]));
    expect(workerFetches()).toEqual([]);
  });

  it('passes the inner WebSocket between the worker and the frame', async () => {
    const { instance, iframe } = await connect();
    const frame = announce(iframe)!;

    frame.send({ type: 'connect' });
    frame.send({ type: 'pause' });
    await waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith('pauseWS'));
    expect(worker.postMessage).toHaveBeenCalledWith('connect');

    fromWorker(instance, { type: MessageType.Websocket, data: '{"topic":"x"}\n' });
    await waitFor(() => expect(frame.commands).toContainEqual({ type: 'websocket', data: '{"topic":"x"}\n' }));
  });

  it('hides the spinner once the device document is written', async () => {
    const { iframe } = await connect();
    expect(iframe.hidden).toBe(true);
    const frame = announce(iframe)!;

    frame.send({ type: 'loaded' });
    await waitFor(() => expect(iframe.hidden).toBe(false));
  });

  it('leaves the device when the frame asks for it', async () => {
    const { iframe } = await connect();
    const frame = announce(iframe)!;

    frame.send({ type: 'close' });
    await waitFor(() => expect(route).toHaveBeenCalledWith('/devices'));
  });

  it('loads other device pages into a new frame document and reloads for application links', async () => {
    const { instance, iframe } = await connect();
    const frame = announce(iframe)!;

    frame.send({ type: 'navigate', path: '/recovery' });
    await waitFor(() => expect(iframe.getAttribute('src')).toBe('/device-frame.html'));
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    worker.postMessage.mockClear();

    const next = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    expect(workerFetches()[0].data).toEqual({ method: 'GET', headers: [], url: '/recovery' });
    expect(fetchClient.GET).toHaveBeenCalledTimes(1);

    next.send({ type: 'navigate', path: '/devices/device-1' });
    await waitFor(() => expect(reloadPage).toHaveBeenCalled());
    fromWorker(instance, 'ready');
    expect(iframe.getAttribute('src')).toBe('/device-frame.html');
  });

  it('ignores requests from a previous document of the frame', async () => {
    const { instance, iframe } = await connect();
    const first = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(1));
    const second = announce(iframe)!;
    await waitFor(() => expect(workerFetches()).toHaveLength(2));
    worker.postMessage.mockClear();

    first.send({ type: 'close' });
    first.send({ type: 'fetch', id: 1, method: 'GET', url: '/', headers: [] });
    second.send({ type: 'pause' });
    await waitFor(() => expect(worker.postMessage).toHaveBeenCalledWith('pauseWS'));
    expect(route).not.toHaveBeenCalled();
    expect(workerFetches()).toEqual([]);

    fromWorker(instance, { type: MessageType.Websocket, data: 'event' });
    await waitFor(() => expect(second.commands).toContainEqual({ type: 'websocket', data: 'event' }));
    expect(first.commands).not.toContainEqual({ type: 'websocket', data: 'event' });
  });

  it('opens links to other websites in a new window', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const { iframe } = await connect();
    const frame = announce(iframe)!;

    frame.send({ type: 'open', url: `${location.origin}/devices` });
    frame.send({ type: 'open', url: 'javascript:alert(1)' });
    frame.send({ type: 'open', url: 'https://docs.example.com/manual' });
    await waitFor(() => expect(open).toHaveBeenCalled());
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith('https://docs.example.com/manual', '_blank', 'noopener,noreferrer');
  });

  it('opens the token page for this account without leaving the device', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    const { iframe } = await connect();
    const frame = announce(iframe)!;
    const src = iframe.src;

    frame.send({ type: 'navigate', path: '/tokens' });
    await waitFor(() => expect(open).toHaveBeenCalledWith(`${location.origin}/tokens?account=account-1`, '_blank', 'noopener,noreferrer'));
    expect(iframe.src).toBe(src);
    expect(route).not.toHaveBeenCalled();
  });

  it('reports a failed download without closing the tunnel', async () => {
    const { iframe } = await connect();
    const frame = announce(iframe)!;

    frame.send({ type: 'download_failed' });
    await waitFor(() => expect(showAlert).toHaveBeenCalledWith('chargers.download_failed', 'danger'));
    expect(route).not.toHaveBeenCalled();
  });

  it('switches the page of the device interface for the native app', async () => {
    const { iframe } = await connect();
    const frame = announce(iframe)!;

    act(() => window.switchTo('#evse'));
    await waitFor(() => expect(frame.commands).toContainEqual({ type: 'hash', hash: '#evse' }));
  });

  it('stops listening to the frame when leaving the device', async () => {
    const { iframe, unmount } = await connect();
    const frame = announce(iframe)!;

    unmount();
    expect(worker.postMessage).toHaveBeenCalledWith('close');
    worker.postMessage.mockClear();
    frame.send({ type: 'pause' });
    frame.send({ type: 'fetch', id: 1, method: 'GET', url: '/', headers: [] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(frame.commands).toEqual([]);
  });
});

describe('toFetchMessage', () => {
  it('adds credentials to the URL for the worker', () => {
    expect(toFetchMessage({ method: 'GET', url: '/credential_check', headers: [], username: 'user', password: 'p@ss:word' })).toEqual({
      method: 'GET', headers: [], body: undefined, url: `${location.protocol}//user:p%40ss%3Aword@${location.host}/credential_check`,
    });
  });

  it('passes the request body', () => {
    const requestBody = body('{}');
    expect(toFetchMessage({ method: 'PUT', url: '/config', headers: [], body: requestBody })?.body).toBe(requestBody);
  });

  it('only accepts paths on the device', () => {
    expect(toFetchMessage({ method: 'GET', url: '/a\\b', headers: [] })).toBeNull();
    expect(toFetchMessage({ method: 'GET', url: 'status', headers: [] })).toBeNull();
    expect(toFetchMessage({ method: 'GET', url: '/status', headers: [], body: 'text' as never })).toBeNull();
  });
});
