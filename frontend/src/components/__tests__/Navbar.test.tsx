import { act, render, screen, fireEvent, waitFor } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as NavbarModule from '../Navbar';
import { connected as connectedSignal } from '../Navbar';
import { useLocation } from 'preact-iso';
import * as locationModule from 'preact-iso';
import { fetchClient, AppState, loggedIn, resetSecret, clearSecretKeyFromServiceWorker, clearAllSecretKeysFromServiceWorker, createAccountClient, leaveAccount } from '../../utils';
import Median from 'median-js-bridge';
import { removeAccount, removeAllAccounts, switchAccount, updateAccount } from '../../accounts';
import { addAccountEmail } from '../AccountSwitcher';

const { CustomNavbar } = NavbarModule;

vi.unmock('@preact/signals');

vi.mock('median-js-bridge', () => ({
  default: {
    isNativeApp: vi.fn(() => false),
    sidebar: { setItems: vi.fn() },
  },
}));

vi.mock('logo', () => ({ default: 'logo.png' }));

vi.mock('../../accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../accounts')>();
  const { signal } = await import('@preact/signals');
  return {
    ...actual,
    accounts: signal([
      { id: 'active-id', email: 'active@example.com', loginSalt: 'salt' },
      { id: 'other-id', email: 'other@example.com', loginSalt: 'salt' },
      { id: 'expired-id', email: 'expired@example.com', loginSalt: 'salt', expired: true },
    ]),
    activeAccount: { id: 'active-id', email: 'active@example.com', loginSalt: 'salt' },
    removeAccount: vi.fn(),
    removeAllAccounts: vi.fn(),
    switchAccount: vi.fn(),
    updateAccount: vi.fn(),
  };
});

