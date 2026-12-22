import { signal } from "@preact/signals";
import { hash, ArgonType } from "argon2-browser";
import createClient, { Middleware } from "openapi-fetch";
import type { paths } from "./schema";
import { logout } from "./components/Navbar";
import i18n from "./i18n";
import { showAlert } from "./components/Alert";
import { Base64 } from "js-base64";
import { Message, MessageType, SecretSweepResult } from "./types";
import Median from "median-js-bridge";
import { reloadPage } from "./navigation";
import {
    type Account,
    accountApiBase,
    accounts,
    activeAccount,
    addAccount,
    API_BASE,
    expireAccount,
    loadAccounts,
    onAccountEvent,
    reloadAccounts,
    switchAccount,
} from "./accounts";

export function is_warp_app(): boolean {
    return /warpapp-(android|ios)/.test(navigator.userAgent);
}

export function is_seb_app(): boolean {
    return /sebapp-(android|ios)/.test(navigator.userAgent);
}

export async function get_salt() {
    const {data, response} = await publicClient.GET("/auth/generate_salt");
    if (response.status !== 200) {
        throw `Failed to get new salt with ${response.status}: ${await response.text()}`;
    }
    if (!data) throw "No salt data returned";
    return new Uint8Array(data);
}

export async function get_salt_for_user(email: string) {
    const {data, error} = await publicClient.GET("/auth/get_login_salt", {params: {query: {email}}});
    if (error || !data) {
        throw `Failed to get login_salt for user ${email}: ${error}`;
    }
    return new Uint8Array(data);
}

export async function generate_hash(pass: string, salt: Uint8Array | string, len?: number) {
    const password_hash = await hash({
        pass,
        salt,
        // Takes about 1.5 seconds on a Nexus 4
        time: 2, // the number of iterations
        mem: 19 * 1024, // used memory, in KiB
        hashLen: len ? len : 24, // desired hash length
        parallelism: 1, // desired parallelism (it won't be computed in parallel, however)
        type: ArgonType.Argon2id,
    });

    return password_hash.hash;
}

export function generate_random_bytes(len: number) {
    const arr = new Uint8Array(len);
    crypto.getRandomValues(arr);

    return arr;
}

export function concat_salts(salt1: Uint8Array) {
    const salt2 = generate_random_bytes(24);
    const concat = new Uint8Array(salt1.length + salt2.length);
    concat.set(salt1);
    concat.set(salt2, salt1.length);

    return concat;
}

export enum AppState {
    Loading,
    LoggedIn,
    LoggedOut,
    Recovery,
}

export const loggedIn = signal(AppState.Loading);

export const BACKEND = API_BASE;
export const FRONTEND_URL = location.origin;

const ACCOUNT_SESSION_LOCK = "accountSession";
// Requests made while holding the session lock must not hold it indefinitely.
export const SESSION_REQUEST_TIMEOUT = 30_000;

export const publicClient = createClient<paths>({baseUrl: BACKEND});

function retryUnauthorized(retry: (request: Request, response: Response) => Promise<Response>): Middleware {
    // Sending a request consumes its body, so the retry needs a copy.
    const copies = new WeakMap<Request, Request>();
    return {
        onRequest({request}) {
            copies.set(request, request.clone());
        },
        async onResponse({request, response}) {
            if (response.status !== 401 || new URL(request.url).pathname.endsWith("/auth/jwt_refresh")) {
                return response;
            }
            return retry(copies.get(request) ?? request, response);
        }
    };
}

// Sign-in and migration use this client while holding the exclusive session lock.
export function createAccountClient(accountId: string) {
    const client = createClient<paths>({baseUrl: accountApiBase(accountId)});
    client.use(retryUnauthorized(async (request, response) => {
        const refresh = await requestAccountRefresh(accountId);
        return refresh.response.ok ? fetch(request, {signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT)}) : response;
    }));
    return client;
}

