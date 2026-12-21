import { encodeUid } from "../base58";
import sodium from "libsodium-wrappers";
import { useTranslation } from "react-i18next";
import { showAlert } from "../components/Alert";
import { Base64 } from "js-base64";
import { Component } from "preact";
import { fetchClient, get_decrypted_secret, isActiveAccountValid, onActiveAccountInvalidated, pub_key, secret } from "../utils";
import { activeApiBase } from "../accounts";
import { Button, Container, Spinner } from "react-bootstrap";
import i18n from "../i18n";
import { useLocation } from "preact-iso";
import { Device, StateDevice, SortColumn, DeviceListState, Grouping, ConnectVia, DeviceTranslation, UNGROUPED_GROUP_ID } from "../components/device/types";
import { DeviceTable } from "../components/device/DeviceTable";
import { DeviceMobileView } from "../components/device/DeviceMobileView";
import { DeleteDeviceModal } from "../components/device/DeleteDeviceModal";
import { EditNoteModal } from "../components/device/EditNoteModal";
import { GroupingModal } from "../components/device/GroupingModal";
import { Provisioning } from "../components/Provisioning";
import { DiscoveredDevices } from "../types/window";

function loadExpandedGroups(): Set<string> {
    try {
        const stored: unknown = JSON.parse(window.localStorage.getItem("expandedGroups") ?? "[]");
        if (Array.isArray(stored) && stored.every((id) => typeof id === "string")) {
            return new Set(stored);
        }
    } catch {
        // Invalid or unavailable storage must not prevent the device list loading.
    }
    return new Set();
}

export class DeviceList extends Component<Record<string, never>, DeviceListState> {
    removalDevice: StateDevice;
    stateUpdateWs: WebSocket | null;
    // False once the list is unmounted or its account can no longer be used.
    active: boolean;
    reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
    groupingsLoadVersion = 0;
    applyDefaultGroupingOnLoad = true;
    removeInvalidationListener: () => void;

    constructor() {
        super();

        this.removalDevice = {
            id: "",
            uid: 0,
            name: "",
            status: "",
            port: 0,
            valid: true,
            note: "",
            last_state_change: null,
            added_at: null,
            firmware_version: "",
        };
        this.state = {
            devices: [],
            showDeleteModal: false,
            showEditNoteModal: false,
            showGroupingModal: false,
            editNote: "",
            editChargerIdx: 0,
            sortColumn: "none",
            sortSequence: "asc",
            searchTerm: "",
            filteredDevices: [],
            groupings: [],
            selectedGroupingId: null,
            groupingSearchTerm: "",
            isLoading: true,
            localDevices: [],
            cloudDevices: [],
            groupByEnabled: window.localStorage.getItem("groupByEnabled") !== "false",
            expandedGroups: loadExpandedGroups(),
        };

        this.stateUpdateWs = null;
        this.active = isActiveAccountValid();
        this.removeInvalidationListener = onActiveAccountInvalidated(() => this.stopUpdates());
        this.loadGroupings();
        this.connectStateUpdateWebSocket();
        this.subscribeToLocalDiscovery();
    }

    stopUpdates() {
        this.active = false;
        if (this.reconnectTimeout !== null) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        if (this.stateUpdateWs) {
            this.stateUpdateWs.close();
            this.stateUpdateWs = null;
        }
    }

    componentWillUnmount() {
        this.removeInvalidationListener();
        this.stopUpdates();
        const bridge = window.tinkerforge_discovery;
        if (bridge) {
            bridge.stopDiscovery();
            window.onWarpChargersChanged = undefined;
            window.onWarpDiscoveryStopped = undefined;
        }
    }

