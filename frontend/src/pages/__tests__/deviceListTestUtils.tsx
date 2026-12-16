import { render } from '@testing-library/preact';
import { createRef } from 'preact';
import { vi } from 'vitest';
import { DeviceList } from '../Devices';
import type { Grouping, StateDevice } from '../../components/device/types';

export interface MockSocket {
  onmessage: ((ev: MessageEvent) => void) | null;
  close(): void;
  simulateMessage(data: unknown): void;
}

export function mockSockets(): MockSocket[] {
  return (globalThis as unknown as { MockWebSocket: { instances: MockSocket[] } }).MockWebSocket.instances;
}

export function makeDevice(overrides: Partial<StateDevice> = {}): StateDevice {
  return {
    id: '',
    uid: 0,
    name: '',
    note: '',
    status: 'Connected',
    port: 80,
    valid: true,
    last_state_change: null,
    firmware_version: '1.0.0',
    ...overrides,
  };
}

export function groupingsResponse(groupings: Grouping[] = []) {
  return { data: { groupings }, error: undefined, response: new Response() };
}

interface MountOptions {
  connectWebSocket?: boolean;
  loadGroupings?: boolean;
}

export function mountDeviceList({ connectWebSocket = true, loadGroupings = true }: MountOptions = {}) {
  const spies = [
    !connectWebSocket && vi.spyOn(DeviceList.prototype, 'connectStateUpdateWebSocket').mockResolvedValue(undefined),
    !loadGroupings && vi.spyOn(DeviceList.prototype, 'loadGroupings').mockResolvedValue(undefined),
  ];
  const ref = createRef<DeviceList>();
  // @ts-expect-error - DeviceList's props type does not allow refs
  const view = render(<DeviceList ref={ref} />);
  spies.forEach((spy) => spy && spy.mockRestore());
  if (!ref.current) throw new Error('DeviceList ref not set');
  return { list: ref.current, ...view };
}

export function mountIsolatedDeviceList() {
  return mountDeviceList({ connectWebSocket: false, loadGroupings: false });
}
