import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Message, MessageType } from '../types';

type Handler = (event: unknown) => void;

describe('service worker', () => {
    let handlers: Map<string, Handler>;
    let cache: Map<string, string>;

    beforeEach(async () => {
        vi.resetModules();
        handlers = new Map();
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
        await import('../sw');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function send(msg: Message) {
        const postMessage = vi.fn();
        handlers.get('message')!({ type: 'message', data: msg, source: { postMessage } });
        return postMessage;
    }

    async function requestSecret(accountId?: string) {
        const postMessage = await send({ type: MessageType.RequestSecret, id: 'request', account_id: accountId, data: null });
        await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
        return (postMessage.mock.calls[0][0] as Message).data;
    }

    it('keeps the secret of every account separate', async () => {
        for (const [accountId, secret] of [['first', 'first-key'], ['second', 'second-key'], [undefined, 'legacy-key']] as [string | undefined, string][]) {
            const postMessage = await send({ type: MessageType.StoreSecret, id: `store-${accountId}`, account_id: accountId, data: secret });
            await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith({
                type: MessageType.StoreSecret, id: `store-${accountId}`, account_id: accountId, data: 'stored',
            }));
        }

        expect(await requestSecret('first')).toBe('first-key');
        expect(await requestSecret('second')).toBe('second-key');
        expect(await requestSecret()).toBe('legacy-key');
        expect(await requestSecret('unknown')).toBeNull();

        await send({ type: MessageType.ClearSecret, account_id: 'first', data: null });
        await vi.waitFor(() => expect(cache.has('secret-key/first')).toBe(false));
        expect(await requestSecret('second')).toBe('second-key');

        await send({ type: MessageType.ClearAllSecrets, data: null });
        await vi.waitFor(() => expect(cache.size).toBe(0));
    });

    function fetchEvent(url: string) {
        const event = { type: 'fetch', request: new Request(url), respondWith: vi.fn() };
        handlers.get('fetch')!(event);
        return event;
    }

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
    });

    it('loads the cached webinterface with the session of the account', async () => {
        vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));

        fetchEvent('https://host/wg-receiver/?charger=device&account=first');
        await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
        expect(vi.mocked(fetch).mock.calls[0][0]).toBe('/api/accounts/first/webinterface?charger=device');
    });
});