    async connectStateUpdateWebSocket() {
        if (!this.active || !isActiveAccountValid()) return;
        const secretReady = (secret ? Promise.resolve() : get_decrypted_secret()).then(
            () => true,
            (error) => {
                console.error('Failed to load device decryption key:', error);
                return false;
            },
        );

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}${activeApiBase}/charger/get_devices`;

        try {
            const ws = new WebSocket(wsUrl);
            this.stateUpdateWs = ws;

            ws.onmessage = async (event) => {
                if (!await secretReady || !this.active || this.stateUpdateWs !== ws) return;

                try {
                    const message = JSON.parse(event.data);
                    // Handle state_change message with a single charger.
                    // The backend sends `{type: 'state_change', charger: {...}}`
                    // whenever one device transitions, so we only update that
                    // one entry in `cloudDevices`.
                    if (message.type === 'state_change' && message.charger && typeof message.charger === 'object') {
                        this.processCharger(message.charger as Device);
                    }
                    else if (message.type === 'device_removed' && typeof message.charger_id === 'string') {
                        this.removeCloudDevice(message.charger_id);
                        this.loadGroupings(true);
                    }
                    else if (message.type === 'groupings_changed') {
                        this.loadGroupings(true);
                    }
                    // Refresh groupings too: changes may have happened before
                    // subscribing or while the WebSocket was disconnected.
                    else if (Array.isArray(message)) {
                        this.processChargers(message as Device[]);
                        this.loadGroupings(true);
                    } else {
                        console.warn('Ignoring unknown state update payload:', message);
                    }
                } catch (e) {
                    console.error('Failed to parse state update message:', e);
                    showAlert(i18n.t("chargers.websocket_parse_error"), "danger");
                }
            };

            ws.onerror = (error) => {
                console.error('State update WebSocket error:', error);
            };

            ws.onclose = () => {
                if (this.stateUpdateWs !== ws) return;
                this.stateUpdateWs = null;
                if (this.active) {
                    this.reconnectTimeout = setTimeout(() => this.connectStateUpdateWebSocket(), 5000);
                }
            };
        } catch (e) {
            console.error('Failed to create state update WebSocket:', e);
            if (this.active) {
                this.reconnectTimeout = setTimeout(() => this.connectStateUpdateWebSocket(), 5000);
            }
        }
    }

    processChargers(devices: Device[]) {
        const stateDevices: StateDevice[] = [];
        for (const device of devices) {
            let name = this.decrypt_name(device.name);
            let note = this.decryptNote(device.note);
            if (name === undefined || note === undefined) {
                note = i18n.t("chargers.invalid_key");
                name = "";
                device.valid = false;
            }
            const state_charger: StateDevice = {
                id: device.id,
                uid: Number(device.uid),
                name,
                note,
                status: device.status,
                port: device.port,
                valid: device.valid,
                last_state_change: device.last_state_change,
                added_at: device.added_at,
                firmware_version: device.firmware_version,
            };
            stateDevices.push(state_charger);
        }
        this.setState({ cloudDevices: stateDevices, isLoading: false }, this.refreshMergedDevices);
    }

    // Apply a single `state_change` notification from the backend: decrypt
    // the entry, replace any existing entry with the same id in
    // `cloudDevices`, and re-merge with local discovery data so the UI
    // reflects the new status without rebuilding the entire list.
    processCharger(device: Device) {
        let name = this.decrypt_name(device.name);
        let note = this.decryptNote(device.note);
        if (name === undefined || note === undefined) {
            note = i18n.t("chargers.invalid_key");
            name = "";
            device.valid = false;
        }
        const state_charger: StateDevice = {
            id: device.id,
            uid: Number(device.uid),
            name,
            note,
            status: device.status,
            port: device.port,
            valid: device.valid,
            last_state_change: device.last_state_change,
            added_at: device.added_at,
            firmware_version: device.firmware_version,
        };

        this.setState(state => {
            const cloudDevices = [...state.cloudDevices];
            const existingIdx = cloudDevices.findIndex(d => d.id === state_charger.id);
            if (existingIdx >= 0) {
                cloudDevices[existingIdx] = state_charger;
            } else {
                cloudDevices.push(state_charger);
            }
            return { cloudDevices, isLoading: false };
        }, this.refreshMergedDevices);
    }

    removeCloudDevice(chargerId: string) {
        this.setState(state => ({
            cloudDevices: state.cloudDevices.filter(device => device.id !== chargerId),
        }), this.refreshMergedDevices);
    }

    refreshMergedDevices = () => {
        this.setSortedDevices(this.mergeDevices(this.state.cloudDevices, this.state.localDevices));
    }

    subscribeToLocalDiscovery() {
        const bridge = window.tinkerforge_discovery;
        if (!bridge) {
            return;
        }

        window.onWarpChargersChanged = (updated: DiscoveredDevices[]) => {
            const newLocal = this.convertDiscoveredToState(updated);
            this.setState({ localDevices: newLocal }, this.refreshMergedDevices);
        };

        window.onWarpDiscoveryStopped = () => {
            // Keep the last known list of discovered devices. The next discovery
            // session will push a fresh list via `onWarpChargersChanged`.
        };

        bridge.startDiscovery();
    }

    convertDiscoveredToState(discovered: DiscoveredDevices[]): StateDevice[] {
        return discovered.map(d => ({
            // An empty id marks a local device.
            id: "",
            uid: Number(d.uid),
            name: d.displayName || d.serviceName || d.host,
            note: "",
            status: "Connected",
            port: d.port,
            valid: true,
            last_state_change: null,
            added_at: null,
            firmware_version: d.firmwareVersion || "",
            host: d.host,
        }));
    }

    deviceMatches(cloud: StateDevice, local: StateDevice): boolean {
        if (cloud.uid && local.uid) {
            return cloud.uid === local.uid;
        }
        return false;
    }

    mergeDevices(cloud: StateDevice[], local: StateDevice[]): StateDevice[] {
        const consumed = new Set<string>();
        const merged: StateDevice[] = [];

        for (const c of cloud) {
            const match = local.find(l => {
                return !consumed.has(l.host as string) && this.deviceMatches(c, l)
            });
            if (match) {
                consumed.add(match.host as string);
                // Remote data wins for most shared fields, but the local entry
                // is the freshest source of LAN-side reachability
                merged.push({ ...c, host: match.host, port: match.port });
            } else {
                // Strip the stale `host` carried over from a previous merge so
                // a cloud device that lost its local match no longer looks
                // reachable on the LAN. The `delete` form keeps the rest of
                // the device object intact.
                const rest: StateDevice = { ...c };
                delete rest.host;
                merged.push(rest);
            }
        }

        for (const l of local) {
            if (!consumed.has(l.host as string)) {
                merged.push(l);
            }
        }

        return merged;
    }

    decryptNote(note?: string | null) {
        if (!note) {
            return "";
        }

        try {
            const noteBytes = Base64.toUint8Array(note);
            // pub_key and secret are null-checked before this function is called
            const decryptedNote = sodium.crypto_box_seal_open(noteBytes, pub_key as Uint8Array, secret as Uint8Array);
            const decoder = new TextDecoder();
            return decoder.decode(decryptedNote);
        } catch {
            return undefined;
        }
    }

    decrypt_name(name: string) {
        if (!name) {
            return "";
        }
        const name_bytes = Base64.toUint8Array(name);
        try {
            // pub_key and secret are null-checked before this function is called
            const decrypted_name = sodium.crypto_box_seal_open(name_bytes, pub_key as Uint8Array, secret as Uint8Array);
            const decoder = new TextDecoder();
            return decoder.decode(decrypted_name);
        } catch {
            return undefined;
        }
    }

    async decryptGroupingName(name: string) {
        if (!pub_key || !secret) {
            await get_decrypted_secret();
        }

        if (!name) {
            return "";
        }
        const nameBytes = Base64.toUint8Array(name);
        try {
            // pub_key and secret are null-checked before this function is called
            const decryptedName = sodium.crypto_box_seal_open(nameBytes, pub_key as Uint8Array, secret as Uint8Array);
            const decoder = new TextDecoder();
            return decoder.decode(decryptedName);
        } catch {
            return undefined;
        }
    }

    async encryptGroupingName(name: string) {
        if (!pub_key || !secret) {
            await get_decrypted_secret();
        }

        if (!name) {
            return "";
        }
        try {
            // pub_key and secret are null-checked before this function is called
            const encryptedName = sodium.crypto_box_seal(name, pub_key as Uint8Array);
            return Base64.fromUint8Array(encryptedName);
        } catch {
            return undefined;
        }
    }

    async connect_to_charger(device: StateDevice, route: (path: string, replace?: boolean) => void, via: ConnectVia = "default") {
        // Pick the effective path. "default" preserves the legacy preference
        // for the LAN bridge when the device is locally reachable, otherwise
        // the cloud. Explicit "local"/"cloud" honor the user's choice but
        // fall back to the other path if the chosen one is not actually
        // available on this device.
        const useLocal = via === "local" || (via === "default" && !!device.host);

        if (useLocal && device.host) {
            const bridge = window.tinkerforge_discovery;
            if (bridge) {
                bridge.navigateToCharger(device.host);
            }
            return;
        }
        if (device.id) {
            route(`/devices/${device.id}`);
        }
    }

    async delete_charger() {
        const t = i18n.t;
        const device = this.removalDevice;
        const body = {
            charger: device.id
        };
        const { response, error } = await fetchClient.DELETE("/charger/remove", { body, credentials: "same-origin" });

        if (response.status === 200) {
            this.removeCloudDevice(device.id);
        } else {
            showAlert(t("remove_error_text", { charger_id: encodeUid(device.uid), status: response.status, text: error }), "danger");
        }
    }

    async loadGroupings(preserveSelection = false) {
        if (!this.active || !isActiveAccountValid()) return;
        const version = ++this.groupingsLoadVersion;
        if (!preserveSelection) this.applyDefaultGroupingOnLoad = true;
        try {
            const { data, error } = await fetchClient.GET("/grouping/list", {
                credentials: "same-origin"
            });

            if (error || !data) {
                console.error("Failed to load groupings:", error);
                return;
            }

            // Decrypt grouping names
            const decryptedGroupings = await Promise.all(data.groupings.map(async (grouping) => {
                const decryptedName = await this.decryptGroupingName(grouping.name);
                return {
                    ...grouping,
                    name: decryptedName !== undefined ? decryptedName : i18n.t("chargers.invalid_key")
                };
            }));

            // Older responses must not overwrite a newer snapshot, even if
            // decrypting a previous response takes longer.
            if (!this.active || version !== this.groupingsLoadVersion) return;
            const defaultGroupingId = decryptedGroupings.find(g => g.is_default)?.id ?? null;
            const applyDefault = this.applyDefaultGroupingOnLoad;
            this.applyDefaultGroupingOnLoad = false;
            this.setState(state => {
                const selectedStillExists = state.selectedGroupingId === null
                    || state.selectedGroupingId === UNGROUPED_GROUP_ID
                    || decryptedGroupings.some(g => g.id === state.selectedGroupingId);
                return {
                    groupings: decryptedGroupings,
                    selectedGroupingId: applyDefault ? defaultGroupingId
                        : selectedStillExists ? state.selectedGroupingId : null,
                };
            }, () => this.applyFilters());
        } catch (error) {
            console.error("Failed to load groupings:", error);
        }
    }

    handleGroupingsUpdated = (groupings: Grouping[]) => {
        this.setState({ groupings });
    }

    handleGroupingFilterChange = (groupingId: string | null) => {
        this.applyDefaultGroupingOnLoad = false;
        this.setState({ selectedGroupingId: groupingId }, () => {
            this.applyFilters();
        });
    }

    applyFilters() {
        let filtered = this.filterDevices(this.state.devices, this.state.searchTerm);

        // Apply grouping filter
        if (this.state.selectedGroupingId === UNGROUPED_GROUP_ID) {
            const groupedDeviceIds = new Set(this.state.groupings.flatMap(grouping => grouping.device_ids));
            // Local-only devices have their own section and cannot belong to a group.
            filtered = filtered.filter(device => device.id !== "" && !groupedDeviceIds.has(device.id));
        } else if (this.state.selectedGroupingId) {
            const grouping = this.state.groupings.find(g => g.id === this.state.selectedGroupingId);
            if (grouping) {
                filtered = filtered.filter(device => grouping.device_ids.includes(device.id));
            }
        }

        this.setState({ filteredDevices: filtered });
    }

    formatLastStateChange(t: DeviceTranslation, timestamp?: number | null): string {
        if (!timestamp) {
            return "-";
        }

        const date = new Date(timestamp * 1000);
        const now = new Date();
        const diffMs = now.getTime() - date.getTime();
        const diffMinutes = Math.floor(diffMs / (1000 * 60));
        const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
        const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));

        if (diffMinutes < 1) {
            return t("time_just_now", {});
        } else if (diffMinutes < 60) {
            return t("time_minutes_ago", { count: diffMinutes });
        } else if (diffHours < 24) {
            return t("time_hours_ago", { count: diffHours });
        } else if (diffDays < 7) {
            return t("time_days_ago", { count: diffDays });
        }
            return date.toLocaleDateString();

    }

    connection_possible(device: StateDevice) {
        if (device.host) {
            return true;
        }
        let connection_possible = true;
        if (device.status !== "Connected" || device.valid === false) {
            connection_possible = false;
        }
        return connection_possible;
    }

    setSort(column: SortColumn) {
        let newSortColumn: SortColumn;
        let newSortSequence: "asc" | "desc";

        if (this.state.sortColumn !== column) {
            newSortColumn = column;
            newSortSequence = "asc";
        } else if (this.state.sortSequence === "asc") {
            newSortColumn = column;
            newSortSequence = "desc";
        } else {
            newSortColumn = "none";
            newSortSequence = "asc";
        }

        this.setState({
            ...this.state,
            sortColumn: newSortColumn,
            sortSequence: newSortSequence
        }, () => {
            this.setSortedDevices([...this.state.devices]);
        });
    }

    setMobileSort(column: SortColumn) {
        let newSortColumn: SortColumn;

        if (this.state.sortColumn !== column) {
            newSortColumn = column;
        } else {
            newSortColumn = "none";
        }

        this.setState({ sortColumn: newSortColumn }, () => {
            this.setSortedDevices([...this.state.devices]);
        });
    }

    filterDevices(devices: StateDevice[], searchTerm: string): StateDevice[] {
        if (!searchTerm.trim()) {
            return devices;
        }

        const lowerSearchTerm = searchTerm.toLowerCase().trim();
        return devices.filter(device => {
            return (
                device.name.toLowerCase().includes(lowerSearchTerm) ||
                device.id.toLowerCase().includes(lowerSearchTerm) ||
                device.uid.toString().includes(lowerSearchTerm) ||
                device.status.toLowerCase().includes(lowerSearchTerm) ||
                device.note.toLowerCase().includes(lowerSearchTerm) ||
                device.firmware_version.toLowerCase().includes(lowerSearchTerm)
            );
        });
    }

    setSortedDevices(devices: StateDevice[]) {
        devices.sort((a, b) => {
            let sortColumn = this.state.sortColumn;
            if (sortColumn === "none") {
                sortColumn = "name";
            }
            let ret: number;
            const first = a[sortColumn];
            const second = b[sortColumn];
            // Older cloud devices and local-only devices have no registration time.
            // Keep unknown dates at the end in either sort direction.
            if (first == null) {
                return second == null ? 0 : 1;
            }
            if (second == null) {
                return -1;
            }
            switch (typeof first) {
                case "string":
                    ret = first.localeCompare(second as string);
                    break;
                case "number":
                    ret = first - (second as number);
                    break;
                default:
                    ret = (first as number) - (second as number);
                    break;
            }
            if (this.state.sortSequence === "asc") {
                return ret;
            }
                return ret * -1;

        });

        this.setState({ devices }, () => {
            this.applyFilters();
        });
    }

    handleDelete = (device: StateDevice) => {
        this.removalDevice = device;
        this.setState({ showDeleteModal: true });
    }

    handleEditNote = (device: StateDevice) => {
        const editChargerIdx = this.state.devices.findIndex(d => d.id === device.id);
        this.setState({
            showEditNoteModal: true,
            editNote: device.note,
            editChargerIdx
        });
    }

    handleDeleteConfirm = async () => {
        await this.delete_charger();
        this.setState({ showDeleteModal: false });
    }

    handleDeleteCancel = () => {
        this.setState({ showDeleteModal: false });
    }

    handleEditNoteSubmit = async (e: Event) => {
        e.preventDefault();

        const deviceId = this.state.devices[this.state.editChargerIdx].id;
        const note = this.state.editNote;
        // pub_key and secret are null-checked before this function is called
        const encryptedNote = sodium.crypto_box_seal(note, pub_key as Uint8Array);
        const b64Note = Base64.fromUint8Array(encryptedNote);

        const { error } = await fetchClient.POST("/charger/update_note", {
            credentials: "same-origin",
            body: { note: b64Note, charger_id: deviceId }
        });

        if (error) {
            showAlert(error, "danger", i18n.t("chargers.edit_note_failed"));
            return;
        }

        this.setState(state => ({
            showEditNoteModal: false,
            editNote: "",
            editChargerIdx: -1,
            cloudDevices: state.cloudDevices.map(device => device.id === deviceId ? { ...device, note } : device),
        }), this.refreshMergedDevices);
    }

    handleEditNoteCancel = () => {
        this.setState({
            showEditNoteModal: false,
            editNote: "",
            editChargerIdx: -1
        });
    }

    handleSearchChange = (searchTerm: string) => {
        this.setState({ searchTerm }, () => {
            this.applyFilters();
        });
    }

    handleGroupByToggle = () => {
        const nextValue = !this.state.groupByEnabled;
        window.localStorage.setItem("groupByEnabled", String(nextValue));
        this.setState({ groupByEnabled: nextValue });
    }

    handleGroupToggle = (groupId: string) => {
        this.setState((state) => {
            const expandedGroups = new Set(state.expandedGroups);
            if (expandedGroups.has(groupId)) {
                expandedGroups.delete(groupId);
            } else {
                expandedGroups.add(groupId);
            }
            return { expandedGroups };
        }, () => {
            try {
                window.localStorage.setItem("expandedGroups", JSON.stringify([...this.state.expandedGroups]));
            } catch {
                // Keep the in-memory preference when storage is unavailable or full.
            }
        });
    }

    render() {
        const { t } = useTranslation("", { useSuspense: false, keyPrefix: "chargers" });
        const { route } = useLocation();

        // Show spinner while loading
        if (this.state.isLoading) {
            return (
                <Container fluid className="text-center mt-5">
                    <Spinner animation="border" role="status">
                        <span className="visually-hidden">{t("loading")}</span>
                    </Spinner>
                </Container>
            );
        }

        // Apply filtering: if search term or grouping filter is active, show filtered devices
        const devices = (this.state.filteredDevices.length > 0 || this.state.searchTerm || this.state.selectedGroupingId)
            ? this.state.filteredDevices
            : this.state.devices;

        const handleConnect = async (device: StateDevice, via: ConnectVia = "default") => {
            await this.connect_to_charger(device, route, via);
        };

        // Show empty state message if no devices at all
        if (this.state.devices.length === 0) {
            return (
                <>
                    <Container fluid className="mt-3">
                        <Provisioning />
                    </Container>
                    <Container fluid className="text-center mt-5">
                        <div className="text-muted">
                            <h5>{t("no_devices")}</h5>
                        </div>
                        <Button
                            variant="primary"
                            className="mt-3"
                            onClick={() => route("/tokens")}
                        >
                            {i18n.t("tokens.add_device")}
                        </Button>
                    </Container>
                </>
            );
        }

        return (
            <>
                <DeleteDeviceModal
                    show={this.state.showDeleteModal}
                    device={this.removalDevice}
                    onConfirm={this.handleDeleteConfirm}
                    onCancel={this.handleDeleteCancel}
                />

                <EditNoteModal
                    show={this.state.showEditNoteModal}
                    note={this.state.editNote}
                    onNoteChange={(note) => this.setState({ editNote: note })}
                    onSubmit={this.handleEditNoteSubmit}
                    onCancel={this.handleEditNoteCancel}
                />

                <GroupingModal
                    show={this.state.showGroupingModal}
                    devices={this.state.devices}
                    groupings={this.state.groupings}
                    onClose={() => this.setState({ showGroupingModal: false })}
                    encryptGroupingName={async (name: string) => this.encryptGroupingName(name)}
                    loadGroupings={async () => this.loadGroupings()}
                />

                <Container fluid className="mt-3">
                    <Provisioning />
                </Container>

                {(() => {
                    const bundleByGroups = this.state.groupByEnabled
                        && this.state.groupings.length > 0
                        && !this.state.searchTerm
                        && !this.state.selectedGroupingId;

                    const toolbarProps = {
                        searchTerm: this.state.searchTerm,
                        onSearchChange: this.handleSearchChange,
                        groupings: this.state.groupings,
                        selectedGroupingId: this.state.selectedGroupingId,
                        onGroupingFilterChange: this.handleGroupingFilterChange,
                        groupingSearchTerm: this.state.groupingSearchTerm,
                        setGroupingSearchTerm: (term: string) => this.setState({ groupingSearchTerm: term }),
                        groupByEnabled: this.state.groupByEnabled,
                        expandedGroups: this.state.expandedGroups,
                        onGroupToggle: this.handleGroupToggle,
                        onGroupByToggle: this.handleGroupByToggle,
                        onManageGroupingsClick: () => this.setState({ showGroupingModal: true }),
                    };

                    return (
                        <>
                            <DeviceTable
                                devices={devices}
                                sortColumn={this.state.sortColumn}
                                sortSequence={this.state.sortSequence}
                                onSort={(column) => this.setSort(column)}
                                onConnect={handleConnect}
                                onDelete={this.handleDelete}
                                onEditNote={this.handleEditNote}
                                connectionPossible={(device) => this.connection_possible(device)}
                                formatLastStateChange={(t, timestamp) => this.formatLastStateChange(t, timestamp)}
                                bundleByGroups={bundleByGroups}
                                {...toolbarProps}
                            />

                            <DeviceMobileView
                                devices={devices}
                                sortColumn={this.state.sortColumn}
                                sortSequence={this.state.sortSequence}
                                onMobileSort={(column) => this.setMobileSort(column)}
                                onSortSequenceChange={(sequence) => this.setState({ sortSequence: sequence }, () => {
                                    this.setSortedDevices([...this.state.devices]);
                                })}
                                onConnect={handleConnect}
                                onDelete={this.handleDelete}
                                onEditNote={this.handleEditNote}
                                connectionPossible={(device) => this.connection_possible(device)}
                                formatLastStateChange={(t, timestamp) => this.formatLastStateChange(t, timestamp)}
                                bundleByGroups={bundleByGroups}
                                {...toolbarProps}
                            />

                            {devices.length === 0 && (this.state.searchTerm || this.state.selectedGroupingId) ? (
                                <Container fluid className="text-center mt-5">
                                    <div className="text-muted">
                                        <h5>{t("no_devices_found")}</h5>
                                    </div>
                                </Container>
                            ) : null}
                        </>
                    );
            })()}
            </>
        );
    }
}
