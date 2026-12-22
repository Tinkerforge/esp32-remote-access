import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { webcrypto } from 'node:crypto';
import { Message, MessageType } from '../types';

type Handler = (event: unknown) => void;

interface StoredRecord {
    version: number,
    wrapping_key: CryptoKey,
    iv: Uint8Array,
    ciphertext: Uint8Array,
    expires_at: number,
}

let handlers: Map<string, Handler>;
let cache: Map<string, string>;
let cacheExists: boolean;

function send(msg: Message) {
    const postMessage = vi.fn();
    handlers.get('message')!({ type: 'message', data: msg, source: { postMessage }, waitUntil: vi.fn() });
    return postMessage;
}

async function answer(msg: Message) {
    const postMessage = send(msg);
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled(), { interval: 5 });
    return postMessage.mock.calls[0][0] as Message;
}

async function requestSecret(accountId?: string) {
    return (await answer({ type: MessageType.RequestSecret, id: 'request', account_id: accountId, accepts_migration_pending: true, data: null })).data;
}

function requestSecretMessage(accountId: string): Message {
    return { type: MessageType.RequestSecret, id: 'request', account_id: accountId, accepts_migration_pending: true, data: null };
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

async function clear(accountId?: string) {
    return (await answer({ type: MessageType.ClearSecret, id: 'clear', account_id: accountId, data: null })).data;
}

const NOW = 1_800_000_000;
const MAX_SESSION_AGE = 60 * 24 * 60 * 60;

function plainRecord(name: string) {
    return JSON.parse(cache.get(name)!) as { key: string, expires_at: number };
}

// Accesses the database of the service worker directly.
async function withDatabase<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('account-secrets', 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore('secrets');
            request.result.createObjectStore('reservations');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        return await new Promise<T>((resolve, reject) => {
            const request = operation(db.transaction('secrets', mode).objectStore('secrets'));
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    } finally {
        db.close();
    }
}

function storedRecord(accountId: string) {
    return withDatabase('readonly', (secrets) => secrets.get(accountId)) as Promise<StoredRecord | undefined>;
}

function putRecord(accountId: string, record: unknown) {
    return withDatabase('readwrite', (secrets) => secrets.put(record, accountId));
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
        cacheExists = false;
        vi.stubGlobal('crypto', webcrypto);
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('self', {
            addEventListener: (type: string, cb: Handler) => handlers.set(type, cb),
            location: { origin: 'https://host', href: 'https://host/sw.js' },
            clients: { claim: vi.fn(async () => {}) },
            skipWaiting: vi.fn(),
        });
        vi.stubGlobal('caches', {
            open: vi.fn(async () => {
                cacheExists = true;
                return {
                    put: async (key: string, response: Response) => { cache.set(key, await response.text()); },
                    match: async (key: string) => cache.has(key) ? new Response(cache.get(key)) : undefined,
                    delete: async (key: string) => cache.delete(key),
                    keys: async () => [...cache.keys()].map((key) => new Request(new URL(key, 'https://host/sw.js'))),
                };
            }),
            has: vi.fn(async () => cacheExists || cache.size > 0),
            delete: vi.fn(async () => { cache.clear(); cacheExists = false; return true; }),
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
        expect(await storedRecord('first')).toBeUndefined();
        expect(await requestSecret('second')).toBe('second-key');

        expect(await clear()).toBe('cleared');
        expect(await requestSecret()).toBeNull();

        expect((await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null })).data).toBe('cleared');
        expect(await storedRecord('second')).toBeUndefined();
        expect(cache.size).toBe(0);
    });

    it('stores only wrapped keys that are bound to their account', async () => {
        await store('first', 'first-key', await reserve('first'));
        await store('second', 'second-key', await reserve('second'));

        const first = (await storedRecord('first'))!;
        expect(first.version).toBe(1);
        expect(first.wrapping_key.extractable).toBe(false);
        expect(first.wrapping_key.algorithm).toMatchObject({ name: 'AES-GCM', length: 256 });
        expect(first.iv).toHaveLength(12);
        expect(new TextDecoder().decode(first.ciphertext)).not.toContain('first-key');
        expect(cache.size).toBe(0);

        const second = (await storedRecord('second'))!;
        expect(second.iv).not.toEqual(first.iv);
        await putRecord('first', second);
        await putRecord('second', first);
        vi.spyOn(console, 'error').mockImplementation(() => {});
        expect(await requestSecret('first')).toBeNull();
        expect(await requestSecret('second')).toBeNull();
        expect(await storedRecord('first')).toBeUndefined();
        expect(await storedRecord('second')).toBeUndefined();
    });

    it('encrypts every write with a new key and IV', async () => {
        const reservation = await reserve('first');
        await store('first', 'first-key', reservation);
        const before = (await storedRecord('first'))!;
        await store('first', 'first-key', reservation);
        const after = (await storedRecord('first'))!;
        expect(after.iv).not.toEqual(before.iv);
        expect(after.wrapping_key).not.toBe(before.wrapping_key);
        expect(await requestSecret('first')).toBe('first-key');
    });

    it('does not fall back to plain text when the secure storage is not available', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.stubGlobal('indexedDB', undefined);
        await loadServiceWorker();

        expect((await answer({ type: MessageType.ReserveSecret, id: 'reserve', account_id: 'first', data: null })).data).toMatch(/^error:/);
        expect(await store('first', 'first-key', 'reservation')).toMatch(/^error:/);
        expect(await requestSecret('first')).toBeNull();
        expect(cache.size).toBe(0);
    });

    it('confirms deleting a secret that does not exist', async () => {
        expect(await clear('missing')).toBe('cleared');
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

        await clear('first');
        expect(await store('first', 'first-key', reservation)).toMatch(/^error:/);
        expect(await requestSecret('first')).toBeNull();
        expect(await store('second', 'second-key', other)).toBe('stored');

        await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null });
        expect(await store('second', 'second-key', other)).toMatch(/^error:/);
        expect(await requestSecret('second')).toBeNull();
    });

    it('keeps secrets and rejects earlier writes after a restart', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        await store('second', 'second-key', await reserve('second'));
        const reservation = await reserve('first');
        await clear('first');

        await loadServiceWorker();
        expect(await requestSecret('second')).toBe('second-key');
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
            expect((await storedRecord('first'))!.expires_at).toBe(NOW + 100);
            expect(await requestSecret('first')).toBe('first-key');

            now = NOW + 100;
            expect(await requestSecret('first')).toBeNull();
            expect(await storedRecord('first')).toBeUndefined();
        });

        it('rejects storing a secret whose session already expired', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            expect(await store('first', 'first-key', await reserve('first'), NOW - 1)).toMatch(/^error:/);
            expect(await storedRecord('first')).toBeUndefined();
        });

        it('rejects invalid records', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            const valid = (await storedRecord('first'))!;
            await putRecord('first', { ...valid, version: 2 });
            await putRecord('second', { ...valid, ciphertext: new Uint8Array(valid.ciphertext.length) });
            await putRecord('third', 'third-key');
            cache.set('secret-key/fourth', '{"key":"fourth-key"}');
            cache.set('secret-key/fifth', '{broken');

            for (const accountId of ['first', 'second', 'third', 'fourth', 'fifth']) {
                expect(await answer(requestSecretMessage(accountId)))
                    .toEqual({ type: MessageType.RequestSecret, id: 'request', account_id: accountId, data: null });
                expect(await storedRecord(accountId)).toBeUndefined();
            }
            expect(cache.size).toBe(0);
        });

        // TODO: Remove after 2027-03-21 together with secrets stored without an expiration.
        it('limits secrets stored without an expiration to the longest possible session', async () => {
            cache.set('secret-key/first', 'first-key');
            expect((await answer(requestSecretMessage('first'))).migration_pending).toBe(true);
            expect(plainRecord('secret-key/first')).toEqual({ key: 'first-key', expires_at: NOW + MAX_SESSION_AGE });

            expect(await store('second', 'second-key', await reserve('second'))).toBe('stored');
            expect((await storedRecord('second'))!.expires_at).toBe(NOW + MAX_SESSION_AGE);

            now = NOW + MAX_SESSION_AGE;
            expect(await answer(requestSecretMessage('first')))
                .toEqual({ type: MessageType.RequestSecret, id: 'request', account_id: 'first', data: null });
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

        it('does not restore a deleted or expired secret when updating its expiration', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('second', 'second-key', await reserve('second'), NOW + 10);
            await clear('first');
            now = NOW + 50;

            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            expect(await updateExpiration('second', NOW + 500)).toBe('updated');
            expect(await storedRecord('first')).toBeUndefined();
            expect(await storedRecord('second')).toBeUndefined();
        });

        it('removes expired and orphaned secrets and reports accounts without a secret', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('expired', 'expired-key', await reserve('expired'), NOW + 10);
            await store('logged-out', 'logged-out-key', await reserve('logged-out'), NOW + 100);
            const pending = await reserve('signing-in');
            cache.set('secret-key', 'legacy-key');

            now = NOW + 50;
            expect(await sweep(['first', 'expired', 'signing-in', 'missing'])).toEqual({ missing: ['expired', 'signing-in', 'missing'], unmigrated: [] });

            expect(await storedRecord('first')).toBeDefined();
            expect(await storedRecord('expired')).toBeUndefined();
            expect(await storedRecord('logged-out')).toBeUndefined();
            expect(cache.size).toBe(0);
            expect(await store('signing-in', 'new-key', pending, NOW + 100)).toBe('stored');
            expect(await store('logged-out', 'logged-out-key', await reserve('logged-out'), NOW + 100)).toBe('stored');
        });

        it('removes reservations of accounts that are no longer logged in', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            const reservation = await reserve('logged-out');
            await sweep([]);
            expect(await store('logged-out', 'logged-out-key', reservation, NOW + 100)).toMatch(/^error:/);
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
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            expect((await answer({ type: MessageType.SweepSecrets, id: 'sweep', data: null })).data).toMatch(/^error:/);
            expect(await requestSecret('first')).toBe('first-key');
        });

        it('removes expired secrets when it is activated', async () => {
            await store('first', 'first-key', await reserve('first'), NOW + 100);
            await store('second', 'second-key', await reserve('second'), NOW + 10);
            cache.set('secret-key/third', JSON.stringify({ key: 'third-key', expires_at: NOW + 10 }));
            cache.set('secret-key/fourth', JSON.stringify({ key: 'fourth-key', expires_at: NOW + 100 }));
            now = NOW + 50;

            const waitUntil = vi.fn();
            handlers.get('activate')!({ type: 'activate', waitUntil });
            await waitUntil.mock.calls[0][0];

            expect(await storedRecord('first')).toBeDefined();
            expect(await storedRecord('second')).toBeUndefined();
            expect([...cache.keys()]).toEqual(['secret-key/fourth']);
        });
    });

    // TODO: Remove after 2027-03-21 together with the plain text secrets.
    describe('migration of plain text secrets', () => {
        let now: number;

        beforeEach(() => {
            now = NOW;
            vi.spyOn(Date, 'now').mockImplementation(() => now * 1000);
        });

        it('moves a plain text secret once the session of its account was refreshed', async () => {
            cache.set('secret-key/first', 'first-key');
            cache.set('secret-reservation/first', 'old-reservation');
            expect(await answer(requestSecretMessage('first')))
                .toEqual({ type: MessageType.RequestSecret, id: 'request', account_id: 'first', data: null, migration_pending: true });

            expect(await updateExpiration('first', NOW + 500)).toBe('updated');

            expect(cache.size).toBe(0);
            expect((await storedRecord('first'))!.expires_at).toBe(NOW + 500);
            expect(await requestSecret('first')).toBe('first-key');
        });

        it('returns the plain text secret to tabs that do not know about the migration', async () => {
            cache.set('secret-key/first', 'first-key');
            expect(await answer({ type: MessageType.RequestSecret, id: 'request', account_id: 'first', data: null }))
                .toEqual({ type: MessageType.RequestSecret, id: 'request', account_id: 'first', data: 'first-key' });
            expect(cache.has('secret-key/first')).toBe(true);
            expect(await storedRecord('first')).toBeUndefined();
        });

        it('keeps the plain text secret until the moved secret is stored', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            cache.set('secret-key/first', JSON.stringify({ key: 'first-key', expires_at: NOW + 100 }));
            vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new Error('interrupted'));

            expect(await updateExpiration('first', NOW + 500)).toBe('error: interrupted');
            expect(cache.has('secret-key/first')).toBe(true);
            expect(await storedRecord('first')).toBeUndefined();

            await loadServiceWorker();
            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            expect(cache.size).toBe(0);
            expect(await requestSecret('first')).toBe('first-key');
        });

        it('keeps the plain text secret if the moved secret can not be read back', async () => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            cache.set('secret-key/first', 'first-key');
            vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new Error('broken'));

            expect(await updateExpiration('first', NOW + 500)).toMatch(/^error:/);
            expect(cache.has('secret-key/first')).toBe(true);
        });

        it('prefers a secret stored by a later sign-in', async () => {
            await store('first', 'new-key', await reserve('first'), NOW + 100);
            cache.set('secret-key/first', 'old-key');

            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            expect(cache.size).toBe(0);
            expect(await requestSecret('first')).toBe('new-key');
        });

        it('removes the plain text secret of an account that signs in again', async () => {
            cache.set('secret-key/first', 'old-key');
            await store('first', 'new-key', await reserve('first'), NOW + 100);
            expect(cache.size).toBe(0);
            expect(await requestSecret('first')).toBe('new-key');
        });

        it('removes the plain text secret on logout', async () => {
            cache.set('secret-key/first', 'first-key');
            cache.set('secret-key/second', 'second-key');
            expect(await clear('first')).toBe('cleared');
            expect([...cache.keys()]).toEqual(['secret-key/second']);

            expect((await answer({ type: MessageType.ClearAllSecrets, id: 'clear-all', data: null })).data).toBe('cleared');
            expect(cache.size).toBe(0);
        });

        it('does not move an expired plain text secret', async () => {
            cache.set('secret-key/first', JSON.stringify({ key: 'first-key', expires_at: NOW + 10 }));
            now = NOW + 50;
            expect(await updateExpiration('first', NOW + 500)).toBe('updated');
            expect(cache.size).toBe(0);
            expect(await storedRecord('first')).toBeUndefined();
        });

        it('reports plain text secrets to the sweep and removes orphaned and obsolete entries', async () => {
            await store('stored', 'stored-key', await reserve('stored'), NOW + 100);
            cache.set('secret-key/stored', 'stale-key');
            cache.set('secret-key/unmigrated', 'unmigrated-key');
            cache.set('secret-key/expired', JSON.stringify({ key: 'expired-key', expires_at: NOW - 1 }));
            cache.set('secret-key/logged-out', 'logged-out-key');
            cache.set('secret-reservation/unmigrated', 'old-reservation');

            expect(await sweep(['stored', 'unmigrated', 'expired'])).toEqual({ missing: ['expired'], unmigrated: ['unmigrated'] });
            expect([...cache.keys()]).toEqual(['secret-key/unmigrated']);

            expect(await updateExpiration('unmigrated', NOW + 500)).toBe('updated');
            expect(await sweep(['stored', 'unmigrated'])).toEqual({ missing: [], unmigrated: [] });
            expect(caches.delete).toHaveBeenCalledWith('secret-cache-v1');
            expect(cacheExists).toBe(false);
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

    it('does not handle requests of device web interfaces', () => {
        const legacyPath = fetchEvent('https://host/wg-receiver/?charger=device&account=first');
        const handler = handlers.get('fetch')!;
        const tagged = { type: 'fetch', request: new Request('https://host/status', { headers: { 'X-Connection-Id': 'receiver' } }), respondWith: vi.fn() };
        handler(tagged);

        expect(legacyPath.respondWith).not.toHaveBeenCalled();
        expect(tagged.respondWith).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
});
