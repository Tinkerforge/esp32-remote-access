import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { replacePage } from '../navigation';
import type { Account, AccountEvent } from '../accounts';

const first: Account = { id: 'first-id', email: 'first@example.com', loginSalt: 'salt1' };
const second: Account = { id: 'second-id', email: 'second@example.com', loginSalt: 'salt2' };
const expired: Account = { id: 'expired-id', email: 'expired@example.com', loginSalt: 'salt3', expired: true };

async function loadModule(stored: unknown[] = [first, second]) {
    window.localStorage.setItem('accounts', JSON.stringify(stored));
    vi.resetModules();
    return await import('../accounts');
}

const channels: BroadcastChannel[] = [];

function openChannel() {
    const channel = new BroadcastChannel('accounts');
    channels.push(channel);
    return channel;
}

function listen() {
    const events: AccountEvent[] = [];
    openChannel().onmessage = (event) => events.push(event.data);
    return events;
}

describe('accounts', () => {
    beforeEach(() => {
        window.localStorage.clear();
        window.sessionStorage.clear();
        window.history.replaceState(null, '', '/devices');
        vi.mocked(replacePage).mockClear();
    });

    afterEach(() => {
        channels.splice(0).forEach((channel) => channel.close());
    });

    it('ignores malformed stored data', async () => {
        const accounts = await loadModule([first, { id: 1 }, null, 'x']);
        expect(accounts.loadAccounts()).toEqual([first]);

        window.localStorage.setItem('accounts', '{broken');
        expect(accounts.loadAccounts()).toEqual([]);
    });

    it('has no active account without logged in accounts', async () => {
        const accounts = await loadModule([]);
        expect(accounts.activeAccount).toBeNull();
        expect(accounts.activeApiBase).toBe('/api');
    });

    it('prefers the account selected in this tab over the last used account', async () => {
        window.localStorage.setItem('lastActiveAccount', first.id);
        window.sessionStorage.setItem('activeAccount', second.id);

        const accounts = await loadModule();
        expect(accounts.activeAccount).toEqual(second);
        expect(accounts.activeApiBase).toBe('/api/accounts/second-id');
        expect(window.localStorage.getItem('lastActiveAccount')).toBe(second.id);
    });

    it('opens the last used account in a new tab', async () => {
        window.localStorage.setItem('lastActiveAccount', second.id);
        const accounts = await loadModule();
        expect(accounts.activeAccount).toEqual(second);
        expect(window.sessionStorage.getItem('activeAccount')).toBe(second.id);
    });

    it('takes the account from the url and removes the parameter', async () => {
        window.sessionStorage.setItem('activeAccount', first.id);
        window.history.replaceState(null, '', '/devices?account=second-id&x=1');

        const accounts = await loadModule();
        expect(accounts.activeAccount).toEqual(second);
        expect(window.location.search).toBe('?x=1');
    });

    it('skips expired accounts', async () => {
        window.sessionStorage.setItem('activeAccount', expired.id);
        const accounts = await loadModule([expired, first]);
        expect(accounts.activeAccount).toEqual(first);

        const onlyExpired = await loadModule([expired]);
        expect(onlyExpired.activeAccount).toBeNull();
    });

    it('adds and replaces accounts and notifies other tabs', async () => {
        const accounts = await loadModule([first]);
        const events = listen();

        accounts.addAccount(second);
        accounts.addAccount({ ...first, email: 'new@example.com' });
        const session = accounts.loadAccounts()[0].session;
        accounts.addAccount({ ...first, email: 'new@example.com' });

        expect(accounts.loadAccounts()).toEqual([
            { ...first, email: 'new@example.com', session: expect.any(String) },
            { ...second, session: expect.any(String) },
        ]);
        expect(accounts.loadAccounts()[0].session).not.toBe(session);
        expect(accounts.accounts.value).toEqual(accounts.loadAccounts());
        await vi.waitFor(() => expect(events).toEqual([
            { type: 'account-added', accountId: second.id },
            { type: 'account-added', accountId: first.id },
            { type: 'account-added', accountId: first.id },
        ]));
    });

    it('updates and expires accounts', async () => {
        const accounts = await loadModule();
        const events = listen();

        accounts.updateAccount(first.id, { email: 'changed@example.com' });
        accounts.expireAccount(second.id);
        accounts.updateAccount('unknown', { email: 'x' });
        accounts.expireAccount('unknown');

        expect(accounts.loadAccounts()).toEqual([
            { ...first, email: 'changed@example.com' },
            { ...second, expired: true },
        ]);
        await vi.waitFor(() => expect(events).toEqual([
            { type: 'account-updated', accountId: first.id },
            { type: 'account-expired', accountId: second.id },
        ]));
    });

    it('removes an account and forgets it as the selected account', async () => {
        window.localStorage.setItem('lastActiveAccount', first.id);
        const accounts = await loadModule();
        const events = listen();

        accounts.removeAccount(first.id);

        expect(accounts.loadAccounts()).toEqual([second]);
        expect(window.localStorage.getItem('lastActiveAccount')).toBeNull();
        expect(window.sessionStorage.getItem('activeAccount')).toBeNull();
        await vi.waitFor(() => expect(events).toEqual([{ type: 'account-removed', accountId: first.id }]));
    });

    it('removes all accounts', async () => {
        const accounts = await loadModule();
        const events = listen();

        accounts.removeAllAccounts();

        expect(accounts.loadAccounts()).toEqual([]);
        expect(accounts.accounts.value).toEqual([]);
        expect(window.localStorage.getItem('lastActiveAccount')).toBeNull();
        await vi.waitFor(() => expect(events).toEqual([{ type: 'logout-all' }]));
    });

    it('switches accounts by loading the page for the selected account', async () => {
        const accounts = await loadModule();

        accounts.switchAccount(second.id);
        expect(window.sessionStorage.getItem('activeAccount')).toBe(second.id);
        expect(window.localStorage.getItem('lastActiveAccount')).toBe(second.id);
        expect(replacePage).toHaveBeenCalledWith('/devices');

        accounts.switchAccount(first.id, '/tokens');
        expect(replacePage).toHaveBeenLastCalledWith('/tokens');
    });

    it('reloads the account list and notifies listeners on events from other tabs', async () => {
        const accounts = await loadModule([first]);
        const listener = vi.fn();
        accounts.onAccountEvent(listener);

        window.localStorage.setItem('accounts', JSON.stringify([first, second]));
        openChannel().postMessage({ type: 'account-added', accountId: second.id });

        await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ type: 'account-added', accountId: second.id }));
        expect(accounts.accounts.value).toEqual([first, second]);
    });
});
