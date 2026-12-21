import { screen, waitFor, cleanup, fireEvent, act, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceList } from '../Devices';
import { StateDevice } from '../../components/device/types';
import { fetchClient, get_decrypted_secret, isActiveAccountValid, onActiveAccountInvalidated } from '../../utils';
import { Base64 } from 'js-base64';
import sodium from 'libsodium-wrappers';
import { showAlert } from '../../components/Alert';
import { groupingsResponse, makeDevice, mockSockets, mountDeviceList, mountIsolatedDeviceList } from './deviceListTestUtils';

const api = fetchClient as unknown as Record<'GET' | 'POST' | 'DELETE', Mock>;
const sealOpen = vi.mocked(sodium.crypto_box_seal_open as unknown as (ciphertext: Uint8Array) => Uint8Array);
const seal = vi.mocked(sodium.crypto_box_seal as unknown as (message: Uint8Array) => Uint8Array);
const translateKey = (key: string) => key;
const filterDevices = DeviceList.prototype.filterDevices.bind({});
const matches = DeviceList.prototype.deviceMatches;
const merge = DeviceList.prototype.mergeDevices.bind({ deviceMatches: matches });

const cloudDevice = (overrides: Partial<StateDevice> = {}) => makeDevice({
  id: 'cloud-1',
  uid: 12345,
  name: 'Garage',
  note: 'cloud note',
  last_state_change: 1700000000,
  firmware_version: '2.3.1',
  ...overrides,
});

const localDevice = (overrides: Partial<StateDevice> = {}) => makeDevice({
  name: 'WARP-ABCD',
  note: 'warp.local',
  firmware_version: '2.3.1',
  host: 'warp.local',
  ...overrides,
});

const encryptedServerDevice = (id: string, uid: number) => ({
  id, uid, name: 'b64name', note: 'b64note', status: 'Connected', port: 1, valid: true, last_state_change: null, firmware_version: '1.0.0',
});

function mockDeviceBackend() {
  vi.mocked(get_decrypted_secret).mockResolvedValue(undefined);
  api.GET.mockResolvedValue(groupingsResponse());
}

function mockDecryption() {
  vi.mocked(Base64.toUint8Array).mockReturnValue(new Uint8Array([1, 2, 3]));
  sealOpen.mockImplementation(() => new TextEncoder().encode('decoded'));
}

async function connectedSocket() {
  await waitFor(() => expect(mockSockets().length).toBeGreaterThan(0));
  return mockSockets()[0];
}

async function confirmDeletion(list: DeviceList, device: StateDevice) {
  list.handleDelete(device);
  await waitFor(() => expect(list.state.showDeleteModal).toBe(true));
  api.DELETE.mockResolvedValue({ response: { status: 200 } });
  await list.handleDeleteConfirm();
  await waitFor(() => expect(list.state.showDeleteModal).toBe(false));
}

function mountUngroupedFilterList(groupByEnabled = true, allGrouped = false) {
  const view = mountIsolatedDeviceList();
  const devices = [
    makeDevice({ id: 'd1', uid: 1, name: 'Grouped charger' }),
    makeDevice({ id: 'd2', uid: 2, name: 'Ungrouped garage', host: 'garage.local' }),
    makeDevice({ id: 'd3', uid: 3, name: 'Other group charger' }),
    makeDevice({ id: 'd4', uid: 4, name: 'Ungrouped driveway', status: 'Disconnected' }),
    makeDevice({ id: '', uid: 5, name: 'Local charger', host: 'local.local' }),
  ];
  act(() => view.list.setState({
    isLoading: false,
    devices,
    groupByEnabled,
    groupings: [
      { id: 'g1', name: 'Garage', device_ids: allGrouped ? ['d1', 'd2', 'd4'] : ['d1'], is_default: false },
      { id: 'g2', name: 'Office', device_ids: ['d1', 'd3'], is_default: false },
    ],
  }));
  const menus = screen.getAllByText('all_devices').map((item) =>
    within(item.closest('[data-testid="dropdown-menu"]') as HTMLElement));
  return { ...view, devices, menus };
}

function mountGroupSectionList() {
  const view = mountIsolatedDeviceList();
  act(() => view.list.setState({
    isLoading: false,
    devices: [
      makeDevice({ id: 'd1', uid: 1, name: 'Grouped charger' }),
      makeDevice({ id: 'd2', uid: 2, name: 'Ungrouped charger' }),
      makeDevice({ id: '', uid: 3, name: 'Local charger', host: 'warp.local' }),
    ],
    groupings: [{ id: 'g1', name: 'Garage', device_ids: ['d1'], is_default: false }],
  }));
  return view;
}

function sectionHeaders(container: Element, label: string) {
  return Array.from(container.querySelectorAll<HTMLElement>('.group-section-header'))
    .filter((header) => header.textContent?.includes(label));
}

function expectSectionExpanded(container: Element, label: string, expanded: boolean) {
  sectionHeaders(container, label).forEach((header) => expect(header).toHaveAttribute('aria-expanded', String(expanded)));
}

function storedExpandedGroups() {
  return JSON.parse(localStorage.getItem('expandedGroups')!);
}

