import { render, screen, fireEvent } from '@testing-library/preact';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { AddAccountModal, addAccountEmail } from '../AccountSwitcher';

vi.unmock('@preact/signals');

describe('AddAccountModal', () => {
  beforeEach(() => {
    addAccountEmail.value = null;
    window.history.replaceState(null, '', '/devices');
  });

  it('is hidden by default', () => {
    render(<AddAccountModal />);
    expect(screen.queryByTestId('modal')).toBeNull();
  });

  it('opens from the native app menu link and removes the parameter', () => {
    window.history.replaceState(null, '', '/devices?add_account=true');
    render(<AddAccountModal />);

    expect(screen.getByTestId('modal')).toBeInTheDocument();
    expect(window.location.search).toBe('');
  });

  it('prefills the email of an account that has to sign in again', () => {
    addAccountEmail.value = 'expired@example.com';
    render(<AddAccountModal />);

    expect(screen.getByRole('textbox', { name: 'email' })).toHaveValue('expired@example.com');
  });

  it('closes the dialog', () => {
    addAccountEmail.value = '';
    render(<AddAccountModal />);

    fireEvent.click(screen.getAllByTestId('modal-close').slice(-1)[0]);
    expect(addAccountEmail.value).toBeNull();
  });
});