describe('Navbar', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.mocked(fetchClient.GET).mockReset();
    vi.mocked(fetchClient.GET).mockResolvedValue({ response: new Response() });
    vi.mocked(Median.isNativeApp).mockReturnValue(false);
    connectedSignal.value = false;
    addAccountEmail.value = null;
    const loc = useLocation() as unknown as { url: string };
    loc.url = '/';
  });

  it('renders links and toggles collapse', async () => {
    render(<CustomNavbar />);

    const navbar = screen.getByRole('navigation');
    expect(navbar).toBeInTheDocument();

    expect(screen.getByText('chargers')).toBeInTheDocument();
    expect(screen.getByText('token')).toBeInTheDocument();
    expect(screen.getByText('account_settings').closest('button')).toHaveAttribute('href', '/user');
    expect(screen.getByText('logout')).toBeInTheDocument();
    expect(screen.getByText('logout_all_accounts')).toBeInTheDocument();

    const toggler = document.getElementById('navbar-toggler') as HTMLElement;
    fireEvent.click(toggler);
    fireEvent.click(toggler);
  });

  it('hides when connected signal is true', async () => {
    connectedSignal.value = true;
    render(<CustomNavbar />);
    const navbar = screen.getByRole('navigation', { hidden: true });
    expect(navbar).toHaveAttribute('hidden');
  });

  it('uses the authenticated account email as the account menu label', async () => {
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'active-id', name: 'Test User', email: 'active@example.com', has_old_charger: false },
      response: new Response(),
    });
    render(<CustomNavbar />);

    const toggle = screen.getByTestId('dropdown-toggle');
    await waitFor(() => expect(toggle).toHaveTextContent('active@example.com'));
    expect(fetchClient.GET).toHaveBeenCalledWith('/user/me', { credentials: 'same-origin' });
    expect(updateAccount).not.toHaveBeenCalled();
  });

  it('stores a changed email of the active account', async () => {
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'active-id', name: 'Test User', email: 'changed@example.com', has_old_charger: false },
      response: new Response(),
    });
    render(<CustomNavbar />);

    await waitFor(() => expect(updateAccount).toHaveBeenCalledWith('active-id', { email: 'changed@example.com' }));
  });

  it('lists all accounts and switches to another one', async () => {
    render(<CustomNavbar />);

    expect(screen.getAllByText('active@example.com').length).toBeGreaterThan(0);
    expect(screen.getByText('sign_in_again')).toBeInTheDocument();

    fireEvent.click(screen.getByText('other@example.com'));
    expect(switchAccount).toHaveBeenCalledWith('other-id');
  });

  it('asks for the password again when selecting an expired account', async () => {
    render(<CustomNavbar />);

    fireEvent.click(screen.getByText('expired@example.com'));
    expect(switchAccount).not.toHaveBeenCalled();
    expect(addAccountEmail.value).toBe('expired@example.com');
  });

  it('does nothing when selecting the active account', async () => {
    render(<CustomNavbar />);

    const item = screen.getAllByTestId('dropdown-item').find((el) => el.textContent?.includes('active@example.com'));
    fireEvent.click(item as HTMLElement);
    expect(switchAccount).not.toHaveBeenCalled();
    expect(addAccountEmail.value).toBeNull();
  });

  it('opens the add account dialog', async () => {
    render(<CustomNavbar />);

    fireEvent.click(screen.getByText('add_account'));
    expect(addAccountEmail.value).toBe('');
  });

  it('keeps navigation usable when account information cannot be loaded', async () => {
    vi.mocked(fetchClient.GET).mockRejectedValueOnce(new Error('Offline'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<CustomNavbar />);

    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(screen.getByText('account_settings').closest('button')).toHaveAttribute('href', '/user');
    expect(screen.getByText('logout')).toBeInTheDocument();
  });

  it('clears the account email when the authenticated navbar is unmounted', async () => {
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'user-1', name: 'Test User', email: 'previous@example.com', has_old_charger: false },
      response: new Response(),
    });
    const { unmount } = render(<CustomNavbar />);
    await waitFor(() => expect(screen.getByTestId('dropdown-toggle')).toHaveTextContent('previous@example.com'));
    unmount();

    render(<CustomNavbar />);
    expect(screen.getByTestId('dropdown-toggle')).not.toHaveTextContent('previous@example.com');
  });

  it('ignores an account response arriving after logout', async () => {
    let resolveAccount!: (result: { data: { email: string } }) => void;
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise(resolve => {
      resolveAccount = resolve;
    }));
    const { unmount } = render(<CustomNavbar />);
    unmount();
    render(<CustomNavbar />);

    await act(async () => resolveAccount({ data: { email: 'previous@example.com' } }));
    expect(screen.getByTestId('dropdown-toggle')).not.toHaveTextContent('previous@example.com');
  });

  it('shows the account email in the native sidebar and preserves it when restoring navigation', async () => {
    vi.mocked(Median.isNativeApp).mockReturnValue(true);
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'user-1', name: 'Test User', email: 'current@example.com', has_old_charger: false },
      response: new Response(),
    });
    render(<CustomNavbar />);

    const expected = expect.objectContaining({
      items: expect.arrayContaining([
        expect.objectContaining({ label: 'navbar.user (current@example.com)', url: '/user' }),
        expect.objectContaining({ label: 'navbar.switch_to', url: '/devices?account=other-id' }),
        expect.objectContaining({ label: 'navbar.add_account', url: '/devices?add_account=true' }),
      ]),
    });
    await waitFor(() => expect(Median.sidebar.setItems).toHaveBeenLastCalledWith(expected));
    NavbarModule.setAppNavigation();
    expect(Median.sidebar.setItems).toHaveBeenLastCalledWith(expected);
  });

  it('does not replace native device navigation while connected', async () => {
    vi.mocked(Median.isNativeApp).mockReturnValue(true);
    connectedSignal.value = true;
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'user-1', name: 'Test User', email: 'current@example.com', has_old_charger: false },
      response: new Response(),
    });
    render(<CustomNavbar />);

    await act(async () => {});
    expect(Median.sidebar.setItems).not.toHaveBeenCalled();
  });

  it('does not replace native device navigation while the connection is loading', async () => {
    vi.mocked(Median.isNativeApp).mockReturnValue(true);
    vi.spyOn(locationModule, 'useLocation').mockReturnValue({ ...useLocation(), path: '/devices/device-1/' });
    vi.mocked(fetchClient.GET).mockResolvedValueOnce({
      data: { id: 'user-1', name: 'Test User', email: 'current@example.com', has_old_charger: false },
      response: new Response(),
    });
    render(<CustomNavbar />);

    await act(async () => {});
    expect(Median.sidebar.setItems).not.toHaveBeenCalled();
  });

  it('logout() clears state and calls API (single session)', async () => {
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockReset();
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ error: undefined });

  const actual = await vi.importActual<typeof import('../Navbar')>('../Navbar');
    await actual.logout(false);

    expect(fetchClient.GET).toHaveBeenCalledWith('/user/logout', { params: { query: { logout_all: false } }, credentials: 'same-origin' });
    expect(resetSecret).toHaveBeenCalled();
    expect(clearSecretKeyFromServiceWorker).toHaveBeenCalledWith('active-id');
    expect(removeAccount).toHaveBeenCalledWith('active-id');
    expect(leaveAccount).toHaveBeenCalled();
  });

  it('logoutAllAccounts() ends the session of every logged in account without refreshing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));

    await NavbarModule.logoutAllAccounts();

    expect(fetchSpy.mock.calls).toEqual([
      ['/api/accounts/active-id/user/logout?logout_all=false', { credentials: 'same-origin' }],
      ['/api/accounts/other-id/user/logout?logout_all=false', { credentials: 'same-origin' }],
    ]);
    expect(createAccountClient).not.toHaveBeenCalled();
    expect(leaveAccount).not.toHaveBeenCalled();
    expect(resetSecret).toHaveBeenCalled();
    expect(clearAllSecretKeysFromServiceWorker).toHaveBeenCalled();
    expect(removeAllAccounts).toHaveBeenCalled();
    expect(loggedIn.value).toBe(AppState.LoggedOut);
  });

  it('logout() shows alert when logout_all fails', async () => {
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockReset();
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ error: 'boom' });
  const { showAlert } = await vi.importMock<typeof import('../Alert')>('../Alert');
    const showAlertSpy = showAlert as unknown as ReturnType<typeof vi.fn>;

  const actual = await vi.importActual<typeof import('../Navbar')>('../Navbar');
    await actual.logout(true);

    expect(showAlertSpy).toHaveBeenCalledWith('boom', 'danger');
    expect(resetSecret).not.toHaveBeenCalled();
    expect(removeAccount).not.toHaveBeenCalled();
  });

  it('setAppNavigation configures sidebar via Median', async () => {
    const Median = await vi.importMock<typeof import('median-js-bridge')>('median-js-bridge');
    const setItems = vi.spyOn(Median.default.sidebar, 'setItems');
  const mod = await vi.importActual<typeof import('../Navbar')>('../Navbar');
    mod.setAppNavigation();
    expect(setItems).toHaveBeenCalled();
  });

  it('clicking logout link triggers logout(false)', async () => {
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockReset();
    (fetchClient.GET as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ error: undefined });
    render(<CustomNavbar />);

    const logoutLink = screen.getByText('logout');
    fireEvent.click(logoutLink);

    await Promise.resolve();
    expect(fetchClient.GET).toHaveBeenCalledWith('/user/logout', { params: { query: { logout_all: false } }, credentials: 'same-origin' });
  });
});