async function mountListWithOneDevice() {
  // Only `loadGroupings` is skipped so the constructor creates a mocked WebSocket.
  const { list } = mountDeviceList({ loadGroupings: false });
  (await connectedSocket()).simulateMessage([
    { id: 'd-1', uid: 1, name: 'b64', note: 'b64', status: 'Connected', port: 1, valid: true, last_state_change: null, firmware_version: '1' },
  ]);
  await waitFor(() => expect(list.state.devices.length).toBe(1));
  return list;
}

function installDiscoveryBridge() {
  const startDiscovery = vi.fn();
  window.tinkerforge_discovery = {
    isSupported: () => true,
    startDiscovery,
    stopDiscovery: vi.fn(),
    getChargers: () => '[]',
    navigateToCharger: () => {},
  };
  return startDiscovery;
}

function removeDiscoveryBridge() {
  delete window.tinkerforge_discovery;
  delete window.onWarpChargersChanged;
  delete window.onWarpDiscoveryStopped;
}

describe('Devices.tsx - DeviceList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSockets().length = 0;
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders empty state when loading devices fails', async () => {
    mockDeviceBackend();
    mountDeviceList();

    (await connectedSocket()).simulateMessage([]);

    expect(await screen.findByText('no_devices')).toBeInTheDocument();
  });

  it('renders list when devices load and decrypts name/note', async () => {
    mockDeviceBackend();
    mockDecryption();
    const { container, unmount } = mountDeviceList();

    (await connectedSocket()).simulateMessage([encryptedServerDevice('dev-1', 123)]);

    await waitFor(() => {
      expect(screen.queryByText('no_devices')).toBeNull();
      expect(container.querySelector('table')).toBeTruthy();
    });

    unmount();
  });

  it('decryptNote returns expected values', () => {
    const decryptNote = DeviceList.prototype.decryptNote.bind({});

    expect(decryptNote(undefined as unknown as string)).toBe('');
    expect(decryptNote(null as unknown as string)).toBe('');

    vi.mocked(Base64.toUint8Array).mockReturnValue(new Uint8Array([1]));
    sealOpen.mockReturnValue(new TextEncoder().encode('hello'));
    expect(decryptNote('b64')).toBe('hello');

    sealOpen.mockImplementation(() => { throw new Error('bad'); });
    expect(decryptNote('b64')).toBeUndefined();
  });

  it('decrypt_name returns expected values', () => {
    const decryptName = DeviceList.prototype.decrypt_name.bind({});

    expect(decryptName('')).toBe('');

    vi.mocked(Base64.toUint8Array).mockReturnValue(new Uint8Array([2]));
    sealOpen.mockReturnValue(new TextEncoder().encode('world'));
    expect(decryptName('b64')).toBe('world');

    sealOpen.mockImplementation(() => { throw new Error('bad'); });
    expect(decryptName('b64')).toBeUndefined();
  });

  it('formatLastStateChange maps timestamps to human-readable keys', () => {
    const format = DeviceList.prototype.formatLastStateChange.bind({});

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T12:00:00Z'));

    expect(format(translateKey, Date.now() / 1000)).toBe('time_just_now');
    expect(format(translateKey, (Date.now() - 10 * 60 * 1000) / 1000)).toBe('time_minutes_ago');
    expect(format(translateKey, (Date.now() - 3 * 60 * 60 * 1000) / 1000)).toBe('time_hours_ago');
    expect(format(translateKey, (Date.now() - 2 * 24 * 60 * 60 * 1000) / 1000)).toBe('time_days_ago');

    const older = format(translateKey, (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000);
    expect(typeof older).toBe('string');

    vi.useRealTimers();
  });

  it('connection_possible returns false for disconnected or invalid devices', () => {
    const connectionPossible = DeviceList.prototype.connection_possible.bind({});

    expect(connectionPossible(makeDevice({ status: 'Connected', valid: true }))).toBe(true);
    expect(connectionPossible(makeDevice({ status: 'Disconnected', valid: true }))).toBe(false);
    expect(connectionPossible(makeDevice({ status: 'Connected', valid: false }))).toBe(false);
  });

  it('connect_to_charger routes to device details', async () => {
    const connect = DeviceList.prototype.connect_to_charger.bind({});
    const route = vi.fn();
    await connect(makeDevice({ id: 'abc' }), route);
    expect(route).toHaveBeenCalledWith('/devices/abc');
  });

  it('setSort toggles sequence and sorts devices', async () => {
    const { list } = mountIsolatedDeviceList();
    list.setState({
      devices: [makeDevice({ id: 'a', uid: 2, name: 'Bravo' }), makeDevice({ id: 'b', uid: 1, name: 'Alpha' })],
      isLoading: false,
    });
    await waitFor(() => expect(list.state.devices.length).toBe(2));

    // First click -> sort by name asc
    list.setSort('name');
    await waitFor(() => expect(list.state.sortColumn).toBe('name'));
    expect(list.state.sortSequence).toBe('asc');
    expect(list.state.devices.map(d => d.name)).toEqual(['Alpha', 'Bravo']);

    // Second click -> name desc
    list.setSort('name');
    await waitFor(() => expect(list.state.sortSequence).toBe('desc'));
    expect(list.state.devices.map(d => d.name)).toEqual(['Bravo', 'Alpha']);

    // Third click -> none (defaults to name asc)
    list.setSort('name');
    await waitFor(() => expect(list.state.sortColumn).toBe('none'));
    expect(list.state.devices.map(d => d.name)).toEqual(['Alpha', 'Bravo']);
  });

  it('setMobileSort toggles between selected and none', async () => {
    const { list } = mountIsolatedDeviceList();
    list.setState({ devices: [], isLoading: false });

    list.setMobileSort('uid');
    await waitFor(() => expect(list.state.sortColumn).toBe('uid'));

    list.setMobileSort('uid');
    await waitFor(() => expect(list.state.sortColumn).toBe('none'));
  });

  it('handleDelete and handleDeleteConfirm remove device on success', async () => {
    const { list } = mountIsolatedDeviceList();
    const devices = [makeDevice({ id: 'x', uid: 10, name: 'X' }), makeDevice({ id: 'y', uid: 11, name: 'Y' })];
    list.setState({ devices, cloudDevices: devices, isLoading: false });

    await confirmDeletion(list, devices[0]);

    expect(list.state.devices.map(d => d.id)).toEqual(['y']);
    expect(list.state.cloudDevices.map(d => d.id)).toEqual(['y']);
    await act(async () => { list.processCharger({ ...devices[1], status: 'Disconnected' }); });
    expect(list.state.devices.map(d => d.id)).toEqual(['y']);
  });

  it('handleDeleteConfirm updates filteredDevices when search filter is active', async () => {
    const { list } = mountIsolatedDeviceList();
    const devices = [
      makeDevice({ id: 'test-1', uid: 10, name: 'TestDevice1' }),
      makeDevice({ id: 'test-2', uid: 11, name: 'TestDevice2' }),
      makeDevice({ id: 'prod-1', uid: 12, name: 'ProductionDevice' }),
    ];
    list.setState({
      devices,
      cloudDevices: devices,
      searchTerm: 'Test',
      filteredDevices: [devices[0], devices[1]],
      isLoading: false,
    });
    await waitFor(() => expect(list.state.devices.length).toBe(3));
    await waitFor(() => expect(list.state.filteredDevices.length).toBe(2));

    await confirmDeletion(list, devices[0]);

    expect(list.state.devices.map(d => d.id)).toEqual(['prod-1', 'test-2']);
    expect(list.state.filteredDevices.map(d => d.id)).toEqual(['test-2']);
  });

  it('handleDeleteConfirm updates filteredDevices when grouping filter is active', async () => {
    const { list } = mountIsolatedDeviceList();
    const devices = [
      makeDevice({ id: 'dev-1', uid: 10, name: 'Device1' }),
      makeDevice({ id: 'dev-2', uid: 11, name: 'Device2' }),
      makeDevice({ id: 'dev-3', uid: 12, name: 'Device3' }),
    ];
    list.setState({
      devices,
      cloudDevices: devices,
      filteredDevices: [devices[0], devices[1]],
      groupings: [{ id: 'group-1', name: 'Group1', device_ids: ['dev-1', 'dev-2'], is_default: false }],
      selectedGroupingId: 'group-1',
      isLoading: false,
    });
    await waitFor(() => expect(list.state.devices.length).toBe(3));
    await waitFor(() => expect(list.state.filteredDevices.length).toBe(2));

    await confirmDeletion(list, devices[0]);

    expect(list.state.devices.map(d => d.id)).toEqual(['dev-2', 'dev-3']);
    expect(list.state.filteredDevices.map(d => d.id)).toEqual(['dev-2']);
  });

  it('handleEditNote flows: submit updates note and cancel resets', async () => {
    const { list } = mountIsolatedDeviceList();
    const devices = [makeDevice({ id: 'z', uid: 5, name: 'Z', note: 'old' })];
    list.setState({ devices, cloudDevices: devices, isLoading: false });
    await waitFor(() => expect(list.state.devices.length).toBe(1));

    list.handleEditNote(devices[0]);
    await waitFor(() => expect(list.state.showEditNoteModal).toBe(true));

    seal.mockReturnValue(new Uint8Array([9, 9]));
    api.POST.mockResolvedValue({ error: undefined });
    await act(async () => { list.setState({ editNote: 'new', editChargerIdx: 0 }); });
    await list.handleEditNoteSubmit({ preventDefault: vi.fn() } as unknown as Event);
    await waitFor(() => expect(list.state.devices[0].note).toBe('new'));
    expect(list.state.showEditNoteModal).toBe(false);

    list.handleEditNote(devices[0]);
    await waitFor(() => expect(list.state.showEditNoteModal).toBe(true));
    list.handleEditNoteCancel();
    await waitFor(() => expect(list.state.showEditNoteModal).toBe(false));
    expect(list.state.editNote).toBe('');
    expect(list.state.editChargerIdx).toBe(-1);
  });

  it('handleEditNoteSubmit shows alert on error', async () => {
    const { list } = mountIsolatedDeviceList();
    list.setState({
      devices: [makeDevice({ id: 'n1', uid: 1, name: 'Name', note: 'old' })],
      showEditNoteModal: true,
      editNote: 'upd',
      isLoading: false,
    });
    await waitFor(() => expect(list.state.devices.length).toBe(1));
    await waitFor(() => expect(list.state.showEditNoteModal).toBe(true));

    seal.mockReturnValue(new Uint8Array([1]));
    api.POST.mockResolvedValue({ error: 'err' });
    await list.handleEditNoteSubmit({ preventDefault: vi.fn() } as unknown as Event);
    await waitFor(() => expect(showAlert).toHaveBeenCalled());
  });

  it('componentWillUnmount closes the WebSocket', async () => {
    const { list } = mountDeviceList({ loadGroupings: false });
    await waitFor(() => expect(list.stateUpdateWs).not.toBeNull());

    const closeSpy = vi.spyOn(list.stateUpdateWs!, 'close');
    list.componentWillUnmount();

    expect(closeSpy).toHaveBeenCalled();
    expect(list.stateUpdateWs).toBeNull();
  });

  it('closes the WebSocket and stops reconnecting once the account is invalidated', async () => {
    const { list } = mountDeviceList({ loadGroupings: false });
    await waitFor(() => expect(list.stateUpdateWs).not.toBeNull());
    const socket = list.stateUpdateWs!;
    const closeSpy = vi.spyOn(socket, 'close');

    const invalidate = vi.mocked(onActiveAccountInvalidated).mock.lastCall![0];
    invalidate();

    expect(closeSpy).toHaveBeenCalled();
    expect(list.stateUpdateWs).toBeNull();
    socket.onclose?.(new CloseEvent('close'));
    expect(list.reconnectTimeout).toBeNull();
  });

  it('does not start device updates when mounted during logout', () => {
    vi.mocked(isActiveAccountValid).mockReturnValueOnce(false);

    const { list } = mountDeviceList();

    expect(list.stateUpdateWs).toBeNull();
    expect(mockSockets()).toHaveLength(0);
    expect(fetchClient.GET).not.toHaveBeenCalled();
    expect(get_decrypted_secret).not.toHaveBeenCalled();
  });

  describe('Search functionality', () => {
    it('filterDevices returns all devices when search term is empty', () => {
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'Device1', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'Device2', status: 'Disconnected', note: 'Note2', firmware_version: '2.0.0' }),
      ];

      expect(filterDevices(devices, '')).toEqual(devices);
      expect(filterDevices(devices, '   ')).toEqual(devices);
    });

    it('filterDevices filters by device name', () => {
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'TestDevice1', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'ProductionDevice', note: 'Note2', firmware_version: '2.0.0' }),
        makeDevice({ id: '3', uid: 3, name: 'AnotherDevice', note: 'Note3' }),
      ];

      const result = filterDevices(devices, 'test');
      expect(result).toHaveLength(1);
      expect(result[0].name).toBe('TestDevice1');
    });

    it('filterDevices filters by device ID', () => {
      const devices = [
        makeDevice({ id: 'abc-123', uid: 1, name: 'Device1', note: 'Note1' }),
        makeDevice({ id: 'xyz-456', uid: 2, name: 'Device2', note: 'Note2', firmware_version: '2.0.0' }),
      ];

      const result = filterDevices(devices, 'abc');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('abc-123');
    });

    it('filterDevices filters by UID', () => {
      const devices = [
        makeDevice({ id: '1', uid: 12345, name: 'Device1', note: 'Note1' }),
        makeDevice({ id: '2', uid: 67890, name: 'Device2', note: 'Note2', firmware_version: '2.0.0' }),
      ];

      const result = filterDevices(devices, '123');
      expect(result).toHaveLength(1);
      expect(result[0].uid).toBe(12345);
    });

    it('filterDevices filters by status', () => {
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'Device1', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'Device2', status: 'Disconnected', note: 'Note2', firmware_version: '2.0.0' }),
        makeDevice({ id: '3', uid: 3, name: 'Device3', note: 'Note3' }),
      ];

      const result = filterDevices(devices, 'disconnected');
      expect(result).toHaveLength(1);
      expect(result[0].status).toBe('Disconnected');
    });

    it('filterDevices filters by note content', () => {
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'Device1', note: 'Important device for testing' }),
        makeDevice({ id: '2', uid: 2, name: 'Device2', note: 'Production server', firmware_version: '2.0.0' }),
      ];

      const result = filterDevices(devices, 'testing');
      expect(result).toHaveLength(1);
      expect(result[0].note).toContain('testing');
    });

    it('filterDevices filters by firmware version', () => {
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'Device1', note: 'Note1', firmware_version: '1.2.3' }),
        makeDevice({ id: '2', uid: 2, name: 'Device2', note: 'Note2', firmware_version: '2.0.0' }),
      ];

      const result = filterDevices(devices, '1.2');
      expect(result).toHaveLength(1);
      expect(result[0].firmware_version).toBe('1.2.3');
    });

    it('filterDevices is case insensitive', () => {
      const devices = [makeDevice({ id: '1', uid: 1, name: 'TestDevice', note: 'Important Note' })];

      expect(filterDevices(devices, 'testdevice')).toHaveLength(1);
      expect(filterDevices(devices, 'TESTDEVICE')).toHaveLength(1);
      expect(filterDevices(devices, 'important')).toHaveLength(1);
      expect(filterDevices(devices, 'IMPORTANT')).toHaveLength(1);
    });

    it('filterDevices handles multiple matching fields', () => {
      const devices = [
        makeDevice({ id: 'test-123', uid: 123, name: 'TestDevice', note: 'Test note', firmware_version: 'test-1.0.0' }),
      ];

      expect(filterDevices(devices, 'test')).toHaveLength(1);
    });

    it('handleSearchChange updates search term and filtered devices', async () => {
      const { list } = mountIsolatedDeviceList();
      list.setState({
        devices: [
          makeDevice({ id: '1', uid: 1, name: 'TestDevice', note: 'Note1' }),
          makeDevice({ id: '2', uid: 2, name: 'ProductionDevice', note: 'Note2', firmware_version: '2.0.0' }),
        ],
        isLoading: false,
      });
      await waitFor(() => expect(list.state.devices.length).toBe(2));

      list.handleSearchChange('test');
      await waitFor(() => expect(list.state.searchTerm).toBe('test'));
      expect(list.state.filteredDevices).toHaveLength(1);
      expect(list.state.filteredDevices[0].name).toBe('TestDevice');
    });

    it('handleSearchChange with empty string shows all devices', async () => {
      const { list } = mountIsolatedDeviceList();
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'TestDevice', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'ProductionDevice', note: 'Note2', firmware_version: '2.0.0' }),
      ];
      list.setState({ devices, searchTerm: 'test', filteredDevices: [devices[0]], isLoading: false });
      await waitFor(() => expect(list.state.devices.length).toBe(2));
      expect(list.state.filteredDevices.length).toBe(1);

      list.handleSearchChange('');

      await waitFor(() => {
        expect(list.state.searchTerm).toBe('');
        expect(list.state.filteredDevices.length).toBe(2);
      });
    });

    it('setSortedDevices updates both devices and filteredDevices', async () => {
      const { list } = mountIsolatedDeviceList();
      list.setState({ devices: [], sortColumn: 'name', searchTerm: 'device', isLoading: false });

      list.setSortedDevices([
        makeDevice({ id: '1', uid: 1, name: 'ZDevice', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'ADevice', note: 'Note2', firmware_version: '2.0.0' }),
      ]);
      await waitFor(() => expect(list.state.devices.length).toBe(2));

      expect(list.state.devices[0].name).toBe('ADevice');
      expect(list.state.devices[1].name).toBe('ZDevice');
      expect(list.state.filteredDevices).toHaveLength(2);
      expect(list.state.filteredDevices[0].name).toBe('ADevice');
    });

    it('render uses filteredDevices when search term is present', async () => {
      const { list } = mountIsolatedDeviceList();
      const devices = [
        makeDevice({ id: '1', uid: 1, name: 'TestDevice', note: 'Note1' }),
        makeDevice({ id: '2', uid: 2, name: 'ProductionDevice', note: 'Note2', firmware_version: '2.0.0' }),
      ];
      list.setState({ devices, filteredDevices: [devices[0]], searchTerm: 'test', isLoading: false });

      await waitFor(() => expect(list.state.devices.length).toBe(2));
      await waitFor(() => expect(list.state.filteredDevices.length).toBe(1));
    });

    it('still renders the toolbar when a group filter matches no devices', async () => {
      // Regression: an empty group filter result used to hide the toolbar,
      // leaving the user no way to clear the filter.
      const { list } = mountIsolatedDeviceList();
      list.setState({
        devices: [makeDevice({ id: '1', uid: 1, name: 'TestDevice', note: 'Note1' })],
        filteredDevices: [],
        groupings: [{ id: 'empty-group', name: 'Empty Group', device_ids: [], is_default: false }],
        selectedGroupingId: 'empty-group',
        isLoading: false,
      });

      await waitFor(() => expect(list.state.devices.length).toBe(1));
      await waitFor(() => expect(list.state.filteredDevices.length).toBe(0));

      expect(await screen.findByText('no_devices_found')).toBeInTheDocument();
      expect(screen.getAllByPlaceholderText('search_devices_placeholder').length).toBeGreaterThan(0);
      expect(screen.getAllByLabelText('group_by_toggle').length).toBeGreaterThan(0);
      expect(screen.getAllByText('manage_groupings').length).toBeGreaterThan(0);
    });
  });

  describe('ungrouped device filter', () => {
    it.each([
      { view: 'desktop', index: 0, grouped: true },
      { view: 'mobile', index: 1, grouped: true },
      { view: 'desktop', index: 0, grouped: false },
      { view: 'mobile', index: 1, grouped: false },
    ])('selects ungrouped devices on $view with group-by=$grouped and clears the filter', ({ index, grouped }) => {
      const { container, list, devices, menus } = mountUngroupedFilterList(grouped);
      fireEvent.click(menus[index].getByRole('button', { name: 'no_group' }));

      expect(list.state.filteredDevices).toEqual([devices[1], devices[3]]);
      expect(screen.queryByText('Grouped charger')).not.toBeInTheDocument();
      expect(screen.queryByText('Other group charger')).not.toBeInTheDocument();
      expect(screen.queryByText('Local charger')).not.toBeInTheDocument();
      expect(screen.getAllByText('Ungrouped garage')).toHaveLength(2);
      expect(screen.getAllByText('Ungrouped driveway')).toHaveLength(2);
      expect(container.querySelectorAll('.group-section-header')).toHaveLength(0);
      screen.getAllByTitle('filter_by_grouping: no_group').forEach((toggle) => {
        expect(toggle).toHaveAttribute('variant', 'warning');
      });
      menus.forEach((menu) => expect(menu.getByRole('button', { name: 'no_group' })).toHaveAttribute('active', 'true'));

      fireEvent.click(menus[index].getByRole('button', { name: 'all_devices' }));
      expect(list.state.selectedGroupingId).toBeNull();
      expect(list.state.filteredDevices).toEqual(devices);
      expect(screen.getAllByTitle('filter_by_grouping')).toHaveLength(2);
    });

    it('combines the ungrouped filter with device search and switches to a named group', () => {
      const { list, devices, menus } = mountUngroupedFilterList();
      fireEvent.click(menus[0].getByRole('button', { name: 'no_group' }));
      fireEvent.change(screen.getAllByPlaceholderText('search_devices_placeholder')[0], { target: { value: 'garage' } });
      expect(list.state.filteredDevices).toEqual([devices[1]]);
      expect(screen.queryByText('Ungrouped driveway')).not.toBeInTheDocument();

      fireEvent.change(screen.getAllByPlaceholderText('search_devices_placeholder')[0], { target: { value: '' } });
      fireEvent.click(menus[0].getByRole('button', { name: 'Office (2)' }));
      expect(list.state.filteredDevices).toEqual([devices[0], devices[2]]);
    });

    it('keeps the filter available when every registered device belongs to a group', () => {
      const { list, devices, menus } = mountUngroupedFilterList(true, true);
      fireEvent.click(menus[0].getByRole('button', { name: 'no_group' }));
      expect(list.state.filteredDevices).toEqual([]);
      expect(screen.getByText('no_devices_found')).toBeInTheDocument();
      fireEvent.click(menus[0].getByRole('button', { name: 'all_devices' }));
      expect(list.state.filteredDevices).toEqual(devices);
      expect(screen.queryByText('no_devices_found')).not.toBeInTheDocument();
    });
  });

  describe('persisted group expansion', () => {
    it('defaults all sections to collapsed without saving over the preference', () => {
      const { container } = mountGroupSectionList();
      const sections = container.querySelectorAll('.group-section-header');
      expect(sections).toHaveLength(6);
      sections.forEach((header) => expect(header).toHaveAttribute('aria-expanded', 'false'));
      expect(localStorage.getItem('expandedGroups')).toBeNull();
    });

    it.each([
      { view: 'desktop', index: 0, label: 'Garage', groupId: 'g1' },
      { view: 'mobile', index: 1, label: 'Garage', groupId: 'g1' },
      { view: 'desktop', index: 0, label: 'no_group', groupId: '__ungrouped__' },
      { view: 'mobile', index: 1, label: 'no_group', groupId: '__ungrouped__' },
      { view: 'desktop', index: 0, label: 'local_devices', groupId: '__local__' },
      { view: 'mobile', index: 1, label: 'local_devices', groupId: '__local__' },
    ])('remembers expanding and collapsing $label on $view across remounts', ({ index, label, groupId }) => {
      let view = mountGroupSectionList();
      fireEvent.click(sectionHeaders(view.container, label)[index]);
      expect(sectionHeaders(view.container, label)).toHaveLength(2);
      expectSectionExpanded(view.container, label, true);
      expect(storedExpandedGroups()).toEqual([groupId]);

      view.unmount();
      view = mountGroupSectionList();
      expectSectionExpanded(view.container, label, true);
      fireEvent.click(sectionHeaders(view.container, label)[index]);
      expectSectionExpanded(view.container, label, false);
      expect(storedExpandedGroups()).toEqual([]);

      view.unmount();
      view = mountGroupSectionList();
      expectSectionExpanded(view.container, label, false);
    });

    it('preserves other expanded sections when a group is collapsed', () => {
      localStorage.setItem('expandedGroups', JSON.stringify(['g1', '__local__', '__ungrouped__']));
      const { container } = mountGroupSectionList();
      fireEvent.click(sectionHeaders(container, 'Garage')[0]);
      expect(storedExpandedGroups()).toEqual(['__local__', '__ungrouped__']);
      expectSectionExpanded(container, 'local_devices', true);
      expectSectionExpanded(container, 'no_group', true);
    });

    it.each(['{', '{}', 'null', '42', '"g1"', '["g1",42]'])('ignores invalid saved expansion data: %s', (stored) => {
      localStorage.setItem('expandedGroups', stored);
      const { container } = mountGroupSectionList();
      expectSectionExpanded(container, 'Garage', false);
      fireEvent.click(sectionHeaders(container, 'Garage')[0]);
      expect(storedExpandedGroups()).toEqual(['g1']);
    });

    it('still toggles both layouts when saving the preference fails', () => {
      const { container } = mountGroupSectionList();
      vi.mocked(localStorage.setItem).mockImplementationOnce(() => {
        throw new DOMException('Storage is full', 'QuotaExceededError');
      });
      fireEvent.click(sectionHeaders(container, 'Garage')[0]);
      expectSectionExpanded(container, 'Garage', true);
      fireEvent.click(sectionHeaders(container, 'Garage')[1]);
      expect(localStorage.getItem('expandedGroups')).toBe('[]');
    });
  });

  describe('group-by toggle', () => {
    it('defaults to bundled view when localStorage has no preference', async () => {
      localStorage.clear();
      const list = await mountListWithOneDevice();
      expect(list.state.groupByEnabled).toBe(true);
    });

    it('reads the persisted preference from localStorage on mount', () => {
      localStorage.setItem('groupByEnabled', 'false');
      const { list } = mountIsolatedDeviceList();
      expect(list.state.groupByEnabled).toBe(false);
    });

    it('handleGroupByToggle flips the state and writes to localStorage', async () => {
      const list = await mountListWithOneDevice();
      expect(list.state.groupByEnabled).toBe(true);
      expect(localStorage.getItem('groupByEnabled')).toBe(null);

      list.handleGroupByToggle();
      await waitFor(() => expect(list.state.groupByEnabled).toBe(false));
      expect(localStorage.getItem('groupByEnabled')).toBe('false');

      list.handleGroupByToggle();
      await waitFor(() => expect(list.state.groupByEnabled).toBe(true));
      expect(localStorage.getItem('groupByEnabled')).toBe('true');
    });

    it('renders the toggle as a compact icon-only button with a state-driven icon', async () => {
      const list = await mountListWithOneDevice();
      expect(list.state.isLoading).toBe(false);
      list.setState({
        groupings: [{ id: 'g', name: 'Test Group', device_ids: ['d-1'], is_default: false }],
      });
      const buttons = await screen.findAllByLabelText('group_by_toggle');
      expect(buttons.length).toBeGreaterThan(0);
      const button = buttons[0];
      expect(button.textContent?.trim()).toBe('');
      // Screen reader label and hover text come from the same translation key.
      expect(button.getAttribute('title')).toBe(button.getAttribute('aria-label'));
      expect(button.querySelector('[data-testid="grid-icon"]')).not.toBeNull();
      expect(button.querySelector('[data-testid="list-icon"]')).toBeNull();
      // Only the icon and aria-pressed communicate the toggle mode.
      expect(button.className).toContain('btn-primary');
      expect(button.getAttribute('aria-pressed')).toBe('true');

      list.handleGroupByToggle();
      await waitFor(() => expect(list.state.groupByEnabled).toBe(false));
      expect(button.querySelector('[data-testid="list-icon"]')).not.toBeNull();
      expect(button.querySelector('[data-testid="grid-icon"]')).toBeNull();
      expect(button.className).toContain('btn-primary');
      expect(button.getAttribute('aria-pressed')).toBe('false');
    });
  });

  describe('Local + cloud device merge', () => {
    describe('deviceMatches', () => {
      it('returns true when both uids are set and equal', () => {
        expect(matches(cloudDevice({ uid: 12345 }), localDevice({ uid: 12345 }))).toBe(true);
      });

      it('returns false when both uids are set but differ', () => {
        expect(matches(cloudDevice({ uid: 12345 }), localDevice({ uid: 67890 }))).toBe(false);
      });

      it('returns false when the cloud uid is 0', () => {
        // 0 is the default for an unpaired cloud device and means "no uid yet".
        expect(matches(cloudDevice({ uid: 0 }), localDevice({ uid: 12345 }))).toBe(false);
      });

      it('returns false when the local uid is 0', () => {
        // The local side has uid 0 until the discovery payload carries one.
        expect(matches(cloudDevice({ uid: 12345 }), localDevice({ uid: 0 }))).toBe(false);
      });

      it('returns false when both uids are 0', () => {
        expect(matches(cloudDevice({ uid: 0 }), localDevice({ uid: 0 }))).toBe(false);
      });

      it('ignores non-uid fields when deciding a match', () => {
        const cloud = cloudDevice({ uid: 12345 });
        const local = localDevice({
          uid: 12345,
          status: 'Disconnected',
          port: 8080,
          firmware_version: '9.9.9',
          host: 'new.local',
        });

        expect(matches(cloud, local)).toBe(true);
      });

      it('is symmetric for two uids that are equal', () => {
        const cloud = cloudDevice({ uid: 42 });
        const local = localDevice({ uid: 42 });

        expect(matches(cloud, local)).toBe(matches(local, cloud));
      });
    });

    it('mergeDevices pairs by uid even when the local host has moved to a new port', () => {
      const merged = merge([cloudDevice({ port: 80 })], [localDevice({ uid: 12345, port: 8080, host: 'new.local' })]);

      expect(merged).toHaveLength(1);
      expect(merged[0].id).toBe('cloud-1');
      // The local entry is the freshest source of LAN reachability, so its host and port win.
      expect(merged[0].host).toBe('new.local');
      expect(merged[0].port).toBe(8080);
      expect(merged[0].uid).toBe(12345);
    });

    it('mergeDevices folds a local device into its cloud counterpart', () => {
      const merged = merge([cloudDevice()], [localDevice({ uid: 12345 })]);

      expect(merged).toHaveLength(1);
      expect(merged[0].id).toBe('cloud-1');
      expect(merged[0].name).toBe('Garage');
      expect(merged[0].host).toBe('warp.local');
      expect(merged[0].uid).toBe(12345);
      expect(merged[0].status).toBe('Connected');
      expect(merged[0].note).toBe('cloud note');
    });

    it('mergeDevices keeps unmatched local devices as standalone local entries', () => {
      const merged = merge(
        [cloudDevice({ port: 80, firmware_version: '1.0.0' })],
        [localDevice({ port: 8080, host: 'other.local' })],
      );

      expect(merged).toHaveLength(2);
      const mergedLocal = merged.find(d => d.host === 'other.local');
      expect(mergedLocal).toBeDefined();
      expect(mergedLocal?.id).toBe('');
      expect(mergedLocal?.host).toBe('other.local');
    });

    it('mergeDevices keeps unmatched cloud devices as cloud-only entries', () => {
      const merged = merge(
        [cloudDevice({ id: 'cloud-lonely', port: 80, firmware_version: '1.0.0' })],
        [localDevice({ port: 8080 })],
      );

      expect(merged).toHaveLength(2);
      const cloudEntry = merged.find(d => d.id === 'cloud-lonely');
      expect(cloudEntry).toBeDefined();
      expect(cloudEntry?.host).toBeUndefined();
    });

    it('mergeDevices drops a stale host from a previous merge', () => {
      const merged = merge(
        [cloudDevice({ host: 'stale.local' })],
        [localDevice({ port: 8080, host: 'other.local' })],
      );

      expect(merged).toHaveLength(2);
      expect(merged.find(d => d.id === 'cloud-1')?.host).toBeUndefined();
    });

    it('mergeDevices does not consume a local entry twice', () => {
      const merged = merge(
        [cloudDevice({ id: 'cloud-a' }), cloudDevice({ id: 'cloud-b' })],
        [localDevice({ uid: 12345 })],
      );

      expect(merged).toHaveLength(2);
      expect(merged.find(d => d.id === 'cloud-a')?.host).toBe('warp.local');
      expect(merged.find(d => d.id === 'cloud-b')?.host).toBeUndefined();
    });

    it('onWarpChargersChanged merges discovered devices into the existing cloud list', async () => {
      // The bridge must exist before mounting so the constructor subscribes to discovery.
      const startDiscovery = installDiscoveryBridge();
      try {
        const { list } = mountIsolatedDeviceList();

        expect(startDiscovery).toHaveBeenCalled();
        expect(typeof window.onWarpChargersChanged).toBe('function');

        const cloud = cloudDevice();
        list.setState({ devices: [cloud], localDevices: [], cloudDevices: [cloud], isLoading: false });

        window.onWarpChargersChanged?.([{
          serviceName: 'WARP-ABCD',
          displayName: 'WARP-ABCD',
          host: 'warp.local',
          port: 80,
          brand: 'Tinkerforge',
          model: 'WARP3',
          txtvers: '1',
          uid: 12345,
          firmwareVersion: '2.3.1',
        }]);

        await waitFor(() => {
          const { devices } = list.state;
          expect(devices.some(d => d.id === 'cloud-1' && d.host === 'warp.local')).toBe(true);
          // The local entry must be folded into the cloud entry instead of being kept as a standalone stub.
          expect(devices.filter(d => (d.id === 'cloud-1' || d.id === '') && d.host === 'warp.local')).toHaveLength(1);
        });
      } finally {
        removeDiscoveryBridge();
      }
    });
  });

  describe('state_change WebSocket envelope', () => {
    it('updates state.devices in the same tick as the state_change envelope', async () => {
      mockDeviceBackend();
      mockDecryption();
      const { list } = mountDeviceList();

      (await connectedSocket()).simulateMessage({
        type: 'state_change',
        charger: encryptedServerDevice('dev-state-change', 42),
      });

      await waitFor(() => {
        expect(list.state.devices.map(d => d.id)).toContain('dev-state-change');
        expect(list.state.isLoading).toBe(false);
        expect(list.state.cloudDevices.map(d => d.id)).toContain('dev-state-change');
      });
    });

    it('does not hide existing devices on a transient parse error', async () => {
      mockDeviceBackend();
      mockDecryption();
      const { list } = mountDeviceList();
      const socket = await connectedSocket();

      socket.simulateMessage([encryptedServerDevice('dev-persistent', 7)]);
      await waitFor(() => expect(list.state.devices.map(d => d.id)).toContain('dev-persistent'));

      socket.onmessage?.(new MessageEvent('message', { data: '{not valid json' }));
      await waitFor(() => expect(list.state.devices.map(d => d.id)).toContain('dev-persistent'));
    });
  });
});

