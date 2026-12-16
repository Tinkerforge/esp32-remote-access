import { test, expect } from '@playwright/test';
import {
  accountMenu, connectToChargerRemotely, expectChargerOnline, expectNoDevices, login, logoutFromMenu,
  openAccountSettings, openAndCloseRemoteInterface, openChargerRemoteAccessSettings, readBootIdThroughTunnel,
  removeChargerAccount, skipWithoutWallbox, testPassword1, testPassword2, testUser1Email, testUser2Email,
  testUserName2, testWallboxDomain, testWallboxUID, verifyEmail,
} from './common';

test.describe.configure({ mode: 'serial' });
skipWithoutWallbox();

test('change accountname', async ({page}) => {
  test.slow();

  await login(page, testUser1Email, testPassword1);

  await openAccountSettings(page);
  await expect(page.getByLabel('Email-address')).toHaveValue(testUser1Email);
  await page.getByLabel('Email-address').fill(testUser2Email);
  await page.getByLabel('Name').fill(testUserName2);
  const sentAfter = Math.floor(Date.now() / 1000);
  const updateResponse = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith('/user/update_user') && response.request().method() === 'PUT'
  );
  await page.getByRole('button', { name: 'Save changes' }).click();
  expect((await updateResponse).status(), 'The destination test email must not already belong to another account').toBe(200);
  await expect(page.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await expect(page.getByLabel('Email-address')).toHaveValue(testUser2Email);
  await expect(accountMenu(page)).toHaveText(testUser2Email);
  await logoutFromMenu(page);

  await verifyEmail(page, testUser2Email, sentAfter);

  await login(page, testUser2Email, testPassword1);

  await openAccountSettings(page);
  await expect(page.getByRole('heading', { name: 'Account information' })).toBeVisible();
});

test('change password', async ({page}) => {
  await login(page, testUser2Email, testPassword1);

  await openAccountSettings(page);
  await page.getByRole('button', { name: 'Change password' }).click();
  await page.getByLabel('Current password').click();
  await page.getByLabel('Current password').fill(testPassword1);
  await page.getByRole('textbox', { name: 'New password', exact: true }).fill(testPassword2);
  await page.getByRole('textbox', { name: 'Confirm new password' }).fill(testPassword2);
  await page.getByRole('dialog').getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByRole('button', { name: 'Login', exact: true })).toBeVisible();

  await login(page, testUser2Email, testPassword2);
});

test('connect to charger with new password', async ({page}) => {
  await login(page, testUser2Email, testPassword2);

  await expectChargerOnline(page);
  await openAndCloseRemoteInterface(page);
});

test('an open remote access session reconnects after the charger reboots', async ({ page }) => {
  test.setTimeout(240_000);

  const device = new URL(testWallboxDomain);
  const info = await page.request.get(new URL('/info/name', device).href, { timeout: 5000 });
  expect(info.ok(), 'Reading the configured charger identity').toBe(true);
  expect((await info.json()).uid).toBe(testWallboxUID);

  await login(page, testUser2Email, testPassword2);
  await connectToChargerRemotely(page, 30_000);

  const iframe = page.locator('#interface');
  const status = iframe.contentFrame().getByRole('heading', { name: 'Status', exact: true });
  await expect(status).toBeVisible({ timeout: 45_000 });

  const src = (await iframe.getAttribute('src')) ?? '';
  const tunnel = new URL(src, page.url()).pathname.split('/').slice(0, 2).join('/');
  expect(tunnel).toMatch(/^\/wg-[^/]+$/);
  const pageUrl = page.url();
  const documentStart = await page.evaluate(() => performance.timeOrigin);

  let bootIdBefore: number | null = null;
  await expect.poll(async () => {
    bootIdBefore = await readBootIdThroughTunnel(page, tunnel);
    return bootIdBefore;
  }, { message: 'Read the boot ID over the open tunnel', timeout: 15_000 }).not.toBeNull();

  // Reboot over the LAN so the remote tab receives no navigation or UI input.
  const reboot = await page.request.put(new URL('/reboot', device).href, {
    data: 'null',
    headers: { 'Content-Type': 'application/json' },
    timeout: 5000,
  });
  expect(reboot.ok(), 'The charger accepted the reboot command').toBe(true);

  await expect.poll(async () => {
    const bootId = await readBootIdThroughTunnel(page, tunnel);
    return bootId !== null && bootId !== bootIdBefore;
  }, {
    message: 'The original browser tunnel responds with a new boot ID',
    timeout: 120_000,
    intervals: [1000, 2000, 5000],
  }).toBe(true);

  await expect(status).toBeVisible({ timeout: 15_000 });
  await expect(iframe).toHaveAttribute('src', src);
  await expect(page).toHaveURL(pageUrl);
  expect(await page.evaluate(() => performance.timeOrigin), 'The remote tab stayed open').toBe(documentStart);
});

test('remove charger', async ({page}) => {
  await openChargerRemoteAccessSettings(page);
  // The charger can refresh the displayed email when it reconnects to the relay.
  const accountRow = page.getByRole('row', { name: testUser1Email })
    .or(page.getByRole('row', { name: testUser2Email }));
  await removeChargerAccount(page, accountRow);
  await login(page, testUser2Email, testPassword2);
  await expectNoDevices(page);
});
