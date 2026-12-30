# API reference

The running application mounts routes under **`/api`**. The tables below give
paths relative to that prefix and reflect registration in
[routes/mod.rs](backend/src/routes/mod.rs) and its scope modules.

For request/response schemas, run `cargo run --bin api_docs` from `backend/`.
Swagger UI is at `http://localhost:12345/`; JSON is at
`http://localhost:12345/api-docs/openapi.json`. This separate binary binds to
`0.0.0.0:12345` and serves documentation only. Generated paths omit `/api`.
`frontend/src/schema.d.ts` contains the frontend's generated API types.

## Authentication

JWT-protected routes accept an `access_token` cookie or an
`Authorization: Bearer TOKEN` header. Cookie lookup takes precedence. Refresh
uses the `refresh_token` cookie or a Bearer refresh JWT instead. Login issues
cookies, not a JSON token body. Access JWTs last 6 minutes; refresh JWTs last
60 days and also require a stored session record. Each account can retain up to
1,000 refresh sessions. Issuing a new token at the limit removes the oldest
sessions, keeping the new login usable. Normal token rotation replaces its
previous session and does not accumulate sessions. Evicted sessions need to
log in again once their access JWT expires.

### Account-scoped sessions

The frontend can be logged in to several accounts at once. Every JWT-protected
route below, as well as `/auth/jwt_refresh`, is also registered below
`/accounts/{account_id}`, for example `/api/accounts/UUID/user/me` or
`/api/accounts/UUID/charger/get_devices`. These routes use the
`account_access_token` and `account_refresh_token` cookies, which
`/auth/account_login` and `/auth/migrate_session` set with path
`/api/accounts/UUID`. Bearer tokens are accepted as well. Tokens and refresh
sessions of another account are rejected with 401, and a rejected refresh
session is not consumed. Logout below this path removes only that account's
cookies.

`refresh_expires_at` is the expiration of the issued refresh JWT as a Unix
timestamp in seconds. The JWTs themselves stay in the HttpOnly cookies.

Device endpoints authenticate using credentials in their request bodies;
authorization-token endpoints are distinct from JWT authentication. JSON byte
vectors are arrays of integers; fields explicitly defined as Base64 strings
must remain strings. See [data formats](data_type_definitions.md).

The frontend runs device web interfaces in sandboxed iframes without
`allow-same-origin`, giving them an opaque origin. WebKit can still attach
`SameSite=Strict` session cookies to requests from these frames. The API
returns `403 Forbidden` for requests with `Origin: null` and for frame
navigations identified by a `Sec-Fetch-Dest` value of `iframe` or `frame`.

## Account authentication routes

These routes do not require an access JWT.

