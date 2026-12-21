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
}

export interface Message {
    receiver_id?: string,
    // Secret messages without an account refer to the key from before multi-account support.
    account_id?: string,
    type: MessageType,
    id?: string,
    // Storing a secret requires a reservation that has not been invalidated by a deletion since.
    reservation?: string,
    data: FetchMessage | ResponseMessage | SetupMessage | ErrorMessage | Uint8Array | string | null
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
