import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { reloadPage } from '../navigation';
// Mock argon2-browser early to avoid wasm loading in test environment
vi.mock('argon2-browser', () => ({
  hash: vi.fn(async () => ({ hash: 'MOCK_HASH' })),
  ArgonType: { Argon2id: 2 }
}));

const accountsMock = vi.hoisted(() => ({
  activeAccount: { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' } as { id: string, email: string, loginSalt: string, session?: string } | null,
  accounts: { value: [] as { id: string, email: string, loginSalt: string, expired?: boolean }[] },
  stored: [] as { id: string, email: string, loginSalt: string, expired?: boolean, session?: string }[],
  listeners: [] as ((event: AccountEvent) => void)[],
}));

vi.mock('../accounts', () => ({
  API_BASE: '/api',
  accountApiBase: (id: string) => `/api/accounts/${id}`,
  get activeAccount() { return accountsMock.activeAccount; },
  accounts: accountsMock.accounts,
  addAccount: vi.fn(),
  expireAccount: vi.fn(),
  loadAccounts: vi.fn(() => accountsMock.stored),
  onAccountEvent: (listener: (event: AccountEvent) => void) => accountsMock.listeners.push(listener),
  reloadAccounts: vi.fn(),
  switchAccount: vi.fn(),
}));

import { addAccount, expireAccount, switchAccount, type AccountEvent } from '../accounts';
import { Message, MessageType } from '../types';
import sodium from 'libsodium-wrappers';
import { Base64 } from 'js-base64';

// We'll load the actual utils implementation (bypassing the broad mock in test-setup).
// It is loaded for every test, since a tab stays invalidated once it stopped using its account.
let utils: typeof import('../utils');
async function loadUtils() {
  accountsMock.listeners.length = 0;
  vi.resetModules();
  vi.doUnmock('../utils');
  utils = await vi.importActual('../utils');
}

const accountOne = { id: 'account-1', email: 'one@example.com', loginSalt: 'salt' };
const accountTwo = { id: 'account-2', email: 'two@example.com', loginSalt: 'salt' };

let swListener: ((event: MessageEvent) => void) | undefined;

function withServiceWorker(postMessage: (msg: Message) => void, registration: Partial<ServiceWorkerRegistration> = {}) {
  const controller = { postMessage } as unknown as ServiceWorker;
  const addEventListener = vi.fn((type: string, cb: (event: MessageEvent) => void) => {
    if (type === 'message') {
      swListener = cb;
    }
  });
  const removeEventListener = vi.fn(() => {
    swListener = undefined;
  });

  const getRegistration = vi.fn(async () => ({ active: controller }));
  const ready = Promise.resolve({ active: controller, update: vi.fn(async () => undefined), ...registration } as ServiceWorkerRegistration);

  Object.defineProperty(navigator, 'serviceWorker', {
    value: {
      addEventListener,
      removeEventListener,
      getRegistration,
      ready,
    },
    configurable: true,
  });
}

function triggerSWMessage(msg: Message) {
  swListener?.({ data: msg } as MessageEvent);
}

// Answers deletions and reservations like the service worker does.
function answerSecretManagement(msg: Message) {
  if (msg.type === MessageType.ClearSecret || msg.type === MessageType.ClearAllSecrets) {
    triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: 'cleared' });
  } else if (msg.type === MessageType.ReserveSecret) {
    triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: 'reserved', reservation: 'reservation' });
  } else if (msg.type === MessageType.UpdateSecretExpiration) {
    triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: 'updated' });
  }
}

function serviceWorkerWithSecret(secret: string | null | undefined) {
  const postMessage = vi.fn((msg: Message) => {
    if (msg.type === MessageType.RequestSecret && secret !== undefined) {
      triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, account_id: msg.account_id, data: secret });
    } else if (secret !== undefined) {
      answerSecretManagement(msg);
    }
  });
  withServiceWorker(postMessage);
  return postMessage;
}

function stubClientMethod(client: object, method: 'GET' | 'POST', implementation: (path: string) => unknown = () => undefined) {
  (client as Record<string, unknown>)[method] = vi.fn(implementation);
}

function refreshResponds(result: () => unknown) {
  stubClientMethod(utils.publicClient, 'GET', async (path) => {
    if (path === '/accounts/{account_id}/auth/jwt_refresh') {
      return result();
    }
    return { error: 'unexpected', response: { status: 500 } };
  });
}

function mockApiFetch() {
  const fetch = vi.fn<(request: Request) => Promise<Response>>();
  const NodeRequest = globalThis.Request;
  vi.stubGlobal('Request', class extends NodeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === 'string' ? new URL(input, window.location.origin) : input, init);
    }
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

function emitAccountEvent(event: AccountEvent) {
  accountsMock.listeners.forEach((listener) => listener(event));
}

