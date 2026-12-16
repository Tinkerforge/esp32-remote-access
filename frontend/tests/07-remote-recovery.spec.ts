import { test, expect } from '@playwright/test';
import { login, skipWithoutWallbox, testPassword1, testUser1Email } from './common';

test('recovery page working', async ({page}) => {
  skipWithoutWallbox();

  await login(page, testUser1Email, testPassword1);
  await page.getByRole('button', { name: 'Connect' }).click();
  const url = page.url();
  await page.goto(url + "/recovery");
  await expect(page.locator('#interface').contentFrame().getByRole('heading', { name: 'Firmware update' })).toBeVisible({timeout: 15_000});
  await expect(page.locator('#interface').contentFrame().getByRole('link', { name: 'logo' })).not.toBeVisible();
});
