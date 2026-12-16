import { test, expect, type Page } from '@playwright/test';
import { login, testOrigin, testPassword1, testUser1Email } from './common';
import {
  createToken, deleteToken, expectVisibleTokenOrder, openTokenPage, submitTokenCreation, tokenItem, tokenNames,
} from './token_helpers';

async function findNewAutoNamedToken(page: Page, existingNames: string[]) {
  const names = await tokenNames(page);
  return names.find((name) => /^Token-\d+$/.test(name) && !existingNames.includes(name)) ?? '';
}

test.beforeEach(async ({ page }) => {
  await login(page, testUser1Email, testPassword1);
  await openTokenPage(page);
});

test('token management', async ({ page }) => {
  const suffix = Date.now();
  const firstName = `Test Token 1 ${suffix}`;
  const secondName = `Test Token 2 ${suffix}`;

  await createToken(page, firstName);
  await createToken(page, secondName);

  try {
    await expect(page.getByText(firstName)).toBeVisible();
    await expect(page.getByText(secondName)).toBeVisible();

    await deleteToken(page, firstName);
    await expect(page.getByText(firstName)).not.toBeVisible();
    await expect(page.getByText(secondName)).toBeVisible();
  } finally {
    await deleteToken(page, secondName);
  }
});

test('token search filters existing tokens and shows empty search state', async ({ page }) => {
  const suffix = Date.now();
  const matchingName = `Search Alpha ${suffix}`;
  const otherName = `Search Beta ${suffix}`;

  await createToken(page, matchingName);
  await createToken(page, otherName);

  try {
    const searchInput = page.getByRole('searchbox', { name: 'Search tokens' });

    await searchInput.fill(matchingName);
    await expect(tokenItem(page, matchingName)).toBeVisible();
    await expect(tokenItem(page, otherName)).not.toBeVisible();

    await searchInput.fill('definitely-no-token-for-this-query');
    await expect(page.getByText('No tokens match your search.')).toBeVisible();

    await searchInput.fill('');
    await expect(tokenItem(page, matchingName)).toBeVisible();
    await expect(tokenItem(page, otherName)).toBeVisible();
  } finally {
    await deleteToken(page, matchingName);
    await deleteToken(page, otherName);
  }
});

test('token sorting supports name and creation-date ordering', async ({ page }) => {
  const suffix = Date.now();
  const alphaName = `AAA Sort ${suffix}`;
  const zuluName = `ZZZ Sort ${suffix}`;

  await createToken(page, zuluName);
  await page.waitForTimeout(1100);
  await createToken(page, alphaName);

  try {
    const sortSelect = page.getByLabel('Sort tokens');

    await sortSelect.selectOption('name-asc');
    await expectVisibleTokenOrder(page, [alphaName, zuluName]);

    await sortSelect.selectOption('name-desc');
    await expectVisibleTokenOrder(page, [zuluName, alphaName]);

    await sortSelect.selectOption('created-asc');
    await expectVisibleTokenOrder(page, [zuluName, alphaName]);

    await sortSelect.selectOption('created-desc');
    await expectVisibleTokenOrder(page, [alphaName, zuluName]);
  } finally {
    await deleteToken(page, alphaName);
    await deleteToken(page, zuluName);
  }
});

test('creating an unnamed reusable token auto-names it and updates status text', async ({ page }) => {
  const existingAutoNames = await tokenNames(page);
  await page.locator('#useOnce').click();
  await expect(page.getByText('This token can be used multiple times until manually deleted')).toBeVisible();

  await submitTokenCreation(page);

  await expect.poll(() => findNewAutoNamedToken(page, existingAutoNames), { timeout: 5_000 }).toMatch(/^Token-\d+$/);

  const createdName = await findNewAutoNamedToken(page, existingAutoNames);
  const createdToken = tokenItem(page, createdName);
  await expect(createdToken).toBeVisible();
  await expect(createdToken.getByRole('button', { name: 'Reusable' })).toBeVisible();

  await deleteToken(page, createdName);
});

test('copies a generated token to the clipboard', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: testOrigin() });

  const tokenName = `Clipboard Token ${Date.now()}`;
  const item = await createToken(page, tokenName);
  const tokenValue = await item.getByRole('textbox').inputValue();

  try {
    await item.getByRole('button', { name: 'Copy' }).click();
    await expect(page.getByText('Token copied to clipboard')).toBeVisible();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(tokenValue);
  } finally {
    await deleteToken(page, tokenName);
  }
});
