import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

vi.mock('argon2-browser', () => ({
  hash: vi.fn(async () => ({ hash: new Uint8Array([1, 2, 3]) })),
  ArgonType: { Argon2id: 2 },
}));

import { Tokens } from '../Tokens';
import { Base64 } from 'js-base64';
import sodium from 'libsodium-wrappers';
import { fetchClient } from '../../utils';
import { showAlert } from '../../components/Alert';

const api = fetchClient as unknown as Record<'GET' | 'POST' | 'DELETE', Mock>;
const sealOpen = vi.mocked(sodium.crypto_box_seal_open as unknown as (ciphertext: Uint8Array) => Uint8Array);
const seal = vi.mocked(sodium.crypto_box_seal as unknown as (message: Uint8Array) => Uint8Array);

const mockUserData = {
  id: 'user-123',
  name: 'John Doe',
  email: 'john@example.com',
  has_old_charger: false,
};

const sortableTokens = [
  { token: 'token-alpha', use_once: false, id: '1', name: 'Alpha', created_at: 1_000, last_used_at: null },
  { token: 'token-bravo', use_once: false, id: '2', name: 'Bravo', created_at: 2_000, last_used_at: 1_900 },
  { token: 'token-charlie', use_once: false, id: '3', name: 'Charlie', created_at: 1_500, last_used_at: 1_950 },
];

const success = (data: unknown) => Promise.resolve({ data, error: null, response: { status: 200 } });
const failure = () => Promise.resolve({ data: null, error: 'Error', response: { status: 400 } });
const tokenList = (tokens: unknown[]) => () => success({ tokens });

interface TokensApi {
  user?: () => Promise<unknown>;
  tokens?: () => Promise<unknown>;
}

function mockTokensApi({ user = () => success(mockUserData), tokens = tokenList([]) }: TokensApi = {}) {
  api.GET.mockImplementation((path: string) => {
    if (path === '/user/me') return user();
    if (path === '/user/get_authorization_tokens') return tokens();
    return Promise.resolve({ data: null, error: 'Not found', response: { status: 404 } });
  });
}

function mockPlainTextCrypto() {
  vi.mocked(Base64.toUint8Array).mockImplementation((value: string) => new TextEncoder().encode(value));
  sealOpen.mockImplementation((binary) => binary);
}

function createdTokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    data: { token: 'new-encoded-token', use_once: true, id: 'token-2', name: '', created_at: 2_000, last_used_at: null, ...overrides },
    error: null,
    response: { status: 201 },
  };
}

async function renderTokens(readyText = 'tokens.create_token') {
  render(<Tokens />);
  await waitFor(() => expect(screen.getByText(readyText)).toBeTruthy());
}

function renderedTokenNames() {
  return screen
    .queryAllByRole('heading', { level: 6 })
    .map((heading) => heading.textContent?.trim())
    .filter(Boolean);
}

function changeInput(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function submitCreateForm() {
  const form = screen.getByPlaceholderText('tokens.name_placeholder').closest('form');
  expect(form).not.toBeNull();
  await act(async () => {
    fireEvent.submit(form as HTMLElement);
  });
}

async function clickButton(text: string) {
  const button = screen.getByText(text).closest('button') as HTMLButtonElement;
  await act(async () => {
    fireEvent.click(button);
  });
}

function expectCreateRequest(useOnce: boolean) {
  expect(api.POST).toHaveBeenCalledWith(
    '/user/create_authorization_token',
    expect.objectContaining({ body: expect.objectContaining({ use_once: useOnce }) }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();

  // jsdom does not provide a clipboard API by default.
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });

  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => ({ __fake: 'interval' }) as unknown as ReturnType<typeof setInterval>);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);

  api.POST.mockReset();
  api.DELETE.mockReset();
});

afterEach(() => {
  cleanup();
  vi.mocked(globalThis.setInterval).mockRestore();
  vi.mocked(globalThis.clearInterval).mockRestore();
  vi.mocked(navigator.clipboard.writeText).mockReset();
});

