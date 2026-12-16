import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/preact';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

import { Recovery } from '../Recovery';

// vi.mock is hoisted at the top of the file so these declarations need
// to remain at the same level; vitest will move them automatically.
vi.mock('../../components/Alert', () => ({
    showAlert: vi.fn(),
}));

vi.mock('../../components/RecoveryDataComponent', () => ({
    RecoveryDataComponent: () => null,
}));

vi.mock('preact-iso', () => ({
    useLocation: () => ({
        route: vi.fn(),
        query: { token: 'tok', email: 'e@example.com' },
    }),
}));

vi.mock('../../utils', () => ({
    AppState: { LoggedOut: 2 },
    PASSWORD_PATTERN: /.+/,
    concat_salts: vi.fn((a: Uint8Array) => a),
    publicClient: {
        POST: vi.fn(),
        GET: vi.fn(),
        PUT: vi.fn(),
        DELETE: vi.fn(),
    },
    generate_hash: vi.fn(async () => new Uint8Array([1, 2, 3])),
    generate_random_bytes: vi.fn(() => new Uint8Array([4, 5, 6])),
    get_salt: vi.fn(async () => new Uint8Array([7, 8, 9])),
    loggedIn: { value: 0 },
}));

vi.mock('libsodium-wrappers', () => ({
    default: {
        ready: Promise.resolve(),
        crypto_box_keypair: () => ({ publicKey: new Uint8Array([1]), privateKey: new Uint8Array([2, 3, 4]) }),
        crypto_secretbox_KEYBYTES: 32,
        crypto_secretbox_NONCEBYTES: 24,
        crypto_secretbox_easy: vi.fn(() => new Uint8Array([9, 9, 9])),
    },
    crypto_box_keypair: () => ({ publicKey: new Uint8Array([1]), privateKey: new Uint8Array([2, 3, 4]) }),
    crypto_secretbox_KEYBYTES: 32,
    crypto_secretbox_NONCEBYTES: 24,
    crypto_secretbox_easy: vi.fn(() => new Uint8Array([9, 9, 9])),
}));

const alertMock = await import('../../components/Alert');
const utilsMock = await import('../../utils');
const showAlert = alertMock.showAlert as unknown as Mock;
const publicClientPOST = utilsMock.publicClient.POST as unknown as Mock;
const publicClientGET = utilsMock.publicClient.GET as unknown as Mock;

beforeEach(() => {
    vi.clearAllMocks();
    publicClientGET.mockResolvedValue({ data: { valid: true } });
    publicClientPOST.mockResolvedValue({ response: { status: 200 } });
});

// The Recovery page issues `/check_expiration` via `publicClient.POST`
// rather than `GET`, so we route that one-off call through the POST mock
// and dispatch by path.
const mockExpiration = (data: unknown) => {
    publicClientPOST.mockImplementationOnce((path: string) => {
        if (path === '/check_expiration') return Promise.resolve({ data });
        return Promise.resolve({ response: { status: 200 } });
    });
};

afterEach(() => {
    cleanup();
});

const fillPasswords = (first: string, second: string = first) => {
    const [newPassword, confirmPassword] = screen.getAllByTestId('password-input') as HTMLInputElement[];
    fireEvent.change(newPassword, { target: { value: first } });
    fireEvent.change(confirmPassword, { target: { value: second } });
};

// jsdom's FileList is not constructible, so this stub provides the members the component uses.
const fileList = (...files: File[]) => ({
    ...files,
    length: files.length,
    item: (index: number) => files[index] ?? null,
    [Symbol.iterator]: () => files[Symbol.iterator](),
}) as unknown as FileList;

const jsonFile = (content: unknown) =>
    new File([JSON.stringify(content)], 'recovery.json', { type: 'application/json' });

const fileInputWith = (files: FileList | null) => {
    const fileInput = screen.getByTestId('file-input') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { configurable: true, value: files });
    return fileInput;
};

const openNoFileWarning = async () => {
    fireEvent.submit(screen.getByTestId('form'));
    return await waitFor(() => screen.getByText('recovery.no_file_warning_proceed') as HTMLButtonElement);
};

