import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Message, MessageType } from '../types';

type Handler = (event: unknown) => void;

let handlers: Map<string, Handler>;
let cache: Map<string, string>;

function send(msg: Message) {
    const postMessage = vi.fn();
    handlers.get('message')!({ type: 'message', data: msg, source: { postMessage }, waitUntil: vi.fn() });
    return postMessage;
}

async function answer(msg: Message) {
    const postMessage = send(msg);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    return postMessage.mock.calls[0][0] as Message;
}

async function requestSecret(accountId?: string) {
    return (await answer({ type: MessageType.RequestSecret, id: 'request', account_id: accountId, data: null })).data;
}

async function reserve(accountId: string) {
    return (await answer({ type: MessageType.ReserveSecret, id: 'reserve', account_id: accountId, data: null })).reservation!;
}

async function store(accountId: string, secret: string, reservation?: string) {
    return (await answer({ type: MessageType.StoreSecret, id: 'store', account_id: accountId, reservation, data: secret })).data;
}

async function loadServiceWorker() {
    vi.resetModules();
    handlers = new Map();
    await import('../sw');
}

function fetchEvent(url: string) {
    const event = { type: 'fetch', request: new Request(url), respondWith: vi.fn() };
    handlers.get('fetch')!(event);
    return event;
}

describe('service worker', () => {
    beforeEach(async () => {
        cache = new Map();
        vi.stubGlobal('self', {
            addEventListener: (type: string, cb: Handler) => handlers.set(type, cb),
            location: { origin: 'https://host' },
            clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => []) },
            skipWaiting: vi.fn(),
        });
        vi.stubGlobal('WindowClient', class {});
        vi.stubGlobal('caches', {
            open: vi.fn(async () => ({
                put: async (key: string, response: Response) => { cache.set(key, await response.text()); },
                match: async (key: string) => cache.has(key) ? new Response(cache.get(key)) : undefined,
                delete: async (key: string) => cache.delete(key),
            })),
            delete: vi.fn(async () => { cache.clear(); return true; }),
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
        await loadServiceWorker();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('keeps the secret of every account separate', async () => {
        cache.set('secret-key', 'legacy-key');
        for (const accountId of ['first', 'second']) {
            expect(await answer({ type: MessageType.StoreSecret, id: `store-${accountId}`, account_id: accountId, reservation: await reserve(accountId), data: `${accountId}-key` }))
                .toEqual({ type: MessageType.StoreSecret, id: `store-${accountId}`, account_id: accountId, data: 'stored' });
        }

        expect(await requestSecret('first')).toBe('first-key');
        expect(await requestSecret('second')).toBe('second-key');
        expect(await requestSecret()).toBe('legacy-key');
        expect(await requestSecret('unknown')).toBeNull();

        expect(await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null }))
            .toEqual({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: 'cleared' });
        expect(cache.has('secret-key/first')).toBe(false);
        expect(await requestSecret('second')).toBe('second-key');

        expect((await answer({ type: MessageType.ClearSecret, id: 'legacy', data: null })).data).toBe('cleared');
        expect(await requestSecret()).toBeNull();

        expect((await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null })).data).toBe('cleared');
        expect(cache.size).toBe(0);
    });

    it('confirms deleting a secret that does not exist', async () => {
        expect((await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: 'missing', data: null })).data).toBe('cleared');
        expect((await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null })).data).toBe('cleared');
    });

    it('reports failed deletions', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(caches.delete).mockRejectedValueOnce(new Error('broken'));
        expect((await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null })).data).toBe('error: broken');
    });

    it('keeps the service worker alive until a message is handled', () => {
        const waitUntil = vi.fn();
        handlers.get('message')!({ type: 'message', data: { type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null }, source: { postMessage: vi.fn() }, waitUntil });
        expect(waitUntil).toHaveBeenCalledWith(expect.any(Promise));
    });

    it('rejects writes without a valid reservation', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await store('first', 'first-key')).toMatch(/^error:/);
        expect(await store('first', 'first-key', 'guessed')).toMatch(/^error:/);
        expect(await requestSecret('first')).toBeNull();
    });

    it('rejects a write that was reserved before the secret was deleted', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const reservation = await reserve('first');
        expect(await reserve('first')).toBe(reservation);
        const other = await reserve('second');

        await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null });
        expect(await store('first', 'first-key', reservation)).toMatch(/^error:/);
        expect(await requestSecret('first')).toBeNull();
        expect(await store('second', 'second-key', other)).toBe('stored');

        await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null });
        expect(await store('second', 'second-key', other)).toMatch(/^error:/);
        expect(await requestSecret('second')).toBeNull();
    });

    it('keeps rejecting earlier writes after a restart', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const reservation = await reserve('first');
        await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null });

        await loadServiceWorker();
        expect(await store('first', 'first-key', reservation)).toMatch(/^error:/);
        expect(await store('first', 'first-key', await reserve('first'))).toBe('stored');
    });

    it('applies a deletion after a write that was received before', async () => {
        const reservation = await reserve('first');
        const stored = send({ type: MessageType.StoreSecret, id: 'store', account_id: 'first', reservation, data: 'first-key' });
        const cleared = send({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null });
        await vi.waitFor(() => expect(cleared).toHaveBeenCalled());
        expect(stored).toHaveBeenCalled();
        expect(await requestSecret('first')).toBeNull();
    });

    it('caches token refreshes per account', async () => {
        fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        await Promise.resolve();

        const cached = fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        expect(cached.respondWith).toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);

        fetchEvent('https://host/api/accounts/second/auth/jwt_refresh');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

        fetchEvent('https://host/api/accounts/first/user/logout?logout_all=false');
        fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
        await Promise.resolve();

        fetchEvent('https://host/api/accounts/first/auth/end_session');
        fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    });

    it('loads the cached webinterface with the session of the account', async () => {
        vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));

        fetchEvent('https://host/wg-receiver/?charger=device&account=first');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
        expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/accounts/first/webinterface?charger=device');
    });
});