describe('Devices.tsx - callbacks rendered in render()', () => {
  it('opens the grouping modal when the toolbar manage-groupings control is clicked', async () => {
    const { list } = mountIsolatedDeviceList();
    // A device skips the empty state and a grouping renders the manage-groupings button.
    list.setState({
      devices: [makeDevice({ id: 'a', uid: 1, name: 'Alpha' })],
      groupings: [{ id: 'g1', name: 'Group', device_ids: [], is_default: false }],
      isLoading: false,
    });

    await waitFor(() => {
      expect(screen.getAllByText('manage_groupings').length).toBeGreaterThan(0);
    }, { timeout: 5000 });

    fireEvent.click(screen.getAllByText('manage_groupings')[0]);
    await waitFor(() => expect(list.state.showGroupingModal).toBe(true));
  });

  it('re-sorts devices in place when the mobile sort-sequence dropdown is used', async () => {
    const { list } = mountIsolatedDeviceList();
    list.setState({
      devices: [
        makeDevice({ id: 'a', uid: 1, name: 'Alpha' }),
        makeDevice({ id: 'b', uid: 2, name: 'Bravo' }),
        makeDevice({ id: 'c', uid: 3, name: 'Charlie' }),
      ],
      sortColumn: 'name',
      isLoading: false,
    });
    await waitFor(() => expect(list.state.devices.map((d) => d.name)).toEqual(['Alpha', 'Bravo', 'Charlie']));

    // The second DropdownButton in the mobile view toggles the sort sequence.
    fireEvent.click(screen.getAllByText('sorting_sequence_desc')[0]);

    await waitFor(() => {
      expect(list.state.sortSequence).toBe('desc');
      expect(list.state.devices.map((d) => d.name)).toEqual(['Charlie', 'Bravo', 'Alpha']);
    });
  });
});