// Bound to the account of this tab. Without an account only public routes are used.
const tabAccountId = activeAccount?.id;
export const fetchClient = tabAccountId === undefined ? publicClient : createClient<paths>({baseUrl: accountApiBase(tabAccountId)});
if (tabAccountId !== undefined) {
    fetchClient.use(retryUnauthorized(async (request, response) => {
        if (activeAccountLost()) return response;
        await refresh_access_token();
        if (activeAccountLost()) return response;
        return withAccountSessionLock(async () => activeAccountLost()
            ? response
            : fetch(request, {signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT)}), tabAccountId);
    }));
}

// Sign-in must acquire this lock before the server reveals the account ID and replaces its cookies.
export function withAccountSessionLock<T>(operation: () => Promise<T>, accountId?: string) {
    if (accountId === undefined) {
        return navigator.locks.request(ACCOUNT_SESSION_LOCK, operation);
    }
    return navigator.locks.request(ACCOUNT_SESSION_LOCK, {mode: "shared"}, () =>
        navigator.locks.request(`refreshLock:${accountId}`, operation));
}

function requestAccountRefresh(accountId: string) {
    return publicClient.GET("/accounts/{account_id}/auth/jwt_refresh", {
        params: {path: {account_id: accountId}},
        credentials: "same-origin",
        signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT),
    });
}

// Call while holding the session lock, along with the local cleanup.
export async function endAllAccountSessions(accountId: string): Promise<boolean> {
    const client = createClient<paths>({baseUrl: accountApiBase(accountId)});
    const logoutAll = () => client.GET("/user/logout", {
        params: {query: {logout_all: true}},
        credentials: "same-origin",
        signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT),
    });
    const {response} = await logoutAll();
    if (response.status !== 401) return response.ok;

    const refresh = await requestAccountRefresh(accountId);
    if (!refresh.response.ok) return false;

    const retry = await logoutAll();
    return retry.response.ok;
}

// End this browser's refresh session while the caller holds the session lock.
// Only the refresh cookie is used, so the session is not renewed.
export async function endAccountSession(accountId: string): Promise<boolean> {
    try {
        const response = await fetch(`${accountApiBase(accountId)}/auth/end_session`, {
            method: "POST",
            credentials: "same-origin",
            signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT),
        });
        return response.ok;
    } catch (e) {
        console.error("Failed to end the session of an account:", e);
        return false;
    }
}

// Show another logged in account or the login page if there is none.
// Returns true if the page is replaced by another account.
export function leaveAccount() {
    const next = accounts.value.find((account) => account.id !== activeAccount?.id && !account.expired);
    if (next) {
        switchAccount(next.id);
        return true;
    }
    loggedIn.value = AppState.LoggedOut;
    return false;
}

let activeAccountInvalidated = false;
const invalidationListeners = new Set<() => void>();

// Called once the account of this tab can no longer be used. Returns a function to remove the listener.
export function onActiveAccountInvalidated(listener: () => void) {
    invalidationListeners.add(listener);
    return () => {
        invalidationListeners.delete(listener);
    };
}

function storedActiveAccount() {
    const account = activeAccount;
    return account ? loadAccounts().find((stored) => stored.id === account.id) : undefined;
}

function isUsableSession(stored: Account | undefined) {
    return stored !== undefined && !stored.expired && stored.session === activeAccount?.session;
}

// False once the account of this tab was logged out, expired or signed in again.
// Results of requests that were started before must be ignored then.
export function isActiveAccountValid() {
    return !activeAccountInvalidated && isUsableSession(storedActiveAccount());
}

// Stops using the account of this tab: forgets its decrypted secret and closes its connections.
// Returns false if the account was already invalidated.
export function invalidateActiveAccount() {
    if (!activeAccount || activeAccountInvalidated) {
        return false;
    }
    activeAccountInvalidated = true;
    resetSecret();
    for (const listener of invalidationListeners) {
        try {
            listener();
        } catch (e) {
            console.error("Failed to stop using the account:", e);
        }
    }
    return true;
}

