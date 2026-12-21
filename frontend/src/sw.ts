/* esp32-remote-access
 * Copyright (C) 2024 Frederic Henrichs <frederic@tinkerforge.com>
 *
 * This library is free software; you can redistribute it and/or
 * modify it under the terms of the GNU Lesser General Public
 * License as published by the Free Software Foundation; either
 * version 2 of the License, or (at your option) any later version.
 *
 * This library is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
 * Lesser General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public
 * License along with this library; if not, write to the
 * Free Software Foundation, Inc., 59 Temple Place - Suite 330,
 * Boston, MA 02111-1307, USA.
 */

import { Message, MessageType, FetchMessage, ResponseMessage, SecretSweepMessage, SecretSweepResult } from "./types";
import * as secretStorage from "./secretStorage";
import { isValidExpiration, nowSeconds } from "./secretStorage";

declare const self: ServiceWorkerGlobalScope;
declare const __BUILD_TIMESTAMP__: string;

const accessTokenRefreshes = new Map<string, { time: number, response: Response }>();

const pendingResolvers = new Map<string, (response: Response) => void>();

// TODO: Remove after 2027-03-21. Older versions stored the keys as plain text in this cache.
// Account keys are moved to secretStorage once their session is refreshed. Only this
// migration and the migration of sessions from before multi-account support read them.
const SECRET_CACHE_NAME = 'secret-cache-v1';
// TODO: Remove after 2027-03-21. Only frontends from before multi-account support store this key.
const LEGACY_SECRET_KEY = 'secret-key';
const SECRET_KEY_PREFIX = 'secret-key/';
const RESERVATION_PREFIX = 'secret-reservation/';

// Secret operations run one after another, so a deletion can not interleave with a write.
let secretOperations: Promise<unknown> = Promise.resolve();

function queueSecretOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = secretOperations.then(operation);
    secretOperations = result.catch(() => undefined);
    return result;
}

function secretCacheKey(accountId?: string) {
    return accountId ? `${SECRET_KEY_PREFIX}${accountId}` : LEGACY_SECRET_KEY;
}

function reservationCacheKey(accountId: string) {
    return `${RESERVATION_PREFIX}${accountId}`;
}

// Opening a cache creates it, so a missing cache is not opened.
async function openSecretCache(): Promise<Cache | null> {
    return await caches.has(SECRET_CACHE_NAME) ? await caches.open(SECRET_CACHE_NAME) : null;
}

function cacheEntryName(request: Request): string | null {
    const base = new URL("./", self.location.href).href;
    return request.url.startsWith(base) ? request.url.substring(base.length) : null;
}

async function cachedText(cache: Cache, key: string): Promise<string | null> {
    const response = await cache.match(key);
    return response ? await response.text() : null;
}

// TODO: Remove after 2027-03-21. Only needed for keys that older frontends stored without an expiration.
// Matches the lifetime of refresh tokens in the backend.
const MAX_SESSION_AGE_SECONDS = 60 * 24 * 60 * 60;

// The session of a key stored without an expiration was issued before now,
// so it expires no later than this.
function latestSessionExpiration() {
    return nowSeconds() + MAX_SESSION_AGE_SECONDS;
}

interface PlainSecretRecord {
    key: string,
    expires_at: number,
}

function parseSecretRecord(text: string): PlainSecretRecord | null {
    // TODO: Remove after 2027-03-21. Older versions stored the key as plain text without an expiration.
    if (!text.startsWith("{")) {
        return text ? { key: text, expires_at: latestSessionExpiration() } : null;
    }
    try {
        const record = JSON.parse(text) as Partial<PlainSecretRecord>;
        if (typeof record.key === "string" && record.key && isValidExpiration(record.expires_at)) {
            return { key: record.key, expires_at: record.expires_at };
        }
    } catch {
        // Removed by the caller.
    }
    return null;
}

// Returns null and removes the record if it is expired or invalid.
async function readSecretRecord(cache: Cache, name: string): Promise<PlainSecretRecord | null> {
    const text = await cachedText(cache, name);
    if (text === null) {
        return null;
    }
    const record = parseSecretRecord(text);
    if (!record || record.expires_at <= nowSeconds()) {
        await cache.delete(name);
        return null;
    }
    // TODO: Remove after 2027-03-21. Converts plain text keys of older versions.
    if (!text.startsWith("{")) {
        await cache.put(name, new Response(JSON.stringify(record)));
    }
    return record;
}

