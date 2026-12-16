import { act, cleanup, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNGROUPED_GROUP_ID } from '../../components/device/types';
import { fetchClient } from '../../utils';
import { groupingsResponse, makeDevice, mockSockets, mountDeviceList } from './deviceListTestUtils';

const device = (id: string, uid: number) => makeDevice({ id, uid });

const grouping = (id: string, device_ids: string[] = [], is_default = false) => ({ id, name: '', device_ids, is_default });

describe('device list live updates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSockets().length = 0;
    localStorage.clear();
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('applies a snapshot and rapid updates without losing changes', async () => {
    const { list } = mountDeviceList();
    await act(async () => {
      const ws = mockSockets()[0];
      ws.simulateMessage([device('first', 1), device('second', 2)]);
      ws.simulateMessage({ type: 'state_change', charger: device('third', 3) });
      ws.simulateMessage({ type: 'state_change', charger: { ...device('second', 2), status: 'Disconnected' } });
      ws.simulateMessage({ type: 'device_removed', charger_id: 'first' });
    });
    await waitFor(() => expect(list.state.cloudDevices.map(d => d.id)).toEqual(['second', 'third']));
    expect(list.state.devices.map(d => d.id)).toEqual(['second', 'third']);
    expect(list.state.filteredDevices.map(d => d.id)).toEqual(['second', 'third']);
    expect(list.state.devices[0].status).toBe('Disconnected');
  });

  it('keeps a removed cloud device available locally and never restores its cloud entry on discovery', async () => {
    const { list } = mountDeviceList();
    const local = { ...device('', 1), name: 'Local charger', note: '', host: 'warp.local' };
    await act(async () => {
      list.setState({ localDevices: [local] });
      mockSockets()[0].simulateMessage([device('cloud-id', 1)]);
    });
    await waitFor(() => expect(list.state.devices[0]?.host).toBe('warp.local'));
    await act(async () => {
      mockSockets()[0].simulateMessage({ type: 'device_removed', charger_id: 'cloud-id' });
      mockSockets()[0].simulateMessage({ type: 'state_change', charger: device('other', 2) });
    });
    await waitFor(() => expect(list.state.cloudDevices.map(d => d.id)).toEqual(['other']));
    expect(list.state.devices.find(d => d.host === 'warp.local')).toMatchObject({ id: '', name: 'Local charger' });
    await act(async () => { list.refreshMergedDevices(); });
    expect(list.state.devices.some(d => d.id === 'cloud-id')).toBe(false);
  });

  it('ignores late frames from a previous connection', async () => {
    vi.useFakeTimers();
    const { list } = mountDeviceList();
    const old = mockSockets()[0];
    await act(async () => { old.close(); });
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(mockSockets()).toHaveLength(2);
    await act(async () => {
      mockSockets()[1].simulateMessage([device('current', 1)]);
      old.simulateMessage([device('stale', 2)]);
    });
    expect(list.state.devices.map(d => d.id)).toEqual(['current']);
  });

  it('cancels a pending reconnect when leaving the page', async () => {
    vi.useFakeTimers();
    const { unmount } = mountDeviceList();
    await act(async () => { mockSockets()[0].close(); });
    unmount();
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(mockSockets()).toHaveLength(1);
  });

  it('refreshes grouping names, defaults and membership without replacing the current filter', async () => {
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse([grouping('selected', ['first'], true)]));
    const { list } = mountDeviceList();
    await waitFor(() => expect(list.state.selectedGroupingId).toBe('selected'));
    await act(async () => { mockSockets()[0].simulateMessage([device('first', 1), device('second', 2)]); });
    await waitFor(() => expect(list.state.filteredDevices.map(d => d.id)).toEqual(['first']));

    vi.spyOn(list, 'decryptGroupingName').mockResolvedValue('Renamed group');
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse([
      { ...grouping('selected', ['second']), name: 'encrypted' },
      grouping('new-default', [], true),
    ]));
    await act(async () => { mockSockets()[0].simulateMessage({ type: 'groupings_changed' }); });
    await waitFor(() => expect(list.state.filteredDevices.map(d => d.id)).toEqual(['second']));
    expect(list.state.groupings[0].name).toBe('Renamed group');
    expect(list.state.groupings[1].is_default).toBe(true);
    expect(list.state.selectedGroupingId).toBe('selected');

    // Deleting the selected group clears its filter instead of leaving it stale.
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse());
    await act(async () => { mockSockets()[0].simulateMessage({ type: 'groupings_changed' }); });
    await waitFor(() => expect(list.state.selectedGroupingId).toBeNull());
    expect(list.state.filteredDevices.map(d => d.id)).toEqual(['first', 'second']);
  });

  it.each([null, UNGROUPED_GROUP_ID])('preserves the %s filter on remote grouping changes', async (selectedGroupingId) => {
    const { list } = mountDeviceList();
    await waitFor(() => expect(list.applyDefaultGroupingOnLoad).toBe(false));
    await act(async () => { list.handleGroupingFilterChange(selectedGroupingId); });
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse([grouping('default', [], true)]));
    await act(async () => { mockSockets()[0].simulateMessage({ type: 'groupings_changed' }); });
    await waitFor(() => expect(list.state.groupings).toHaveLength(1));
    expect(list.state.selectedGroupingId).toBe(selectedGroupingId);
  });

  it('ignores grouping responses superseded by a newer refresh', async () => {
    const { list } = mountDeviceList();
    await waitFor(() => expect(list.applyDefaultGroupingOnLoad).toBe(false));
    let resolveOld!: (value: ReturnType<typeof groupingsResponse>) => void;
    vi.mocked(fetchClient.GET)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce(groupingsResponse([grouping('new')]));
    const oldLoad = list.loadGroupings(true);
    await act(async () => { await list.loadGroupings(true); });
    expect(list.state.groupings[0].id).toBe('new');
    await act(async () => { resolveOld(groupingsResponse([grouping('old')])); await oldLoad; });
    expect(list.state.groupings[0].id).toBe('new');
  });

  it('refreshes groupings after reconnecting so missed changes are recovered', async () => {
    vi.useFakeTimers();
    const { list } = mountDeviceList();
    await act(async () => { mockSockets()[0].simulateMessage([]); });
    await act(async () => { mockSockets()[0].close(); vi.advanceTimersByTime(5000); });
    vi.mocked(fetchClient.GET).mockResolvedValue(groupingsResponse([grouping('while-offline')]));
    await act(async () => { mockSockets()[1].simulateMessage([]); });
    await vi.waitFor(() => expect(list.state.groupings.map(g => g.id)).toEqual(['while-offline']));
  });
});