function leaveInvalidatedAccount() {
    if (invalidateActiveAccount()) {
        leaveAccount();
    }
}

// Compares this tab with the stored accounts, so a tab that missed an account event
// while it was suspended stops using an account that was logged out or expired.
export function reconcileActiveAccount() {
    reloadAccounts();
    const stored = storedActiveAccount();
    if (!activeAccount || activeAccountInvalidated || isUsableSession(stored)) {
        return;
    }
    if (stored && !stored.expired) {
        // The account was signed in again in another tab.
        invalidateActiveAccount();
        reloadPage();
    } else {
        leaveInvalidatedAccount();
    }
}

// Returns true and leaves the account if it can no longer be used.
function activeAccountLost() {
    if (isActiveAccountValid()) {
        return false;
    }
    reconcileActiveAccount();
    return true;
}

// TODO: Remove after 2027-03-21 together with the legacy session migration.
const LEGACY_LOGIN_SALT_KEY = "loginSalt";
// TODO: Remove after 2027-03-21 together with the legacy session migration.
// Set once the server migrated the session, so the migration can be finished after a failure.
const MIGRATED_ACCOUNT_KEY = "migratedLegacyAccount";
const SERVICE_WORKER_UPDATE_TIMEOUT = 10000;

// TODO: Remove after 2027-03-21 together with the legacy session migration.
interface MigratedAccount {
    id: string,
    refreshExpiresAt?: number,
}

// TODO: Remove after 2027-03-21 together with the legacy session migration.
function loadMigratedAccount(): MigratedAccount | null {
    const stored = localStorage.getItem(MIGRATED_ACCOUNT_KEY);
    if (!stored) {
        return null;
    }
    try {
        const parsed = JSON.parse(stored) as Partial<MigratedAccount>;
        if (typeof parsed.id === "string") {
            return {id: parsed.id, refreshExpiresAt: typeof parsed.refreshExpiresAt === "number" ? parsed.refreshExpiresAt : undefined};
        }
    } catch {
        // TODO: Remove after 2027-03-21 and make refreshExpiresAt required. Older versions stored only the account ID.
    }
    return {id: stored};
}

// TODO: Remove after 2027-03-21 together with the legacy session migration.
// Remove the session data from before multi-account support.
export async function clearLegacySession() {
    localStorage.removeItem(LEGACY_LOGIN_SALT_KEY);
    localStorage.removeItem(MIGRATED_ACCOUNT_KEY);
    await clearSecretKeyFromServiceWorker().catch((e: unknown) => console.error("Failed to remove the legacy secret key:", e));
}

// TODO: Remove after 2027-03-21 together with the legacy session migration.
// After a server upgrade the page can be newer than the active service worker, which
// does not understand the messages of this page. Wait until the newest worker is active.
async function activateServiceWorkerUpdate() {
    const registration = await navigator.serviceWorker.ready;
    await registration.update();
    const worker = registration.installing ?? registration.waiting;
    if (!worker) {
        return;
    }

    await new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timeout);
            worker.removeEventListener("statechange", check);
            resolve();
        };
        const check = () => {
            if (worker.state === "activated" || worker.state === "redundant") {
                done();
            }
        };
        const timeout = setTimeout(done, SERVICE_WORKER_UPDATE_TIMEOUT);
        worker.addEventListener("statechange", check);
        check();
    });
}

