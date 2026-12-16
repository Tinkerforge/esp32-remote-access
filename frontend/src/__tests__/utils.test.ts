import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { reloadPage } from '../navigation';
// Mock argon2-browser early to avoid wasm loading in test environment
vi.mock('argon2-browser', () => ({
  hash: vi.fn(async () => ({ hash: 'MOCK_HASH' })),
  ArgonType: { Argon2id: 2 }
}));

const accountsMock = vi.hoisted(() => ({
  activeAccount: { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' } as { id: string, email: string, loginSalt: string } | null,
  accounts: { value: [] as { id: string, email: string, loginSalt: string, expired?: boolean }[] },
  stored: [] as { id: string, email: string, loginSalt: string }[],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  listeners: [] as ((event: any) => void)[],
}));

vi.mock('../accounts', () => ({
  API_BASE: '/api',
  accountApiBase: (id: string) => `/api/accounts/${id}`,
  get activeAccount() { return accountsMock.activeAccount; },
  accounts: accountsMock.accounts,
  addAccount: vi.fn(),
  expireAccount: vi.fn(),
  loadAccounts: vi.fn(() => accountsMock.stored),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onAccountEvent: (listener: (event: any) => void) => accountsMock.listeners.push(listener),
  switchAccount: vi.fn(),
}));

import { addAccount, expireAccount, switchAccount } from '../accounts';

// We'll load the actual utils implementation (bypassing the broad mock in test-setup)
let utils: typeof import('../utils');
beforeAll(async () => {
  vi.resetModules();
  // Ensure module is not mocked
  vi.doUnmock('../utils');
  utils = await vi.importActual('../utils');
});
import { MessageType } from '../types';

// Helper to create a mock service worker controller
let swListener: ((event: MessageEvent) => void) | undefined;

function withServiceWorker(controller: Partial<ServiceWorker> & { postMessage: (msg: unknown) => void }) {
  const addEventListener = vi.fn((type: string, cb: (event: MessageEvent) => void) => {
    if (type === 'message') {
      swListener = cb;
    }
  });
  const removeEventListener = vi.fn(() => {
    swListener = undefined;
  });

  // Mock getRegistration to return an active service worker
  // The active property should have the postMessage method
  const getRegistration = vi.fn(async () => ({
    active: controller as ServiceWorker,
  }));

  const ready = Promise.resolve({
    active: controller as ServiceWorker,
  } as ServiceWorkerRegistration);

  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      addEventListener,
      removeEventListener,
      getRegistration,
      ready,
    },
    configurable: true,
  });
  return controller;
}

function triggerSWMessage(msg: unknown) {
  if (swListener) {
    swListener({ data: msg } as MessageEvent);
  }
}