async function readPlainSecret(accountId?: string): Promise<PlainSecretRecord | null> {
    const cache = await openSecretCache();
    return cache ? await readSecretRecord(cache, secretCacheKey(accountId)) : null;
}

async function deletePlainSecret(cache: Cache, accountId: string) {
    await cache.delete(reservationCacheKey(accountId));
    await cache.delete(secretCacheKey(accountId));
}

// TODO: Remove after 2027-03-21 together with SECRET_CACHE_NAME.
// Moves a key stored as plain text, once a refresh confirmed the session of its account.
// The plain text is only removed after the new record was verified.
async function migratePlainSecret(accountId: string, expiresAt: number) {
    const cache = await openSecretCache();
    const record = cache ? await readSecretRecord(cache, secretCacheKey(accountId)) : null;
    if (!cache || !record) {
        return;
    }
    if (await secretStorage.importSecret(accountId, record.key, expiresAt) && await secretStorage.readSecret(accountId) !== record.key) {
        throw new Error("The migrated secret could not be verified");
    }
    await deletePlainSecret(cache, accountId);
}

async function reserveSecretKey(accountId?: string): Promise<string> {
    if (!accountId) {
        throw new Error("Secrets can only be stored for an account");
    }
    return await secretStorage.reserveSecret(accountId);
}

// Without an expiration the latest one the session can have is used.
// TODO: Remove after 2027-03-21 and make expiresAt required. Only older tabs and migrations
// started by older versions store a key without an expiration.
async function storeSecretKey(secretKey: string, accountId?: string, reservation?: string, expiresAt?: number): Promise<void> {
    if (!accountId) {
        throw new Error("Secrets can only be stored for an account");
    }
    await secretStorage.storeSecret(accountId, secretKey, expiresAt ?? latestSessionExpiration(), reservation);
    const cache = await openSecretCache();
    if (cache) {
        await deletePlainSecret(cache, accountId);
    }
}

// Without an account the key from before multi-account support is returned.
// TODO: Remove acceptsPending after 2027-03-21 together with migratePlainSecret.
// Tabs loaded before the migration do not know migration_pending and would log out
// without a key, so they still receive the plain text key.
async function getSecretKey(accountId?: string, acceptsPending = false): Promise<Partial<Message>> {
    try {
        if (!accountId) {
            return { data: (await readPlainSecret())?.key ?? null };
        }
        const key = await secretStorage.readSecret(accountId);
        if (key) {
            return { data: key };
        }
        const plain = await readPlainSecret(accountId);
        if (plain) {
            return acceptsPending ? { data: null, migration_pending: true } : { data: plain.key };
        }
    } catch (e) {
        console.error('Service Worker: Failed to get secretKey:', e);
    }
    return { data: null };
}

// Called after the refresh session of the account was rotated. A missing secret is not restored.
async function updateSecretExpiration(accountId?: string, expiresAt?: number): Promise<void> {
    if (!accountId || !isValidExpiration(expiresAt)) {
        throw new Error("Invalid expiration");
    }
    await migratePlainSecret(accountId, expiresAt);
    await secretStorage.updateSecretExpiration(accountId, expiresAt);
}

// Removes expired and invalid secrets. With a sweep message, secrets and reservations of
// accounts that are not listed are removed as well.
async function sweepSecretKeys(keep?: SecretSweepMessage): Promise<SecretSweepResult> {
    if (keep !== undefined && (!keep || !Array.isArray(keep.accounts) || keep.accounts.some((id) => typeof id !== "string"))) {
        throw new Error("Invalid sweep message");
    }
    const kept = keep ? new Set(keep.accounts) : undefined;
    const usable = await secretStorage.sweepSecrets(kept);
    const unmigrated = new Set<string>();
    // TODO: Remove after 2027-03-21 together with SECRET_CACHE_NAME.
    const cache = await openSecretCache();
    if (cache) {
        for (const request of await cache.keys()) {
            const name = cacheEntryName(request);
            if (name === LEGACY_SECRET_KEY) {
                if (keep && !keep.legacy) {
                    await cache.delete(name);
                } else {
                    await readSecretRecord(cache, name);
                }
            } else if (name?.startsWith(SECRET_KEY_PREFIX)) {
                const accountId = name.substring(SECRET_KEY_PREFIX.length);
                if ((kept && !kept.has(accountId)) || usable.has(accountId)) {
                    await cache.delete(name);
                } else if (await readSecretRecord(cache, name)) {
                    unmigrated.add(accountId);
                }
            } else if (name?.startsWith(RESERVATION_PREFIX)) {
                await cache.delete(name);
            }
        }
        if ((await cache.keys()).length === 0) {
            await caches.delete(SECRET_CACHE_NAME);
        }
    }
    const accounts = [...new Set(keep?.accounts)];
    return {
        missing: accounts.filter((id) => !usable.has(id) && !unmigrated.has(id)),
        unmigrated: accounts.filter((id) => unmigrated.has(id)),
    };
}