| Method | Path | Purpose / main input |
| --- | --- | --- |
| GET | `/auth/generate_salt` | Return 24 random bytes; stateless |
| GET | `/auth/get_login_salt?email=...` | Return stored login salt or cached synthetic salt |
| POST | `/auth/register` | Register `name`, `email`, login key/salt and encrypted secret/nonce/salt; returns 201. Names can have 3 to 64 characters and no control characters |
| GET | `/auth/verify?id=...` | Verify an emailed UUID and redirect to the frontend |
| POST | `/auth/resend_verification` | Request another verification email with `{email}`. Also returns 200 if the mail limit is reached, the last link then stays valid |
| POST | `/auth/login` | Validate `{email, login_key}` and set site-wide cookies |
| POST | `/auth/account_login` | Validate `{email, login_key}`, set account-scoped cookies and return `{id, refresh_expires_at}` |
| POST | `/auth/migrate_session` | Consume the site-wide refresh session, set account-scoped cookies, remove the site-wide cookies and return `{id, refresh_expires_at}` |
| GET | `/auth/jwt_refresh` | Rotate the refresh session and issue new cookies; requires refresh JWT. Below `/accounts/{account_id}` returns `{refresh_expires_at}`, the site-wide route returns an empty body. A rejected session also removes the cookies, a server error keeps them |
| POST | `/accounts/{account_id}/auth/end_session` | Delete the account's refresh session named by the refresh cookie and clear the cookies. Succeeds without a valid session |
| GET | `/auth/start_recovery?email=...` | Email a recovery link. Unknown accounts, accounts with a pending email change and accounts that reached the mail limit also return 200, but get no link |
| POST | `/auth/recovery` | Consume `recovery_key` and replace login/encrypted-secret fields; `reused_secret` controls device-key invalidation. Deletes all refresh sessions and other recovery links of the account |
| POST | `/auth/revert_email` | Undo an email change with the `{token}` that was sent to the previous address. Deletes all refresh sessions, recovery links and verification rows of the account. Already issued access JWTs stay valid until they expire |
| GET | `/auth/service_token` | Return `OPTIONAL_SERVICE_AUTH_TOKEN` verbatim, without authentication; unset/empty returns 500. The token is public, see [service token](data_type_definitions.md#service-token) |

Email-related requests can send `X-Lang`, for example `de` or `en`.

## User routes

All require an access JWT.

| Method | Path | Purpose / main input |
| --- | --- | --- |
| GET | `/user/me` | Current account `id`, `name`, `email`, `has_old_charger` |
| GET | `/user/get_secret` | Encrypted account `secret`, `secret_nonce`, `secret_salt` |
| PUT | `/user/update_user` | Update `{name, email, login_key}`. Changing the email requires the current `login_key` and starts verification. Without the key it fails with 400, with a wrong one with 401. A changed name follows the rules of `/auth/register` |
| PUT | `/user/update_password` | Verify `old_login_key`, store new login/encrypted-secret fields, delete all refresh sessions and recovery links of the account |
| GET | `/user/logout?logout_all=false` | Delete current refresh session and clear cookies; `true` deletes all refresh sessions |
| DELETE | `/user/delete` | Delete account, requiring `{login_key}` |
| POST | `/user/create_authorization_token` | Create token with `{use_once, name}`; returns 201 and token metadata |
| GET | `/user/get_authorization_tokens` | Return `{tokens: [...]}` including raw Base64 credentials and metadata |
| DELETE | `/user/delete_authorization_token` | Delete the user's token using `{id}` |

The frontend seals authorization-token names to the account public key. The
backend handles them as opaque strings.

## Device and relay routes

| Method | Path | Authentication | Purpose |
| --- | --- | --- | --- |
| PUT | `/charger/add` | Access JWT | Register a device with five remote-key records. Updates the existing record only if the caller is its sole user |
| DELETE | `/charger/remove` | Access JWT | Remove current user's association using `{charger: UUID}`; delete device when last user leaves |
| GET (WebSocket) | `/charger/get_devices` | Access JWT | Initial device list and live state changes |
| POST | `/charger/info` | Access JWT | `{charger: UUID}` → port, connection status, firmware, MTU and name |
| POST | `/charger/update_note` | Access JWT | Update sealed `{charger_id, note}` for current user |
| GET | `/charger/get_key?cid=...` | Access JWT | Select a remote key record; 404 when no key is available |
| GET (WebSocket) | `/ws?key_id=...` | Access JWT + key ownership | Relay encrypted WireGuard datagrams |
| GET | `/webinterface?charger=...` | Access JWT + device access | Serve firmware-version-specific HTML file |
| PUT | `/add_with_token` | Authorization token + user UUID | Register without login cookies. Always creates a new record and removes the user's access to an existing one with the same UID |
| PUT | `/allow_user` | Device credentials + target user's `LoginKey` or `AuthToken` | Store target user's access and five remote keys |
| PUT | `/charger/allow_user` | Access JWT plus the same body credentials | Legacy alias of `/allow_user` |
| PUT | `/management` | Device credentials | Identify/reconcile device and report metadata |
| DELETE | `/selfdestruct` | Device credentials | Delete device and all its user associations/keys |
| POST | `/send_chargelog_to_user` | Device credentials in multipart metadata | Email uploaded charge log |

`/selfdestruct` is registered at the API root: use `/api/selfdestruct`.
The generated document includes `/ws`; the JWT-protected legacy
`/charger/allow_user` alias shares the body schema documented for `/allow_user`.

### Device list WebSocket

Connect to `wss://HOST/api/charger/get_devices` with the access cookie (or a
Bearer header when the client supports custom upgrade headers). The first
**text frame** contains a JSON array. Later text frames upsert a device after
connection, registration, sharing or note changes:

```json
{
  "type": "state_change",
  "charger": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "uid": 12345,
    "name": "<Base64 sealed name>",
    "note": null,
    "status": "Connected",
    "port": 80,
    "valid": true,
    "last_state_change": 1780000000,
    "firmware_version": "2.6.7",
    "added_at": null
  }
}
```

`status` serializes as `"Connected"` or `"Disconnected"`, not an integer.
Timestamps are Unix seconds or `null`; old associations may have no `added_at`.
When a device is removed from the account, including access revoked by the
device, the server sends:

```json
{"type": "device_removed", "charger_id": "550e8400-e29b-41d4-a716-446655440000"}
```

Clients must remove that UUID from their cloud device list. Local discovery
may still show the device independently. All active tabs/sessions for the account
receive updates, with names and notes specific to that account. Each connection
receives its initial array before queued updates; slow clients are disconnected
and should reconnect to obtain a fresh snapshot.

Account deletion sends removals to that account's active sessions, while devices
shared with other accounts remain available to those accounts. Recovery using a
new encryption key sends `state_change` updates with `valid: false`; recovery
that reuses the key leaves device validity unchanged.

Creating, renaming, deleting or changing the default grouping, and adding or
removing grouping members, sends the owning account:

```json
{"type": "groupings_changed"}
```

Clients reload `/api/grouping/list` for these notifications and after connecting
or reconnecting. The frontend preserves the selected filter on remote changes
and clears it if the selected group was deleted. Device removals also refresh
groupings to reflect cascaded membership deletions.

This is not a plain HTTP GET returning JSON; clients expecting the old response
must use a WebSocket upgrade and read its initial text frame.

### Remote relay WebSocket

Fetch a key with `/charger/get_key?cid=DEVICE_UUID`, decrypt it locally, then
upgrade `/ws?key_id=KEY_UUID`. A successful upgrade reserves the key in memory.
Each **binary frame** carries an encrypted WireGuard packet; no JSON envelope
is used. A live device management tunnel is required. Disconnect releases the
key and sends a device `Disconnect` command.

Both WebSocket handlers send ping frames every 5 seconds and close the
connection after 15 seconds without a ping/pong heartbeat. Protocol clients must
handle ping/pong frames; browser WebSocket implementations do this themselves.

The relay queues up to 64 packets per client and drops further ones while the
queue is full. WireGuard tolerates this loss. A relay client that accepts no
frame for 15 seconds is disconnected.

### Management V2

The JSON envelope is externally tagged by data version:

```json
{
  "data": {
    "V2": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "password": "<device password from registration>",
      "port": 80,
      "firmware_version": "2.6.7",
      "configured_users": [
        {"user_id": "550e8400-e29b-41d4-a716-446655440001", "name": "<sealed name>"}
      ],
      "mtu": 1240
    }
  }
}
```

`configured_users` can identify a user by email instead of UUID. The response
contains `time`, parallel arrays `configured_users`, `configured_users_emails`
and `configured_users_uuids`, plus nullable `uuid` for legacy device migration.
Older V1 data and top-level numeric `id`/`password` remain supported. The device
type is inferred from the `User-Agent` header. Missing MTU is retained in the
database; `/charger/info` falls back to 1240 when none is stored.

### Charge logs

`POST /send_chargelog_to_user` accepts multipart fields `json` (metadata) and
`chargelog` (file). Metadata includes `charger_uuid`, device `password`,
`user_uuid`, `filename`, `display_name`, `monthly_send` and optional `lang`.
The HTTP handler currently selects language from `X-Lang`. The backend also
supports charge-log request/metadata packets and TCP transfer inside the
management tunnel; see [packet.rs](backend/src/udp_server/packet.rs) and
[multiplex.rs](backend/src/udp_server/multiplex.rs) for the binary protocol.
Those logs are processed by the backend for email delivery.

The same checks apply to both paths. The recipient must have access to the
device, otherwise the request fails with 400. The mail goes to the confirmed
address, which is the previous one while an email change is pending. Without a
confirmed address the request fails with 403. `filename` must end in `.pdf` or
`.csv`, and `filename` and `display_name` are limited to 128 bytes each. The
file is limited to 20 MiB, a larger one fails with 413. Inside the tunnel, a
missing recipient or address is reported as NACK `Unauthorized`, and invalid
names or a file that is too large as `InternalError`.

## Grouping routes

All require an access JWT; updates verify ownership of the grouping. Adding a
device additionally verifies the user's device access. Group membership does
not grant access.

| Method | Path | Main input / response |
| --- | --- | --- |
| GET | `/grouping/list` | `{groupings: [{id, name, device_ids, is_default}]}` |
| POST | `/grouping/create` | `{name, is_default}` → created grouping; `is_default` defaults to false |
| PUT | `/grouping/edit` | `{grouping_id, name?, is_default?}` → updated grouping |
| DELETE | `/grouping/delete` | `{grouping_id}` |
| POST | `/grouping/add_device` | `{grouping_id, device_id}` → membership |
| DELETE | `/grouping/remove_device` | `{grouping_id, device_id}` |

The frontend sends grouping names as Base64 sealed-box ciphertext. Setting a
new default clears the previous default, and a database partial unique index
enforces at most one default per user. Membership pairs are unique.

## Other routes and error behavior

`POST /api/check_expiration` takes `{token_type: "Recovery" | "Verification",
token: UUID}` and returns a JSON boolean indicating whether the token is valid.
Verification tokens must exist and be unexpired; expired registration rows can
remain stored during account retention. Recovery tokens are checked for row
existence, with expiry enforced by periodic cleanup. The endpoint is IP-rate-limited.

`GET /api/state` is registered only with `debug_assertions`; it exposes in-memory
relay state without JWT protection. It is absent in release builds.

Errors are often plain text, rather than a common JSON error object. Check
[error.rs](backend/src/error.rs) and each handler for exact status codes. Missing
accounts/devices/groupings commonly return 400 rather than 404; unavailable keys
return 404, and invalid credentials/access return 401. The backend has no
dedicated health-check route.

### Rate limits

In normal builds, the shared login limiter allows 5 requests/second with burst
25 per `(email, source IP)` across login, login-salt lookup, recovery start and
verification resend. The device HTTP limiter allows 5 requests/minute with burst
25 per `(device identifier, source IP)` for its guarded routes, including
management, user authorization, self-unregistration and charge-log upload.
`/check_expiration`, `/auth/service_token` and `/add_with_token` share 5
requests/second with burst 25 per source IP.
`/auth/register` allows one request every 10 minutes with burst 10 per source IP,
and 2/minute with burst 100 for all clients together. These are limits on the
handlers that explicitly check a limiter, not a global middleware limit on every
route.

Rejected HTTP requests return 429, a plain-text wait message, and `retry-after`
and `x-retry-after` headers in seconds. Tests lower the shared rates to 1 and the
burst to 5, except for the registration and mail limits. UDP global key searches
have separate limits: 20/minute per IP and 2/second aggregate with burst 4. See
[rate_limit.rs](backend/src/rate_limit.rs).

Account mails are also limited per recipient, independent of the source IP. An
address gets up to three verification mails and three recovery mails at once,
then one of each kind every 30 minutes. Above the limit, `/auth/start_recovery`
and `/auth/resend_verification` return 200 without sending a mail, while
`/auth/register` and email changes return 429 and change nothing. The
notification about an email change is always sent. Up to 200 account mails wait
for delivery. When this queue is full, routes that would send a mail return 503.
Only `/auth/start_recovery` still returns 200, so it does not reveal accounts.
The limits and the queue are kept in memory and are reset by a restart.
