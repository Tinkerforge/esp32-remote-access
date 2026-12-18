import { signal } from "@preact/signals";
import { hash, ArgonType } from "argon2-browser";
import createClient, { Middleware } from "openapi-fetch";
import type { paths } from "./schema";
import { logout } from "./components/Navbar";
import i18n from "./i18n";
import { showAlert } from "./components/Alert";
import { Base64 } from "js-base64";
import { Message, MessageType } from "./types";
import Median from "median-js-bridge";
import { reloadPage } from "./navigation";
import {
    accountApiBase,
    accounts,
    activeAccount,
    addAccount,
    API_BASE,
    expireAccount,
    loadAccounts,
    onAccountEvent,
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

const failedAccounts = new Set<string>();

export const publicClient = createClient<paths>({baseUrl: BACKEND});

export function createAccountClient(accountId: string) {
    const client = createClient<paths>({baseUrl: accountApiBase(accountId)});
    const authMiddleware: Middleware = {
        async onResponse({request, response}) {
            // Ingnore jwt refresh route since it will cause a deadlock when failing
            if (request.url.indexOf("/jwt_refresh") !== -1) {
                return undefined;
            }

            if (response.status === 401 && !failedAccounts.has(accountId)) {
                if (accountId === activeAccount?.id) {
                    await refresh_access_token();
                } else {
                    await refreshAccountSession(client, accountId);
                }
                return await fetch(request);
            }
            return response;
        }
    };
    client.use(authMiddleware);
    return client;
}

// Bound to the account of this tab. Without an account only public routes are used.
export const fetchClient = activeAccount ? createAccountClient(activeAccount.id) : publicClient;

async function refreshAccountSession(client: typeof fetchClient, accountId: string) {
    const resp = await window.navigator.locks.request(`refreshLock:${accountId}`, async () => {
        return await client.GET("/auth/jwt_refresh", {credentials: "same-origin"});
    });
    if (resp.error && resp.response.status !== 502) {
        failedAccounts.add(accountId);
        expireAccount(accountId);
        await clearSecretKeyFromServiceWorker(accountId);
    }
    return resp;
}

// Show another logged in account or the login page if there is none.
export function leaveAccount() {
    const next = accounts.value.find((account) => account.id !== activeAccount?.id && !account.expired);
    if (next) {
        switchAccount(next.id);
    } else {
        loggedIn.value = AppState.LoggedOut;
    }
}

const LEGACY_LOGIN_SALT_KEY = "loginSalt";
// Set once the server migrated the session, so the migration can be finished after a failure.
const MIGRATED_ACCOUNT_KEY = "migratedLegacyAccount";
const SERVICE_WORKER_UPDATE_TIMEOUT = 10000;

// Remove the session data from before multi-account support.
export async function clearLegacySession() {
    localStorage.removeItem(LEGACY_LOGIN_SALT_KEY);
    localStorage.removeItem(MIGRATED_ACCOUNT_KEY);
    await clearSecretKeyFromServiceWorker();
}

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

// Convert a session from before multi-account support into an account.
// Returns true when the page is reloaded into the migrated account.
async function migrateLegacySession(): Promise<boolean> {
    if (activeAccount || !localStorage.getItem(LEGACY_LOGIN_SALT_KEY)) {
        return false;
    }

    let migratedAccount: string | null = null;
    await window.navigator.locks.request("accountMigration", async () => {
        const loginSalt = localStorage.getItem(LEGACY_LOGIN_SALT_KEY);
        if (!loginSalt) {
            // Another tab already migrated the session.
            migratedAccount = loadAccounts().find((account) => !account.expired)?.id ?? null;
            return;
        }

        // Read the key before consuming the session. If the service worker still does not
        // answer, the migration is retried on the next load.
        await activateServiceWorkerUpdate().catch((e: unknown) => console.warn("Failed to update service worker:", e));
        const secretKey = await getSecretKeyFromServiceWorker().catch(() => undefined);
        if (secretKey === undefined) {
            return;
        }
        if (!secretKey) {
            await clearLegacySession();
            return;
        }

        let accountId = localStorage.getItem(MIGRATED_ACCOUNT_KEY);
        if (!accountId) {
            const {data, response} = await publicClient.POST("/auth/migrate_session", {credentials: "same-origin"});
            if (!data) {
                if (response.status === 401) {
                    await clearLegacySession();
                }
                return;
            }
            accountId = data.id;
            localStorage.setItem(MIGRATED_ACCOUNT_KEY, accountId);
        }

        const {data: user} = await createAccountClient(accountId).GET("/user/me", {credentials: "same-origin"});
        await storeSecretKeyInServiceWorker(accountId, secretKey);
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
    if (window.location.pathname === "/recovery") {
        loggedIn.value = AppState.Recovery;
        return;
    }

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

    try {
        const {error, response} = await refreshAccountSession(fetchClient, account.id);

        if (!error || response.status === 502) {
            const hasSecret = await getSecretKeyFromServiceWorker(account.id);
            if (!hasSecret) {
                logout(false);
                return;
            }
            loggedIn.value = AppState.LoggedIn;
        } else {
            resetSecret();
            leaveAccount();
        }
    } catch (e) {
        //This means we are logged in but the refresh failed
        console.log("Failed to refresh access token:", e);
        let hasSecret = null;
        try {
            hasSecret = await getSecretKeyFromServiceWorker(account.id);
        } catch {
            logout(false);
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

const storeSecretKeyPromises = new Map<string, Promise<void>>();
export async function storeSecretKeyInServiceWorker(accountId: string, secretKey: string): Promise<void> {
    const pending = storeSecretKeyPromises.get(accountId);
    if (pending) {
        return pending;
    }

    const promise = new Promise<void>(async (resolve, reject) => {
        // We dont use navigator.serviceWorker.controller here since it can be, for whatever reason,
        //  null for an entire browser session
        const controller = await navigator.serviceWorker.ready;
        const id = crypto.randomUUID();

        const timeout = setTimeout(() => {
            console.error("Service Worker: Failed to store secretKey within timeout. Retrying...");
            navigator.serviceWorker.removeEventListener('message', handleMessage);
            storeSecretKeyPromises.delete(accountId);
            reject("Timeout waiting for storing secretKey in Service Worker");
        }, 5000);

        const handleMessage = (event: MessageEvent) => {
            const msg = event.data as Message;
            if (msg.type === MessageType.StoreSecret && msg.id === id) {
                clearTimeout(timeout);
                navigator.serviceWorker.removeEventListener('message', handleMessage);
                storeSecretKeyPromises.delete(accountId);
                if (msg.data !== "stored") {
                    reject(`Failed to store secretKey in Service Worker: ${msg.data}`);
                    return;
                }
                resolve();
            }
        };

        navigator.serviceWorker.addEventListener('message', handleMessage);

        const msg: Message = {
            type: MessageType.StoreSecret,
            id,
            account_id: accountId,
            data: secretKey,
        };
        controller.active?.postMessage(msg);
    });
    storeSecretKeyPromises.set(accountId, promise);

    return promise;
}

const secretKeyPromises = new Map<string | undefined, Promise<string | null>>();
// Without an account the key from before multi-account support is returned.
export async function getSecretKeyFromServiceWorker(accountId?: string): Promise<string | null> {
    const pending = secretKeyPromises.get(accountId);
    if (pending) {
        return pending;
    }

    const promise = new Promise<string | null>(async (resolve, reject) => {
        // We dont use navigator.serviceWorker.controller here since it can be, for whatever reason,
        //  null for an entire browser session
        const controller = await navigator.serviceWorker.ready;
        const id = crypto.randomUUID();

        const forgetPromise = () => {
            if (secretKeyPromises.get(accountId) === promise) {
                secretKeyPromises.delete(accountId);
            }
        };

        const timeout = setTimeout(async () => {
            console.error("Service Worker: Failed to get secretKey within timeout.");
            forgetPromise();
            // While the native app sleeps the answer can arrive late, so keep listening for it.
            if (!appSleeps || !Median.isNativeApp()) {
                navigator.serviceWorker.removeEventListener('message', handleMessage);
                reject("Timeout waiting for secretKey from Service Worker");
            }
        }, 5000);

        const handleMessage = (event: MessageEvent) => {
            const msg = event.data as Message;
            if (msg.type === MessageType.RequestSecret && msg.id === id) {
                clearTimeout(timeout);
                navigator.serviceWorker.removeEventListener('message', handleMessage);
                forgetPromise();
                resolve(msg.data as string | null);
            }
        };

        navigator.serviceWorker.addEventListener('message', handleMessage);

        const requestMsg: Message = {
            type: MessageType.RequestSecret,
            id,
            account_id: accountId,
            data: null
        };
        controller.active?.postMessage(requestMsg);
    });
    secretKeyPromises.set(accountId, promise);

    return promise;
}

// Without an account the key from before multi-account support is removed.
export async function clearSecretKeyFromServiceWorker(accountId?: string): Promise<void> {
    const controller = await navigator.serviceWorker.ready;
    const msg: Message = {
        type: MessageType.ClearSecret,
        account_id: accountId,
        data: null
    };
    controller.active?.postMessage(msg);
}

export async function clearAllSecretKeysFromServiceWorker(): Promise<void> {
    const controller = await navigator.serviceWorker.ready;
    const msg: Message = {
        type: MessageType.ClearAllSecrets,
        data: null
    };
    controller.active?.postMessage(msg);
}

export async function get_decrypted_secret() {
    const sodium = (await import("libsodium-wrappers")).default;
    await sodium.ready;
    const t = i18n.t;
    const {data, error, response} = await fetchClient.GET("/user/get_secret", {credentials: "same-origin"});
    const status = response.status;
    if (error || !data) {
        showAlert(t("chargers.loading_secret_failed", {status, response: error}), "danger");
        return;
    }
    const encoded_key = activeAccount ? await getSecretKeyFromServiceWorker(activeAccount.id) : null;
    if (!encoded_key) {
        showAlert(t("chargers.loading_secret_failed", {status: 'no_key', response: 'No secretKey in service worker cache'}), "danger");
        return;
    }
    const secret_key = Base64.toUint8Array(encoded_key);
    secret = sodium.crypto_secretbox_open_easy(new Uint8Array(data.secret), new Uint8Array(data.secret_nonce), secret_key);
    pub_key = secret ? sodium.crypto_scalarmult_base(secret) : null;
}

// Forget the decrypted secret of this tab. The key stored in the service worker is kept.
export function resetSecret() {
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
    switch (event.type) {
        case "account-added":
            if (!activeAccount || loggedIn.value === AppState.LoggedOut) {
                reloadPage();
            }
            break;
        case "account-removed":
            if (event.accountId === activeAccount?.id) {
                resetSecret();
                leaveAccount();
            }
            break;
        case "logout-all":
            resetSecret();
            loggedIn.value = AppState.LoggedOut;
            break;
    }
});