async function clearSecretKey(accountId?: string): Promise<void> {
    if (accountId) {
        await secretStorage.deleteSecret(accountId);
    }
    const cache = await openSecretCache();
    if (!cache) {
        return;
    }
    if (accountId) {
        await deletePlainSecret(cache, accountId);
    } else {
        await cache.delete(LEGACY_SECRET_KEY);
    }
}

async function clearAllSecretKeys(): Promise<void> {
    await secretStorage.deleteAllSecrets();
    await caches.delete(SECRET_CACHE_NAME);
}

async function answerSecretMessage(e: ExtendableMessageEvent, msg: Message, operation: () => Promise<Partial<Message>>) {
    let answer: Partial<Message>;
    try {
        answer = await queueSecretOperation(operation);
    } catch (error) {
        console.error(`Service Worker: Failed to handle ${MessageType[msg.type]}:`, error);
        answer = { data: `error: ${error instanceof Error ? error.message : String(error)}` };
    }
    const responseMsg: Message = {
        type: msg.type,
        id: msg.id,
        account_id: msg.account_id,
        data: null,
        ...answer,
    };
    e.source?.postMessage(responseMsg);
}

function isIframeMessage(e: ExtendableMessageEvent): boolean {
    const source = e.source;
    if (source instanceof WindowClient && source.url.indexOf("wg-") !== -1) {
        return true;
    }
    return false;
}

function handleWGRequest(event: FetchEvent) {
    let url = event.request.url.replace(self.location.origin, "");
    if (event.request.headers.has("X-Connection-Id") || url.startsWith("/wg-")) {
        let receiverId = "";
        let chargerId: string | null = null;
        let accountId: string | null = null;
        if (url.startsWith("/wg-")) {
            url = url.replace("/wg-", "");
            const first = url.indexOf("/");
            receiverId = url.substring(0, first);
            url = url.replace(receiverId, "");
            const parsedUrl = new URL(url, self.location.origin);
            chargerId = parsedUrl.searchParams.get("charger");
            accountId = parsedUrl.searchParams.get("account");
            parsedUrl.searchParams.delete("charger");
            parsedUrl.searchParams.delete("account");
            url = parsedUrl.pathname;
        } else {
            receiverId = event.request.headers.get("X-Connection-Id") as string;
        }
        const fetchWG = async (): Promise<Response> => {
            if (chargerId) {
                try {
                    const params = new URLSearchParams({ charger: chargerId });
                    const apiBase = accountId ? `/api/accounts/${encodeURIComponent(accountId)}` : "/api";
                    const response = await fetch(`${apiBase}/webinterface?${params}`, {
                        cache: "no-cache",
                        headers: event.request.headers,
                        signal: AbortSignal.timeout(5000),
                    });
                    if (response.status === 200 && response.body) {
                        const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
                        const body = await new Response(stream).arrayBuffer();
                        const headers = new Headers(response.headers);
                        headers.delete("Content-Length");
                        headers.delete("Content-Encoding");
                        return new Response(body, {
                            status: response.status,
                            statusText: response.statusText,
                            headers,
                        });
                    }
                } catch {
                    // Fall back to the device if the cached webinterface cannot be loaded.
                }
            }

            const id = crypto.randomUUID();
            const body = await event.request.arrayBuffer();
            const headers: [string, string][] = [];
            event.request.headers.forEach((val, key) => {
                headers.push([key, val]);
            });
            const message: FetchMessage = {
                method: event.request.method,
                headers,
                body: body.byteLength === 0 ? undefined : body,
                url
            };
            const msg: Message = {
                receiver_id: receiverId,
                id,
                type: MessageType.Fetch,
                data: message
            };

            // Claim all clients again. This is needed in case a window is forced to refresh
            // since they drop out of the service workers clients afterwards.
            try {
                await self.clients.claim();
            } catch (e) {
                console.error("Service Worker failed to claim clients:", e);
            }

            const clients = await self.clients.matchAll();
            return new Promise(resolve => {
                pendingResolvers.set(id, resolve);
                for (const client of clients) {
                    client.postMessage(msg);
                }
            });
        };
        event.respondWith(fetchWG());
        return true;
    }
}

