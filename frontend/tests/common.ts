import { expect, Frame, Locator, Page, test } from "@playwright/test";
import { MailiskClient } from "mailisk";
import { createToken, openTokenPage } from "./token_helpers";

function getOptionalEnvVar(name: string, defaultValue: string = ""): string {
  return process.env[name] || defaultValue;
}

export function getChargerRelaySettings(domain: string, port: string = '') {
  const url = new URL(domain);
  return {
    host: url.hostname,
    // The charger's relay connection uses TLS, so its default port is 443.
    port: port.replace(/^:/, '') || url.port || '443',
  };
}

export const testDomain = getOptionalEnvVar('TEST_DOMAIN', 'http://localhost:3000');
export const testPort = getOptionalEnvVar('TEST_PORT', '');
const chargerRelaySettings = getChargerRelaySettings(testDomain, testPort);
export const testDomainForCharger = chargerRelaySettings.host;
export const testPortForCharger = chargerRelaySettings.port;
export const testUserName1 = getOptionalEnvVar('TEST_USER_NAME1', getOptionalEnvVar('TEST_USER', 'testuser1'));
export const testUserName2 = getOptionalEnvVar('TEST_USER_NAME2', 'testuser2');
export const testPassword1 = getOptionalEnvVar('TEST_PASSWORD1', getOptionalEnvVar('TEST_PASSWORD', 'testpass1'));
export const testPassword2 = getOptionalEnvVar('TEST_PASSWORD2', 'testpass2');

// Mailisk configuration - optional for email testing
const mailiskApiKey = getOptionalEnvVar('MAILISK_API_KEY');
const mailiskNamespaceValue = getOptionalEnvVar('MAILISK_NAMESPACE');
const testUser1Value = getOptionalEnvVar('MAILISK_USER1');
const testUser2Value = getOptionalEnvVar('MAILISK_USER2');

export const mailiskClient = mailiskApiKey ? new MailiskClient({apiKey: mailiskApiKey}) : null as MailiskClient | null;
export const mailiskNameSpace = mailiskNamespaceValue;
export const testUser1 = testUser1Value;
export const testUser2 = testUser2Value;
export const testUser1Email = testUser1Value && mailiskNamespaceValue ? `${testUser1Value}@${mailiskNamespaceValue}.mailisk.net` : '';
export const testUser2Email = testUser2Value && mailiskNamespaceValue ? `${testUser2Value}@${mailiskNamespaceValue}.mailisk.net` : '';
export const testWallboxDomain = getOptionalEnvVar('TEST_WALLBOX_DOMAIN');
export const testWallboxUID = getOptionalEnvVar('TEST_WALLBOX_UID');

export function testOrigin() {
  return new URL(testDomain).origin;
}

export function skipWithoutWallbox() {
  test.skip(!testWallboxDomain || !testWallboxUID, 'Requires TEST_WALLBOX_DOMAIN and TEST_WALLBOX_UID environment variables');
}

// Helper function to ensure mailisk is configured when needed
export function ensureMailiskConfigured() {
  if (!mailiskClient) {
    throw new Error('Mailisk is not configured. Please set MAILISK_API_KEY and MAILISK_NAMESPACE environment variables.');
  }
  return mailiskClient;
}

export const needCustomCert = process.env.NEED_CUSTOM_CERT === "true";

