// Runs in device-frame.html, which Frame.tsx loads into an iframe sandboxed without
// allow-same-origin. The opaque origin keeps the device web interface away from the storage,
// cookies and service worker of this application. Its requests and its inner WebSocket are
// passed to Frame.tsx over a MessagePort, which forwards them through the tunnel of the device.
import {
    DEVICE_FRAME_ATTACH,
    DEVICE_FRAME_READY,
    type DeviceFetchRequest,
    type DeviceFrameCommand,
    type DeviceFrameRequest,
    type ResponseMessage,
} from "./types";

// The device interface only checks that it received a connection ID.
const CONNECTION_ID = "device-frame";

const NULL_BODY_STATUSES = [101, 103, 204, 205, 304];
const NORMALIZED_METHODS = ["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"];

let port: MessagePort | undefined;
let nextRequestId = 0;
const pendingRequests = new Map<number, (response: ResponseMessage | undefined) => void>();
let documentWritten = false;

const nativeFetch = window.fetch.bind(window);

function send(message: DeviceFrameRequest, transfer: Transferable[] = []) {
    port?.postMessage(message, transfer);
}

// The device interface addresses the device with the URL of this frame.
function isDeviceUrl(url: URL) {
    return url.origin === location.origin;
}

function takeCredentials(url: URL) {
    const username = decodeURIComponent(url.username) || undefined;
    const password = decodeURIComponent(url.password) || undefined;
    url.username = "";
    url.password = "";
    return {username, password};
}

async function toDeviceRequest(url: URL, request: Request, username?: string, password?: string): Promise<Omit<DeviceFetchRequest, "type" | "id">> {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const headers: [string, string][] = [];
    request.headers.forEach((value, name) => {
        if (name !== "x-connection-id") {
            headers.push([name, value]);
        }
    });
    return {
        method: request.method,
        url: url.pathname + url.search,
        headers,
        body: body && body.byteLength > 0 ? body : undefined,
        username,
        password,
    };
}

function requestFromDevice(request: Omit<DeviceFetchRequest, "type" | "id">, signal?: AbortSignal): Promise<ResponseMessage> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const id = nextRequestId++;
        const abort = () => {
            pendingRequests.delete(id);
            reject(signal?.reason);
        };
        signal?.addEventListener("abort", abort, {once: true});
        pendingRequests.set(id, (response) => {
            pendingRequests.delete(id);
            signal?.removeEventListener("abort", abort);
            if (response) {
                resolve(response);
            } else {
                reject(new TypeError("Failed to fetch"));
            }
        });
        send({type: "fetch", id, ...request}, request.body ? [request.body] : []);
    });
}

function toResponse(message: ResponseMessage) {
    try {
        return new Response(NULL_BODY_STATUSES.includes(message.status) ? null : message.body, {
            status: message.status,
            statusText: message.statusText,
            headers: message.headers,
        });
    } catch {
        throw new TypeError("Failed to fetch");
    }
}

async function deviceFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (!isDeviceUrl(url)) {
        return nativeFetch(input, init);
    }
    const {username, password} = takeCredentials(url);
    const request = input instanceof Request ? new Request(input, init) : new Request(url, init);
    return toResponse(await requestFromDevice(await toDeviceRequest(url, request, username, password), request.signal));
}

type Handler = ((this: unknown, event: Event) => unknown) | null;

function fire(target: EventTarget, type: string, progress = {loaded: 0, total: 0}) {
    const event = type === "readystatechange"
        ? new Event(type)
        : new ProgressEvent(type, {lengthComputable: progress.total > 0, ...progress});
    target.dispatchEvent(event);
    const handler = (target as unknown as Record<string, Handler>)[`on${type}`];
    if (typeof handler === "function") {
        handler.call(target, event);
    }
}

class DeviceXMLHttpRequestUpload extends EventTarget {
    onloadstart: Handler = null;
    onprogress: Handler = null;
    onload: Handler = null;
    onerror: Handler = null;
    onabort: Handler = null;
    ontimeout: Handler = null;
    onloadend: Handler = null;
}

// Supports the parts of XMLHttpRequest that device web interfaces use, without synchronous requests.
class DeviceXMLHttpRequest extends EventTarget {
    static readonly UNSENT = 0;
    static readonly OPENED = 1;
    static readonly HEADERS_RECEIVED = 2;
    static readonly LOADING = 3;
    static readonly DONE = 4;
    readonly UNSENT = 0;
    readonly OPENED = 1;
    readonly HEADERS_RECEIVED = 2;
    readonly LOADING = 3;
    readonly DONE = 4;

    readonly upload = new DeviceXMLHttpRequestUpload();
    readyState = 0;
    status = 0;
    statusText = "";
    responseURL = "";
    responseType: XMLHttpRequestResponseType = "";
    timeout = 0;
    withCredentials = false;

    onreadystatechange: Handler = null;
    onloadstart: Handler = null;
    onprogress: Handler = null;
    onload: Handler = null;
    onerror: Handler = null;
    onabort: Handler = null;
    ontimeout: Handler = null;
    onloadend: Handler = null;

