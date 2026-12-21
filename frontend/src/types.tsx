export enum MessageType {
    Websocket,
    FileDownload,
    Fetch,
    FetchResponse,
    Setup,
    Error,
    StoreSecret,
    RequestSecret,
    ClearSecret,
    ClearAllSecrets,
    ReserveSecret,
    UpdateSecretExpiration,
    SweepSecrets,
}

export interface Message {
    receiver_id?: string,
    // Secret messages without an account refer to the key from before multi-account support.
    account_id?: string,
    type: MessageType,
    id?: string,
    // Storing a secret requires a reservation that has not been invalidated by a deletion since.
    reservation?: string,
    // Unix timestamp in seconds after which a stored secret is no longer returned.
    expires_at?: number,
    data: FetchMessage | ResponseMessage | SetupMessage | ErrorMessage | SecretSweepMessage | SecretSweepResult | Uint8Array | string | null
}

export interface SecretSweepMessage {
    // Secrets and reservations of other accounts are removed.
    accounts: string[],
    // Whether to keep the secret from before multi-account support.
    // TODO: Remove after 2027-03-21 together with the legacy secret.
    legacy: boolean,
}

export interface SecretSweepResult {
    // Accounts of the sweep message without a usable secret.
    missing: string[],
}

export interface FetchMessage {
    method: string,
    headers: [string, string][],
    body?: ArrayBuffer,
    url: string,
}

export interface ResponseMessage {
    status: number,
    statusText: string,
    headers: [string, string][],
    body: ArrayBuffer,
}

export interface SetupMessage {
    apiBase: string,
    chargerID: string,
    port: number,
    secret: Uint8Array,
    debugMode: boolean,
    mtu: number,
}

export interface ErrorMessage {
    translation: string,
    format: unknown,
}

export interface ChargerKeys {
    id: string,
    charger_id: string,
    charger_pub: string,
    charger_address: string,
    web_private: number[],
    psk: number[],
    web_address: string,
    ipv6_supported?: boolean,
    ipv4_fallback?: { web_address: string, charger_address: string },
}