describe('Tokens Component', () => {
  beforeEach(() => {
    mockTokensApi();
  });

  it('renders loading spinner initially', () => {
    render(<Tokens />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  it('renders component after successful data fetch', async () => {
    render(<Tokens />);

    await waitFor(() => {
      expect(screen.queryByText('Loading...')).toBeNull();
    }, { timeout: 2000 });

    expect(screen.getByText('tokens.create_token')).toBeTruthy();
  });

  it('shows error when user fetch fails', async () => {
    mockTokensApi({ user: failure });

    render(<Tokens />);

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.fetch_user_failed', 'danger');
    }, { timeout: 2000 });
  });

  it('shows error when tokens fetch fails', async () => {
    mockTokensApi({ tokens: failure });

    render(<Tokens />);

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.fetch_tokens_failed', 'danger');
    }, { timeout: 2000 });
  });

  it('shows an unexpected_error alert when the network call throws', async () => {
    mockTokensApi({ user: () => Promise.reject(new Error('boom')) });

    render(<Tokens />);

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.unexpected_error', 'danger');
    }, { timeout: 2000 });
  });

  it('decrypts each token name and surfaces a warning when decryption fails', async () => {
    vi.mocked(Base64.toUint8Array).mockImplementation((value: string) => new TextEncoder().encode(value));
    sealOpen.mockImplementation(() => {
      throw new Error('decrypt failed');
    });
    mockTokensApi({ tokens: tokenList([{ ...sortableTokens[0], name: 'encrypted-name' }]) });

    render(<Tokens />);

    await waitFor(() => {
      expect(screen.getByText('tokens.unknown_name')).toBeInTheDocument();
      expect(screen.getByText('tokens.decrypt_name_failed')).toBeInTheDocument();
    });
  });

  it('sorts tokens using the selected option', async () => {
    mockPlainTextCrypto();
    mockTokensApi({ tokens: tokenList(sortableTokens) });

    render(<Tokens />);

    await waitFor(() => {
      expect(screen.getByLabelText('tokens.sort_label')).toBeTruthy();
    });

    expect(renderedTokenNames()).toEqual(['Bravo', 'Charlie', 'Alpha']);

    changeInput('tokens.sort_label', 'name-asc');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Alpha', 'Bravo', 'Charlie']));

    changeInput('tokens.sort_label', 'last-used-desc');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Charlie', 'Bravo', 'Alpha']));

    changeInput('tokens.sort_label', 'created-asc');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Alpha', 'Charlie', 'Bravo']));

    changeInput('tokens.sort_label', 'name-desc');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Charlie', 'Bravo', 'Alpha']));
  });

  it('filters tokens using the search field', async () => {
    mockPlainTextCrypto();
    mockTokensApi({ tokens: tokenList(sortableTokens) });

    render(<Tokens />);

    await waitFor(() => {
      expect(screen.getByLabelText('tokens.search_label')).toBeTruthy();
    });
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Bravo', 'Charlie', 'Alpha']));

    changeInput('tokens.search_label', 'char');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Charlie']));

    changeInput('tokens.search_label', 'brav');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Bravo']));

    changeInput('tokens.search_label', 'zzz');
    await waitFor(() => expect(screen.getByText('tokens.no_tokens_search')).toBeTruthy());

    changeInput('tokens.search_label', '');
    await waitFor(() => expect(renderedTokenNames()).toEqual(['Bravo', 'Charlie', 'Alpha']));
  });
});