    private method = "GET";
    private url = new URL(location.href);
    private username?: string;
    private password?: string;
    private requestHeaders = new Headers();
    private responseHeaders = new Headers();
    private responseBody = new ArrayBuffer(0);
    private sent = false;
    private uploading = false;
    private generation = 0;
    private timer?: ReturnType<typeof setTimeout>;

    open(method: string, url: string | URL, _async = true, username?: string | null, password?: string | null) {
        this.stop();
        const upper = method.toUpperCase();
        this.method = NORMALIZED_METHODS.includes(upper) ? upper : method;
        this.url = new URL(String(url), location.href);
        const credentials = takeCredentials(this.url);
        this.username = username ?? credentials.username;
        this.password = password ?? credentials.password;
        this.requestHeaders = new Headers();
        this.resetResponse();
        this.sent = false;
        this.readyState = this.OPENED;
        fire(this, "readystatechange");
    }

    setRequestHeader(name: string, value: string) {
        if (this.readyState !== this.OPENED || this.sent) {
            throw new DOMException("The request is not opened", "InvalidStateError");
        }
        this.requestHeaders.append(name, value);
    }

    overrideMimeType() {}

    send(body?: XMLHttpRequestBodyInit | null) {
        if (this.readyState !== this.OPENED || this.sent) {
            throw new DOMException("The request is not opened", "InvalidStateError");
        }
        this.sent = true;
        const generation = this.generation;
        const requestBody = body == null || this.method === "GET" || this.method === "HEAD" ? null : body;
        this.uploading = requestBody !== null;
        fire(this, "loadstart");
        if (this.uploading) {
            fire(this.upload, "loadstart");
        }
        if (this.timeout > 0) {
            this.timer = setTimeout(() => this.fail(generation, "timeout"), this.timeout);
        }
        void this.perform(generation, requestBody);
    }

    abort() {
        if (this.sent && this.readyState !== this.DONE) {
            this.fail(this.generation, "abort");
        }
        if (this.readyState === this.DONE) {
            this.readyState = this.UNSENT;
            this.resetResponse();
        }
    }

    getResponseHeader(name: string) {
        return this.readyState >= this.HEADERS_RECEIVED ? this.responseHeaders.get(name) : null;
    }

    getAllResponseHeaders() {
        if (this.readyState < this.HEADERS_RECEIVED) {
            return "";
        }
        let headers = "";
        this.responseHeaders.forEach((value, name) => {
            headers += `${name}: ${value}\r\n`;
        });
        return headers;
    }

    get responseText() {
        return this.readyState >= this.LOADING ? new TextDecoder().decode(this.responseBody) : "";
    }

    get response(): unknown {
        if (this.responseType === "" || this.responseType === "text") {
            return this.responseText;
        }
        if (this.readyState !== this.DONE) {
            return null;
        }
        switch (this.responseType) {
            case "arraybuffer":
                return this.responseBody.slice(0);
            case "blob":
                return new Blob([this.responseBody], {type: this.responseHeaders.get("content-type") ?? ""});
            case "json":
                try {
                    return JSON.parse(this.responseText);
                } catch {
                    return null;
                }
            default:
                return null;
        }
    }

    private resetResponse() {
        this.status = 0;
        this.statusText = "";
        this.responseURL = "";
        this.responseHeaders = new Headers();
        this.responseBody = new ArrayBuffer(0);
    }

    // Results of a request that was stopped are ignored.
    private stop() {
        this.generation++;
        clearTimeout(this.timer);
    }

    private async perform(generation: number, body: XMLHttpRequestBodyInit | null) {
        let response: ResponseMessage;
        let uploaded = 0;
        try {
            const request = new Request(this.url, {method: this.method, headers: this.requestHeaders, body});
            if (isDeviceUrl(this.url)) {
                const deviceRequest = await toDeviceRequest(this.url, request, this.username, this.password);
                uploaded = deviceRequest.body?.byteLength ?? 0;
                if (generation !== this.generation) {
                    return;
                }
                response = await requestFromDevice(deviceRequest);
            } else {
                const nativeResponse = await nativeFetch(request);
                const headers: [string, string][] = [];
                nativeResponse.headers.forEach((value, name) => headers.push([name, value]));
                response = {
                    status: nativeResponse.status,
                    statusText: nativeResponse.statusText,
                    headers,
                    body: await nativeResponse.arrayBuffer(),
                };
            }
        } catch {
            this.fail(generation, "error");
            return;
        }
        if (generation !== this.generation) {
            return;
        }
        this.stop();
        if (this.uploading) {
            this.uploading = false;
            const progress = {loaded: uploaded, total: uploaded};
            fire(this.upload, "progress", progress);
            fire(this.upload, "load", progress);
            fire(this.upload, "loadend", progress);
        }
        this.status = response.status;
        this.statusText = response.statusText;
        this.responseURL = this.url.href;
        this.responseHeaders = new Headers();
        for (const [name, value] of response.headers) {
            try {
                this.responseHeaders.append(name, value);
            } catch {
                // Invalid headers are left out, as a browser would.
            }
        }
        this.responseBody = response.body;
        const progress = {loaded: response.body.byteLength, total: response.body.byteLength};
        this.readyState = this.HEADERS_RECEIVED;
        fire(this, "readystatechange");
        this.readyState = this.LOADING;
        fire(this, "readystatechange");
        fire(this, "progress", progress);
        this.readyState = this.DONE;
        fire(this, "readystatechange");
        fire(this, "load", progress);
        fire(this, "loadend", progress);
    }

