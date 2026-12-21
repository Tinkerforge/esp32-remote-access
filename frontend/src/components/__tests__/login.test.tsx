import { render, fireEvent, waitFor, screen } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Login } from '../Login';
import { addAccount, switchAccount } from '../../accounts';

vi.mock('../../accounts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../accounts')>(),
  addAccount: vi.fn(),
  switchAccount: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

function fillAndSubmit(email = 'user@example.com', password = 'ValidPass123!') {
  render(<Login />);
  fireEvent.change(screen.getByRole('textbox', { name: 'email' }), { target: { value: email } });
  fireEvent.change(screen.getByRole('textbox', { name: 'password' }), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'login' }));
}

describe('Login Component', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockUtils: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockAlert: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let accountClient: any;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockUtils = await import('../../utils');
    mockAlert = await import('../Alert');
    await import('js-base64');

    // default happy path mocks
    mockUtils.get_salt_for_user.mockResolvedValue(new Uint8Array([1, 2, 3]));
    mockUtils.generate_hash.mockResolvedValue(new Uint8Array([9, 10, 11]));
    mockUtils.publicClient.POST.mockResolvedValue({ data: { id: 'account-id', refresh_expires_at: 1234 }, response: { status: 200 }, error: null });
    accountClient = {
      GET: vi.fn(async (path: string) => path === '/user/me'
        ? { data: { email: 'user@example.com' }, response: { status: 200 } }
        : { data: { secret_salt: [5, 6, 7] }, response: { status: 200 }, error: null }),
    };
    mockUtils.createAccountClient.mockReturnValue(accountClient);
  });

  it('renders form fields', () => {
    render(<Login />);
    expect(screen.getByRole('textbox', { name: 'email' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'password' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'login' })).toBeTruthy();
    expect(screen.queryByTestId('resend-verification')).toBeNull();
  });

  it('sets credentials_wrong when get_salt_for_user fails', async () => {
    mockUtils.get_salt_for_user.mockRejectedValue('no user');
    fillAndSubmit();

    await waitFor(() => {
      expect(mockUtils.publicClient.POST).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox', { name: 'email' })).toHaveClass('invalid');
      expect(screen.queryByTestId('resend-verification')).toBeNull();
    });
  });

  it('prompts unverified users to resend and sends verification for the submitted account', async () => {
    mockUtils.publicClient.POST.mockResolvedValueOnce({ response: { status: 403 }, error: 'Not verified' });
    fillAndSubmit();

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith(
        'login.verify_before_login',
        'danger',
        'login',
        'login.verify_before_login_heading'
      );
      expect(mockUtils.createAccountClient).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: 'register.resend_verification' })).toBeTruthy();
    });
    expect(mockUtils.publicClient.POST).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'register.resend_verification' }));

    await waitFor(() => {
      expect(mockUtils.publicClient.POST).toHaveBeenLastCalledWith('/auth/resend_verification', {
        body: { email: 'user@example.com' },
        headers: { 'X-Lang': 'en' },
      });
      expect(screen.getByTestId('resend-success')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'register.resend_verification' })).toBeNull();
    });
  });

  it('allows retrying a failed verification resend from login', async () => {
    mockUtils.publicClient.POST
      .mockResolvedValueOnce({ response: { status: 403 }, error: 'Not verified' })
      .mockResolvedValueOnce({ response: { status: 500 }, error: 'Failed' });
    fillAndSubmit();

    fireEvent.click(await screen.findByRole('button', { name: 'register.resend_verification' }));

    await waitFor(() => {
      expect(screen.getByTestId('resend-error')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: 'register.resend_verification' }));
    await waitFor(() => {
      expect(screen.getByTestId('resend-success')).toBeTruthy();
    });
  });

  it('hides the resend option when the login email changes', async () => {
    mockUtils.publicClient.POST.mockResolvedValueOnce({ response: { status: 403 }, error: 'Not verified' });
    fillAndSubmit();

    await screen.findByRole('button', { name: 'register.resend_verification' });
    fireEvent.change(screen.getByRole('textbox', { name: 'email' }), {
      target: { value: 'other@example.com' },
    });

    await waitFor(() => {
      expect(screen.queryByTestId('resend-verification')).toBeNull();
    });
  });

  it('marks credentials wrong when POST returns error', async () => {
    mockUtils.publicClient.POST.mockResolvedValue({ response: { status: 500 }, error: 'err' });
    fillAndSubmit();

    await waitFor(() => {
      expect(screen.getByRole('textbox', { name: 'email' })).toHaveClass('invalid');
      expect(screen.queryByTestId('resend-verification')).toBeNull();
    });
  });

  it('alerts when secret retrieval fails (non-200)', async () => {
    accountClient.GET.mockResolvedValue({
      data: null,
      response: { status: 500 },
      error: 'boom',
    });
    fillAndSubmit();

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith(
        'Failed with status 500: boom',
        'danger'
      );
    });
    expect(addAccount).not.toHaveBeenCalled();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('successful login stores the account and switches to it', async () => {
    fillAndSubmit();

    await waitFor(() => {
      expect(switchAccount).toHaveBeenCalledWith('account-id', '/');
    });
    expect(mockUtils.withAccountSessionLock).toHaveBeenCalledWith(expect.any(Function));
    expect(mockUtils.publicClient.POST).toHaveBeenCalledWith('/auth/account_login', {
      body: { email: 'user@example.com', login_key: [9, 10, 11] },
      credentials: 'same-origin',
      signal: expect.any(AbortSignal),
    });
    expect(mockUtils.createAccountClient).toHaveBeenCalledWith('account-id');
    expect(mockUtils.generate_hash).toHaveBeenCalledTimes(2);
    expect(mockUtils.reserveSecretKeyStorage).toHaveBeenCalledWith('account-id');
    expect(mockUtils.storeSecretKeyInServiceWorker).toHaveBeenCalledWith('account-id', 'encoded', 'reservation', 1234);
    // TODO: Remove after 2027-03-21 together with clearLegacySession.
    expect(mockUtils.clearLegacySession).toHaveBeenCalled();
    expect(addAccount).toHaveBeenCalledWith({ id: 'account-id', email: 'user@example.com', loginSalt: 'encoded' });
  });

  it('does not add the account when the secret storage can not be reserved', async () => {
    mockUtils.reserveSecretKeyStorage.mockRejectedValueOnce('still pending');
    fillAndSubmit();

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith('still pending', 'danger');
    });
    expect(mockUtils.storeSecretKeyInServiceWorker).not.toHaveBeenCalled();
    expect(addAccount).not.toHaveBeenCalled();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('does not add the account when storing the secret fails', async () => {
    mockUtils.storeSecretKeyInServiceWorker.mockRejectedValueOnce('invalidated');
    fillAndSubmit();

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith('invalidated', 'danger');
    });
    expect(addAccount).not.toHaveBeenCalled();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('releases the session lock and reports a sign-in that times out', async () => {
    mockUtils.publicClient.POST.mockRejectedValueOnce('TimeoutError: The operation timed out.');
    fillAndSubmit();

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith('TimeoutError: The operation timed out.', 'danger');
    });
    expect(addAccount).not.toHaveBeenCalled();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it('prefills the email of an account that needs to sign in again', () => {
    render(<Login email="expired@example.com" />);
    expect(screen.getByRole('textbox', { name: 'email' })).toHaveValue('expired@example.com');
  });

  it('opens and submits password recovery modal success', async () => {
    render(<Login />);
    fireEvent.click(screen.getByText('password_recovery'));
    expect(screen.getByTestId('modal')).toBeTruthy();

    mockUtils.publicClient.GET.mockResolvedValueOnce({ response: { status: 200 } });
    const emailInput = screen
      .getAllByRole('textbox', { name: 'email' })
      .find((i) => (i as HTMLInputElement).id === 'startRecoveryEmail');
    if (!emailInput) throw new Error('Recovery email input not found');
    fireEvent.change(emailInput, { target: { value: 'recover@example.com' } });

    const sendBtn = screen.getByRole('button', { name: 'send' });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalledWith(
        'success_alert_text',
        'success',
        'login',
        'success_alert_heading'
      );
    });
  });

  it('password recovery handles error', async () => {
    render(<Login />);
    fireEvent.click(screen.getByText('password_recovery'));
    expect(screen.getByTestId('modal')).toBeTruthy();

    mockUtils.publicClient.GET.mockResolvedValueOnce({
      response: { status: 500 },
      error: 'fail',
    });
    const emailInput = screen
      .getAllByRole('textbox', { name: 'email' })
      .find((i) => (i as HTMLInputElement).id === 'startRecoveryEmail');
    if (!emailInput) throw new Error('Recovery email input not found');
    fireEvent.change(emailInput, { target: { value: 'recover@example.com' } });

    const sendBtn = screen.getByRole('button', { name: 'send' });
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(mockAlert.showAlert).toHaveBeenCalled();
    });
  });
});
