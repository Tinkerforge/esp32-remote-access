import {
    DEVICE_FRAME_ATTACH,
    DEVICE_FRAME_READY,
    DeviceFetchRequest,
    DeviceFrameCommand,
    DeviceFrameRequest,
    FetchMessage,
    Message,
    MessageType,
    ResponseMessage,
    SetupMessage,
} from '../types';
import Worker from '../worker?worker';
import { Button, Container, Row, Spinner } from 'react-bootstrap';
import { connected, setAppNavigation } from '../components/Navbar';
import { fetchClient, get_decrypted_secret, isActiveAccountValid, isDebugMode, onActiveAccountInvalidated, pub_key, secret } from '../utils';
import { ACCOUNT_QUERY_PARAM, activeAccount, activeApiBase } from '../accounts';
import Median from "median-js-bridge";
import i18n from '../i18n';
import { Dispatch, StateUpdater, useEffect, useState, useRef } from 'preact/hooks';
import { showAlert } from '../components/Alert';
import { connectedDeviceNote } from '../components/Footer';
import { useLocation, useRoute } from 'preact-iso';
import { useTranslation } from 'react-i18next';
import { components } from '../schema';
import { Base64 } from 'js-base64';
import sodium from 'libsodium-wrappers';
import { reloadPage } from '../navigation';

const WORKER_CLOSE_TIMEOUT = 2000;
const CACHED_WEBINTERFACE_TIMEOUT = 5000;

// Without allow-same-origin the device web interface runs with an opaque origin and can not
// reach the storage, cookies or service worker of this application.
export const DEVICE_FRAME_SANDBOX = "allow-scripts allow-forms allow-modals allow-downloads";
const DEVICE_FRAME_URL = "/device-frame.html";
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

// Extend the Window interface to include custom properties
declare global {
    interface Window {
        switchTo: (hash: string) => void;
    }
}

interface VirtualNetworkInterfaceSetParentState {
    parentState: Dispatch<StateUpdater<Partial<FrameState>>>,
}

function isHeaderList(headers: unknown): headers is [string, string][] {
    return Array.isArray(headers) && headers.every((header) =>
        Array.isArray(header) && header.length === 2 && typeof header[0] === "string" && typeof header[1] === "string");
}

function isDevicePath(path: unknown): path is string {
    return typeof path === "string" && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\");
}

// Converts a request of the device frame to a request for the tunnel, or null if it is invalid.
export function toFetchMessage(request: Partial<DeviceFetchRequest>): FetchMessage | null {
    if (typeof request.method !== "string" || !HTTP_TOKEN.test(request.method) || !isDevicePath(request.url)
        || !isHeaderList(request.headers) || (request.body !== undefined && !(request.body instanceof ArrayBuffer))
        || (request.username !== undefined && typeof request.username !== "string")
        || (request.password !== undefined && typeof request.password !== "string")) {
        return null;
    }
    const url = new URL(request.url, location.origin);
    if (url.origin !== location.origin) {
        return null;
    }
    let target = url.pathname + url.search;
    // The worker takes credentials from the URL.
    if (request.username || request.password) {
        url.username = request.username ?? "";
        url.password = request.password ?? "";
        target = url.href;
    }
    return {method: request.method, headers: request.headers, body: request.body, url: target};
}

function openExternal(url: unknown) {
    if (typeof url !== "string") {
        return;
    }
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return;
    }
    if ((parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.origin !== location.origin) {
        window.open(parsed.href, "_blank", "noopener,noreferrer");
    }
}

class VirtualNetworkInterface {
    worker: Worker;
    abort: AbortController;
    path: string;
    setParentState: VirtualNetworkInterfaceSetParentState;
    chargerInfo: components["schemas"]["ChargerInfo"];
    debugMode: boolean;
    timeout: ReturnType<typeof setTimeout>;
    route: (path: string, replace?: boolean) => void;
    // Each document of the device frame gets its own port.
    port?: MessagePort;
    pendingFetches = new Map<string, (response: ResponseMessage) => void>();

    constructor(
        setParentState: VirtualNetworkInterfaceSetParentState,
        chargerInfo: components["schemas"]["ChargerInfo"],
        debugMode: boolean,
        route: (path: string, replace?: boolean) => void,
        path: string
    )
    {
        this.route = route;
        this.setParentState = setParentState;
        this.chargerInfo = chargerInfo;
        this.debugMode = debugMode;
        this.abort = new AbortController();
        this.path = path ? path : "";

        this.worker = new Worker();
        this.worker.onmessage = (e) => this.setupHandler(e);
        this.timeout = setTimeout(() => {
            this.route("/devices");
            showAlert(i18n.t("chargers.connection_timeout_text"), "danger", "network", i18n.t("chargers.connection_timeout"));
        }, 30_000);

        window.addEventListener("message", (e) => this.iframeMessageHandler(e), {signal: this.abort.signal});
        window.addEventListener("keydown", (e) => this.keyDownHandler(e), {signal: this.abort.signal});
    }

