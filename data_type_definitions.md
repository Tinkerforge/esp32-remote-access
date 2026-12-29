# Data formats and encryption

This describes the formats implemented by the frontend and backend. See
[api.md](api.md) for routes, [sequence.md](sequence.md) for flows, and
[db_connector/src/schema.rs](db_connector/src/schema.rs) for database column types.

## Account keys and salts

The browser derives two separate values from the password using Argon2id with
19 × 1024 KiB of memory (19 MiB), 2 iterations and parallelism 1:

| Value | Output size | Use |
| --- | --- | --- |
| `login_key` | 24 bytes | Sent to the backend as a password-equivalent credential |
| `secret_key` | 32 bytes | Encrypts/decrypts the user's account secret locally |

For registration, password changes and recovery, each salt consists of 24 bytes
from `GET /api/auth/generate_salt` followed by 24 browser-generated random bytes
(48 bytes total). The salt endpoint is stateless: the backend neither caches
issued salts nor verifies that submitted salts contain an issued value. Unknown
email addresses queried through `get_login_salt` receive a cached synthetic salt.

The account `secret` is the 32-byte private key from a libsodium box key pair.
Its public key is derived with `crypto_scalarmult_base(secret)`. The browser
stores the private key on the server encrypted with
`crypto_secretbox_easy(secret, secret_nonce, secret_key)`; the nonce is 24 bytes.
The ciphertext is 48 bytes (32-byte secret plus 16-byte authentication overhead).
The backend stores the ciphertext, nonce and salt, and separately applies
Argon2 to the submitted `login_key` with a fresh server-side salt before storing
its password hash.

The browser keeps the derived `secret_key` of every logged in account in the
service worker's IndexedDB database (`account-secrets`, object store
`secrets`, keyed by account UUID). Each record holds the Base64 key encrypted
with AES-256-GCM under a non-extractable Web Crypto key of the account, the
wrapping key itself, a random 12-byte IV and `expires_at`. Every write uses a
new wrapping key and IV. The additional authenticated data
`secret-v1/ACCOUNT_UUID` binds the ciphertext to its account and the storage
version (`version: 1`), so a record moved to another account fails to decrypt
and is removed. Records are written and removed in IndexedDB transactions.
`expires_at` is the refresh session's expiration as a Unix timestamp in
seconds. The account list in local storage (`accounts`)
holds each account's UUID, email, login salt, whether its refresh session
expired, and a random session ID that changes with every login. The decrypted
secret and public key of the account shown in a tab are also held in frontend
memory when needed.
The database survives worker and browser restarts. Logging out of an account
clears its key. Without IndexedDB or support for storing a `CryptoKey`, the
key is not stored and signing in fails. There is no fallback to plain text.
Scripts of the same origin can still use a stored wrapping key to decrypt its
record, and the records offer no protection against access to the browser
profile.

Older versions stored the keys as plain text in Cache Storage
(`secret-cache-v1`, key `secret-key/ACCOUNT_UUID`), either as a JSON record
`{key, expires_at}` or as the plain key. A plain key is given the longest
remaining session lifetime (60 days from when it is first read). The service
worker moves such a key into IndexedDB after a successful refresh of its
account's session, verifies the new record and only then removes the old
entry, so an interrupted migration is resumed by the next refresh. Until then
the key is reported as pending migration and is not returned. Tabs loaded
before this version do not understand that answer, so they still receive the
plain key. Expired, invalid
and orphaned entries are removed, as is the cache once it is empty.

Storing a key requires a reservation (object store `reservations`) that the
frontend requests before deriving the key. Deleting the account's key also
deletes its reservation, so a write started before a logout is rejected and
can not restore the key. The service worker answers every
deletion and handles secret operations in the order it receives them. A
deletion the service worker did not confirm is recorded in local storage
(`pendingSecretCleanup`, containing only account UUIDs). Keys of these
accounts are not used, and the deletion is retried on the next start and
before the account signs in again.

Account display names and email addresses are stored as ordinary database text.
Per-user device names, notes, grouping names and authorization-token names are
sealed to the account public key by the frontend/device; these ciphertexts use
Base64 strings where a JSON/database text field is expected. The backend stores
these fields as opaque strings; it does not enforce their encryption format.

Implementation: [frontend/src/utils.tsx](frontend/src/utils.tsx),
[Register.tsx](frontend/src/components/Register.tsx),
[Login.tsx](frontend/src/components/Login.tsx), [sw.ts](frontend/src/sw.ts),
[secretStorage.ts](frontend/src/secretStorage.ts).

## Device authorization token

A token copied from the tokens page bundles registration authorization and the
recipient's public key. It is distinct from access/refresh JWTs and from the
UUID identifying a token record in the database.

The complete byte buffer is encoded using the **Flickr Base58** alphabet:

```text
123456789abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ
```

