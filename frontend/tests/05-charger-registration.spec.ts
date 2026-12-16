import { test, expect } from '@playwright/test';
import {
  configureChargerRelay, expectChargerOnline, expectNoDevices, login, openAndCloseRemoteInterface,
  openChargerAddAccountDialog, openChargerRemoteAccessSettings, registerChargerWithToken, removeChargerAccount,
  skipWithoutWallbox, testDomain, testPassword1, testUser1Email, waitForPasswordChargerRegistration,
} from './common';
import { openTokenPage } from './token_helpers';

test.beforeEach(() => {
  test.slow();
  skipWithoutWallbox();
});

test('charger lifecycle', async ({ page }) => {
  await configureChargerRelay(page);
  await openChargerAddAccountDialog(page);
  await page.getByRole('textbox', { name: 'Email address' }).click();
  await page.getByRole('textbox', { name: 'Email address' }).fill(testUser1Email);
  const registrationPassword = page.getByRole('dialog').getByLabel('Password', { exact: true });
  await registrationPassword.fill(testPassword1);
  await registrationPassword.press('Enter');
  await waitForPasswordChargerRegistration(page);

  await login(page, testUser1Email, testPassword1);
  await expectChargerOnline(page);
  await openAndCloseRemoteInterface(page);

  await openChargerRemoteAccessSettings(page);
  await removeChargerAccount(page, page.getByRole('row', { name: testUser1Email }));
  await page.goto(testDomain);
  await expectNoDevices(page);
});

test('add charger with auth token', async ({page}) => {
  await login(page, testUser1Email, testPassword1);

  await openTokenPage(page);
  await page.getByRole('textbox', { name: 'Name' }).fill('Test');
  await page.getByRole('button', { name: 'Create token' }).click();
  const token = await page.getByRole('textbox').nth(1).inputValue();

  await registerChargerWithToken(page, token);

  await page.goto(testDomain);
  await expectChargerOnline(page);
  await openAndCloseRemoteInterface(page);
});
