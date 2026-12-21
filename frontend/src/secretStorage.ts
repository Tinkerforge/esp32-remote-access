// Persists the derived secret keys of the accounts in IndexedDB. Each key is encrypted with
// a non-extractable AES-GCM key of its account, which is stored in the same record.

const DATABASE_NAME = "account-secrets";
const DATABASE_VERSION = 1;
const SECRETS = "secrets";
const RESERVATIONS = "reservations";
export const SECRET_STORAGE_VERSION = 1;
const IV_LENGTH = 12;

interface SecretRecord {
    version: number,
    wrapping_key: CryptoKey,
    iv: Uint8Array<ArrayBuffer>,
    ciphertext: Uint8Array<ArrayBuffer>,
    // Unix timestamp in seconds, like the refresh_expires_at returned by the server.
    expires_at: number,
}

export function nowSeconds() {
    return Math.floor(Date.now() / 1000);
}

export function isValidExpiration(expiresAt: unknown): expiresAt is number {
    return typeof expiresAt === "number" && Number.isFinite(expiresAt);
}

let database: Promise<IDBDatabase> | null = null;

function openDatabase(): Promise<IDBDatabase> {
    if (database) {
        return database;
    }
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof indexedDB === "undefined") {
            throw new Error("IndexedDB is not available");
        }
        const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
        request.onupgradeneeded = () => {
            request.result.createObjectStore(SECRETS);
            request.result.createObjectStore(RESERVATIONS);
        };
        request.onsuccess = () => {
            const db = request.result;
            const forget = () => {
                if (database === opening) {
                    database = null;
                }
            };
            db.onversionchange = () => {
                db.close();
                forget();
            };
            db.onclose = forget;
            resolve(db);
        };
        request.onerror = () => reject(request.error);
    });
    database = opening;
    opening.catch(() => {
        if (database === opening) {
            database = null;
        }
    });
    return opening;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// Resolves after the transaction is committed. Changes are discarded if the operation throws.
async function transaction<T>(stores: string[], mode: IDBTransactionMode, operation: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const db = await openDatabase();
    const tx = db.transaction(stores, mode, { durability: "strict" });
    const committed = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("The transaction was aborted"));
    });
    committed.catch(() => undefined);
    let result: T;
    try {
        result = await operation(tx);
    } catch (e) {
        try {
            tx.abort();
        } catch {
            // The transaction already finished.
        }
        throw e;
    }
    await committed;
    return result;
}

function additionalData(accountId: string) {
    return new TextEncoder().encode(`secret-v${SECRET_STORAGE_VERSION}/${accountId}`);
}

function isUsableRecord(record: unknown): record is SecretRecord {
    if (typeof record !== "object" || record === null) {
        return false;
    }
    const candidate = record as Partial<SecretRecord>;
    return candidate.version === SECRET_STORAGE_VERSION
        && typeof candidate.wrapping_key === "object" && candidate.wrapping_key !== null
        && ArrayBuffer.isView(candidate.iv) && candidate.iv.byteLength === IV_LENGTH
        && ArrayBuffer.isView(candidate.ciphertext)
        && isValidExpiration(candidate.expires_at) && candidate.expires_at > nowSeconds();
}

async function wrapSecret(accountId: string, key: string, expiresAt: number): Promise<SecretRecord> {
    if (typeof key !== "string" || !key) {
        throw new Error("Invalid secret");
    }
    if (!isValidExpiration(expiresAt) || expiresAt <= nowSeconds()) {
        throw new Error("The session of the secret has expired");
    }
    const wrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
    const plaintext = new TextEncoder().encode(key);
    try {
        const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: additionalData(accountId) }, wrappingKey, plaintext);
        return {
            version: SECRET_STORAGE_VERSION,
            wrapping_key: wrappingKey,
            iv,
            ciphertext: new Uint8Array(ciphertext),
            expires_at: expiresAt,
        };
    } finally {
        plaintext.fill(0);
    }
}

async function unwrapSecret(accountId: string, record: SecretRecord): Promise<string> {
    const plaintext = new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: record.iv, additionalData: additionalData(accountId) },
        record.wrapping_key,
        record.ciphertext,
    ));
    try {
        return new TextDecoder().decode(plaintext);
    } finally {
        plaintext.fill(0);
    }
}

