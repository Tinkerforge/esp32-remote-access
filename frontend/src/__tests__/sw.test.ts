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

async function store(accountId: string, secret: string, reservation?: string, expiresAt?: number) {
    return (await answer({ type: MessageType.StoreSecret, id: 'store', account_id: accountId, reservation, expires_at: expiresAt, data: secret })).data;
}

async function updateExpiration(accountId: string, expiresAt: number) {
    return (await answer({ type: MessageType.UpdateSecretExpiration, id: 'update', account_id: accountId, expires_at: expiresAt, data: null })).data;
}

async function sweep(accounts: string[], legacy = false) {
    return (await answer({ type: MessageType.SweepSecrets, id: 'sweep', data: { accounts, legacy } })).data;
}

const NOW = 1_800_000_000;
const MAX_SESSION_AGE = 60 * 24 * 60 * 60;

function storedRecord(name: string) {
    return JSON.parse(cache.get(name)!) as { key: string, expires_at: number };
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
            location: { origin: 'https://host', href: 'https://host/sw.js' },
            clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async () => []) },
            skipWaiting: vi.fn(),
        });
        vi.stubGlobal('WindowClient', class {});
        vi.stubGlobal('caches', {
            open: vi.fn(async () => ({
                put: async (key: string, response: Response) => { cache.set(key, await response.text()); },
                match: async (key: string) => cache.has(key) ? new Response(cache.get(key)) : undefined,
                delete: async (key: string) => cache.delete(key),
                keys: async () => [...cache.keys()].map((key) => new Request(new URL(key, 'https://host/sw.js'))),
            })),
            delete: vi.fn(async () => { cache.clear(); return true; }),
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 200 })));
        await loadServiceWorker();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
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

    describe('expiration', () => {
        let now: number;

        beforeEach(() => {
            now = NOW;
            vi.spyOn(Date, 'now').mockImplementation(() => now * 1000);
        });

        it('never returns a secret after its session expired', async () => {
            expect(await store('first', 'first-key', await reserve('first'), NOW + 100)).toBe('stored');
            expect(storedRecord('secret-key/first')).toEqual({ key: 'first-key', expires_at: NOW + 100 });
            expect(await requestSecret('first')).toBe('first-key');

            now = NOW + 100;
            expect(await requestSecret('first')).toBeNull();
            expect(cache.has('secret-key/first')).toBe(false);
        });

        it('rejects storing a secret whose session already expired', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            expect(await store('first', 'first-key', await reserve('first'), NOW - 1)).toMatch(/^error:/);
            expect(cache.has('secret-key/first')).toBe(false);
        });

        it('rejects invalid records', async () => {
            cache.set('secret-key/first', '{"key":"first-key"}');
            cache.set('secret-key/second', '{broken');
            expect(await requestSecret('first')).toBeNull();
            expect(await requestSecret('second')).toBeNull();
            expect(cache.size).toBe(0);
        });

        // TODO: Remove after 2027-03-21 together with secrets stored without an expiration.
        it('limits secrets stored without an expiration to the longest possible session', async () => {
            cache.set('secret-key/first', 'first-key');
            expect(await requestSecret('first')).toBe('first-key');
            expect(storedRecord('secret-key/first')).toEqual({ key: 'first-key', expires_at: NOW + MAX_SESSION_AGE });

            expect(await store('second', 'second-key', await reserve('second'))).toBe('stored');
            expect(storedRecord('secret-key/second').expires_at).toBe(NOW + MAX_SESSION_AGE);

            now = NOW + MAX_SESSION_AGE;
            expect(await requestSecret('first')).toBeNull();
            expect(await requestSecret('second')).toBeNull();
        });

        it('extends only the secret of the refreshed account', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('second', 'second-key', await reserve('second'), NOW + 100);

            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            now = NOW + 200;
            expect(await requestSecret('first')).toBe('first-key');
            expect(await requestSecret('second')).toBeNull();
        });

        it('does not restore a deleted secret when updating its expiration', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: 'first', data: null });

            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            expect(cache.has('secret-key/first')).toBe(false);
        });

        it('removes expired and orphaned secrets and reports accounts without a secret', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('expired', 'expired-key', await reserve('expired'), NOW + 10);
            await store('logged-out', 'logged-out-key', await reserve('logged-out'), NOW + 100);
            const pending = await reserve('signing-in');
            cache.set('secret-key', 'legacy-key');
            cache.set('unrelated', 'kept');

            now = NOW + 50;
            expect(await sweep(['first', 'expired', 'signing-in', 'missing'])).toEqual({ missing: ['expired', 'signing-in', 'missing'] });

            expect([...cache.keys()].sort()).toEqual([
                'secret-key/first',
                'secret-reservation/expired',
                'secret-reservation/first',
                'secret-reservation/signing-in',
                'unrelated',
            ]);
            expect(await store('signing-in', 'new-key', pending, NOW + 100)).toBe('stored');
        });

        // TODO: Remove after 2027-03-21 together with LEGACY_SECRET_KEY.
        it('keeps the secret from before multi-account support while it can be migrated', async () => {
            cache.set('secret-key', 'legacy-key');
            await sweep([], true);
            expect(await requestSecret()).toBe('legacy-key');

            await sweep([], false);
            expect(cache.has('secret-key')).toBe(false);
        });

        it('rejects invalid sweep messages', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            cache.set('secret-key/first', 'first-key');
            expect((await answer({ type: MessageType.SweepSecrets, id: 'sweep', data: null })).data).toMatch(/^error:/);
            expect(cache.has('secret-key/first')).toBe(true);
        });

        it('removes expired secrets when it is activated', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('second', 'second-key', await reserve('second'), NOW + 10);
            now = NOW + 50;

            const waitUntil = vi.fn();
            handlers.get('activate')!({ type: 'activate', waitUntil });
            await waitUntil.mock.calls[0][0];

            expect(cache.has('secret-key/first')).toBe(true);
            expect(cache.has('secret-key/second')).toBe(false);
        });
    });

    it('keeps the expiration of a cached token refresh', async () => {
        vi.mocked(fetch).mockResolvedValueOnce(Response.json({ refresh_expires_at: 123 }));
        const first = fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        const response = await (first.respondWith.mock.calls[0][0] as Promise<Response>);
        expect(await response.json()).toEqual({ refresh_expires_at: 123 });

        const cached = fetchEvent('https://host/api/accounts/first/auth/jwt_refresh');
        expect(await (cached.respondWith.mock.calls[0][0] as Response).json()).toEqual({ refresh_expires_at: 123 });
        expect(fetch).toHaveBeenCalledTimes(1);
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