// TODO: Remove after 2027-03-21. Only sessions created by frontends from before multi-account support are migrated.
// Convert a session from before multi-account support into an account.
// Returns true when the page is reloaded into the migrated account.
async function migrateLegacySession(): Promise<boolean> {
    if (activeAccount || !localStorage.getItem(LEGACY_LOGIN_SALT_KEY)) {
        return false;
    }

    // Wait for the service worker before taking the session lock, so a slow or sleeping
    // service worker does not block sign-in, refresh and logout in other tabs.
    // Read the key before consuming the session. If the service worker still does not
    // answer, the migration is retried on the next load.
    await activateServiceWorkerUpdate().catch((e: unknown) => console.warn("Failed to update service worker:", e));
    const secretKey = await getSecretKeyFromServiceWorker().catch(() => undefined);
    if (secretKey === undefined) {
        return false;
    }

    let migratedAccount: string | null = null;
    await withAccountSessionLock(async () => {
        const loginSalt = localStorage.getItem(LEGACY_LOGIN_SALT_KEY);
        if (!loginSalt) {
            // Another tab already migrated the session.
            migratedAccount = loadAccounts().find((account) => !account.expired)?.id ?? null;
            return;
        }
        if (!secretKey) {
            await clearLegacySession();
            return;
        }

        let migrated = loadMigratedAccount();
        if (!migrated) {
            const {data, response} = await publicClient.POST("/auth/migrate_session", {
                credentials: "same-origin",
                signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT),
            });
            if (!data) {
                if (response.status === 401) {
                    await clearLegacySession();
                }
                return;
            }
            migrated = {id: data.id, refreshExpiresAt: data.refresh_expires_at};
            localStorage.setItem(MIGRATED_ACCOUNT_KEY, JSON.stringify(migrated));
        }
        const accountId = migrated.id;

        const reservation = await reserveSecretKeyStorage(accountId);
        const {data: user} = await createAccountClient(accountId).GET("/user/me", {
            credentials: "same-origin",
            signal: AbortSignal.timeout(SESSION_REQUEST_TIMEOUT),
        });
        await storeSecretKeyInServiceWorker(accountId, secretKey, reservation, migrated.refreshExpiresAt);
        addAccount({id: accountId, email: user?.email ?? "", loginSalt});
        await clearLegacySession();
        migratedAccount = accountId;
    });

    if (migratedAccount) {
        switchAccount(migratedAccount, window.location.pathname + window.location.search);
        return true;
    }
    return false;
}

export async function refresh_access_token() {
    if (["/recovery", "/revert_email"].includes(window.location.pathname)) {
        loggedIn.value = AppState.Recovery;
        return;
    }

    retryPendingSecretCleanup();
    // TODO: Remove after 2027-03-21 together with migrateLegacySession.
    try {
        if (await migrateLegacySession()) {
            return;
        }
    } catch (e) {
        console.error("Failed to migrate session:", e);
    }

    const account = activeAccount;
    if (!account) {
        loggedIn.value = AppState.LoggedOut;
        return;
    }
    if (activeAccountLost()) {
        return;
    }

    try {
        const refreshed = await withAccountSessionLock(async () => {
            if (activeAccountLost()) return false;
            const {data, error, response} = await requestAccountRefresh(account.id);
            if (activeAccountLost()) return false;
            if (data?.refresh_expires_at !== undefined) {
                await updateSecretKeyExpiration(account.id, data.refresh_expires_at)
                    .catch((e: unknown) => console.error("Failed to update the expiration of the secret key:", e));
            }
            if (!error || response.status === 502) return true;

            expireAccount(account.id);
            invalidateActiveAccount();
            await clearSecretKeyFromServiceWorker(account.id).catch((e: unknown) => console.error("Failed to remove the secret key of an expired account:", e));
            leaveAccount();
            return false;
        }, account.id);
        if (!refreshed || activeAccountLost()) return;

        const hasSecret = await hasStoredSecretKey(account.id);
        if (activeAccountLost()) return;
        if (!hasSecret) {
            logout(false);
            return;
        }
        loggedIn.value = AppState.LoggedIn;
    } catch (e) {
        console.log("Failed to refresh access token:", e);
        if (activeAccountLost()) return;
        const hasSecret = await hasStoredSecretKey(account.id).catch(() => false);
        if (activeAccountLost()) {
            return;
        }
        if (hasSecret) {
            loggedIn.value = AppState.LoggedIn;
        } else {
            logout(false);
        }
        console.error(e);
    }
}

export let secret: Uint8Array | null = null;
export let pub_key: Uint8Array | null = null;

const SERVICE_WORKER_TIMEOUT = 5000;