export async function configureChargerRelay(page: Page, settings = chargerRelaySettings) {
  await page.goto(`${testWallboxDomain}/#status`);
  await page.getByRole('button', { name: 'System', exact: true }).click();
  await page.getByRole('button', { name: 'Remote Access', exact: true }).click();
  await page.getByRole('button', { name: 'Show', exact: true }).click();
  await page.getByRole('textbox', { name: 'Relay server hostname or IP' }).fill(settings.host);
  await page.getByRole('spinbutton', { name: 'Relay server port', exact: true }).fill(settings.port);
  await page.getByLabel('TLS certificate', { exact: true }).selectOption(needCustomCert ? '0' : '-1');

  const [response] = await Promise.all([
    page.waitForResponse((resp) =>
      new URL(resp.url()).pathname === '/remote_access/config_update' && resp.request().method() === 'PUT'
    ),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  expect(response.ok()).toBe(true);
}

export async function login(page: Page, email: string, password: string) {
  await page.goto(testDomain);
  const loginForm = page.getByRole('tabpanel', { name: 'Login', exact: true });
  await loginForm.getByLabel('Email-address', { exact: true }).fill(email);
  await loginForm.getByLabel('Password', { exact: true }).fill(password);
  const [response] = await Promise.all([
    // Releases before multi-account support use /api/auth/login. The release upgrade smoke test logs in to those.
    page.waitForResponse((resp) =>
      ['/api/auth/account_login', '/api/auth/login'].includes(new URL(resp.url()).pathname) && resp.request().method() === 'POST'
    ),
    loginForm.getByRole('button', { name: 'Login', exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(accountMenu(page).or(page.getByRole('button', { name: 'Logout', exact: true }))).toBeVisible();
}

export function accountMenu(page: Page) {
  return page.locator('#account-menu');
}

export async function openAccountSettings(page: Page) {
  await accountMenu(page).click();
  await page.getByRole('link', { name: 'Account settings', exact: true }).click();
}

export async function logoutFromMenu(page: Page) {
  await accountMenu(page).click();
  await page.getByRole('button', { name: 'Logout', exact: true }).click();
}

export async function connectToChargerRemotely(page: Page, timeout: number) {
  const row = page.getByRole('row').filter({ has: page.getByText(testWallboxUID, { exact: true }) });
  const connect = row.getByRole('button', { name: 'Connect', exact: true });
  await expect(connect).toBeEnabled({ timeout });
  const connectMenu = row.getByRole('button', { name: '', exact: true, expanded: false });
  if (await connectMenu.isVisible()) {
    await connectMenu.click();
    await row.getByRole('button', { name: 'Connect via remote-access', exact: true }).click();
  } else {
    await connect.click();
  }
}

/** The sandboxed frame that shows the device web interface. */
export function deviceFrame(page: Page) {
  return page.frames().find((frame) => frame.url() && new URL(frame.url()).pathname === '/device-frame.html');
}

/** Read the boot ID with the requests of the device web interface, which go through its tunnel. */
export async function readBootIdThroughTunnel(page: Page) {
  const frame = deviceFrame(page);
  if (!frame) return null;
  return frame.evaluate(async () => {
    try {
      const response = await fetch('/event_log/boot_id', {
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const { boot_id } = await response.json();
        if (typeof boot_id === 'number' && Number.isInteger(boot_id)) return boot_id;
      }
    } catch {
      // The tunnel is temporarily unavailable during the reboot.
    }
    return null;
  }).catch(() => null);
}

type DeviceRequest = { method: string; path: string; status?: number };
type DeviceRequestWindow = typeof window & { deviceRequests: DeviceRequest[] };

/** Record the XMLHttpRequests of the device web interface. They do not reach the network. */
export async function recordDeviceRequests(page: Page) {
  const frame = deviceFrame(page);
  expect(frame, 'The device web interface is shown').toBeTruthy();
  await frame!.evaluate(() => {
    const requests: DeviceRequest[] = [];
    (window as DeviceRequestWindow).deviceRequests = requests;
    const open = XMLHttpRequest.prototype.open as (this: XMLHttpRequest, ...args: unknown[]) => void;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      const request: DeviceRequest = { method, path: new URL(String(url), location.href).pathname };
      requests.push(request);
      this.addEventListener('loadend', () => { request.status = this.status; });
      open.call(this, method, url, ...rest);
    } as typeof XMLHttpRequest.prototype.open;
  });
  return frame!;
}

/** Wait for a recorded request of the device web interface and return its status. */
export async function waitForDeviceResponse(frame: Frame, method: string, path: string, timeout: number) {
  const status = await frame.waitForFunction(({ method, path }) => (window as DeviceRequestWindow).deviceRequests
    .find((request) => request.method === method && request.path === path && request.status !== undefined)?.status,
  { method, path }, { timeout });
  return await status.jsonValue() as number;
}

export async function registerAccount(page: Page, email: string, name: string, password: string) {
  await page.goto(testDomain);
  await page.getByRole('tab', { name: 'Register' }).click();
  await page.getByRole('textbox', { name: 'Email-address' }).fill(email);
  await page.getByPlaceholder('John Doe').fill(name);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await page.getByRole('textbox', { name: 'Confirm password' }).fill(password);
  await page.getByText('I have read, understood and I am accepting the privacy notice.').click();
  await page.getByText('I have read, understood and I am accepting the terms and conditions.').click();
  const [response] = await Promise.all([
    page.waitForResponse((resp) =>
      new URL(resp.url()).pathname === '/api/auth/register' && resp.request().method() === 'POST'
    ),
    page.getByRole('button', { name: 'Register', exact: true }).click(),
  ]);
  expect(response.status()).toBe(201);
}

export async function verifyEmail(page: Page, email: string, sentAfter: number) {
  const inbox = await ensureMailiskConfigured().searchInbox(mailiskNameSpace, {
    to_addr_prefix: email,
    from_timestamp: sentAfter,
  });
  const marker = `[${testDomain}/api/auth/verify?`;
  const text = inbox.data.find((message) => message.text?.includes(marker))?.text;
  if (!text) {
    throw new Error('No verification email found for the test account');
  }

  const start = text.indexOf(marker) + 1;
  const url = text.substring(start, text.indexOf(']', start));
  const response = await page.goto(url);
  expect(response?.status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Login', exact: true })).toBeVisible();
}

export async function waitForPasswordChargerRegistration(page: Page) {
  await expect(page.getByText('Preparing login')).toBeVisible({timeout: 30_000});
  await expect(page.getByText('Logging in account')).toBeVisible({timeout: 60_000});
  await expect(page.getByText('Preparing encryption')).toBeVisible({timeout: 60_000});
  await expect(page.getByText('Registering')).toBeVisible({timeout: 120_000});
}

export async function waitForTokenChargerRegistration(page: Page) {
  await expect(page.getByText('Registering')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByText('Registering')).toBeHidden({ timeout: 90_000 });
}

export async function openChargerAddAccountDialog(page: Page) {
  await page.getByRole('row', { name: 'of 5 accounts configured' }).getByRole('button').click();
}

export async function registerChargerWithToken(page: Page, token: string) {
  await configureChargerRelay(page);
  await openChargerAddAccountDialog(page);
  await page.getByLabel('Authorization method').selectOption('token');
  await page.getByLabel('Authorization token').fill(token);
  await page.getByRole('button', { name: 'Add' }).click();
  await waitForTokenChargerRegistration(page);
}

export async function expectChargerOnline(page: Page) {
  await expect(page.locator('tbody')).toContainText(testWallboxUID);
  await expect(page.locator('.bg-success').first()).toBeVisible({timeout: 100_000});
}

export async function openAndCloseRemoteInterface(page: Page) {
  await page.getByRole('button', { name: 'Connect' }).click();
  const device = page.locator('#interface').contentFrame();
  await expect(device.getByRole('heading', { name: 'Status' })).toBeVisible({timeout: 15_000});
  await device.getByRole('button', { name: 'Close remote access' }).click();
}

export async function expectNoDevices(page: Page) {
  await expect(page.getByText('No devices registered yet. Please connect your device to this account to get started.')).toBeVisible();
}

export async function openChargerRemoteAccessSettings(page: Page) {
  await page.goto(`${testWallboxDomain}/#status`);
  await page.getByRole('button', { name: 'System' }).click();
  await page.getByRole('button', { name: 'Remote Access' }).click();
}

export async function removeChargerAccount(page: Page, accountRow: Locator) {
  await accountRow.getByRole('button').click();
  await page.getByRole('button', { name: 'Save' }).click();
  // Give the wallbox a moment to apply the new configuration.
  await page.waitForTimeout(6000);
}

export async function ensureChargerConnected(page: Page, email: string, password: string): Promise<void> {
  if (!testWallboxUID) {
    throw new Error('TEST_WALLBOX_UID environment variable is not set');
  }
  if (!testWallboxDomain) {
    throw new Error('TEST_WALLBOX_DOMAIN environment variable is not set');
  }

  await login(page, email, password);

  const chargerVisible = await page.locator('tbody').getByText(testWallboxUID).count() > 0;
  if (chargerVisible) {
    return;
  }

  await openTokenPage(page);
  // Used tokens from earlier tests show a masked placeholder in their textbox.
  const tokenItem = await createToken(page, `Test ${Date.now()}`);
  const token = await tokenItem.getByRole('textbox').inputValue();

  await registerChargerWithToken(page, token);

  await page.goto(testDomain);
  await expectChargerOnline(page);
}

export async function ensureChargerDisconnected(page: Page, email: string): Promise<void> {
  if (!testWallboxDomain || !email) {
    // Nothing to clean up if required env vars are missing.
    return;
  }

  await openChargerRemoteAccessSettings(page);

  // If the user row isn't there, the wallbox is already disconnected.
  const userRow = page.getByRole('row', { name: email });
  if (await userRow.count() === 0) {
    return;
  }

  await removeChargerAccount(page, userRow);
}