// Deleting the secret of the account also deletes its reservation. This rejects writes
// that were started before the deletion, even if the service worker restarted since.
export async function reserveSecret(accountId: string): Promise<string> {
    return await transaction([RESERVATIONS], "readwrite", async (tx) => {
        const store = tx.objectStore(RESERVATIONS);
        const existing: unknown = await requestResult(store.get(accountId));
        if (typeof existing === "string" && existing) {
            return existing;
        }
        const reservation = crypto.randomUUID();
        await requestResult(store.put(reservation, accountId));
        return reservation;
    });
}

export async function storeSecret(accountId: string, key: string, expiresAt: number, reservation?: string): Promise<void> {
    const record = await wrapSecret(accountId, key, expiresAt);
    await transaction([SECRETS, RESERVATIONS], "readwrite", async (tx) => {
        const stored: unknown = await requestResult(tx.objectStore(RESERVATIONS).get(accountId));
        if (!reservation || stored !== reservation) {
            throw new Error("The secret was deleted after the reservation");
        }
        await requestResult(tx.objectStore(SECRETS).put(record, accountId));
    });
}

// TODO: Remove after 2027-03-21 together with the migration of keys stored as plain text.
// Stores the secret unless the account already has a usable one. Returns whether it was stored.
export async function importSecret(accountId: string, key: string, expiresAt: number): Promise<boolean> {
    const record = await wrapSecret(accountId, key, expiresAt);
    return await transaction([SECRETS], "readwrite", async (tx) => {
        const store = tx.objectStore(SECRETS);
        if (isUsableRecord(await requestResult(store.get(accountId)))) {
            return false;
        }
        await requestResult(store.put(record, accountId));
        return true;
    });
}

// Returns null and removes the record if it is expired or invalid.
export async function readSecret(accountId: string): Promise<string | null> {
    const record: unknown = await transaction([SECRETS], "readonly", (tx) => requestResult(tx.objectStore(SECRETS).get(accountId)));
    if (record === undefined) {
        return null;
    }
    if (isUsableRecord(record)) {
        try {
            return await unwrapSecret(accountId, record);
        } catch (e) {
            console.error("Failed to decrypt a stored secret:", e);
        }
    }
    await transaction([SECRETS], "readwrite", (tx) => requestResult(tx.objectStore(SECRETS).delete(accountId)));
    return null;
}

// Called after the refresh session of the account was rotated. A missing or expired secret is not restored.
export async function updateSecretExpiration(accountId: string, expiresAt: number): Promise<void> {
    if (!isValidExpiration(expiresAt)) {
        throw new Error("Invalid expiration");
    }
    await transaction([SECRETS], "readwrite", async (tx) => {
        const store = tx.objectStore(SECRETS);
        const record: unknown = await requestResult(store.get(accountId));
        if (isUsableRecord(record)) {
            await requestResult(store.put({ ...record, expires_at: expiresAt }, accountId));
        } else if (record !== undefined) {
            await requestResult(store.delete(accountId));
        }
    });
}

export async function deleteSecret(accountId: string): Promise<void> {
    await transaction([SECRETS, RESERVATIONS], "readwrite", async (tx) => {
        await requestResult(tx.objectStore(RESERVATIONS).delete(accountId));
        await requestResult(tx.objectStore(SECRETS).delete(accountId));
    });
}

export async function deleteAllSecrets(): Promise<void> {
    await transaction([SECRETS, RESERVATIONS], "readwrite", async (tx) => {
        await requestResult(tx.objectStore(RESERVATIONS).clear());
        await requestResult(tx.objectStore(SECRETS).clear());
    });
}

// Removes expired and invalid secrets. With a list of accounts to keep, secrets and
// reservations of other accounts are removed as well. Returns the accounts with a usable secret.
export async function sweepSecrets(keep?: Set<string>): Promise<Set<string>> {
    const usable = new Set<string>();
    await transaction([SECRETS, RESERVATIONS], "readwrite", async (tx) => {
        const secrets = tx.objectStore(SECRETS);
        const keys = await requestResult(secrets.getAllKeys());
        const records: unknown[] = await requestResult(secrets.getAll());
        for (const [index, key] of keys.entries()) {
            const accountId = String(key);
            if ((keep && !keep.has(accountId)) || !isUsableRecord(records[index])) {
                secrets.delete(key);
            } else {
                usable.add(accountId);
            }
        }
        if (keep) {
            const reservations = tx.objectStore(RESERVATIONS);
            for (const key of await requestResult(reservations.getAllKeys())) {
                if (!keep.has(String(key))) {
                    reservations.delete(key);
                }
            }
        }
    });
    return usable;
}