interface ServiceWorkerRequestOptions {
    // While the native app sleeps the answer can arrive late, so keep listening for it.
    waitWhileAppSleeps?: boolean,
    onTimeout?: () => void,
}

function requestFromServiceWorker(request: Omit<Message, "id">, options: ServiceWorkerRequestOptions = {}): Promise<Message> {
    return new Promise<Message>((resolve, reject) => {
        const id = crypto.randomUUID();
        let abandoned = false;

        // The timeout also covers waiting for the registration, so callers holding a lock are not blocked forever.
        const timeout = setTimeout(() => {
            console.error(`Service Worker: No answer to ${MessageType[request.type]} within timeout.`);
            options.onTimeout?.();
            if (!options.waitWhileAppSleeps || !appSleeps || !Median.isNativeApp()) {
                abandoned = true;
                navigator.serviceWorker.removeEventListener('message', handleMessage);
                reject(`Timeout waiting for the Service Worker to answer ${MessageType[request.type]}`);
            }
        }, SERVICE_WORKER_TIMEOUT);

        const handleMessage = (event: MessageEvent) => {
            const msg = event.data as Message;
            if (msg.type === request.type && msg.id === id) {
                clearTimeout(timeout);
                navigator.serviceWorker.removeEventListener('message', handleMessage);
                resolve(msg);
            }
        };

        navigator.serviceWorker.addEventListener('message', handleMessage);
        // We dont use navigator.serviceWorker.controller here since it can be, for whatever reason,
        //  null for an entire browser session
        navigator.serviceWorker.ready.then((registration) => {
            if (!abandoned) {
                registration.active?.postMessage({...request, id});
            }
        });
    });
}

const SECRET_CLEANUP_LOCK = "secretCleanup";
const PENDING_CLEANUP_KEY = "pendingCleanup";
const SECRET_CLEANUP_ATTEMPTS = 3;

// Deletions that were not confirmed yet. Their keys are not used until a retry succeeds.
interface PendingCleanup {
    all: boolean,
    legacy: boolean,
    accounts: string[],
}

function loadPendingCleanup(): PendingCleanup {
    try {
        const stored = JSON.parse(localStorage.getItem(PENDING_CLEANUP_KEY) ?? "{}") as Partial<PendingCleanup>;
        return {
            all: stored.all === true,
            legacy: stored.legacy === true,
            accounts: Array.isArray(stored.accounts) ? stored.accounts.filter((id) => typeof id === "string") : [],
        };
    } catch {
        return {all: true, legacy: false, accounts: []};
    }
}

function storePendingCleanup(pending: PendingCleanup) {
    if (pending.all || pending.legacy || pending.accounts.length > 0) {
        localStorage.setItem(PENDING_CLEANUP_KEY, JSON.stringify(pending));
    } else {
        localStorage.removeItem(PENDING_CLEANUP_KEY);
    }
}

function setSecretCleanupPending(accountId: string | undefined, isPending: boolean) {
    const pending = loadPendingCleanup();
    if (accountId === undefined) {
        pending.legacy = isPending;
    } else {
        pending.accounts = pending.accounts.filter((id) => id !== accountId);
        if (isPending) {
            pending.accounts.push(accountId);
        }
    }
    storePendingCleanup(pending);
}

function isSecretCleanupPending(accountId?: string) {
    const pending = loadPendingCleanup();
    return pending.all || (accountId === undefined ? pending.legacy : pending.accounts.includes(accountId));
}

async function deleteSecretsInServiceWorker(request: Omit<Message, "id">) {
    let lastError: unknown;
    for (let attempt = 0; attempt < SECRET_CLEANUP_ATTEMPTS; attempt++) {
        try {
            const response = await requestFromServiceWorker(request);
            if (response.data === "cleared") {
                return;
            }
            lastError = response.data;
        } catch (e) {
            lastError = e;
        }
    }
    throw `Failed to clear secretKey in Service Worker: ${lastError}`;
}

