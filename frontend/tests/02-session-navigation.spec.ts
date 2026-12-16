import { test, expect } from '@playwright/test';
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