    // The worker zeroes its copy of the secret before confirming the close.
    cancel() {
        this.abort.abort();
        this.port?.close();
        this.port = undefined;
        this.pendingFetches.clear();
        const worker = this.worker;
        const forceTerminate = setTimeout(() => worker.terminate(), WORKER_CLOSE_TIMEOUT);
        worker.onmessage = (e) => {
            if (e.data === "closed") {
                clearTimeout(forceTerminate);
                worker.terminate();
            }
        };
        worker.postMessage("close");
    }

    switchTo(hash: string) {
        this.sendToFrame({type: "hash", hash});
    }

    private frame() {
        return document.getElementById("interface") as HTMLIFrameElement | null;
    }

    private sendToFrame(command: DeviceFrameCommand, transfer: Transferable[] = []) {
        this.port?.postMessage(command, transfer);
    }

    private handleErrorMessage(msg: Message) {
        if (msg.type !== MessageType.Error) {
            console.error("handleErrorMessage called with non-error message", msg);
            return;
        }
        const data = msg.data as { translation: string, format?: Record<string, unknown> };
        showAlert(i18n.t(data.translation, data.format ?? {}), "danger");
        this.route("/devices");
    }

    // Only the sandboxed document in the frame of this connection gets a port.
    private iframeMessageHandler(e: MessageEvent) {
        const iframe = this.frame();
        if (!iframe?.contentWindow || e.source !== iframe.contentWindow || e.origin !== "null" || e.data?.type !== DEVICE_FRAME_READY) {
            return;
        }
        this.port?.close();
        const channel = new MessageChannel();
        const port = channel.port1;
        this.port = port;
        port.onmessage = (event) => this.handleFrameRequest(port, event.data);
        iframe.contentWindow.postMessage({type: DEVICE_FRAME_ATTACH}, "*", [channel.port2]);
        void this.loadDocument(port);
    }

    private handleFrameRequest(port: MessagePort, request: DeviceFrameRequest) {
        if (port !== this.port || typeof request !== "object" || request === null) {
            return;
        }
        switch (request.type) {
            case "fetch":
                this.forwardFetch(port, request);
                break;
            case "loaded":
                clearTimeout(this.timeout);
                this.setParentState.parentState({show_spinner: false});
                break;
            case "connect":
                this.worker.postMessage("connect");
                break;
            case "pause":
                this.worker.postMessage("pauseWS");
                break;
            case "close":
                this.route("/devices");
                break;
            case "navigate":
                this.navigate(request.path);
                break;
            case "open":
                openExternal(request.url);
                break;
            case "download_failed":
                showAlert(i18n.t("chargers.download_failed"), "danger");
                break;
        }
    }

    private forwardFetch(port: MessagePort, request: DeviceFetchRequest) {
        const message = toFetchMessage(request);
        const id = request.id;
        if (typeof id !== "number") {
            return;
        }
        if (!message) {
            this.sendToFrame({type: "response", id});
            return;
        }
        void this.fetchFromDevice(message).then((response) => {
            if (port === this.port) {
                this.sendToFrame({type: "response", id, response}, [response.body]);
            }
        });
    }

    private fetchFromDevice(request: FetchMessage): Promise<ResponseMessage> {
        return new Promise((resolve) => {
            const id = crypto.randomUUID();
            this.pendingFetches.set(id, resolve);
            const message: Message = {type: MessageType.Fetch, id, data: request};
            this.worker.postMessage(message, request.body ? [request.body] : []);
        });
    }

    private async loadDocument(port: MessagePort) {
        let html = this.path ? null : await this.cachedWebinterface();
        if (port !== this.port) {
            return;
        }
        if (html === null) {
            const response = await this.fetchFromDevice({method: "GET", headers: [], url: `/${this.path}`});
            html = new TextDecoder().decode(response.body);
        }
        if (port === this.port) {
            this.sendToFrame({type: "document", html});
        }
    }

    // The server keeps the web interface of each firmware version. Without it, the device serves it.
    private async cachedWebinterface(): Promise<string | null> {
        try {
            const {data, response} = await fetchClient.GET("/webinterface", {
                params: {query: {charger: this.chargerInfo.id}},
                parseAs: "stream",
                cache: "no-cache",
                signal: AbortSignal.timeout(CACHED_WEBINTERFACE_TIMEOUT),
            });
            if (response.status !== 200 || !data) {
                return null;
            }
            return await new Response(data.pipeThrough(new DecompressionStream("gzip"))).text();
        } catch {
            return null;
        }
    }