// Callers must hold SECRET_CLEANUP_LOCK.
async function clearSecretKeyLocked(accountId?: string) {
    setSecretCleanupPending(accountId, true);
    await deleteSecretsInServiceWorker({type: MessageType.ClearSecret, account_id: accountId, data: null});
    setSecretCleanupPending(accountId, false);
}

// Callers must hold SECRET_CLEANUP_LOCK.
async function clearAllSecretKeysLocked() {
    storePendingCleanup({...loadPendingCleanup(), all: true});
    await deleteSecretsInServiceWorker({type: MessageType.ClearAllSecrets, data: null});
    storePendingCleanup({all: false, legacy: false, accounts: []});
}

// Without an account the key from before multi-account support is removed.
// Rejects if the deletion could not be confirmed. The deletion is then retried by retryPendingSecretCleanup.
export async function clearSecretKeyFromServiceWorker(accountId?: string): Promise<void> {
    await navigator.locks.request(SECRET_CLEANUP_LOCK, () => clearSecretKeyLocked(accountId));
}

export async function clearAllSecretKeysFromServiceWorker(): Promise<void> {
    await navigator.locks.request(SECRET_CLEANUP_LOCK, () => clearAllSecretKeysLocked());
}

export async function retryPendingSecretCleanup() {
    if (!localStorage.getItem(PENDING_CLEANUP_KEY)) {
        return;
    }
    try {
        await navigator.locks.request(SECRET_CLEANUP_LOCK, async () => {
            const pending = loadPendingCleanup();
            if (pending.all) {
                await clearAllSecretKeysLocked();
                return;
            }
            if (pending.legacy) {
                await clearSecretKeyLocked();
            }
            for (const accountId of pending.accounts) {
                await clearSecretKeyLocked(accountId);
            }
        });
    } catch (e) {
        console.error("Failed to retry removing secret keys:", e);
    }
}

// Deleting the secret of the account invalidates the returned reservation,
// so a write that was started before can not restore a deleted key.
export async function reserveSecretKeyStorage(accountId: string): Promise<string> {
    return await navigator.locks.request(SECRET_CLEANUP_LOCK, async () => {
        const pending = loadPendingCleanup();
        if (pending.all) {
            await clearAllSecretKeysLocked();
        } else if (pending.accounts.includes(accountId)) {
            await clearSecretKeyLocked(accountId);
        }

        const response = await requestFromServiceWorker({type: MessageType.ReserveSecret, account_id: accountId, data: null});
        if (response.data !== "reserved" || !response.reservation) {
            throw `Failed to reserve secretKey storage in Service Worker: ${response.data}`;
        }
        return response.reservation;
    });
}

// Without an expiration the service worker uses the latest one the session can have.
// TODO: Remove after 2027-03-21 and make expiresAt required. Only migrations started by older versions lack it.
export async function storeSecretKeyInServiceWorker(accountId: string, secretKey: string, reservation: string, expiresAt?: number): Promise<void> {
    const response = await requestFromServiceWorker({
        type: MessageType.StoreSecret,
        account_id: accountId,
        reservation,
        expires_at: expiresAt,
        data: secretKey,
    });
    if (response.data !== "stored") {
        throw `Failed to store secretKey in Service Worker: ${response.data}`;
    }
}

// Call while holding the session lock of the account, after its refresh session was rotated.
async function updateSecretKeyExpiration(accountId: string, expiresAt: number): Promise<void> {
    const response = await requestFromServiceWorker({
        type: MessageType.UpdateSecretExpiration,
        account_id: accountId,
        expires_at: expiresAt,
        data: null,
    });
    if (response.data !== "updated") {
        throw `Failed to update the expiration of the secretKey in Service Worker: ${response.data}`;
    }
}

const SECRET_SWEEP_INTERVAL = 60 * 60 * 1000;
const SECRET_SWEEP_MIN_INTERVAL = 60 * 1000;
let secretSweepsStarted = false;
let lastSecretSweep = 0;

