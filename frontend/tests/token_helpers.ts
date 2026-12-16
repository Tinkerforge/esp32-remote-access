import { expect, Page } from '@playwright/test';

export async function openTokenPage(page: Page) {
  await page.getByRole('link', { name: 'Token' }).click();
}

export function tokenItem(page: Page, name: string) {
  return page.locator('.token-item', { hasText: name });
}

export async function tokenNames(page: Page) {
  return (await page.locator('.token-item h6').allTextContents()).map((name) => name.trim());
}

export async function submitTokenCreation(page: Page) {
  const createResponse = page.waitForResponse((response) =>
    response.url().includes('/user/create_authorization_token') &&
    response.request().method() === 'POST'
  );
  await page.getByRole('button', { name: 'Create token' }).click();
  expect((await createResponse).status()).toBe(201);
}

export async function createToken(page: Page, name: string, useOnce = true) {
  await page.getByRole('textbox', { name: 'Name' }).fill(name);

  const useOnceSwitch = page.locator('#useOnce');
  if ((await useOnceSwitch.isChecked()) !== useOnce) {
    await useOnceSwitch.click();
  }

  await submitTokenCreation(page);

  const item = tokenItem(page, name);
  await expect(item).toBeVisible();
  return item;
}

export async function deleteToken(page: Page, name: string) {
  const searchInput = page.getByRole('searchbox', { name: 'Search tokens' });
  if (await searchInput.count() > 0) {
    await searchInput.fill('');
  }

  const item = tokenItem(page, name);
  if (await item.count() === 0) {
    return;
  }

  const deleteResponse = page.waitForResponse((response) =>
    response.url().includes('/user/delete_authorization_token') &&
    response.request().method() === 'DELETE'
  );
  await item.getByRole('button', { name: 'Delete' }).click();
  expect((await deleteResponse).status()).toBe(200);
  await expect(item).not.toBeVisible();
}

async function visibleTokenNames(page: Page, names: string[]) {
  return page.locator('.token-item h6').evaluateAll((elements, expectedNames) => {
    const expected = new Set(expectedNames);
    return elements
      .map((element) => element.textContent?.trim() ?? '')
      .filter((name) => expected.has(name));
  }, names);
}

export async function expectVisibleTokenOrder(page: Page, expectedNames: string[]) {
  await expect.poll(() => visibleTokenNames(page, expectedNames), { timeout: 5_000 }).toEqual(expectedNames);
}