    private loadFrame() {
        const iframe = this.frame();
        if (!iframe) {
            return;
        }
        // The device web interface reads the charger to link back to it.
        const params = this.path ? "" : `?${new URLSearchParams({charger: this.chargerInfo.id})}`;
        iframe.src = `${DEVICE_FRAME_URL}${params}`;
    }

    private navigate(path: unknown) {
        if (!isDevicePath(path)) {
            return;
        }
        if (path === "/tokens") {
            const url = new URL("/tokens", location.origin);
            if (activeAccount) {
                url.searchParams.set(ACCOUNT_QUERY_PARAM, activeAccount.id);
            }
            window.open(url.href, "_blank", "noopener,noreferrer");
            return;
        }
        if (/^\/(devices|chargers)(\/|\?|$)/.test(path)) {
            reloadPage();
            return;
        }
        this.path = path.substring(1);
        this.loadFrame();
    }

    // This waits for the Worker to be done with the setup
    private setupHandler(e: MessageEvent) {
        if (e.data === "started") {
            this.worker.onmessage = (e) => this.handleWorkerMessage(e);
            const message_data: SetupMessage = {
                apiBase: activeApiBase,
                chargerID: this.chargerInfo.id,
                port: this.chargerInfo.configured_port,
                secret: secret as Uint8Array,
                debugMode: this.debugMode,
                mtu: this.chargerInfo.mtu,
            };
            const message: Message = {
                type: MessageType.Setup,
                data: message_data,
            };

            this.worker.postMessage(message);
        } else if (e.data.type) {
            const msg = e.data as Message;
            switch (msg.type) {
                case MessageType.Error:
                    this.handleErrorMessage(msg);
                    break;

                default:
                    break;
            }
        }
    }

    downloadPcapLog() {
        this.worker.postMessage("download");
    }

    // This handles the Message coming from the Charger once the setup is done
    private handleWorkerMessage(e: MessageEvent) {
        if (typeof e.data === "string") {
            switch (e.data) {
                case "ready":
                    this.setParentState.parentState({connection_state: ConnectionState.LoadingWebinterface});
                    this.loadFrame();
                    break;
                case "closed":
                    this.worker.terminate();
                    break;
            }
        } else if (e.data.unresolved) {
            const msg = JSON.stringify(e.data.msg);
            const blob = new Blob([msg]);
            const url = URL.createObjectURL(blob);
            const filename = `warp_charger_error_${Date.now()}.json`;
            if (Median.isNativeApp()) {
                Median.share.downloadFile({url, filename, open: true});
            }
        } else {
            const msg = e.data as Message;
            switch (msg.type) {
                case MessageType.Websocket:
                    if (typeof msg.data === "string") {
                        this.sendToFrame({type: "websocket", data: msg.data});
                    }
                    break;

                case MessageType.FileDownload:
                    if (!(msg.data instanceof Uint8Array)) {
                        console.error("Expected Uint8Array for FileDownload message, got", msg.data);
                        break;
                    }
                    {
                        const copy = new Uint8Array(msg.data.length);
                        copy.set(msg.data);
                        const blob = new Blob([copy.buffer], {type: 'application/vnd.tcpdump.pcap'});
                        const url = URL.createObjectURL(blob);
                        if (Median.isNativeApp()) {
                            Median.share.downloadFile({url, filename: "out.pcap"});
                        } else {
                            const a = document.createElement("a");
                            a.href = url;
                            a.download = "out.pcap";
                            a.target = "_blank";
                            a.click();
                        }
                    }
                    break;

                case MessageType.FetchResponse: {
                    const resolve = this.pendingFetches.get(msg.id as string);
                    if (resolve) {
                        this.pendingFetches.delete(msg.id as string);
                        resolve(msg.data as ResponseMessage);
                    }
                    break;
                }

                case MessageType.Error:
                    this.handleErrorMessage(msg);
                    break;
            }
        }
    }

    private keyDownHandler(e: KeyboardEvent) {
        if (e.ctrlKey && e.altKey && e.code === "KeyP") {
            this.worker.postMessage("download");
        } else if (e.ctrlKey && e.altKey && e.shiftKey && e.code === "KeyR") {
            this.navigate("/recovery");
        }
    }
}

enum ConnectionState {
    Connecting,
    LoadingWebinterface,
}

interface FrameState {
    show_spinner: boolean,
    connection_state: ConnectionState,
}