// Removes expired keys and keys of accounts that are no longer logged in.
// Accounts that lost their key expire, so every tab stops using them.
export async function sweepSecretKeys() {
    lastSecretSweep = Date.now();
    try {
        // Waiting for the service worker without the lock does not block sign-in in other tabs.
        await navigator.serviceWorker.ready;
        // Sign-in and migration hold the lock exclusively while they store a key.
        const result = await navigator.locks.request(ACCOUNT_SESSION_LOCK, {mode: "shared"}, async () => {
            const keep = loadAccounts().filter((account) => !account.expired).map((account) => account.id);
            // TODO: Remove after 2027-03-21. Only sessions from before multi-account support are migrated.
            const migrated = loadMigratedAccount();
            if (migrated) {
                keep.push(migrated.id);
            }
            const response = await requestFromServiceWorker({
                type: MessageType.SweepSecrets,
                data: {accounts: keep, legacy: localStorage.getItem(LEGACY_LOGIN_SALT_KEY) !== null},
            });
            const result = response.data as Partial<SecretSweepResult> | string | null;
            if (!result || typeof result !== "object" || !Array.isArray(result.missing)) {
                throw `Failed to sweep secret keys in Service Worker: ${result}`;
            }
            for (const accountId of result.missing) {
                expireAccount(accountId);
            }
            return {missing: result.missing, unmigrated: Array.isArray(result.unmigrated) ? result.unmigrated : []};
        });
        if (result.missing.length > 0) {
            reconcileActiveAccount();
        }
        // The account locks can only be taken after the shared session lock was released.
        await migratePlainSecretKeys(result.unmigrated);
    } catch (e) {
        console.warn("Failed to remove expired secret keys:", e);
    }
}

// TODO: Remove after 2027-03-21 together with the plain text secrets.
// Moves keys that older versions stored as plain text. A refresh confirms the session of each
// account first, and the service worker moves the key when it updates its expiration.
async function migratePlainSecretKeys(accountIds: string[]) {
    let expired = false;
    for (const accountId of accountIds) {
        try {
            expired = await withAccountSessionLock(async () => {
                if (!loadAccounts().some((account) => account.id === accountId && !account.expired)) {
                    return false;
                }
                const {data, response} = await requestAccountRefresh(accountId);
                if (data?.refresh_expires_at !== undefined) {
                    await updateSecretKeyExpiration(accountId, data.refresh_expires_at);
                    return false;
                }
                // Other failures are retried by the next sweep.
                if (response.status !== 401) {
                    return false;
                }
                expireAccount(accountId);
                await clearSecretKeyFromServiceWorker(accountId).catch((e: unknown) => console.error("Failed to remove the secret key of an expired account:", e));
                return true;
            }, accountId) || expired;
        } catch (e) {
            console.warn("Failed to migrate the secret key of an account:", e);
        }
    }
    if (expired) {
        reconcileActiveAccount();
    }
}

export function startSecretKeySweeps() {
    if (secretSweepsStarted) {
        return;
    }
    secretSweepsStarted = true;
    sweepSecretKeys();
    setInterval(sweepSecretKeys, SECRET_SWEEP_INTERVAL);
}

function sweepSecretKeysOnResume() {
    if (secretSweepsStarted && Date.now() - lastSecretSweep >= SECRET_SWEEP_MIN_INTERVAL) {
        sweepSecretKeys();
    }
}

interface StoredSecretKey {
    key: string | null,
    // TODO: Remove after 2027-03-21 together with the plain text secrets.
    migrationPending: boolean,
}

const secretKeyPromises = new Map<string | undefined, Promise<StoredSecretKey>>();

