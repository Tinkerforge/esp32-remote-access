import { signal } from "@preact/signals";
import { replacePage } from "./navigation";

export interface Account {
    id: string,
    email: string,
    loginSalt: string,
    expired?: boolean,
    // Changes with every login, so tabs notice that the account was signed in again.
    session?: string,
}

export type AccountEvent =
    | { type: "account-added", accountId: string }
    | { type: "account-removed", accountId: string }
    | { type: "account-updated", accountId: string }
    | { type: "account-expired", accountId: string }
    | { type: "logout-all" };

export const API_BASE = "/api";

const ACCOUNTS_KEY = "accounts";
const LAST_ACTIVE_ACCOUNT_KEY = "lastActiveAccount";
const ACTIVE_ACCOUNT_KEY = "activeAccount";
export const ACCOUNT_QUERY_PARAM = "account";

function isAccount(value: unknown): value is Account {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const account = value as Record<string, unknown>;
    return typeof account.id === "string"
        && typeof account.email === "string"
        && typeof account.loginSalt === "string";
}

export function loadAccounts(): Account[] {
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(ACCOUNTS_KEY) ?? "[]");
        return Array.isArray(stored) ? stored.filter(isAccount) : [];
    } catch {
        return [];
    }
}

export const accounts = signal<Account[]>(loadAccounts());

function storeAccounts(list: Account[]) {
    localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(list));
    accounts.value = list;
}

function takeAccountFromUrl(): string | null {
    const url = new URL(window.location.href);
    const id = url.searchParams.get(ACCOUNT_QUERY_PARAM);
    if (id !== null) {
        url.searchParams.delete(ACCOUNT_QUERY_PARAM);
        window.history.replaceState(window.history.state, "", url.toString());
    }
    return id;
}

function rememberActiveAccount(accountId: string) {
    sessionStorage.setItem(ACTIVE_ACCOUNT_KEY, accountId);
    localStorage.setItem(LAST_ACTIVE_ACCOUNT_KEY, accountId);
}

function selectActiveAccount(): Account | null {
    const usable = accounts.value.filter((account) => !account.expired);
    const preferred = [
        takeAccountFromUrl(),
        sessionStorage.getItem(ACTIVE_ACCOUNT_KEY),
        localStorage.getItem(LAST_ACTIVE_ACCOUNT_KEY),
    ];
    for (const id of preferred) {
        const account = usable.find((account) => account.id === id);
        if (account) {
            return account;
        }
    }
    return usable[0] ?? null;
}

// Each tab uses one account for its whole lifetime. Switching accounts reloads the page.
export const activeAccount = selectActiveAccount();
if (activeAccount) {
    rememberActiveAccount(activeAccount.id);
}

export function accountApiBase(accountId: string) {
    return `${API_BASE}/accounts/${accountId}`;
}

export const activeApiBase = activeAccount ? accountApiBase(activeAccount.id) : API_BASE;

const channel = new BroadcastChannel("accounts");
const listeners: ((event: AccountEvent) => void)[] = [];

export function reloadAccounts() {
    accounts.value = loadAccounts();
}

channel.onmessage = (event: MessageEvent<AccountEvent>) => {
    reloadAccounts();
    for (const listener of listeners) {
        listener(event.data);
    }
};

export function onAccountEvent(listener: (event: AccountEvent) => void) {
    listeners.push(listener);
}

function broadcast(event: AccountEvent) {
    channel.postMessage(event);
}

export function addAccount(account: Omit<Account, "session">) {
    const stored: Account = { ...account, session: crypto.randomUUID() };
    const list = loadAccounts();
    const index = list.findIndex((a) => a.id === account.id);
    if (index === -1) {
        list.push(stored);
    } else {
        list[index] = stored;
    }
    storeAccounts(list);
    broadcast({ type: "account-added", accountId: account.id });
}

function changeAccount(accountId: string, changes: Partial<Omit<Account, "id" | "session">>) {
    const list = loadAccounts();
    const index = list.findIndex((a) => a.id === accountId);
    if (index === -1) {
        return false;
    }
    list[index] = { ...list[index], ...changes };
    storeAccounts(list);
    return true;
}

export function updateAccount(accountId: string, changes: Partial<Omit<Account, "id" | "session" | "expired">>) {
    if (changeAccount(accountId, changes)) {
        broadcast({ type: "account-updated", accountId });
    }
}

export function expireAccount(accountId: string) {
    if (changeAccount(accountId, { expired: true })) {
        broadcast({ type: "account-expired", accountId });
    }
}

export function removeAccount(accountId: string) {
    storeAccounts(loadAccounts().filter((a) => a.id !== accountId));
    if (localStorage.getItem(LAST_ACTIVE_ACCOUNT_KEY) === accountId) {
        localStorage.removeItem(LAST_ACTIVE_ACCOUNT_KEY);
    }
    if (sessionStorage.getItem(ACTIVE_ACCOUNT_KEY) === accountId) {
        sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    }
    broadcast({ type: "account-removed", accountId });
}

export function removeAllAccounts() {
    localStorage.removeItem(ACCOUNTS_KEY);
    localStorage.removeItem(LAST_ACTIVE_ACCOUNT_KEY);
    sessionStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    accounts.value = [];
    broadcast({ type: "logout-all" });
}

export function switchAccount(accountId: string, path = "/devices") {
    rememberActiveAccount(accountId);
    replacePage(path);
}