describe('utils', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    // Clear service worker listener between tests
    swListener = undefined;
    accountsMock.accounts.value = [];
    accountsMock.stored = [];
    window.localStorage.clear();
  });

  describe('generate_random_bytes', () => {
    it('returns Uint8Array of specified length with random values', () => {
      // Mock crypto.getRandomValues deterministically
      const mockGetRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(arr: T): T => {
        if (arr instanceof Uint8Array) {
          for (let i = 0; i < arr.length; i++) arr[i] = i + 1;
        }
        return arr as T;
      });

        const bytes = utils.generate_random_bytes(5);
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBe(5);
      expect(Array.from(bytes)).toEqual([1,2,3,4,5]);
      expect(mockGetRandomValues).toHaveBeenCalledTimes(1);
    });
  });

  describe('concat_salts', () => {
    it('concatenates provided salt with newly generated random bytes', () => {
      const original = new Uint8Array([9,9,9]);
      // We can't reliably mock the internal generate_random_bytes (same-module reference),
      // just assert structural properties: length and prefix.
      const result = utils.concat_salts(original);
      expect(result).toBeInstanceOf(Uint8Array);
      expect(result.length).toBe(original.length + 24);
      expect(Array.from(result.slice(0, original.length))).toEqual(Array.from(original));
      expect(result.slice(original.length).length).toBe(24);
    });
  });

  describe('Service Worker secret key helpers', () => {
    it('stores the secret of an account in the service worker', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const postMessage = vi.fn((msg: any) => {
        if (msg.type === MessageType.StoreSecret) {
          triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, account_id: msg.account_id, data: "stored" });
        }
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);
      await utils.storeSecretKeyInServiceWorker('account-1', 'abc');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.StoreSecret, id: expect.any(String), account_id: 'account-1', data: 'abc' });
    });

    it('rejects when the service worker fails to store the secret', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const postMessage = vi.fn((msg: any) => {
        triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, data: "error: full" });
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);
      await expect(utils.storeSecretKeyInServiceWorker('account-1', 'abc')).rejects.toMatch(/full/);
    });

    it('requests the secret of an account and ignores unrelated responses', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const postMessage = vi.fn((msg: any) => {
        if (msg.type === MessageType.RequestSecret) {
          triggerSWMessage({ type: MessageType.RequestSecret, id: 'other-request', data: 'wrong' });
          triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, account_id: msg.account_id, data: 'encoded' });
        }
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);

      const key = await utils.getSecretKeyFromServiceWorker('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.RequestSecret, id: expect.any(String), account_id: 'account-1', data: null });
      expect(key).toBe('encoded');
    });

    it('resolves with null when no secret is stored', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const postMessage = vi.fn((msg: any) => {
        triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, data: null });
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);

      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBeNull();
    });

    it('clears the secret of an account via service worker', async () => {
      const postMessage = vi.fn();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);
      await utils.clearSecretKeyFromServiceWorker('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, account_id: 'account-1', data: null });
    });

    it('clears all secrets via service worker', async () => {
      const postMessage = vi.fn();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);
      await utils.clearAllSecretKeysFromServiceWorker();
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearAllSecrets, data: null });
    });
  });

  describe('resetSecret', () => {
    it('nulls secret and pub_key without touching the stored key', async () => {
      const postMessage = vi.fn();
      withServiceWorker({ postMessage });
      utils.resetSecret();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((utils as any).secret).toBeNull();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((utils as any).pub_key).toBeNull();
      await Promise.resolve();
      expect(postMessage).not.toHaveBeenCalled();
    });
  });

  describe('refresh_access_token', () => {
    let logoutSpy: ReturnType<typeof vi.fn>;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function serviceWorkerWithSecret(secret: string | null | undefined) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const postMessage = vi.fn((msg: any) => {
        if (msg.type === MessageType.RequestSecret && secret !== undefined) {
          triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, account_id: msg.account_id, data: secret });
        }
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      withServiceWorker({ postMessage } as any);
      return postMessage;
    }

    function refreshResponds(result: () => unknown) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.fetchClient as any).GET = vi.fn(async (path: string) => {
        if (path === '/auth/jwt_refresh') {
          return result();
        }
        return { error: 'unexpected', response: { status: 500 } };
      });
    }

    beforeEach(async () => {
      window.history.replaceState(null, '', '/');
      accountsMock.activeAccount = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (navigator as any).locks = {
        request: vi.fn((_name: string, cb: () => Promise<unknown>) => cb()),
      };
      const navbar = await import('../components/Navbar');
      logoutSpy = vi.spyOn(navbar, 'logout').mockImplementation(async () => { /* no-op */ }) as unknown as ReturnType<typeof vi.fn>;
    });

    it('sets state to Recovery when on /recovery path', async () => {
      window.history.replaceState(null, '', '/recovery');
      await utils.refresh_access_token();
      expect(utils.loggedIn.value).toBe(utils.AppState.Recovery);
    });

    it('shows the login page when no account is logged in', async () => {
      accountsMock.activeAccount = null;
      utils.loggedIn.value = utils.AppState.Loading;
      await utils.refresh_access_token();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('logs user in on successful refresh when the secret is available', async () => {
      serviceWorkerWithSecret('SGVjcmV0');
      refreshResponds(() => ({ error: null, response: { status: 200 } }));

      await utils.refresh_access_token();
      expect(navigator.locks.request).toHaveBeenCalledWith('refreshLock:account-1', expect.any(Function));
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
      expect(logoutSpy).not.toHaveBeenCalled();
    });

    it('logs out when the secret of the account is missing', async () => {
      serviceWorkerWithSecret(null);
      refreshResponds(() => ({ error: null, response: { status: 200 } }));

      await utils.refresh_access_token();
      expect(logoutSpy).toHaveBeenCalledWith(false);
    });

    it('marks the account as expired and leaves it on refresh failure', async () => {
      const postMessage = serviceWorkerWithSecret(undefined);
      accountsMock.accounts.value = [
        { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' },
        { id: 'account-2', email: 'two@example.com', loginSalt: 'salt' },
      ];
      refreshResponds(() => ({ error: 'unauthorized', response: { status: 401 } }));

      await utils.refresh_access_token();
      expect(expireAccount).toHaveBeenCalledWith('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, account_id: 'account-1', data: null });
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('shows the login page on refresh failure when no other account is usable', async () => {
      serviceWorkerWithSecret(undefined);
      accountsMock.accounts.value = [
        { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' },
        { id: 'account-2', email: 'two@example.com', loginSalt: 'salt', expired: true },
      ];
      utils.loggedIn.value = utils.AppState.Loading;
      refreshResponds(() => ({ error: 'unauthorized', response: { status: 401 } }));

      await utils.refresh_access_token();
      expect(switchAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('treats 502 error as success and keeps user logged in', async () => {
      serviceWorkerWithSecret('ANY');
      refreshResponds(() => ({ error: 'bad_gateway', response: { status: 502 } }));

      await utils.refresh_access_token();
      expect(expireAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it('catch block logs error and keeps the user logged in when the secret exists', async () => {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => { /* no-op */ });
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => { /* no-op */ });
      serviceWorkerWithSecret('test-secret');
      const testError = new Error('Network timeout');
      refreshResponds(() => { throw testError; });
      utils.loggedIn.value = utils.AppState.Loading;

      await utils.refresh_access_token();

      expect(consoleLogSpy).toHaveBeenCalledWith('Failed to refresh access token:', testError);
      expect(consoleErrorSpy).toHaveBeenCalledWith(testError);
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it.each([[''], [null]])('catch block calls logout when the secret is %j', async (secret) => {
      vi.spyOn(console, 'log').mockImplementation(() => { /* no-op */ });
      vi.spyOn(console, 'error').mockImplementation(() => { /* no-op */ });
      serviceWorkerWithSecret(secret);
      refreshResponds(() => { throw new Error('Network timeout'); });

      await utils.refresh_access_token();
      expect(logoutSpy).toHaveBeenCalledWith(false);
    });

    it('catch block calls logout when getSecretKeyFromServiceWorker times out', async () => {
      vi.useFakeTimers();
      vi.spyOn(console, 'log').mockImplementation(() => { /* no-op */ });
      vi.spyOn(console, 'error').mockImplementation(() => { /* no-op */ });
      serviceWorkerWithSecret(undefined);
      refreshResponds(() => { throw new Error('Network timeout'); });

      const refreshPromise = utils.refresh_access_token();
      await vi.advanceTimersByTimeAsync(5000);
      await refreshPromise;

      expect(logoutSpy).toHaveBeenCalledWith(false);
      vi.useRealTimers();
    });

    describe('legacy session migration', () => {
      beforeEach(() => {
        accountsMock.activeAccount = null;
        window.localStorage.setItem('loginSalt', 'legacy-salt');
      });

      it('moves the legacy session and secret to a new account', async () => {
        const postMessage = vi.fn(async (msg: { type: MessageType, id?: string, account_id?: string }) => {
          if (msg.type === MessageType.RequestSecret) {
            triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, data: msg.account_id ? null : 'legacy-key' });
          } else if (msg.type === MessageType.StoreSecret) {
            triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, data: 'stored' });
          }
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        withServiceWorker({ postMessage } as any);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn(async () => ({ data: { id: 'migrated-id' }, response: { status: 200 } }));
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response(JSON.stringify({ id: 'migrated-id', email: 'legacy@example.com', name: 'n', has_old_charger: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        const NodeRequest = globalThis.Request;
        vi.stubGlobal('Request', class extends NodeRequest {
          constructor(input: RequestInfo | URL, init?: RequestInit) {
            super(typeof input === 'string' ? new URL(input, window.location.origin) : input, init);
          }
        });

        await utils.refresh_access_token();
        vi.unstubAllGlobals();

        expect(utils.publicClient.POST).toHaveBeenCalledWith('/auth/migrate_session', { credentials: 'same-origin' });
        expect((fetchSpy.mock.calls[0][0] as Request).url).toContain('/api/accounts/migrated-id/user/me');
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.StoreSecret, account_id: 'migrated-id', data: 'legacy-key' }));
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, account_id: undefined, data: null });
        expect(addAccount).toHaveBeenCalledWith({ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' });
        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      it('drops a legacy session that is no longer valid', async () => {
        const postMessage = serviceWorkerWithSecret('legacy-key');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn(async () => ({ error: 'expired', response: { status: 401 } }));

        await utils.refresh_access_token();

        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, account_id: undefined, data: null });
        expect(addAccount).not.toHaveBeenCalled();
        expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
      });

      it('drops a legacy session without a stored key before consuming it', async () => {
        const postMessage = serviceWorkerWithSecret(null);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn();

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, account_id: undefined, data: null });
        expect(addAccount).not.toHaveBeenCalled();
      });

      it('keeps the legacy session when the service worker does not answer', async () => {
        vi.useFakeTimers();
        const postMessage = serviceWorkerWithSecret(undefined);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn();

        const refreshPromise = utils.refresh_access_token();
        await vi.advanceTimersByTimeAsync(5000);
        await refreshPromise;
        vi.useRealTimers();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(window.localStorage.getItem('loginSalt')).toBe('legacy-salt');
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ClearSecret }));
        expect(addAccount).not.toHaveBeenCalled();
      });

      it('uses an account migrated by another tab', async () => {
        accountsMock.stored = [{ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' }];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (navigator as any).locks.request = vi.fn((_name: string, cb: () => Promise<unknown>) => {
          window.localStorage.removeItem('loginSalt');
          return cb();
        });

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      it('migrates the legacy session when all stored accounts expired', async () => {
        accountsMock.stored = [{ id: 'expired-id', email: 'old@example.com', loginSalt: 'salt', expired: true } as never];
        serviceWorkerWithSecret('legacy-key');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (utils.publicClient as any).POST = vi.fn(async () => ({ error: 'expired', response: { status: 401 } }));

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).toHaveBeenCalled();
        expect(switchAccount).not.toHaveBeenCalled();
        expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
      });
    });
  });

  describe('get_salt & get_salt_for_user', () => {
    it('retrieves a new salt successfully', async () => {
      const sample = [1,2,3];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.publicClient as any).GET = vi.fn(async (path: string) => {
        if (path === '/auth/generate_salt') {
          return { data: sample, response: { status: 200, text: () => Promise.resolve('ok') } };
        }
        return { data: null, response: { status: 404, text: () => Promise.resolve('nf') } };
      });
      const salt = await utils.get_salt();
      expect(Array.from(salt)).toEqual(sample);
    });

    it('throws on failed salt retrieval', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.publicClient as any).GET = vi.fn(async () => ({ data: null, response: { status: 500, text: () => Promise.resolve('err') } }));
      await expect(utils.get_salt()).rejects.toMatch(/Failed to get new salt/);
    });

    it('retrieves login salt for user', async () => {
      const sample = [9,8];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.publicClient as any).GET = vi.fn(async (path: string) => {
        if (path === '/auth/get_login_salt') {
          return { data: sample, error: null };
        }
        return { data: null, error: 'nf' };
      });
      const salt = await utils.get_salt_for_user('user@example.com');
      expect(Array.from(salt)).toEqual(sample);
    });

    it('throws if login salt fetch fails', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.publicClient as any).GET = vi.fn(async () => ({ data: null, error: 'boom' }));
      await expect(utils.get_salt_for_user('x@y.z')).rejects.toMatch(/Failed to get login_salt/);
    });
  });

  describe('generate_hash', () => {
    it('uses argon2-browser hash and returns its hash field', async () => {
      const result = await utils.generate_hash('pw', 'salt', 16);
      expect(result).toBe('MOCK_HASH');
    });
  });

  describe('get_decrypted_secret', () => {
    it('returns early with alert when backend error (smoke path)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (utils.fetchClient as any).GET = vi.fn(async () => ({ data: null, error: 'err', response: { status: 500 } }));
      // We just ensure it does not throw
      await utils.get_decrypted_secret();
    });
  });

  describe('Account events + appReload listener', () => {
    beforeEach(() => {
      vi.mocked(reloadPage).mockClear();
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const emit = (event: any) => accountsMock.listeners.forEach((listener) => listener(event));

    it('shows the login page when all accounts were logged out in another tab', () => {
      utils.loggedIn.value = utils.AppState.LoggedIn;
      emit({ type: 'logout-all' });
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('leaves the active account when it was removed in another tab', () => {
      accountsMock.activeAccount = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
      accountsMock.accounts.value = [{ id: 'account-2', email: 'two@example.com', loginSalt: 'salt' }];
      emit({ type: 'account-removed', accountId: 'account-1' });
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('ignores the removal of other accounts', () => {
      accountsMock.activeAccount = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
      utils.loggedIn.value = utils.AppState.LoggedIn;
      emit({ type: 'account-removed', accountId: 'account-2' });
      expect(switchAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it('reloads a logged out tab when an account was added', () => {
      accountsMock.activeAccount = null;
      emit({ type: 'account-added', accountId: 'account-1' });
      expect(reloadPage).toHaveBeenCalled();
    });

    it('keeps a logged in tab when an account was added', () => {
      accountsMock.activeAccount = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
      utils.loggedIn.value = utils.AppState.LoggedIn;
      emit({ type: 'account-added', accountId: 'account-2' });
      expect(reloadPage).not.toHaveBeenCalled();
    });

    it('reloads a tab that was logged out after loading when an account was added', () => {
      accountsMock.activeAccount = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
      utils.loggedIn.value = utils.AppState.LoggedOut;
      emit({ type: 'account-added', accountId: 'account-1' });
      expect(reloadPage).toHaveBeenCalled();
    });

    it('reloads page on appReload event when threshold exceeded', () => {
      const originalNow = Date.now;
      // Make Date.now large so (now - lastAlive) >= threshold
      Date.now = () => originalNow() + 1000 * 60 * 3;
      window.dispatchEvent(new Event('appReload'));
      expect(reloadPage).toHaveBeenCalled();
      Date.now = originalNow;
    });
  });
});