function silenceConsole() {
  return {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
}

describe('utils', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    // Clear service worker listener between tests
    swListener = undefined;
    accountsMock.activeAccount = accountOne;
    accountsMock.accounts.value = [];
    accountsMock.stored = [];
    window.localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (navigator as any).locks = {
      request: vi.fn((_name: string, options: LockOptions | (() => Promise<unknown>), cb?: () => Promise<unknown>) =>
        typeof options === 'function' ? options() : cb!()),
    };
    await loadUtils();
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
      const postMessage = vi.fn((msg: Message) => {
        if (msg.type === MessageType.StoreSecret) {
          triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, account_id: msg.account_id, data: "stored" });
        }
      });
      withServiceWorker(postMessage);
      await utils.storeSecretKeyInServiceWorker('account-1', 'abc', 'reservation', 1234);
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.StoreSecret, id: expect.any(String), account_id: 'account-1', reservation: 'reservation', expires_at: 1234, data: 'abc' });
    });

    it('rejects when the service worker fails to store the secret', async () => {
      const postMessage = vi.fn((msg: Message) => {
        triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, data: "error: full" });
      });
      withServiceWorker(postMessage);
      await expect(utils.storeSecretKeyInServiceWorker('account-1', 'abc', 'reservation')).rejects.toMatch(/full/);
    });

    it('requests the secret of an account and ignores unrelated responses', async () => {
      const postMessage = vi.fn((msg: Message) => {
        if (msg.type === MessageType.RequestSecret) {
          triggerSWMessage({ type: MessageType.RequestSecret, id: 'other-request', data: 'wrong' });
          triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, account_id: msg.account_id, data: 'encoded' });
        }
      });
      withServiceWorker(postMessage);

      const key = await utils.getSecretKeyFromServiceWorker('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.RequestSecret, id: expect.any(String), account_id: 'account-1', accepts_migration_pending: true, data: null });
      expect(key).toBe('encoded');
    });

    it('resolves with null when no secret is stored', async () => {
      const postMessage = vi.fn((msg: Message) => {
        triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, data: null });
      });
      withServiceWorker(postMessage);

      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBeNull();
    });

    it('reserves storing the secret of an account', async () => {
      const postMessage = serviceWorkerWithSecret(null);
      expect(await utils.reserveSecretKeyStorage('account-1')).toBe('reservation');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ReserveSecret, id: expect.any(String), account_id: 'account-1', data: null });
      expect(navigator.locks.request).toHaveBeenCalledWith('secretCleanup', expect.any(Function));
    });

    it('clears the secret of an account once the service worker confirms it', async () => {
      const postMessage = serviceWorkerWithSecret(null);
      await utils.clearSecretKeyFromServiceWorker('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: 'account-1', data: null });
      expect(navigator.locks.request).toHaveBeenCalledWith('secretCleanup', expect.any(Function));
      expect(window.localStorage.getItem('pendingCleanup')).toBeNull();
    });

    it('clears all secrets once the service worker confirms it', async () => {
      const postMessage = serviceWorkerWithSecret(null);
      await utils.clearAllSecretKeysFromServiceWorker();
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearAllSecrets, id: expect.any(String), data: null });
      expect(window.localStorage.getItem('pendingCleanup')).toBeNull();
    });

    it('keeps a failed deletion pending and does not return its secret', async () => {
      silenceConsole();
      let failing = true;
      const postMessage = vi.fn((msg: Message) => {
        if (msg.type === MessageType.ClearSecret) {
          triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: failing ? 'error: broken' : 'cleared' });
        } else if (msg.type === MessageType.RequestSecret) {
          triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: `${msg.account_id}-key` });
        }
      });
      withServiceWorker(postMessage);

      await expect(utils.clearSecretKeyFromServiceWorker('account-1')).rejects.toMatch(/broken/);
      expect(postMessage.mock.calls.filter(([msg]) => msg.type === MessageType.ClearSecret)).toHaveLength(3);
      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBeNull();
      expect(await utils.getSecretKeyFromServiceWorker('account-2')).toBe('account-2-key');

      failing = false;
      await utils.retryPendingSecretCleanup();
      expect(window.localStorage.getItem('pendingCleanup')).toBeNull();
      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBe('account-1-key');
    });

    it('rejects when the service worker does not confirm the deletion', async () => {
      vi.useFakeTimers();
      silenceConsole();
      withServiceWorker(vi.fn());

      const clear = utils.clearAllSecretKeysFromServiceWorker();
      const result = expect(clear).rejects.toMatch(/Timeout/);
      await vi.advanceTimersByTimeAsync(3 * 5000);
      await result;
      vi.useRealTimers();
      expect(JSON.parse(window.localStorage.getItem('pendingCleanup')!)).toMatchObject({ all: true });
      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBeNull();
    });

    it('gives up when the service worker never becomes ready', async () => {
      vi.useFakeTimers();
      silenceConsole();
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { addEventListener: vi.fn(), removeEventListener: vi.fn(), ready: new Promise(() => {}) },
        configurable: true,
      });

      const clear = utils.clearSecretKeyFromServiceWorker('account-1');
      const result = expect(clear).rejects.toMatch(/Timeout/);
      await vi.advanceTimersByTimeAsync(3 * 5000);
      await result;
      vi.useRealTimers();
    });

    it('finishes a pending deletion before reserving the secret of the account', async () => {
      window.localStorage.setItem('pendingCleanup', JSON.stringify({ all: false, legacy: false, accounts: ['account-1'] }));
      const postMessage = serviceWorkerWithSecret(null);

      await utils.reserveSecretKeyStorage('account-1');
      const types = postMessage.mock.calls.map(([msg]) => msg.type);
      expect(types).toEqual([MessageType.ClearSecret, MessageType.ReserveSecret]);
      expect(window.localStorage.getItem('pendingCleanup')).toBeNull();
    });

    it('does not reserve while an earlier deletion still fails', async () => {
      silenceConsole();
      window.localStorage.setItem('pendingCleanup', JSON.stringify({ all: true, legacy: false, accounts: [] }));
      const postMessage = vi.fn((msg: Message) => {
        triggerSWMessage({ type: msg.type, id: msg.id, data: 'error: broken' });
      });
      withServiceWorker(postMessage);

      await expect(utils.reserveSecretKeyStorage('account-1')).rejects.toMatch(/broken/);
      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ReserveSecret }));
    });
  });

  describe('sweepSecretKeys', () => {
    function sweepingWorker(missing: string[] | string) {
      const postMessage = vi.fn((msg: Message) => {
        if (msg.type === MessageType.SweepSecrets) {
          triggerSWMessage({ type: msg.type, id: msg.id, data: typeof missing === 'string' ? missing : { missing, unmigrated: [] } });
        }
      });
      withServiceWorker(postMessage);
      return postMessage;
    }

    function sweeps(postMessage: Mock) {
      return postMessage.mock.calls.filter(([msg]) => msg.type === MessageType.SweepSecrets).length;
    }

    beforeEach(() => {
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountOne, accountTwo, { id: 'account-3', email: 'three@example.com', loginSalt: 'salt', expired: true }];
      accountsMock.accounts.value = accountsMock.stored;
      vi.mocked(expireAccount).mockImplementation((id) => {
        accountsMock.stored = accountsMock.stored.map((account) => account.id === id ? { ...account, expired: true } : account);
        accountsMock.accounts.value = accountsMock.stored;
      });
    });

    afterEach(() => {
      vi.mocked(expireAccount).mockReset();
    });

    it('keeps the secrets of logged in accounts and migrations', async () => {
      window.localStorage.setItem('loginSalt', 'legacy-salt');
      window.localStorage.setItem('migratedLegacyAccount', JSON.stringify({ id: 'migrated-id', refreshExpiresAt: 1234 }));
      const postMessage = sweepingWorker([]);

      await utils.sweepSecretKeys();

      expect(navigator.locks.request).toHaveBeenCalledWith('accountSession', { mode: 'shared' }, expect.any(Function));
      expect(postMessage).toHaveBeenCalledWith({
        type: MessageType.SweepSecrets,
        id: expect.any(String),
        data: { accounts: ['account-1', 'account-2', 'migrated-id'], legacy: true },
      });
      expect(expireAccount).not.toHaveBeenCalled();
    });

    it('expires accounts without a secret and leaves the active one', async () => {
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      sweepingWorker(['account-1']);

      await utils.sweepSecretKeys();

      expect(expireAccount).toHaveBeenCalledWith('account-1');
      expect(invalidated).toHaveBeenCalled();
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('keeps the active account when another account lost its secret', async () => {
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      sweepingWorker(['account-2']);

      await utils.sweepSecretKeys();

      expect(expireAccount).toHaveBeenCalledWith('account-2');
      expect(invalidated).not.toHaveBeenCalled();
      expect(switchAccount).not.toHaveBeenCalled();
    });

    it('does not expire accounts when the sweep fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      sweepingWorker('error: broken');

      await utils.sweepSecretKeys();

      expect(warn).toHaveBeenCalled();
      expect(expireAccount).not.toHaveBeenCalled();
    });

    // TODO: Remove after 2027-03-21 together with the plain text secrets.
    describe('migration of plain text secrets', () => {
      function migratingWorker(unmigrated: string[]) {
        const postMessage = vi.fn((msg: Message) => {
          if (msg.type === MessageType.SweepSecrets) {
            triggerSWMessage({ type: msg.type, id: msg.id, data: { missing: [], unmigrated } });
          } else {
            answerSecretManagement(msg);
          }
        });
        withServiceWorker(postMessage);
        return postMessage;
      }

      it('moves the secrets after refreshing the session of each account', async () => {
        const postMessage = migratingWorker(['account-1', 'account-2']);
        refreshResponds(() => ({ data: { refresh_expires_at: 1234 }, error: undefined, response: { status: 200 } }));

        await utils.sweepSecretKeys();

        expect(navigator.locks.request).toHaveBeenCalledWith('refreshLock:account-2', expect.any(Function));
        for (const accountId of ['account-1', 'account-2']) {
          expect(utils.publicClient.GET).toHaveBeenCalledWith('/accounts/{account_id}/auth/jwt_refresh', expect.objectContaining({ params: { path: { account_id: accountId } } }));
          expect(postMessage).toHaveBeenCalledWith({ type: MessageType.UpdateSecretExpiration, id: expect.any(String), account_id: accountId, expires_at: 1234, data: null });
        }
        expect(expireAccount).not.toHaveBeenCalled();
      });

      it('expires an account whose session is no longer valid', async () => {
        const invalidated = vi.fn();
        utils.onActiveAccountInvalidated(invalidated);
        const postMessage = migratingWorker(['account-2']);
        refreshResponds(() => ({ error: 'unauthorized', response: { status: 401 } }));

        await utils.sweepSecretKeys();

        expect(expireAccount).toHaveBeenCalledWith('account-2');
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: 'account-2', data: null });
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.UpdateSecretExpiration }));
        expect(invalidated).not.toHaveBeenCalled();
      });

      it('retries later when the session can not be refreshed', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const postMessage = migratingWorker(['account-1', 'account-2']);
        let calls = 0;
        refreshResponds(() => {
          calls++;
          if (calls === 1) {
            throw new Error('offline');
          }
          return { error: 'bad_gateway', response: { status: 502 } };
        });

        await utils.sweepSecretKeys();

        expect(calls).toBe(2);
        expect(expireAccount).not.toHaveBeenCalled();
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ClearSecret }));
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.UpdateSecretExpiration }));
      });

      it('skips accounts that were logged out in the meantime', async () => {
        migratingWorker(['account-3']);
        refreshResponds(() => ({ data: { refresh_expires_at: 1234 }, error: undefined, response: { status: 200 } }));

        await utils.sweepSecretKeys();

        expect(utils.publicClient.GET).not.toHaveBeenCalled();
      });
    });

    it('sweeps periodically and on resume once started', async () => {
      vi.useFakeTimers();
      try {
        const postMessage = sweepingWorker([]);
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(sweeps(postMessage)).toBe(0);

        utils.startSecretKeySweeps();
        await vi.advanceTimersByTimeAsync(0);
        expect(sweeps(postMessage)).toBe(1);

        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(sweeps(postMessage)).toBe(1);

        await vi.advanceTimersByTimeAsync(60 * 1000);
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(sweeps(postMessage)).toBe(2);

        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(sweeps(postMessage)).toBe(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('endAccountSession', () => {
    it('ends the session with the refresh cookie only', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
      expect(await utils.endAccountSession('account-1')).toBe(true);
      expect(fetchSpy).toHaveBeenCalledWith('/api/accounts/account-1/auth/end_session', { method: 'POST', credentials: 'same-origin', signal: expect.any(AbortSignal) });
    });

    it('reports a session that could not be ended', async () => {
      silenceConsole();
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 500 }));
      expect(await utils.endAccountSession('account-1')).toBe(false);
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'));
      expect(await utils.endAccountSession('account-1')).toBe(false);
    });
  });

  describe('resetSecret', () => {
    it('nulls secret and pub_key without touching the stored key', async () => {
      const postMessage = vi.fn();
      withServiceWorker(postMessage);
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

    beforeEach(async () => {
      window.history.replaceState(null, '', '/');
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountOne];
      const navbar = await import('../components/Navbar');
      logoutSpy = vi.spyOn(navbar, 'logout').mockImplementation(async () => { /* no-op */ }) as unknown as ReturnType<typeof vi.fn>;
    });

    it.each(['/recovery', '/revert_email'])('sets state to Recovery when on %s path', async (path) => {
      window.history.replaceState(null, '', path);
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
      expect(navigator.locks.request).toHaveBeenCalledWith('accountSession', { mode: 'shared' }, expect.any(Function));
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
      const postMessage = serviceWorkerWithSecret(null);
      accountsMock.accounts.value = [accountOne, accountTwo];
      refreshResponds(() => ({ error: 'unauthorized', response: { status: 401 } }));

      await utils.refresh_access_token();
      expect(expireAccount).toHaveBeenCalledWith('account-1');
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: 'account-1', data: null });
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('shows the login page on refresh failure when no other account is usable', async () => {
      serviceWorkerWithSecret(null);
      accountsMock.accounts.value = [accountOne, { ...accountTwo, expired: true }];
      utils.loggedIn.value = utils.AppState.Loading;
      refreshResponds(() => ({ error: 'unauthorized', response: { status: 401 } }));

      await utils.refresh_access_token();
      expect(switchAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('treats 502 error as success and keeps user logged in', async () => {
      const postMessage = serviceWorkerWithSecret('ANY');
      refreshResponds(() => ({ error: 'bad_gateway', response: { status: 502 } }));

      await utils.refresh_access_token();
      expect(expireAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.UpdateSecretExpiration }));
    });

    it('extends the stored secret of the account when its session was rotated', async () => {
      const postMessage = serviceWorkerWithSecret('SGVjcmV0');
      refreshResponds(() => ({ data: { refresh_expires_at: 1234 }, error: undefined, response: { status: 200 } }));

      await utils.refresh_access_token();
      expect(postMessage).toHaveBeenCalledWith({ type: MessageType.UpdateSecretExpiration, id: expect.any(String), account_id: 'account-1', expires_at: 1234, data: null });
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it('keeps the user logged in when the expiration can not be updated', async () => {
      silenceConsole();
      const postMessage = vi.fn((msg: Message) => {
        if (msg.type === MessageType.RequestSecret) {
          triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: 'SGVjcmV0' });
        } else {
          triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: 'error: full' });
        }
      });
      withServiceWorker(postMessage);
      refreshResponds(() => ({ data: { refresh_expires_at: 1234 }, error: undefined, response: { status: 200 } }));

      await utils.refresh_access_token();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
      expect(logoutSpy).not.toHaveBeenCalled();
    });

    it('catch block logs error and keeps the user logged in when the secret exists', async () => {
      const consoleSpy = silenceConsole();
      serviceWorkerWithSecret('test-secret');
      const testError = new Error('Network timeout');
      refreshResponds(() => { throw testError; });
      utils.loggedIn.value = utils.AppState.Loading;

      await utils.refresh_access_token();

      expect(consoleSpy.log).toHaveBeenCalledWith('Failed to refresh access token:', testError);
      expect(consoleSpy.error).toHaveBeenCalledWith(testError);
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it.each([[''], [null]])('catch block calls logout when the secret is %j', async (secret) => {
      silenceConsole();
      serviceWorkerWithSecret(secret);
      refreshResponds(() => { throw new Error('Network timeout'); });

      await utils.refresh_access_token();
      expect(logoutSpy).toHaveBeenCalledWith(false);
    });

    // TODO: Remove after 2027-03-21 together with the plain text secrets.
    it.each([
      ['fails', () => { throw new Error('Network timeout'); }],
      ['returns 502', () => ({ error: 'bad_gateway', response: { status: 502 } })],
    ])('keeps the user logged in while a plain text secret waits for a refresh that %s', async (_name, refresh) => {
      silenceConsole();
      withServiceWorker(vi.fn((msg: Message) => {
        if (msg.type === MessageType.RequestSecret) {
          triggerSWMessage({ type: msg.type, id: msg.id, account_id: msg.account_id, data: null, migration_pending: true });
        }
      }));
      refreshResponds(refresh);
      utils.loggedIn.value = utils.AppState.Loading;

      await utils.refresh_access_token();
      expect(logoutSpy).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
      expect(await utils.getSecretKeyFromServiceWorker('account-1')).toBeNull();
    });

    it('catch block calls logout when getSecretKeyFromServiceWorker times out', async () => {
      vi.useFakeTimers();
      silenceConsole();
      serviceWorkerWithSecret(undefined);
      refreshResponds(() => { throw new Error('Network timeout'); });

      const refreshPromise = utils.refresh_access_token();
      await vi.advanceTimersByTimeAsync(5000);
      await refreshPromise;

      expect(logoutSpy).toHaveBeenCalledWith(false);
      vi.useRealTimers();
    });

    it('waits for a slowly starting service worker instead of logging out', async () => {
      vi.useFakeTimers();
      try {
        const postMessage = serviceWorkerWithSecret('SGVjcmV0');
        (navigator.serviceWorker as unknown as { ready: Promise<unknown> }).ready = new Promise((resolve) => {
          setTimeout(() => resolve({ active: { postMessage } }), 12_000);
        });
        refreshResponds(() => ({ error: null, response: { status: 200 } }));
        utils.loggedIn.value = utils.AppState.Loading;

        const refreshPromise = utils.refresh_access_token();
        await vi.advanceTimersByTimeAsync(12_000);
        await refreshPromise;

        expect(logoutSpy).not.toHaveBeenCalled();
        expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
      } finally {
        vi.useRealTimers();
      }
    });

    // TODO: Remove after 2027-03-21 together with migrateLegacySession.
    describe('legacy session migration', () => {
      beforeEach(() => {
        accountsMock.activeAccount = null;
        window.localStorage.setItem('loginSalt', 'legacy-salt');
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      function migratingWorker(storeResult = 'stored') {
        return vi.fn(async (msg: Message) => {
          if (msg.type === MessageType.RequestSecret) {
            triggerSWMessage({ type: MessageType.RequestSecret, id: msg.id, data: msg.account_id ? null : 'legacy-key' });
          } else if (msg.type === MessageType.StoreSecret) {
            triggerSWMessage({ type: MessageType.StoreSecret, id: msg.id, data: storeResult });
          } else {
            answerSecretManagement(msg);
          }
        });
      }

      function respondToUserMe() {
        return mockApiFetch().mockResolvedValue(
          new Response(JSON.stringify({ id: 'migrated-id', email: 'legacy@example.com', name: 'n', has_old_charger: false }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }

      function migrationResponds() {
        stubClientMethod(utils.publicClient, 'POST', async () => ({ data: { id: 'migrated-id', refresh_expires_at: 1234 }, response: { status: 200 } }));
      }

      it('moves the legacy session and secret to a new account', async () => {
        const postMessage = migratingWorker();
        withServiceWorker(postMessage);
        migrationResponds();
        const fetchSpy = respondToUserMe();

        await utils.refresh_access_token();

        expect(navigator.locks.request).toHaveBeenCalledWith('accountSession', expect.any(Function));
        expect(utils.publicClient.POST).toHaveBeenCalledWith('/auth/migrate_session', { credentials: 'same-origin', signal: expect.any(AbortSignal) });
        expect((fetchSpy.mock.calls[0][0] as Request).url).toContain('/api/accounts/migrated-id/user/me');
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.StoreSecret, account_id: 'migrated-id', reservation: 'reservation', expires_at: 1234, data: 'legacy-key' }));
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: undefined, data: null });
        expect(addAccount).toHaveBeenCalledWith({ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' });
        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(window.localStorage.getItem('migratedLegacyAccount')).toBeNull();
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      it('waits for the updated service worker before migrating', async () => {
        const outdatedWorker = vi.fn((msg: Message) => {
          if (msg.type === MessageType.RequestSecret) {
            triggerSWMessage({ type: MessageType.RequestSecret, data: 'legacy-key' });
          }
        });
        const currentWorker = migratingWorker();
        const installing = {
          state: 'installing',
          onStateChange: undefined as (() => void) | undefined,
          addEventListener(_type: string, listener: () => void) { this.onStateChange = listener; },
          removeEventListener: vi.fn(),
        };
        const update = vi.fn(async () => {
          setTimeout(async () => {
            const registration = await navigator.serviceWorker.ready as { active: unknown };
            registration.active = { postMessage: currentWorker };
            installing.state = 'activated';
            installing.onStateChange?.();
          });
        });
        withServiceWorker(outdatedWorker, { installing: installing as unknown as ServiceWorker, update: update as unknown as ServiceWorkerRegistration['update'] });
        migrationResponds();
        respondToUserMe();

        await utils.refresh_access_token();

        expect(update).toHaveBeenCalled();
        expect(outdatedWorker).not.toHaveBeenCalled();
        expect(currentWorker).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.StoreSecret, account_id: 'migrated-id', data: 'legacy-key' }));
        expect(addAccount).toHaveBeenCalledWith({ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' });
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      it('keeps a migrated session when storing the key fails', async () => {
        silenceConsole();
        const postMessage = migratingWorker('error: full');
        withServiceWorker(postMessage);
        migrationResponds();
        respondToUserMe();

        await utils.refresh_access_token();

        expect(window.localStorage.getItem('migratedLegacyAccount')).toBe(JSON.stringify({ id: 'migrated-id', refreshExpiresAt: 1234 }));
        expect(window.localStorage.getItem('loginSalt')).toBe('legacy-salt');
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ClearSecret }));
        expect(addAccount).not.toHaveBeenCalled();
      });

      it('resumes a migration with the expiration of the migrated session', async () => {
        window.localStorage.setItem('migratedLegacyAccount', JSON.stringify({ id: 'migrated-id', refreshExpiresAt: 1234 }));
        const postMessage = migratingWorker();
        withServiceWorker(postMessage);
        stubClientMethod(utils.publicClient, 'POST');
        respondToUserMe();

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.StoreSecret, account_id: 'migrated-id', expires_at: 1234, data: 'legacy-key' }));
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      // TODO: Remove after 2027-03-21. Covers the plain account ID stored by older versions.
      it('finishes a migration that the server already completed', async () => {
        window.localStorage.setItem('migratedLegacyAccount', 'migrated-id');
        const postMessage = migratingWorker();
        withServiceWorker(postMessage);
        stubClientMethod(utils.publicClient, 'POST');
        respondToUserMe();

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.StoreSecret, account_id: 'migrated-id', expires_at: undefined, data: 'legacy-key' }));
        expect(addAccount).toHaveBeenCalledWith({ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' });
        expect(window.localStorage.getItem('migratedLegacyAccount')).toBeNull();
        expect(switchAccount).toHaveBeenCalledWith('migrated-id', '/');
      });

      it('drops a legacy session that is no longer valid', async () => {
        const postMessage = serviceWorkerWithSecret('legacy-key');
        stubClientMethod(utils.publicClient, 'POST', async () => ({ error: 'expired', response: { status: 401 } }));

        await utils.refresh_access_token();

        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: undefined, data: null });
        expect(addAccount).not.toHaveBeenCalled();
        expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
      });

      it('drops a legacy session without a stored key before consuming it', async () => {
        const postMessage = serviceWorkerWithSecret(null);
        stubClientMethod(utils.publicClient, 'POST');

        await utils.refresh_access_token();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(window.localStorage.getItem('loginSalt')).toBeNull();
        expect(postMessage).toHaveBeenCalledWith({ type: MessageType.ClearSecret, id: expect.any(String), account_id: undefined, data: null });
        expect(addAccount).not.toHaveBeenCalled();
      });

      it('keeps the legacy session when the service worker does not answer', async () => {
        vi.useFakeTimers();
        const postMessage = serviceWorkerWithSecret(undefined);
        stubClientMethod(utils.publicClient, 'POST');

        const refreshPromise = utils.refresh_access_token();
        await vi.advanceTimersByTimeAsync(5000);
        await refreshPromise;
        vi.useRealTimers();

        expect(utils.publicClient.POST).not.toHaveBeenCalled();
        expect(navigator.locks.request).not.toHaveBeenCalledWith('accountSession', expect.any(Function));
        expect(window.localStorage.getItem('loginSalt')).toBe('legacy-salt');
        expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ClearSecret }));
        expect(addAccount).not.toHaveBeenCalled();
      });

      it('uses an account migrated by another tab', async () => {
        accountsMock.stored = [{ id: 'migrated-id', email: 'legacy@example.com', loginSalt: 'legacy-salt' }];
        serviceWorkerWithSecret('legacy-key');
        stubClientMethod(utils.publicClient, 'POST');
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
        stubClientMethod(utils.publicClient, 'POST', async () => ({ error: 'expired', response: { status: 401 } }));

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
      stubClientMethod(utils.publicClient, 'GET', async (path) => {
        if (path === '/auth/generate_salt') {
          return { data: sample, response: { status: 200, text: () => Promise.resolve('ok') } };
        }
        return { data: null, response: { status: 404, text: () => Promise.resolve('nf') } };
      });
      const salt = await utils.get_salt();
      expect(Array.from(salt)).toEqual(sample);
    });

    it('throws on failed salt retrieval', async () => {
      stubClientMethod(utils.publicClient, 'GET', async () => ({ data: null, response: { status: 500, text: () => Promise.resolve('err') } }));
      await expect(utils.get_salt()).rejects.toMatch(/Failed to get new salt/);
    });

    it('retrieves login salt for user', async () => {
      const sample = [9,8];
      stubClientMethod(utils.publicClient, 'GET', async (path) => {
        if (path === '/auth/get_login_salt') {
          return { data: sample, error: null };
        }
        return { data: null, error: 'nf' };
      });
      const salt = await utils.get_salt_for_user('user@example.com');
      expect(Array.from(salt)).toEqual(sample);
    });

    it('throws if login salt fetch fails', async () => {
      stubClientMethod(utils.publicClient, 'GET', async () => ({ data: null, error: 'boom' }));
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
      accountsMock.stored = [accountOne];
      stubClientMethod(utils.fetchClient, 'GET', async () => ({ data: null, error: 'err', response: { status: 500 } }));
      // We just ensure it does not throw
      await utils.get_decrypted_secret();
    });
  });

  describe('Account events + appReload listener', () => {
    beforeEach(() => {
      vi.mocked(reloadPage).mockClear();
    });

    it('shows the login page when all accounts were logged out in another tab', () => {
      utils.loggedIn.value = utils.AppState.LoggedIn;
      emitAccountEvent({ type: 'logout-all' });
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('leaves the active account when it was removed in another tab', () => {
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountTwo];
      accountsMock.accounts.value = [accountTwo];
      emitAccountEvent({ type: 'account-removed', accountId: 'account-1' });
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('ignores the removal of other accounts', () => {
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountOne];
      utils.loggedIn.value = utils.AppState.LoggedIn;
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      emitAccountEvent({ type: 'account-removed', accountId: 'account-2' });
      expect(switchAccount).not.toHaveBeenCalled();
      expect(invalidated).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it('reloads a logged out tab when an account was added', () => {
      accountsMock.activeAccount = null;
      emitAccountEvent({ type: 'account-added', accountId: 'account-1' });
      expect(reloadPage).toHaveBeenCalled();
    });

    it('keeps a logged in tab when an account was added', () => {
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountOne, accountTwo];
      utils.loggedIn.value = utils.AppState.LoggedIn;
      emitAccountEvent({ type: 'account-added', accountId: 'account-2' });
      expect(reloadPage).not.toHaveBeenCalled();
    });

    it('reloads a tab that was logged out after loading when an account was added', () => {
      accountsMock.activeAccount = accountOne;
      utils.loggedIn.value = utils.AppState.LoggedOut;
      emitAccountEvent({ type: 'account-added', accountId: 'account-1' });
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

  describe('account invalidation', () => {
    beforeEach(() => {
      vi.mocked(reloadPage).mockClear();
      accountsMock.activeAccount = accountOne;
      accountsMock.stored = [accountOne, accountTwo];
      accountsMock.accounts.value = [accountOne, accountTwo];
      utils.loggedIn.value = utils.AppState.LoggedIn;
    });

    function decryptsSecret() {
      const key = new Uint8Array([7, 7]);
      const decrypted = new Uint8Array([1, 2, 3]);
      vi.mocked(Base64.toUint8Array).mockReturnValueOnce(key);
      (sodium.crypto_secretbox_open_easy as Mock).mockReturnValueOnce(decrypted);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (sodium as any).crypto_scalarmult_base = vi.fn(() => new Uint8Array([4]));
      return { key, decrypted };
    }

    function secretResponds(result: () => unknown = () => ({ data: { secret: [1], secret_nonce: [2] }, response: { status: 200 } })) {
      stubClientMethod(utils.fetchClient, 'GET', async (path) => path === '/user/get_secret' ? result() : undefined);
    }

    it('stops tabs using an account that expired in another tab', async () => {
      serviceWorkerWithSecret('encoded');
      secretResponds();
      const { key, decrypted } = decryptsSecret();
      await utils.get_decrypted_secret();
      expect(utils.secret).toBe(decrypted);
      expect(key).toEqual(new Uint8Array(2));

      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      accountsMock.stored = [{ ...accountOne, expired: true }, accountTwo];
      accountsMock.accounts.value = [{ ...accountOne, expired: true }, accountTwo];
      emitAccountEvent({ type: 'account-expired', accountId: 'account-1' });
      emitAccountEvent({ type: 'account-expired', accountId: 'account-1' });

      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(utils.secret).toBeNull();
      expect(decrypted).toEqual(new Uint8Array(3));
      expect(switchAccount).toHaveBeenCalledTimes(1);
      expect(switchAccount).toHaveBeenCalledWith('account-2');
      expect(utils.isActiveAccountValid()).toBe(false);
    });

    it('keeps tabs of other accounts when an account expired', () => {
      accountsMock.activeAccount = accountTwo;
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      accountsMock.stored = [{ ...accountOne, expired: true }, accountTwo];
      emitAccountEvent({ type: 'account-expired', accountId: 'account-1' });

      expect(invalidated).not.toHaveBeenCalled();
      expect(switchAccount).not.toHaveBeenCalled();
      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedIn);
    });

    it('reloads a tab whose account was signed in again in another tab', () => {
      accountsMock.activeAccount = { ...accountOne, session: 'old' };
      accountsMock.stored = [{ ...accountOne, session: 'new' }];
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      emitAccountEvent({ type: 'account-added', accountId: 'account-1' });

      expect(invalidated).toHaveBeenCalled();
      expect(reloadPage).toHaveBeenCalled();
      expect(switchAccount).not.toHaveBeenCalled();
    });

    it('catches up with a logout it missed while suspended', () => {
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);
      accountsMock.stored = [accountTwo];
      accountsMock.accounts.value = [accountTwo];
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));

      expect(invalidated).toHaveBeenCalled();
      expect(switchAccount).toHaveBeenCalledWith('account-2');
    });

    it('ignores a secret that arrives after the account was logged out', async () => {
      const postMessage = serviceWorkerWithSecret('encoded');
      let respond!: () => void;
      secretResponds(() => new Promise((resolve) => {
        respond = () => resolve({ data: { secret: [1], secret_nonce: [2] }, response: { status: 200 } });
      }));
      const decrypting = utils.get_decrypted_secret();
      await vi.waitFor(() => expect(utils.fetchClient.GET).toHaveBeenCalled());

      accountsMock.stored = [accountTwo];
      emitAccountEvent({ type: 'account-removed', accountId: 'account-1' });
      respond();
      await decrypting;

      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.RequestSecret }));
      expect(utils.secret).toBeNull();
    });

    it('ignores a refresh that finishes after the account was logged out', async () => {
      serviceWorkerWithSecret('encoded');
      let respond!: () => void;
      refreshResponds(() => new Promise((resolve) => {
        respond = () => resolve({ error: null, response: { status: 200 } });
      }));
      utils.loggedIn.value = utils.AppState.Loading;
      const refreshing = utils.refresh_access_token();
      await vi.waitFor(() => expect(utils.publicClient.GET).toHaveBeenCalled());

      accountsMock.stored = [];
      accountsMock.accounts.value = [];
      emitAccountEvent({ type: 'account-removed', accountId: 'account-1' });
      respond();
      await refreshing;

      expect(utils.loggedIn.value).toBe(utils.AppState.LoggedOut);
    });

    it('does not expire or clear a newer sign-in when an old refresh fails', async () => {
      const postMessage = serviceWorkerWithSecret('encoded');
      let respond!: () => void;
      refreshResponds(() => new Promise((resolve) => {
        respond = () => resolve({ error: 'expired', response: { status: 401 } });
      }));
      const refreshing = utils.refresh_access_token();
      await vi.waitFor(() => expect(utils.publicClient.GET).toHaveBeenCalled());

      accountsMock.stored = [{ ...accountOne, session: 'new' }];
      respond();
      await refreshing;

      expect(expireAccount).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
      expect(reloadPage).toHaveBeenCalled();
    });

    it('invalidates the detecting tab before the service worker confirms key deletion', async () => {
      let confirmDeletion!: () => void;
      const postMessage = vi.fn((msg: Message) => {
        confirmDeletion = () => answerSecretManagement(msg);
      });
      withServiceWorker(postMessage);
      refreshResponds(() => ({ error: 'expired', response: { status: 401 } }));
      const invalidated = vi.fn();
      utils.onActiveAccountInvalidated(invalidated);

      const refreshing = utils.refresh_access_token();
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: MessageType.ClearSecret })));
      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(utils.isActiveAccountValid()).toBe(false);
      expect(switchAccount).not.toHaveBeenCalled();

      confirmDeletion();
      await refreshing;
      expect(switchAccount).toHaveBeenCalledWith(accountTwo.id);
    });
  });

  describe('account API retries', () => {
    let fetch: ReturnType<typeof mockApiFetch>;

    beforeEach(async () => {
      accountsMock.stored = [accountOne];
      fetch = mockApiFetch();
      await loadUtils();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('retries a 401 after refreshing the current tab session', async () => {
      serviceWorkerWithSecret('encoded');
      fetch.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
      fetch.mockResolvedValueOnce(new Response(null, { status: 200 }));
      fetch.mockResolvedValueOnce(Response.json({ email: accountOne.email }));

      const result = await utils.fetchClient.GET('/user/me');

      expect(result.data?.email).toBe(accountOne.email);
      expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
        '/api/accounts/account-1/user/me',
        '/api/accounts/account-1/auth/jwt_refresh',
        '/api/accounts/account-1/user/me',
      ]);
    });

    it('sends the body again and returns the error when the retry is rejected too', async () => {
      serviceWorkerWithSecret('encoded');
      const bodies: string[] = [];
      fetch.mockImplementation(async (input) => {
        const request = new Request(input);
        if (request.url.endsWith('/auth/jwt_refresh')) return new Response(null, { status: 200 });
        bodies.push(await request.text());
        return new Response('Wrong username or password', { status: 401 });
      });
      const body = { name: 'Jane', email: 'jane@example.com', login_key: [1, 2] };

      const { response, error } = await utils.fetchClient.PUT('/user/update_user', { body });

      expect(response.status).toBe(401);
      expect(error).toBe('Wrong username or password');
      expect(bodies.map((sent) => JSON.parse(sent))).toEqual([body, body]);
    });

    it('returns a late 401 without refreshing an invalidated tab', async () => {
      let respond!: (response: Response) => void;
      fetch.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
      const request = utils.fetchClient.GET('/user/me');
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

      utils.invalidateActiveAccount();
      respond(new Response('unauthorized', { status: 401 }));

      expect((await request).response.status).toBe(401);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not retry the original request when invalidated during refresh', async () => {
      let respond!: (response: Response) => void;
      fetch.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
      fetch.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
      const request = utils.fetchClient.GET('/user/me');
      await vi.waitFor(() => expect(fetch.mock.calls[1]?.[0].url).toContain('/auth/jwt_refresh'));

      utils.invalidateActiveAccount();
      respond(new Response(null, { status: 200 }));

      expect((await request).response.status).toBe(401);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it('explicitly refreshes to revoke all sessions with an expired access cookie', async () => {
      utils.invalidateActiveAccount();
      fetch.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
      fetch.mockResolvedValueOnce(new Response(null, { status: 200 }));
      fetch.mockResolvedValueOnce(new Response(null, { status: 200 }));

      expect(await utils.endAllAccountSessions(accountOne.id)).toBe(true);
      expect(fetch.mock.calls.map(([request]) => request.url.replace(window.location.origin, ''))).toEqual([
        '/api/accounts/account-1/user/logout?logout_all=true',
        '/api/accounts/account-1/auth/jwt_refresh',
        '/api/accounts/account-1/user/logout?logout_all=true',
      ]);
    });
  });
});
