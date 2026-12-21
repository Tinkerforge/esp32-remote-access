import { test, expect, type WebSocket } from '@playwright/test';
import { accountMenu, login, logoutFromMenu, openAccountSettings, testPassword1, testUser1Email, testUserName1 } from './common';
import { openTokenPage } from './token_helpers';

test('login', async ({ page }) => {
  await login(page, testUser1Email, testPassword1);
  await expect(accountMenu(page)).toHaveText(testUser1Email);
});

test('show account page', async ({ page }) => {
  await login(page, testUser1Email, testPassword1);
  await openAccountSettings(page);
  await expect(page.getByLabel('Name')).toHaveValue(testUserName1);
});

test('navigation and logout', async ({ page }) => {
  await login(page, testUser1Email, testPassword1);

  await openTokenPage(page);
  await expect(page.getByRole('heading', { name: 'Create authorization token' })).toBeVisible();

  await openAccountSettings(page);
  await expect(page.getByRole('heading', { name: 'Account information' })).toBeVisible();

  await logoutFromMenu(page);
  await expect(page.getByRole('button', { name: 'Login' })).toBeVisible();
});

test('logging out closes every tab of the account', async ({ page, context }) => {
  await login(page, testUser1Email, testPassword1);

  const otherTab = await context.newPage();
  const deviceUpdates = new Promise<WebSocket>((resolve) => {
    otherTab.on('websocket', (socket) => {
      if (new URL(socket.url()).pathname.endsWith('/charger/get_devices')) {
        socket.once('framereceived', () => resolve(socket));
      }
    });
  });
  await otherTab.goto(page.url());
  const socket = await deviceUpdates;
  expect(socket.isClosed()).toBe(false);
  const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

  await logoutFromMenu(page);
  await expect(page.getByRole('button', { name: 'Login', exact: true })).toBeVisible();
  await expect(otherTab.getByRole('button', { name: 'Login', exact: true })).toBeVisible();
  await socketClosed;
});
