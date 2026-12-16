import { test, expect, Page, Locator, Dialog } from '@playwright/test';
import { login, testUser2Email, testPassword2, testWallboxUID, ensureChargerConnected, ensureChargerDisconnected, skipWithoutWallbox } from './common';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function openGroupingModal(page: Page): Promise<Locator> {
    await page.getByRole('button', { name: 'Manage Groups' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    return dialog;
}

async function closeGroupingModal(dialog: Locator): Promise<void> {
    await dialog.locator('.modal-footer button.btn-secondary', { hasText: 'Close' }).click();
    await expect(dialog).not.toBeVisible();
}

function getGroupingRows(dialog: Locator): Locator {
    return dialog.locator('.list-group-item');
}

function getGroupingRow(dialog: Locator, name: string): Locator {
    return dialog.locator('.list-group-item', { hasText: name });
}

function getEditButtonForGrouping(row: Locator): Locator {
    return row.locator('button.btn-outline-primary');
}

function getDeleteButtonForGrouping(row: Locator): Locator {
    return row.locator('button.btn-outline-danger');
}

function getSetAsDefaultCheckbox(row: Locator): Locator {
    return row.locator('input[type="checkbox"]');
}

function getGroupNameInput(dialog: Locator): Locator {
    return dialog.getByPlaceholder('Enter group name...');
}

function getDeviceOption(dialog: Locator, deviceUid: string): Locator {
    return dialog.locator('.form-check', { hasText: deviceUid });
}

function getDeviceCheckbox(dialog: Locator, deviceUid: string): Locator {
    return getDeviceOption(dialog, deviceUid).locator('input[type="checkbox"]');
}

function acceptDialog(dialog: Dialog) {
    return dialog.accept().catch(() => {});
}

function dismissDialog(dialog: Dialog) {
    return dialog.dismiss().catch(() => {});
}

async function deleteAllGroupings(page: Page): Promise<void> {
    const dialog = await openGroupingModal(page);

    page.on('dialog', acceptDialog);

    try {
        let prevCount = await getGroupingRows(dialog).count();
        let attempts = 0;

        while (prevCount > 0 && attempts < 50) {
            await getDeleteButtonForGrouping(getGroupingRows(dialog).first()).click();

            // Wait for the list to update (one fewer item)
            await expect(getGroupingRows(dialog)).toHaveCount(prevCount - 1, { timeout: 10_000 });
            prevCount--;
            attempts++;
        }
    } finally {
        page.off('dialog', acceptDialog);
    }

    await closeGroupingModal(dialog);
}

/**
  * Wait for a grouping-related API call to complete.
  * Matches POST /grouping/create, PUT /grouping/edit, DELETE /grouping/delete,
  * POST /grouping/add_device, and DELETE /grouping/remove_device.
  */
function waitForGroupingApi(page: Page, method: string, endpoint: string) {
    return page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith(endpoint) && r.request().method() === method,
        { timeout: 15_000 }
    );
}

async function saveGroupingForm(dialog: Locator, ...responses: Promise<unknown>[]): Promise<void> {
    await dialog.getByRole('button', { name: 'Save' }).click();
    for (const response of responses) {
        await response;
    }
}

async function createGrouping(page: Page, dialog: Locator, name: string, { withDevice = true } = {}): Promise<Locator> {
    await dialog.getByRole('button', { name: 'Create Group' }).click();
    await getGroupNameInput(dialog).fill(name);
    if (withDevice) {
        await getDeviceCheckbox(dialog, testWallboxUID).check();
    }
    await saveGroupingForm(dialog, waitForGroupingApi(page, 'POST', '/grouping/create'));
    return getGroupingRow(dialog, name);
}

async function setGroupingAsDefault(page: Page, row: Locator): Promise<void> {
    const setDefaultResponse = waitForGroupingApi(page, 'PUT', '/grouping/edit');
    await getSetAsDefaultCheckbox(row).click();
    await setDefaultResponse;
    await getSetAsDefaultCheckbox(row).isChecked();
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

test.describe('GroupingModal', () => {
    skipWithoutWallbox();
    test.skip(!testUser2Email, 'Requires MAILISK_USER2 and MAILISK_NAMESPACE environment variables');

    test.beforeAll(async ({ browser }) => {
        test.slow();

        // Ensure a charger for testing is connected to the user2 account before
        // any test runs. If the wallbox is already registered, this is a no-op;
        // otherwise it registers one via the auth-token flow.
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await page.addInitScript(() => localStorage.setItem('groupByEnabled', 'false'));
            await ensureChargerConnected(page, testUser2Email, testPassword2);
        } finally {
            await context.close();
        }
    });

    test.afterAll(async ({ browser }) => {
        test.slow();

        // Remove the wallbox from the user2 account so that subsequent test
        // runs (or manual exploration) start from a known state. If the wallbox
        // is already disconnected this is a no-op.
        const context = await browser.newContext();
        const page = await context.newPage();
        try {
            await ensureChargerDisconnected(page, testUser2Email);
        } finally {
            await context.close();
        }
    });

    test.beforeEach(async ({ page }) => {
        test.slow();

        await login(page, testUser2Email, testPassword2);
        await page.evaluate(() => localStorage.setItem('groupByEnabled', 'false'));
        await page.reload();

        // The login() helper only awaits the /api/auth/account_login response. The page
        // then has to fetch the secret salt, decrypt the secret key, and switch
        // to the devices view. Wait for the device list to actually render and
        // the wallbox row to appear before continuing.
        await expect(page.locator('tbody')).toContainText(testWallboxUID, { timeout: 30_000 });

        // Clean up any existing groupings so each test starts from a clean state
        await deleteAllGroupings(page);
    });

    test('opens modal and shows empty state', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        await expect(dialog.getByText('No groups created yet')).toBeVisible();
        await expect(dialog.getByRole('button', { name: 'Create Group' })).toBeVisible();
        await closeGroupingModal(dialog);
    });

    test('closes modal via X button', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        // The X close button is a <button class="btn-close" aria-label="Close">
        // in the modal header. The footer also has a "Close" button, so we
        // disambiguate by targeting the X button specifically.
        await dialog.locator('.btn-close').click();
        await expect(dialog).not.toBeVisible();
    });

    test('creates a new grouping with a device', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        await dialog.getByRole('button', { name: 'Create Group' }).click();

        // Form should appear
        await expect(getGroupNameInput(dialog)).toBeVisible();

        const name = `Test Group ${Date.now()}`;
        await getGroupNameInput(dialog).fill(name);

        // Select the wallbox device
        await getDeviceCheckbox(dialog, testWallboxUID).check();

        await saveGroupingForm(
            dialog,
            waitForGroupingApi(page, 'POST', '/grouping/create'),
            waitForGroupingApi(page, 'POST', '/grouping/add_device'),
        );

        // Should return to list view with the new grouping
        await expect(getGroupingRow(dialog, name)).toBeVisible();
        await closeGroupingModal(dialog);
    });

    test('cancels grouping creation', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        await dialog.getByRole('button', { name: 'Create Group' }).click();

        await getGroupNameInput(dialog).fill('Will be cancelled');
        await dialog.getByRole('button', { name: 'Cancel' }).click();

        // Should return to list view with no groupings
        await expect(dialog.getByText('No groups created yet')).toBeVisible();
        await closeGroupingModal(dialog);
    });

    test('edits a grouping name', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const originalName = `Original ${Date.now()}`;
        const row = await createGrouping(page, dialog, originalName);

        await getEditButtonForGrouping(row).click();

        // Form should be pre-filled with the original name
        await expect(getGroupNameInput(dialog)).toHaveValue(originalName);

        const newName = `Edited ${Date.now()}`;
        await getGroupNameInput(dialog).fill(newName);
        await saveGroupingForm(dialog, waitForGroupingApi(page, 'PUT', '/grouping/edit'));

        // Old name should be gone, new name should be visible
        await expect(getGroupingRow(dialog, originalName)).not.toBeVisible();
        await expect(getGroupingRow(dialog, newName)).toBeVisible();

        await closeGroupingModal(dialog);
    });

    test('deletes a grouping', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const name = `To Delete ${Date.now()}`;
        const row = await createGrouping(page, dialog, name);

        page.on('dialog', acceptDialog);
        const deleteResponse = waitForGroupingApi(page, 'DELETE', '/grouping/delete');
        await getDeleteButtonForGrouping(row).click();
        await deleteResponse;

        await expect(getGroupingRow(dialog, name)).not.toBeVisible();
        await closeGroupingModal(dialog);
    });

    test('does not delete when confirm is cancelled', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const row = await createGrouping(page, dialog, `Keep Me ${Date.now()}`);

        page.on('dialog', dismissDialog);
        await getDeleteButtonForGrouping(row).click();

        await expect(row).toBeVisible();
        await closeGroupingModal(dialog);
    });

    test('sets grouping as default via per-row checkbox', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const row = await createGrouping(page, dialog, `Default Test ${Date.now()}`);

        // The new grouping should not show the Default badge yet
        await expect(row.locator('.badge', { hasText: 'Default' })).not.toBeVisible();

        await setGroupingAsDefault(page, row);

        await expect(row.locator('.badge', { hasText: 'Default' })).toBeVisible();

        await closeGroupingModal(dialog);
    });

    test('shows replaces message when setting as default in edit form', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const firstName = `First Default ${Date.now()}`;
        const firstRow = await createGrouping(page, dialog, firstName);
        await setGroupingAsDefault(page, firstRow);

        const secondRow = await createGrouping(page, dialog, `Second ${Date.now()}`);
        await getEditButtonForGrouping(secondRow).click();

        // The "Set as default" checkbox in the edit form has id "set-as-default"
        await dialog.locator('#set-as-default').check();

        // The replaces message should appear, mentioning the first grouping's name
        await expect(dialog.getByText(`This will replace "${firstName}" as the default group.`)).toBeVisible();

        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await closeGroupingModal(dialog);
    });

    test('searches devices in edit form', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        await dialog.getByRole('button', { name: 'Create Group' }).click();

        const searchInput = dialog.getByPlaceholder('Search devices');
        await expect(searchInput).toBeVisible();

        await expect(getDeviceOption(dialog, testWallboxUID)).toBeVisible();

        await searchInput.fill('nonexistent-device-xyz');
        await expect(getDeviceOption(dialog, testWallboxUID)).not.toBeVisible();

        await searchInput.fill('');
        await expect(getDeviceOption(dialog, testWallboxUID)).toBeVisible();

        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await closeGroupingModal(dialog);
    });

    test('validates required group name', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        await dialog.getByRole('button', { name: 'Create Group' }).click();

        // The name input has the `required` attribute, so the browser blocks
        // submission. Check the validity state.
        const isInvalid = await getGroupNameInput(dialog).evaluate((el: HTMLInputElement) => !el.checkValidity());
        expect(isInvalid).toBe(true);

        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await closeGroupingModal(dialog);
    });

    test('adds and removes devices from grouping', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const row = await createGrouping(page, dialog, `Device Test ${Date.now()}`, { withDevice: false });
        await expect(row).toContainText('0');

        await getEditButtonForGrouping(row).click();
        await getDeviceCheckbox(dialog, testWallboxUID).check();
        await saveGroupingForm(dialog, waitForGroupingApi(page, 'POST', '/grouping/add_device'));
        await expect(row).toContainText('1');

        await getEditButtonForGrouping(row).click();
        await getDeviceCheckbox(dialog, testWallboxUID).uncheck();
        await saveGroupingForm(dialog, waitForGroupingApi(page, 'DELETE', '/grouping/remove_device'));
        await expect(row).toContainText('0');

        await closeGroupingModal(dialog);
    });

    test('persists grouping after page reload', async ({ page }) => {
        const dialog = await openGroupingModal(page);
        const name = `Persistence Test ${Date.now()}`;
        await createGrouping(page, dialog, name);
        await closeGroupingModal(dialog);

        await page.reload();
        await expect(page.locator('tbody')).toContainText(testWallboxUID);

        const reopenedDialog = await openGroupingModal(page);
        await expect(getGroupingRow(reopenedDialog, name)).toBeVisible();
        await closeGroupingModal(reopenedDialog);
    });
});
