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

declare const self: ServiceWorkerGlobalScope;
declare const __BUILD_TIMESTAMP__: string;

const accessTokenRefreshes = new Map<string, { time: number, response: Response }>();

const pendingResolvers = new Map<string, (response: Response) => void>();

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

// Deleting a secret also deletes the reservation of its account. This rejects writes
// that were started before the deletion, even if the service worker restarted since.
function reservationCacheKey(accountId: string) {
    return `${RESERVATION_PREFIX}${accountId}`;
}

function cacheEntryName(request: Request): string | null {
    const base = new URL("./", self.location.href).href;
    return request.url.startsWith(base) ? request.url.substring(base.length) : null;
}

async function cachedText(cache: Cache, key: string): Promise<string | null> {
    const response = await cache.match(key);
    return response ? await response.text() : null;
}

function nowSeconds() {
    return Math.floor(Date.now() / 1000);
}

// TODO: Remove after 2027-03-21. Only needed for keys that older frontends stored without an expiration.
// Matches the lifetime of refresh tokens in the backend.
const MAX_SESSION_AGE_SECONDS = 60 * 24 * 60 * 60;

// The session of a key stored without an expiration was issued before now,
// so it expires no later than this.
function latestSessionExpiration() {
    return nowSeconds() + MAX_SESSION_AGE_SECONDS;
}

interface SecretRecord {
    key: string,
    // Unix timestamp in seconds, like the refresh_expires_at returned by the server.
    expires_at: number,
}

function isValidExpiration(expiresAt: unknown): expiresAt is number {
    return typeof expiresAt === "number" && Number.isFinite(expiresAt);
}

function parseSecretRecord(text: string): SecretRecord | null {
    // TODO: Remove after 2027-03-21. Older versions stored the key as plain text without an expiration.
    if (!text.startsWith("{")) {
        return text ? { key: text, expires_at: latestSessionExpiration() } : null;
    }
    try {
        const record = JSON.parse(text) as Partial<SecretRecord>;
        if (typeof record.key === "string" && record.key && isValidExpiration(record.expires_at)) {
            return { key: record.key, expires_at: record.expires_at };
        }
    } catch {
        // Removed by the caller.
    }
    return null;
}

async function writeSecretRecord(cache: Cache, name: string, record: SecretRecord) {
    await cache.put(name, new Response(JSON.stringify(record)));
}

// Returns null and removes the record if it is expired or invalid.
async function readSecretRecord(cache: Cache, name: string): Promise<SecretRecord | null> {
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
        await writeSecretRecord(cache, name, record);
    }
    return record;
}

async function reserveSecretKey(accountId?: string): Promise<string> {
    if (!accountId) {
        throw new Error("Secrets can only be stored for an account");
    }
    const cache = await caches.open(SECRET_CACHE_NAME);
    const existing = await cachedText(cache, reservationCacheKey(accountId));
    if (existing) {
        return existing;
    }
    const reservation = crypto.randomUUID();
    await cache.put(reservationCacheKey(accountId), new Response(reservation));
    return reservation;
}

// Without an expiration the latest one the session can have is used.
// TODO: Remove after 2027-03-21 and make expiresAt required. Only older tabs and migrations
// started by older versions store a key without an expiration.
async function storeSecretKeyInCache(secretKey: string, accountId?: string, reservation?: string, expiresAt?: number): Promise<void> {
    if (!accountId) {
        throw new Error("Secrets can only be stored for an account");
    }
    if (typeof secretKey !== "string" || !secretKey) {
        throw new Error("Invalid secret");
    }
    const record = { key: secretKey, expires_at: expiresAt ?? latestSessionExpiration() };
    if (!isValidExpiration(record.expires_at) || record.expires_at <= nowSeconds()) {
        throw new Error("The session of the secret has expired");
    }
    const cache = await caches.open(SECRET_CACHE_NAME);
    if (!reservation || await cachedText(cache, reservationCacheKey(accountId)) !== reservation) {
        throw new Error("The secret was deleted after the reservation");
    }
    await writeSecretRecord(cache, secretCacheKey(accountId), record);
}

async function getSecretKeyFromCache(accountId?: string): Promise<string | null> {
    try {
        const cache = await caches.open(SECRET_CACHE_NAME);
        return (await readSecretRecord(cache, secretCacheKey(accountId)))?.key ?? null;
    } catch (e) {
        console.error('Service Worker: Failed to get secretKey from cache:', e);
    }
    return null;
}

// Called after the refresh session of the account was rotated. A missing secret is not restored.
async function updateSecretExpiration(accountId?: string, expiresAt?: number): Promise<void> {
    if (!accountId || !isValidExpiration(expiresAt)) {
        throw new Error("Invalid expiration");
    }
    const cache = await caches.open(SECRET_CACHE_NAME);
    const name = secretCacheKey(accountId);
    const record = await readSecretRecord(cache, name);
    if (record) {
        await writeSecretRecord(cache, name, { ...record, expires_at: expiresAt });
    }
}

// Removes expired and invalid secrets. With a sweep message, secrets and reservations of
// accounts that are not listed are removed as well.
async function sweepSecretKeys(keep?: SecretSweepMessage): Promise<SecretSweepResult> {
    if (keep !== undefined && (!keep || !Array.isArray(keep.accounts) || keep.accounts.some((id) => typeof id !== "string"))) {
        throw new Error("Invalid sweep message");
    }
    const kept = new Set(keep?.accounts);
    const isRemoved = (accountId: string) => keep !== undefined && !kept.has(accountId);
    const missing = new Set(kept);
    const cache = await caches.open(SECRET_CACHE_NAME);
    for (const request of await cache.keys()) {
        const name = cacheEntryName(request);
        // TODO: Remove after 2027-03-21 together with LEGACY_SECRET_KEY.
        if (name === LEGACY_SECRET_KEY) {
            if (keep && !keep.legacy) {
                await cache.delete(name);
            } else {
                await readSecretRecord(cache, name);
            }
        } else if (name?.startsWith(SECRET_KEY_PREFIX)) {
            const accountId = name.substring(SECRET_KEY_PREFIX.length);
            if (isRemoved(accountId)) {
                await cache.delete(name);
            } else if (await readSecretRecord(cache, name)) {
                missing.delete(accountId);
            }
        } else if (name?.startsWith(RESERVATION_PREFIX) && isRemoved(name.substring(RESERVATION_PREFIX.length))) {
            await cache.delete(name);
        }
    }
    return { missing: [...missing] };
}

async function clearSecretKeyFromCache(accountId?: string): Promise<void> {
    const cache = await caches.open(SECRET_CACHE_NAME);
    if (accountId) {
        await cache.delete(reservationCacheKey(accountId));
    }
    await cache.delete(secretCacheKey(accountId));
}

async function clearAllSecretKeysFromCache(): Promise<void> {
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
                await storeSecretKeyInCache(msg.data as string, msg.account_id, msg.reservation, msg.expires_at);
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
            await answerSecretMessage(e, msg, async () => ({ data: await getSecretKeyFromCache(msg.account_id) }));
            break;

        case MessageType.ClearSecret:
            await answerSecretMessage(e, msg, async () => {
                await clearSecretKeyFromCache(msg.account_id);
                return { data: "cleared" };
            });
            break;

        case MessageType.ClearAllSecrets:
            await answerSecretMessage(e, msg, async () => {
                await clearAllSecretKeysFromCache();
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