describe('Recovery page - expiration check', () => {
    it('shows an alert and routes home when the token check returns no data', async () => {
        mockExpiration(null);
        render(<Recovery />);

        await waitFor(() => {
            expect(showAlert).toHaveBeenCalledWith('recovery.token_expired', 'danger');
        });
    });

    it('does not show the token_expired alert when the check returns data', async () => {
        mockExpiration({ valid: true });
        render(<Recovery />);

        // Let the effect's promise resolve before asserting.
        await new Promise((r) => setTimeout(r, 0));
        expect(showAlert).not.toHaveBeenCalledWith('recovery.token_expired', 'danger');
    });
});

describe('Recovery page - form validation', () => {
    it('blocks submission when the new and confirm passwords do not match', async () => {
        render(<Recovery />);

        fillPasswords('FirstPassword1!', 'DifferentPassword2!');
        fireEvent.submit(screen.getByTestId('form'));

        await waitFor(() => {
            expect(screen.queryByText('recovery.no_file_warning_heading')).toBeNull();
        });
        // The expiration call is allowed to complete; the recovery POST must not.
        expect(publicClientPOST).toHaveBeenCalledTimes(1);
        expect(publicClientPOST).toHaveBeenCalledWith('/check_expiration', expect.any(Object));
    });

    it('marks the file input as invalid when a non-JSON file is uploaded', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        const file = new File(['not json'], 'recovery.txt', { type: 'text/plain' });
        fireEvent.change(fileInputWith(fileList(file)));

        await waitFor(() => {
            expect(screen.getByText('recovery.invalid_file')).toBeInTheDocument();
        });
    });
});

describe('Recovery page - file upload', () => {
    it('marks the file as invalid when the SHA-256 hash does not match', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        const file = jsonFile({ email: 'e@example.com', secret: 'ignored', hash: 'wrong' });
        fireEvent.change(fileInputWith(fileList(file)));

        await waitFor(() => {
            expect(screen.getByText('recovery.invalid_file')).toBeInTheDocument();
        });
    });

    it('marks the file as invalid when it is missing email/secret/hash fields', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        const fileInput = fileInputWith(fileList(jsonFile({ foo: 'bar' })));
        await act(async () => {
            fireEvent.change(fileInput);
        });

        await waitFor(() => {
            expect(screen.getByText('recovery.invalid_file')).toBeInTheDocument();
        });
    });

    it('returns early when the file input has no files prop', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        // Without files the handler returns before writing any state, so the input stays valid.
        const fileInput = fileInputWith(null);
        await act(async () => {
            fireEvent.change(fileInput);
        });

        expect(fileInput.className).not.toContain('invalid');
    });

    it('sets state.fileValid=false when files.item(0) returns null', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        // An empty file list makes item(0) return null.
        const fileInput = fileInputWith(fileList());
        await act(async () => {
            fireEvent.change(fileInput);
        });

        await waitFor(() => {
            expect(screen.getByText('recovery.invalid_file')).toBeInTheDocument();
        });
    });
});

describe('Recovery page - successful recovery submission', () => {
    it('submits the recovery request after the user confirms in the no-file modal', async () => {
        render(<Recovery />);
        fillPasswords('ValidPass123!');

        const proceed = await openNoFileWarning();
        expect(proceed.disabled).toBe(true);

        fireEvent.click(screen.getByLabelText('recovery.no_file_warning_ack'));
        expect(proceed.disabled).toBe(false);

        await act(async () => {
            fireEvent.click(proceed);
        });

        await waitFor(() => {
            expect(publicClientPOST).toHaveBeenCalledWith('/auth/recovery', expect.any(Object));
        });
        expect(showAlert).toHaveBeenCalledWith(
            'Your new password is set!',
            'success',
            'recovery',
            'Success',
        );
    });

    it('surfaces the backend error when the recovery request fails', async () => {
        publicClientPOST.mockImplementation((path: string) => {
            if (path === '/check_expiration') return Promise.resolve({ data: { valid: true } });
            if (path === '/auth/recovery') return Promise.resolve({ response: { status: 400 }, error: 'invalid token' });
            return Promise.resolve({ response: { status: 200 } });
        });

        render(<Recovery />);
        fillPasswords('ValidPass123!');

        const proceed = await openNoFileWarning();
        fireEvent.click(screen.getByLabelText('recovery.no_file_warning_ack'));

        await act(async () => {
            fireEvent.click(proceed);
        });

        await waitFor(() => {
            expect(showAlert).toHaveBeenCalledWith(
                expect.stringContaining('Failed to recover account with code 400'),
                'danger',
            );
        });
    });
});