    private fail(generation: number, type: "error" | "abort" | "timeout") {
        if (generation !== this.generation) {
            return;
        }
        this.stop();
        this.resetResponse();
        this.readyState = this.DONE;
        fire(this, "readystatechange");
        if (this.uploading) {
            this.uploading = false;
            fire(this.upload, type);
            fire(this.upload, "loadend");
        }
        fire(this, type);
        fire(this, "loadend");
    }
}

function fileName(response: Response, url: URL) {
    const disposition = response.headers.get("content-disposition") ?? "";
    const encoded = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(disposition);
    if (encoded) {
        try {
            return decodeURIComponent(encoded[1].trim().replace(/^"|"$/g, ""));
        } catch {
            // Use the plain file name instead.
        }
    }
    const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition);
    return plain?.[1].trim() || url.pathname.split("/").filter(Boolean).pop() || "download";
}

async function download(url: URL, name: string | null) {
    try {
        const response = await deviceFetch(url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const link = document.createElement("a");
        link.href = URL.createObjectURL(await response.blob());
        link.download = name || fileName(response, url);
        link.click();
        URL.revokeObjectURL(link.href);
    } catch (e) {
        console.error("Failed to download from the device:", e);
        send({type: "download_failed"});
    }
}

// Device links would otherwise load pages of this application into the frame.
function onClick(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || !(event.target instanceof Element)) {
        return;
    }
    const link = event.target.closest("a[href], area[href]");
    if (!(link instanceof HTMLAnchorElement || link instanceof HTMLAreaElement)) {
        return;
    }
    const url = new URL(link.href);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        return;
    }
    if (!isDeviceUrl(url)) {
        event.preventDefault();
        send({type: "open", url: url.href});
        return;
    }
    if (url.pathname === location.pathname && url.search === location.search) {
        return;
    }
    event.preventDefault();
    if (link.hasAttribute("download")) {
        void download(url, link.getAttribute("download"));
    } else {
        send({type: "navigate", path: url.pathname + url.search});
    }
}

// Like a message posted by the parent window.
function deliverToDevice(data: unknown) {
    setTimeout(() => window.dispatchEvent(new MessageEvent("message", {data})));
}

// The device interface talks to its parent window, which is replaced by this bridge.
const deviceParent = {
    postMessage(message: unknown) {
        switch (message) {
            case "webinterface_loaded":
                deliverToDevice({connection_id: CONNECTION_ID});
                break;
            case "initIFrame":
                send({type: "connect"});
                break;
            case "pauseWS":
                send({type: "pause"});
                break;
            case "close":
                send({type: "close"});
                break;
        }
    },
};

function writeDocument(html: string) {
    if (documentWritten) {
        return;
    }
    documentWritten = true;
    document.open();
    document.write(html);
    document.close();
    // Opening the document removed the listeners of the window.
    window.addEventListener("click", onClick);
    send({type: "loaded"});
}

function onCommand(event: MessageEvent<DeviceFrameCommand>) {
    const command = event.data;
    switch (command?.type) {
        case "document":
            if (typeof command.html === "string") {
                writeDocument(command.html);
            }
            break;
        case "response":
            pendingRequests.get(command.id)?.(command.response);
            break;
        case "websocket":
            if (typeof command.data === "string") {
                deliverToDevice(command.data);
            }
            break;
        case "hash":
            if (typeof command.hash === "string") {
                location.hash = command.hash;
            }
            break;
    }
}

export function attach(attachedPort: MessagePort) {
    port = attachedPort;
    port.onmessage = onCommand;
    window.fetch = deviceFetch;
    window.XMLHttpRequest = DeviceXMLHttpRequest as unknown as typeof XMLHttpRequest;
    (window as unknown as {parent: unknown}).parent = deviceParent;
    window.addEventListener("click", onClick);
}

function onAttach(event: MessageEvent) {
    if (event.source !== window.parent || event.origin !== location.origin || event.data?.type !== DEVICE_FRAME_ATTACH || !event.ports[0]) {
        return;
    }
    window.removeEventListener("message", onAttach);
    attach(event.ports[0]);
}

// Outside of the sandbox, the device document would run with the origin of this application.
if (window.origin === "null") {
    window.addEventListener("message", onAttach);
    window.parent.postMessage({type: DEVICE_FRAME_READY}, location.origin);
}
