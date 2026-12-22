import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceFetchRequest, DeviceFrameCommand, DeviceFrameRequest, ResponseMessage } from '../types';

let attach: (port: MessagePort) => void;
let channel: MessageChannel;
let requests: DeviceFrameRequest[];

function reply(id: number, response?: Partial<ResponseMessage>) {
    const command: DeviceFrameCommand = {
        type: 'response',
        id,
        response: response && { status: 200, statusText: 'OK', headers: [], body: new ArrayBuffer(0), ...response },
    };
    channel.port2.postMessage(command);
}

function command(command: DeviceFrameCommand) {
    channel.port2.postMessage(command);
}

async function nextFetch() {
    await vi.waitFor(() => expect(requests.some((request) => request.type === 'fetch')).toBe(true));
    const index = requests.findIndex((request) => request.type === 'fetch');
    return requests.splice(index, 1)[0] as DeviceFetchRequest;
}

function text(value: string) {
    return new TextEncoder().encode(value).buffer as ArrayBuffer;
}

function decode(body?: ArrayBuffer) {
    return body ? new TextDecoder().decode(body) : undefined;
}

describe('device frame', () => {
    beforeAll(async () => {
        ({ attach } = await import('../deviceFrame'));
    });

    beforeEach(() => {
        requests = [];
        channel = new MessageChannel();
        channel.port2.onmessage = (event) => requests.push(event.data);
        attach(channel.port1);
    });

    afterEach(() => {
        channel.port1.close();
        channel.port2.close();
        document.body.innerHTML = '';
    });

    describe('fetch', () => {
        it('sends requests for the device through the port', async () => {
            const response = fetch(`${location.origin}/evse/config?x=1`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', 'X-Connection-Id': 'device-frame' },
                body: '{"a":1}',
            });

            const request = await nextFetch();
            expect(request).toMatchObject({ method: 'PUT', url: '/evse/config?x=1', headers: [['content-type', 'application/json']] });
            expect(decode(request.body)).toBe('{"a":1}');

            reply(request.id, { status: 201, statusText: 'Created', headers: [['content-type', 'text/plain']], body: text('saved') });
            const result = await response;
            expect(result.status).toBe(201);
            expect(result.headers.get('content-type')).toBe('text/plain');
            expect(await result.text()).toBe('saved');
        });

        it('resolves relative URLs against the device', async () => {
            void fetch('evse/user_calibration');
            expect((await nextFetch()).url).toBe('/evse/user_calibration');
        });

        it('passes credentials from the URL separately', async () => {
            void fetch(`${location.protocol}//us%20er:p%40ss@${location.host}/credential_check`);
            expect(await nextFetch()).toMatchObject({ url: '/credential_check', username: 'us er', password: 'p@ss' });
        });

        it('fails like the network when the tunnel can not answer', async () => {
            const response = fetch('/status');
            reply((await nextFetch()).id);
            await expect(response).rejects.toThrow(TypeError);
        });

        it('rejects aborted requests and ignores their late responses', async () => {
            const controller = new AbortController();
            const response = fetch('/status', { signal: controller.signal });
            const request = await nextFetch();

            controller.abort();
            await expect(response).rejects.toMatchObject({ name: 'AbortError' });
            reply(request.id, { body: text('late') });
        });

        it('fetches data URLs without the device', async () => {
            const response = await fetch('data:application/octet-stream;base64,AQID');
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
            expect(requests).toEqual([]);
        });
    });

    describe('XMLHttpRequest', () => {
        it('uploads to the device and reports progress', async () => {
            const xhr = new XMLHttpRequest();
            const events: string[] = [];
            xhr.upload.addEventListener('progress', (event) => events.push(`upload ${event.loaded}/${event.total}`));
            xhr.addEventListener('loadend', () => events.push(`loadend ${xhr.readyState} ${xhr.status} ${xhr.responseText}`));
            xhr.onreadystatechange = () => events.push(`state ${xhr.readyState}`);

            xhr.open('POST', '/flash_firmware', true);
            xhr.setRequestHeader('X-Connection-Id', 'device-frame');
            xhr.setRequestHeader('Content-Type', 'application/octet-stream');
            xhr.send(new Uint8Array([1, 2, 3, 4]));

            const request = await nextFetch();
            expect(request).toMatchObject({ method: 'POST', url: '/flash_firmware', headers: [['content-type', 'application/octet-stream']] });
            expect(request.body?.byteLength).toBe(4);

            reply(request.id, { body: text('ok') });
            await vi.waitFor(() => expect(events).toContain(`loadend ${XMLHttpRequest.DONE} 200 ok`));
            expect(events).toEqual(['state 1', 'upload 4/4', 'state 2', 'state 3', 'state 4', 'loadend 4 200 ok']);
        });

        it('passes the credentials given to open', async () => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', `${location.protocol}//${location.host}/credential_check`, true, 'user', 'secret');
            xhr.send();
            expect(await nextFetch()).toMatchObject({ method: 'GET', url: '/credential_check', username: 'user', password: 'secret' });
        });

        it('times out like a browser and ignores the late response', async () => {
            const xhr = new XMLHttpRequest();
            const events: string[] = [];
            xhr.upload.addEventListener('timeout', () => events.push('upload timeout'));
            xhr.addEventListener('timeout', () => events.push('timeout'));
            xhr.addEventListener('load', () => events.push('load'));
            xhr.addEventListener('loadend', () => events.push('loadend'));
            xhr.open('POST', '/flash_firmware');
            xhr.timeout = 10;
            xhr.send('data');

            const request = await nextFetch();
            await vi.waitFor(() => expect(events).toEqual(['upload timeout', 'timeout', 'loadend']));
            expect(xhr.status).toBe(0);
            reply(request.id, { body: text('late') });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(events).toEqual(['upload timeout', 'timeout', 'loadend']);
        });

        it('reports a failed request as an error', async () => {
            const xhr = new XMLHttpRequest();
            const error = new Promise((resolve) => xhr.addEventListener('error', resolve));
            xhr.open('GET', '/status');
            xhr.send();
            reply((await nextFetch()).id);
            await error;
            expect(xhr.readyState).toBe(XMLHttpRequest.DONE);
        });

        it('supports other response types', async () => {
            const xhr = new XMLHttpRequest();
            xhr.responseType = 'json';
            const loaded = new Promise((resolve) => { xhr.onload = resolve; });
            xhr.open('GET', '/info/name');
            xhr.send();
            reply((await nextFetch()).id, { headers: [['content-type', 'application/json']], body: text('{"uid":"abc"}') });
            await loaded;
            expect(xhr.response).toEqual({ uid: 'abc' });
            expect(xhr.getResponseHeader('Content-Type')).toBe('application/json');
        });
    });

    describe('parent window', () => {
        it('connects the inner WebSocket of the device interface', async () => {
            window.parent.postMessage('initIFrame', '*');
            window.parent.postMessage('pauseWS');
            window.parent.postMessage('close');
            await vi.waitFor(() => expect(requests).toEqual([{ type: 'connect' }, { type: 'pause' }, { type: 'close' }]));
        });

        it('gives the device interface a connection ID', async () => {
            const received = new Promise<unknown>((resolve) => window.addEventListener('message', (event) => resolve(event.data), { once: true }));
            window.parent.postMessage('webinterface_loaded');
            expect(await received).toEqual({ connection_id: 'device-frame' });
        });

        it('passes messages of the inner WebSocket to the device interface', async () => {
            const received = new Promise<unknown>((resolve) => window.addEventListener('message', (event) => resolve(event.data), { once: true }));
            command({ type: 'websocket', data: '{"topic":"info/version"}\n' });
            expect(await received).toBe('{"topic":"info/version"}\n');
        });

        it('switches the page of the device interface', async () => {
            command({ type: 'hash', hash: '#evse' });
            await vi.waitFor(() => expect(location.hash).toBe('#evse'));
        });
    });

    describe('links', () => {
        function click(href: string, attributes: Record<string, string> = {}) {
            const link = document.createElement('a');
            link.href = href;
            for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
            link.textContent = 'link';
            document.body.append(link);
            const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
            link.dispatchEvent(event);
            return event;
        }

        it('asks the application to load other pages', async () => {
            expect(click('/devices/device-1').defaultPrevented).toBe(true);
            await vi.waitFor(() => expect(requests).toEqual([{ type: 'navigate', path: '/devices/device-1' }]));
        });

        it('passes the firmware token link to the application', async () => {
            expect(click(`${location.origin}/tokens`, { target: '_blank' }).defaultPrevented).toBe(true);
            await vi.waitFor(() => expect(requests).toEqual([{ type: 'navigate', path: '/tokens' }]));
        });

        it('opens other websites through the application', async () => {
            expect(click('https://docs.example.com/manual', { target: '_blank' }).defaultPrevented).toBe(true);
            await vi.waitFor(() => expect(requests).toEqual([{ type: 'open', url: 'https://docs.example.com/manual' }]));
        });

        it('keeps links within the page', async () => {
            expect(click('#status').defaultPrevented).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(requests).toEqual([]);
        });

        it('downloads files from the device', async () => {
            const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download');
            const clicks = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

            expect(click('evse/user_calibration', { download: 'calibration.json' }).defaultPrevented).toBe(true);
            const request = await nextFetch();
            expect(request.url).toBe('/evse/user_calibration');
            reply(request.id, { body: text('{}') });

            await vi.waitFor(() => expect(clicks).toHaveBeenCalled());
            const link = clicks.mock.contexts[0] as HTMLAnchorElement;
            expect(link.download).toBe('calibration.json');
            expect(link.href).toBe('blob:download');
            createObjectURL.mockRestore();
            clicks.mockRestore();
        });

        it.each([404, 503, undefined])('reports failed downloads without saving a file (status %s)', async (status) => {
            const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:download');
            const error = vi.spyOn(console, 'error').mockImplementation(() => {});
            try {
                click('evse/user_calibration', { download: 'calibration.json' });
                const request = await nextFetch();
                reply(request.id, status === undefined ? undefined : { status, body: text('error') });

                await vi.waitFor(() => expect(requests).toEqual([{ type: 'download_failed' }]));
                expect(createObjectURL).not.toHaveBeenCalled();
            } finally {
                createObjectURL.mockRestore();
                error.mockRestore();
            }
        });
    });
});