function handleFetch(event: FetchEvent) {
    if (!handleWGRequest(event) && event.request.url.indexOf("/jwt_refresh") !== -1) {
        const url = event.request.url;
        const now = Date.now();
        const cached = accessTokenRefreshes.get(url);
        // In case the last access token refresh of this session is recent we lie to the client that the token was refreshed
        // This fixes multiple requests to refresh the token at once leading to users getting logged out
        if (cached && now - cached.time < 1000 * 60 * 3) {
            event.respondWith(cached.response.clone());
        } else {
            const promise = new Promise<Response>(async (resolve) => {
                const response = await fetch(event.request);
                if (response.status === 200) {
                    accessTokenRefreshes.set(url, { time: Date.now(), response });
                } else {
                    accessTokenRefreshes.delete(url);
                }
                resolve(response.clone());
            });
            event.respondWith(promise);
        }
    } else if (event.request.url.indexOf("/logout") !== -1 || event.request.url.indexOf("/end_session") !== -1) {
        accessTokenRefreshes.clear();
    }
}

async function handleMessage(e: ExtendableMessageEvent) {
    if (isIframeMessage(e)) {
        console.warn("Service Worker ignoring message from invalid origin or iframe:", e.source);
        return;
    }

    if (typeof e.data === "string" && e.data === "version") {
        e.source?.postMessage(__BUILD_TIMESTAMP__);
    }

    const msg = e.data as Message;

    switch (msg.type) {
        case MessageType.FetchResponse: {
            const resp_message = msg.data as ResponseMessage;
            const response = new Response(
                resp_message.body,
                {
                    status: resp_message.status,
                    statusText: resp_message.statusText,
                    headers: new Headers(resp_message.headers)
                }
            );

            const resolver = pendingResolvers.get(msg.id as string);
            if (resolver) {
                pendingResolvers.delete(msg.id as string);
                resolver(response);
            }
            break;
        }

        case MessageType.ReserveSecret:
            await answerSecretMessage(e, msg, async () => ({
                data: "reserved",
                reservation: await reserveSecretKey(msg.account_id),
            }));
            break;

        case MessageType.StoreSecret:
            await answerSecretMessage(e, msg, async () => {
                await storeSecretKey(msg.data as string, msg.account_id, msg.reservation, msg.expires_at);
                return { data: "stored" };
            });
            break;

        case MessageType.UpdateSecretExpiration:
            await answerSecretMessage(e, msg, async () => {
                await updateSecretExpiration(msg.account_id, msg.expires_at);
                return { data: "updated" };
            });
            break;

        case MessageType.SweepSecrets:
            await answerSecretMessage(e, msg, async () => ({ data: await sweepSecretKeys(msg.data as SecretSweepMessage) }));
            break;

        case MessageType.RequestSecret:
            await answerSecretMessage(e, msg, () => getSecretKey(msg.account_id, msg.accepts_migration_pending === true));
            break;

        case MessageType.ClearSecret:
            await answerSecretMessage(e, msg, async () => {
                await clearSecretKey(msg.account_id);
                return { data: "cleared" };
            });
            break;

        case MessageType.ClearAllSecrets:
            await answerSecretMessage(e, msg, async () => {
                await clearAllSecretKeys();
                return { data: "cleared" };
            });
            break;

        default:
            break;
    }
}

function swEventHandler(event: Event) {
    switch (event.type) {
        case "activate":
            (event as ExtendableEvent).waitUntil(Promise.all([
                self.clients.claim(),
                queueSecretOperation(() => sweepSecretKeys())
                    .catch((e: unknown) => console.error("Service Worker: Failed to remove expired secrets:", e)),
            ]));
            break;
        case "install":
            (event as ExtendableEvent).waitUntil(self.skipWaiting());
            break;
        case "fetch":
            handleFetch(event as FetchEvent);
            break;
        case "message":
            (event as ExtendableMessageEvent).waitUntil(handleMessage(event as ExtendableMessageEvent));
            break;
    }
}

self.addEventListener("activate", swEventHandler);
self.addEventListener("install", swEventHandler);
self.addEventListener("fetch", swEventHandler);
self.addEventListener("message", swEventHandler);