export function Frame() {
    const { route } = useLocation();
    const { params } = useRoute();
    const {t} = useTranslation("", {useSuspense: false, keyPrefix: "chargers"});

    const [state, setState] = useState<FrameState>({
        show_spinner: true,
        connection_state: ConnectionState.Connecting,
    });

    const interfaceRef = useRef<VirtualNetworkInterface | undefined>(undefined);

    useEffect(() => {
        if (Median.isNativeApp()) {
            const t = i18n.t;
            Median.sidebar.setItems({
                enabled: true,
                persist: true,
                items: [
                    {
                        label: t("app.close_remote_access"),
                        url: "javascript:window.close()"
                    }
                ]
            })
        }

        // this is used by the app to close the remote connection via the native app menu.
        window.close = () => {
            if (interfaceRef.current) {
                clearTimeout(interfaceRef.current.timeout);
            }
            route("/devices");
            setAppNavigation();
            sessionStorage.removeItem("currentConnection");
        }

        // this is used by the app to change location via the native app menu.
        window.switchTo = (hash: string) => {
            interfaceRef.current?.switchTo(hash);
        }

        let active = true;
        const setupTimeout = setTimeout(async () => {
            await sodium.ready;

            if (!secret) {
                await get_decrypted_secret();
            }

            if (!active || !isActiveAccountValid()) return;

            const info = await fetchClient.POST("/charger/info", {
                body: {charger: params.device},
            });

            if (!active || !isActiveAccountValid()) return;

            if (info.error || !info.data) {
                showAlert(t("not_connected"), "danger");
                route("/devices", true);
                return;
            }

            interfaceRef.current = new VirtualNetworkInterface({
                parentState: (s) => setState((prev) => ({...prev, ...s})),
            }, info.data, isDebugMode.value, route, params.path);

            if (Median.isNativeApp()) {
                sessionStorage.setItem("currentConnection", info.data.id);
            }

            if (info.data.note) {
                try {
                    const noteBytes = Base64.toUint8Array(info.data.note);
                    const decryptedNote = sodium.crypto_box_seal_open(noteBytes, pub_key as Uint8Array, secret as Uint8Array);
                    connectedDeviceNote.value = new TextDecoder().decode(decryptedNote);
                } catch {
                    connectedDeviceNote.value = t("invalid_key");
                }
            }

            if (info.data.name) {
                const nameBytes = Base64.toUint8Array(info.data.name);
                const decryptedName = sodium.crypto_box_seal_open(nameBytes, pub_key as Uint8Array, secret as Uint8Array);
                const name = sodium.to_string(decryptedName);
                document.title = name;
            }

            connected.value = true;
        });

        const stopConnection = () => {
            active = false;
            clearTimeout(setupTimeout);
            if (interfaceRef.current && interfaceRef.current.cancel) {
                clearTimeout(interfaceRef.current.timeout);
                interfaceRef.current.cancel();
                interfaceRef.current = undefined;
            }
        };
        const removeInvalidationListener = onActiveAccountInvalidated(() => {
            stopConnection();
            const iframe = document.getElementById("interface") as HTMLIFrameElement | null;
            if (iframe) {
                iframe.src = "about:blank";
            }
        });

        return () => {
            removeInvalidationListener();
            stopConnection();
            document.title = i18n.t("app_name");
            connected.value = false;
            connectedDeviceNote.value = "";
        }
    }, [params.device, params.path]);

    const downLoadButton = isDebugMode.value ? <Row className="d-flex m-0">
            <Button variant='secondary' style={{borderRadius: 0}} class="m-0" onClick={() => {
                if (interfaceRef.current) {
                    interfaceRef.current.downloadPcapLog();
                }
            }}>Save Pcap log</Button>
        </Row> : null;

    return (
        <Container fluid className="d-flex flex-column h-100 p-0">
            <Row hidden={!state.show_spinner} className="align-content-center justify-content-center m-0 h-100">
                <Spinner className="p-3" animation='border' variant='primary' />
                <div className="text-center mt-2">
                    {state.connection_state === ConnectionState.Connecting ?
                        i18n.t("chargers.connecting") :
                        i18n.t("chargers.loading_webinterface")}
                </div>
                <Button className="col-lg-1 col-md-2 col-sm-3 col-6 mt-3"
                    variant="warning"
                    type="button"
                    onClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        window.close();
                    }}>{t("abort")}</Button>
            </Row>
            <Row className="flex-grow-1 m-0">
                <iframe
                    class="p-0"
                    hidden={state.show_spinner}
                    width="100%"
                    height="100%"
                    sandbox={DEVICE_FRAME_SANDBOX}
                    id="interface" />
            </Row>
            {downLoadButton}
        </Container>
    )
}