| Field | Offset | Size | Representation before Base58 encoding |
| --- | --- | --- | --- |
| Authorization credential | 0 | 32 bytes | Random raw token bytes |
| User UUID | 32 | 36 bytes | UTF-8 canonical UUID text, including hyphens |
| User public key | 68 | 32 bytes | Raw libsodium box public key |
| User email | 100 | Variable | UTF-8 bytes; no terminator or length prefix |
| Checksum | Final 32 bytes | 32 bytes | Argon2id digest of all preceding bytes |

The checksum uses an **eight-byte all-zero salt**, 19 × 1024 KiB memory,
2 iterations, parallelism 1 and a 32-byte output. It is an integrity checksum,
not a signature. The email occupies the bytes between the fixed 100-byte prefix
and the final 32-byte digest. Total decoded length is `132 + email_byte_length`.

The database/API represents the raw 32-byte authorization credential with
standard Base64. Devices extract it from the copied Base58 token and send this
Base64 string plus the user UUID to `PUT /api/add_with_token` or use it in
`UserAuth.AuthToken` for `PUT /api/allow_user`.

Token metadata includes `id`, `use_once`, encrypted `name`, `created_at` and
nullable `last_used_at`. API timestamps are Unix seconds. Successful token
validation updates `last_used_at`; a single-use token remains in the database
but is rejected after it has been used. Validation happens before registration
finishes, so a later registration error can still leave it marked used.

### Service token

`GET /api/auth/service_token` returns `OPTIONAL_SERVICE_AUTH_TOKEN` verbatim
without user authentication. An unset or empty value returns HTTP 500. The value
is the Base64 encoding of a 64-byte Ed25519 signature followed by a Base58 token
in the format above. Devices check the signature, the server does not.

The token is public. The signature protects devices from a foreign token, but
everyone can read the token and add devices to its account. Use a dedicated
account that owns nothing else. Requests are only [limited](api.md#rate-limits)
per source IP.

Implementation: [Tokens.tsx](frontend/src/pages/Tokens.tsx),
[create_authorization_token.rs](backend/src/routes/user/create_authorization_token.rs),
[validate_auth_token](backend/src/utils.rs).

## Recovery file

The downloaded recovery file is JSON containing:

```json
{
  "email": "user@example.com",
  "secret": "<standard Base64 of the raw 32-byte account private key>",
  "hash": "<standard Base64 of SHA-256(UTF-8(email + secret))>"
}
```

The hash covers the exact email and Base64 secret strings concatenated without
a separator. It detects changes to the file; it is not keyed authentication.
The file contains an **unencrypted account private key** and should be kept
private. Recovery still requires the emailed recovery-link token. Reusing this
secret preserves the ability to decrypt existing device keys. Recovering with a
new secret deletes the user's stored WireGuard keys and marks device access
records invalid until devices are configured again.

Implementation: [RecoveryDataComponent.tsx](frontend/src/components/RecoveryDataComponent.tsx),
[Recovery.tsx](frontend/src/pages/Recovery.tsx).

## WireGuard key records

Registration supplies exactly five `Keys` entries per user/device registration:

| Field | Representation |
| --- | --- |
| `web_private` | Sealed-box ciphertext of the Base64 browser private-key string; JSON byte array |
| `psk` | Sealed-box ciphertext of the Base64 preshared-key string; JSON byte array |
| `charger_public` | Standard Base64 device public key |
| `web_address`, `charger_address` | IP network strings with prefix length |
| `connection_no` | Device connection-slot number |

`GET /api/charger/get_key?cid=DEVICE_UUID` returns a matching record with fields
`id`, `charger_id`, `charger_pub`, `charger_address`, `web_private`, `psk` and
`web_address`. The worker opens sealed boxes using the account key pair and
UTF-8-decodes the resulting Base64 strings before passing them to WASM.

Key use is tracked in `AppState.keys_in_use`, not a database `in_use` column.
The WebSocket upgrade reserves a key; disconnect releases it. The key-selection
handler refuses allocation once five keys for that device are active.

The separate **management tunnel** has server-readable key material in
`chargers`: `management_private`, `charger_pub` and `psk` are Base64 strings of
32 bytes each, plus the two management IP networks. Registration rejects a
`charger_pub` or `psk` of any other form with HTTP 400. Device passwords are
stored as Argon2 hashes. The browser/device remote tunnel's private key and PSK
remain sealed while relayed through the backend.

## Device identifiers

A device's database/API `id` is a UUID, separate from the numeric hardware `uid`.
Human-readable UIDs use Flickr Base58 up to and including **257899**, and
z-base-32 above that threshold. The z-base-32 alphabet is
`ybndrfg8ejkmcpqxot1uwisza345h769`; the backend accepts either case in that branch.
This is integer encoding, not Base32 encoding of a byte array. The authorization
token format above always uses Flickr Base58 regardless of device UID.

Implementation: [base58.ts](frontend/src/base58.ts),
[zbase32.ts](frontend/src/zbase32.ts),
[charger/add.rs](backend/src/routes/charger/add.rs).