function requestStoredSecretKey(accountId?: string): Promise<StoredSecretKey> {
    const noKey = {key: null, migrationPending: false};
    if (isSecretCleanupPending(accountId)) {
        return Promise.resolve(noKey);
    }
    const pending = secretKeyPromises.get(accountId);
    if (pending) {
        return pending;
    }

    const forgetPromise = () => {
        if (secretKeyPromises.get(accountId) === promise) {
            secretKeyPromises.delete(accountId);
        }
    };
    const promise = navigator.serviceWorker.ready.then(() => requestFromServiceWorker(
        {type: MessageType.RequestSecret, account_id: accountId, accepts_migration_pending: true, data: null},
        {waitWhileAppSleeps: true, onTimeout: forgetPromise},
    )).then((msg) => isSecretCleanupPending(accountId)
        ? noKey
        : {key: msg.data as string | null, migrationPending: msg.migration_pending === true})
        .finally(forgetPromise);
    secretKeyPromises.set(accountId, promise);

    return promise;
}

// Without an account the key from before multi-account support is returned.
// Waits for the service worker to become ready, so a slow start is not mistaken for a
// missing key. Do not call it while holding the session lock.
export async function getSecretKeyFromServiceWorker(accountId?: string): Promise<string | null> {
    return (await requestStoredSecretKey(accountId)).key;
}

// Also true while the key is still stored as plain text by an older version.
// It is moved by the next successful refresh, so the account stays signed in until then.
async function hasStoredSecretKey(accountId: string): Promise<boolean> {
    const stored = await requestStoredSecretKey(accountId);
    return !!stored.key || stored.migrationPending;
}

export async function get_decrypted_secret() {
    if (!isActiveAccountValid()) {
        return;
    }
    const sodium = (await import("libsodium-wrappers")).default;
    await sodium.ready;
    const t = i18n.t;
    const {data, error, response} = await fetchClient.GET("/user/get_secret", {credentials: "same-origin"});
    if (!isActiveAccountValid()) {
        return;
    }
    const status = response.status;
    if (error || !data) {
        showAlert(t("chargers.loading_secret_failed", {status, response: error}), "danger");
        return;
    }
    const encoded_key = activeAccount ? await getSecretKeyFromServiceWorker(activeAccount.id) : null;
    if (!isActiveAccountValid()) {
        return;
    }
    if (!encoded_key) {
        showAlert(t("chargers.loading_secret_failed", {status: 'no_key', response: 'No secretKey in service worker cache'}), "danger");
        return;
    }
    const secret_key = Base64.toUint8Array(encoded_key);
    try {
        secret = sodium.crypto_secretbox_open_easy(new Uint8Array(data.secret), new Uint8Array(data.secret_nonce), secret_key);
        pub_key = secret ? sodium.crypto_scalarmult_base(secret) : null;
    } finally {
        secret_key.fill(0);
    }
}

// Forget the decrypted secret of this tab. The key stored in the service worker is kept.
export function resetSecret() {
    secret?.fill(0);
    secret = null;
    pub_key = null;
}

export const isDebugMode = signal(false);
const debug = localStorage.getItem("debugMode");
if (debug) {
    isDebugMode.value = true;
}

window.addEventListener("appReload", () => {
    // Sometime the appSleeps value seems not beeing set. To encounter this check if the lastAlive was
    // set during the timout of the wireguard connection
    if (appSleeps || Date.now() - lastAlive >= 1000 * 60 * 2) {
        reloadPage();
    }
});

let appSleeps = false;
let lastAlive = Date.now();
setInterval(() => {
    const now = Date.now();
    if (now - lastAlive > 5000) {
        appSleeps = true;
    }
    lastAlive = now;
}, 2000);

// Sync the app state between tabs
onAccountEvent((event) => {
    if (event.type === "logout-all") {
        invalidateActiveAccount();
        loggedIn.value = AppState.LoggedOut;
    } else if (event.type === "account-added" && (!activeAccount || loggedIn.value === AppState.LoggedOut)) {
        reloadPage();
    } else {
        reconcileActiveAccount();
    }
});

// A suspended tab can miss account events.
function onResume() {
    reconcileActiveAccount();
    sweepSecretKeysOnResume();
}
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
        onResume();
    }
});
document.addEventListener("resume", onResume);
window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
        onResume();
    }
});
