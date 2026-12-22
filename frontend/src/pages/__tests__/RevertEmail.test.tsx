import { render, screen, fireEvent, waitFor } from '@testing-library/preact';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { RevertEmail } from '../RevertEmail';
import { showAlert } from '../../components/Alert';
import { replacePage } from '../../navigation';
import { publicClient } from '../../utils';

const post = publicClient.POST as unknown as Mock;

describe('RevertEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', '/revert_email#token=tok');
  });

  it('removes the token from the address bar', async () => {
    render(<RevertEmail />);
    await waitFor(() => expect(window.location.hash).toBe(''));
    expect(window.location.pathname).toBe('/revert_email');
  });

  it('reverts only after a click and leads to the login', async () => {
    post.mockResolvedValue({ response: { status: 200 } });
    render(<RevertEmail />);
    expect(post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('submit'));
    fireEvent.click(await screen.findByText('to_login'));

    expect(post).toHaveBeenCalledExactlyOnceWith('/auth/revert_email', { body: { token: 'tok' } });
    expect(replacePage).toHaveBeenCalledWith('/');
  });

  it('shows an error for a rejected link', async () => {
    post.mockResolvedValue({ response: { status: 400 }, error: 'Link is invalid' });
    render(<RevertEmail />);

    fireEvent.click(screen.getByText('submit'));

    await waitFor(() => expect(showAlert).toHaveBeenCalledWith('failed', 'danger'));
    expect(screen.queryByText('success')).toBeNull();
  });

  it('can be tried again after a network error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    post.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    post.mockResolvedValueOnce({ response: { status: 200 } });
    render(<RevertEmail />);

    const submit = screen.getByText('submit') as HTMLButtonElement;
    fireEvent.click(submit);
    await waitFor(() => expect(showAlert).toHaveBeenCalledWith('unreachable', 'danger'));
    await waitFor(() => expect(submit.disabled).toBe(false));

    fireEvent.click(submit);
    expect(await screen.findByText('success')).toBeTruthy();
  });
});