describe('Tokens Component - interactions', () => {
  beforeEach(() => {
    mockTokensApi({ tokens: tokenList([sortableTokens[0]]) });
    mockPlainTextCrypto();
    // The created token name is encrypted, but the result is never inspected.
    seal.mockImplementation(() => new Uint8Array([1, 2, 3, 4]));
    vi.mocked(Base64.fromUint8Array).mockImplementation(() => 'base64-encoded-name');
  });

  it('sends a POST /user/create_authorization_token when the create form is submitted', async () => {
    api.POST.mockResolvedValueOnce(createdTokenResponse({ name: 'MyToken' }));

    await renderTokens();
    fireEvent.change(screen.getByPlaceholderText('tokens.name_placeholder'), { target: { value: 'MyToken' } });
    await submitCreateForm();

    await waitFor(() => {
      expect(api.POST).toHaveBeenCalledWith('/user/create_authorization_token', expect.objectContaining({
        body: expect.objectContaining({ use_once: true }),
        credentials: 'same-origin',
      }));
    });
  });

  it('autogenerates a "Token-N" name when the name field is empty and there are no Token-N tokens yet', async () => {
    api.POST.mockResolvedValueOnce(createdTokenResponse());

    await renderTokens();
    await submitCreateForm();

    // "Alpha" does not match the Token-N pattern, so the first generated name is "Token-1".
    await waitFor(() => expect(renderedTokenNames()).toEqual(expect.arrayContaining(['Token-1', 'Alpha'])));
    expectCreateRequest(true);
  });

  it('autogenerates "Token-(N+1)" based on the highest existing Token-N', async () => {
    api.POST.mockResolvedValueOnce(createdTokenResponse({ id: 'token-new' }));
    mockTokensApi({
      tokens: tokenList([
        { token: 'a', use_once: false, id: '1', name: 'Token-3', created_at: 1_000, last_used_at: null },
        { token: 'b', use_once: false, id: '2', name: 'Token-7', created_at: 1_500, last_used_at: null },
        { token: 'c', use_once: false, id: '3', name: 'Token-5', created_at: 1_700, last_used_at: null },
      ]),
    });

    await renderTokens('Token-7');
    await submitCreateForm();

    await waitFor(() => {
      expect(renderedTokenNames()).toEqual(expect.arrayContaining(['Token-8', 'Token-3', 'Token-7', 'Token-5']));
    });
    expectCreateRequest(true);
  });

  it('shows create_token_failed when the server returns an error', async () => {
    api.POST.mockResolvedValueOnce({
      data: null,
      error: 'Something went wrong',
      response: { status: 500 },
    });

    await renderTokens();
    await submitCreateForm();

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.create_token_failed', 'danger');
    });
  });

  it('writes to the clipboard and shows a copy success alert when the copy button is clicked', async () => {
    vi.mocked(navigator.clipboard.writeText).mockResolvedValueOnce(undefined);

    await renderTokens('tokens.copy');
    await clickButton('tokens.copy');

    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalled();
      expect(showAlert).toHaveBeenCalledWith(
        'tokens.copy_success_text',
        'success',
        'token_copy',
        'tokens.copy_success',
        2000,
      );
    });
  });

  it('surfaces a copy failure alert when the clipboard write rejects', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('no clipboard'));

    await renderTokens('tokens.copy');
    await clickButton('tokens.copy');

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.copy_failed', 'danger');
    });
  });

  it('sends DELETE /user/delete_authorization_token when the delete button is clicked', async () => {
    api.DELETE.mockResolvedValueOnce({ response: { status: 200 }, error: null });

    await renderTokens('tokens.delete');
    await clickButton('tokens.delete');

    await waitFor(() => {
      expect(api.DELETE).toHaveBeenCalledWith('/user/delete_authorization_token', expect.objectContaining({
        body: { id: '1' },
        credentials: 'same-origin',
      }));
    });
  });

  it('surfaces delete_token_failed when DELETE returns a non-200', async () => {
    api.DELETE.mockResolvedValueOnce({ response: { status: 500 }, error: 'oops' });

    await renderTokens('tokens.delete');
    await clickButton('tokens.delete');

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.delete_token_failed', 'danger');
    });
  });

  it('surfaces the unexpected_error alert when DELETE rejects', async () => {
    api.DELETE.mockRejectedValueOnce(new Error('network'));

    await renderTokens('tokens.delete');
    await clickButton('tokens.delete');

    await waitFor(() => {
      expect(showAlert).toHaveBeenCalledWith('tokens.unexpected_error', 'danger');
    });
  });

  it('toggles the single-use switch', async () => {
    api.POST.mockResolvedValueOnce(createdTokenResponse({ use_once: false, name: 'MyToken' }));

    await renderTokens();

    const checkbox = screen.getByTestId('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.change(checkbox, { target: { checked: false } });
    expect(checkbox.checked).toBe(false);

    await submitCreateForm();

    await waitFor(() => expectCreateRequest(false));
    expect(api.POST).toHaveBeenCalledTimes(1);
  });
});
