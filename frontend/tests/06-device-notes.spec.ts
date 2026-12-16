import { test, expect, type Locator, type Page } from '@playwright/test';
import { login, skipWithoutWallbox, testPassword1, testUser1Email, testWallboxUID } from './common';

function chargerRow(page: Page) {
  return page.getByRole('row', { name: testWallboxUID });
}

function noteEditButton(row: Locator) {
  return row.locator('td.pe-0 button');
}

async function openNoteDialog(row: Locator) {
  await noteEditButton(row).click();
  const dialog = row.page().getByRole('dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

async function enterNote(dialog: Locator, note: string, button: 'Accept' | 'Decline' = 'Accept') {
  await dialog.getByRole('textbox').fill(note);
  await dialog.getByRole('button', { name: button }).click();
  await expect(dialog).not.toBeVisible();
}

test.beforeEach(async ({ page }) => {
  test.slow();
  skipWithoutWallbox();

  await login(page, testUser1Email, testPassword1);
  await expect(page.locator('tbody')).toContainText(testWallboxUID);
});

test('edit charger note', async ({page}) => {
  const row = chargerRow(page);
  await expect(row).toBeVisible();
  await expect(noteEditButton(row)).toBeVisible();

  const dialog = await openNoteDialog(row);
  await expect(dialog.getByRole('textbox')).toBeVisible();

  const newNote = 'Test integration note ' + Date.now();
  await enterNote(dialog, newNote);
  await expect(row).toContainText(newNote);
});

test('edit charger note and cancel', async ({page}) => {
  const row = chargerRow(page);
  const dialog = await openNoteDialog(row);

  const cancelledNote = 'Cancelled note ' + Date.now();
  await enterNote(dialog, cancelledNote, 'Decline');
  await expect(row).not.toContainText(cancelledNote);
});

test('edit charger note modal pre-fills current note', async ({page}) => {
  const row = chargerRow(page);
  const dialog = await openNoteDialog(row);
  const knownNote = 'Known pre-fill note ' + Date.now();
  await enterNote(dialog, knownNote);
  await expect(row).toContainText(knownNote);

  await openNoteDialog(row);
  await expect(dialog.getByRole('textbox')).toHaveValue(knownNote);
});

test('edit charger note persists after reload', async ({page}) => {
  const dialog = await openNoteDialog(chargerRow(page));
  const noteText = 'Persistence test note ' + Date.now();
  await enterNote(dialog, noteText);

  await page.reload();
  await expect(page.locator('tbody')).toContainText(noteText);
});

test('clear charger note', async ({page}) => {
  const row = chargerRow(page);
  const dialog = await openNoteDialog(row);
  await enterNote(dialog, 'Some note to clear');

  await openNoteDialog(row);
  await enterNote(dialog, '');

  await page.reload();
  await expect(page.locator('tbody')).toContainText(testWallboxUID);

  await openNoteDialog(row);
  await expect(dialog.getByRole('textbox')).toHaveValue('');
});
