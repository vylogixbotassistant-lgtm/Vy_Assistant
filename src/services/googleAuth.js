import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';

const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive',
];

const clientCache = new Map();

/**
 * Normalizes account selector into canonical `'acc1'` or `'acc2'`.
 * Supports aliases (`utama`/`1` -> `acc1`, `kedua`/`baru`/`cadangan`/`2` -> `acc2`).
 * @param {string} [account]
 * @returns {'acc1'|'acc2'}
 */
export function normalizeGoogleAccount(account = 'acc1') {
  const val = String(account || 'acc1').trim().toLowerCase();
  if (
    val === 'acc2' ||
    val === 'kedua' ||
    val === 'baru' ||
    val === 'cadangan' ||
    val === '2' ||
    val === '5gb'
  ) {
    return 'acc2';
  }
  return 'acc1';
}

/**
 * Returns human-readable display tag for an account.
 * @param {'acc1'|'acc2'|string} account
 * @returns {'[Akun Utama]'|'[Akun Kedua]'}
 */
export function getAccountTag(account) {
  return normalizeGoogleAccount(account) === 'acc2' ? '[Akun Kedua]' : '[Akun Utama]';
}

/**
 * Extracts a Google Drive file/folder ID or Google Sheets spreadsheet ID from a raw ID or URL.
 * @param {string|null|undefined} idOrUrl
 * @returns {string}
 */
export function extractGoogleResourceId(idOrUrl) {
  const raw = String(idOrUrl || '').trim();
  if (!raw) return '';

  const pathMatch = raw.match(/\/(?:d|folders)\/([A-Za-z0-9_-]{10,})/);
  if (pathMatch?.[1]) {
    return pathMatch[1];
  }

  try {
    if (/^https?:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      const qId = parsed.searchParams.get('id');
      if (qId && /^[A-Za-z0-9_-]{10,}$/.test(qId)) {
        return qId;
      }
    }
  } catch {
    // Fall back to raw trimming
  }

  return raw;
}

/**
 * Resolves OAuth2 credentials and default Drive/Sheets IDs for `'acc1'` or `'acc2'`.
 * @param {'acc1'|'acc2'|string} [account='acc1']
 */
export function resolveAccountConfig(account = 'acc1') {
  const acc = normalizeGoogleAccount(account);
  const sharedClientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const sharedClientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();

  if (acc === 'acc2') {
    const clientId = (process.env.ACC2_CLIENT_ID || sharedClientId).trim();
    const clientSecret = (process.env.ACC2_CLIENT_SECRET || sharedClientSecret).trim();
    const refreshToken = (process.env.ACC2_REFRESH_TOKEN || '').trim();
    const rootFolderId = extractGoogleResourceId(
      process.env.ACC2_DRIVE_FOLDER_ID || process.env.SECONDARY_DRIVE_FOLDER_ID || ''
    );
    const defaultSheetId = extractGoogleResourceId(
      process.env.ACC2_SHEET_ID || process.env.SECONDARY_SHEET_ID || ''
    );

    return {
      account: 'acc2',
      label: 'Akun Kedua (5 GB)',
      tag: '[Akun Kedua]',
      clientId,
      clientSecret,
      refreshToken,
      rootFolderId,
      defaultSheetId,
      hasOAuth: Boolean(clientId && clientSecret && refreshToken),
    };
  }

  const clientId = (process.env.ACC1_CLIENT_ID || sharedClientId).trim();
  const clientSecret = (process.env.ACC1_CLIENT_SECRET || sharedClientSecret).trim();
  const refreshToken = (
    process.env.ACC1_REFRESH_TOKEN ||
    process.env.GOOGLE_OAUTH_REFRESH_TOKEN ||
    ''
  ).trim();
  const rootFolderId = extractGoogleResourceId(
    process.env.ACC1_DRIVE_FOLDER_ID || process.env.MAIN_DRIVE_FOLDER_ID || ''
  );
  const defaultSheetId = extractGoogleResourceId(
    process.env.ACC1_SHEET_ID || process.env.MAIN_SHEET_ID || ''
  );

  return {
    account: 'acc1',
    label: 'Akun Utama (400 GB)',
    tag: '[Akun Utama]',
    clientId,
    clientSecret,
    refreshToken,
    rootFolderId,
    defaultSheetId,
    hasOAuth: Boolean(clientId && clientSecret && refreshToken),
  };
}

/**
 * Builds Service Account GoogleAuth when configured (used only as fallback for acc1 if OAuth2 is absent).
 * @returns {import('googleapis').Auth.GoogleAuth|null}
 */
function createServiceAccountAuthIfPresent() {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    let credentials;
    try {
      credentials = JSON.parse(rawJson);
    } catch (error) {
      throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON tidak valid JSON: ${error.message}`);
    }
    if (typeof credentials.private_key === 'string') {
      credentials.private_key = credentials.private_key.replace(/\\n/g, '\n');
    }
    return new google.auth.GoogleAuth({
      credentials,
      scopes: SCOPES,
    });
  }

  const keyFilePath = path.resolve(
    process.cwd(),
    process.env.GOOGLE_APPLICATION_CREDENTIALS || './service-account.json'
  );

  if (fs.existsSync(keyFilePath)) {
    return new google.auth.GoogleAuth({
      keyFile: keyFilePath,
      scopes: SCOPES,
    });
  }

  return null;
}

/**
 * Checks whether an account (`acc1` or `acc2`) has usable authentication credentials configured.
 * @param {'acc1'|'acc2'|string} [account='acc1']
 * @returns {boolean}
 */
export function isAccountConfigured(account = 'acc1') {
  const cfg = resolveAccountConfig(account);
  if (cfg.hasOAuth) return true;
  if (cfg.account === 'acc1') {
    return Boolean(createServiceAccountAuthIfPresent());
  }
  return false;
}

/**
 * Factory function returning `{ account, label, tag, authType, auth, drive, sheets, rootFolderId, defaultSheetId }`
 * for the requested Google account (`'acc1'` or `'acc2'`).
 * @param {'acc1'|'acc2'|string} [account='acc1']
 */
export function getGoogleClients(account = 'acc1') {
  const cfg = resolveAccountConfig(account);
  const cacheKey = [
    cfg.account,
    cfg.clientId,
    cfg.clientSecret,
    cfg.refreshToken,
    cfg.rootFolderId,
    cfg.defaultSheetId,
  ].join('|');

  if (clientCache.has(cacheKey)) {
    return clientCache.get(cacheKey);
  }

  let auth = null;
  let authType = 'none';

  if (cfg.hasOAuth) {
    const oauth2Client = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret);
    oauth2Client.setCredentials({ refresh_token: cfg.refreshToken });
    auth = oauth2Client;
    authType = 'oauth2';
  } else if (cfg.account === 'acc1') {
    auth = createServiceAccountAuthIfPresent();
    if (auth) authType = 'service_account';
  }

  if (!auth) {
    throw new Error(
      cfg.account === 'acc2'
        ? 'Akun Google kedua (acc2 - 5 GB) belum dikonfigurasi. Jalankan "node get-token.js acc2" untuk mengisi ACC2_REFRESH_TOKEN di .env.'
        : 'Autentikasi Google akun utama (acc1 - 400 GB) belum dikonfigurasi. Jalankan "node get-token.js acc1" untuk mengisi ACC1_REFRESH_TOKEN di .env.'
    );
  }

  const clients = {
    account: cfg.account,
    label: cfg.label,
    tag: cfg.tag,
    authType,
    auth,
    drive: google.drive({ version: 'v3', auth }),
    sheets: google.sheets({ version: 'v4', auth }),
    rootFolderId: cfg.rootFolderId,
    defaultSheetId: cfg.defaultSheetId,
  };

  clientCache.set(cacheKey, clients);
  return clients;
}

/**
 * Returns true if the error represents a 404 Not Found or 403 Permission Denied response
 * suitable for smart cross-account fallback (`acc1` <-> `acc2`).
 * @param {any} error
 * @returns {boolean}
 */
export function isFallbackEligibleError(error) {
  const code = Number(error?.code || error?.status || error?.response?.status || 0);
  if (code === 403 || code === 404) return true;
  const msg = String(error?.message || '');
  return /404|403|not\s*found|requested entity was not found|does not have permission|insufficient\s*permission|permission\s*denied/i.test(
    msg
  );
}

/**
 * Runs an operation against `requestedAccount` (`'acc1'` or `'acc2'`), and if it fails with
 * 404 Not Found or 403 Permission Denied, automatically retries once using the opposite account
 * when that opposite account is configured.
 * @template T
 * @param {'acc1'|'acc2'|string} requestedAccount
 * @param {(account: 'acc1'|'acc2') => Promise<T>} operationFn
 * @returns {Promise<{ result: T, usedAccount: 'acc1'|'acc2', accountTag: string, fallbackUsed: boolean }>}
 */
export async function runWithAccountFallback(requestedAccount, operationFn) {
  const primary = normalizeGoogleAccount(requestedAccount);
  const secondary = primary === 'acc1' ? 'acc2' : 'acc1';

  try {
    const result = await operationFn(primary);
    return {
      result,
      usedAccount: primary,
      accountTag: getAccountTag(primary),
      fallbackUsed: false,
    };
  } catch (primaryError) {
    if (isFallbackEligibleError(primaryError) && isAccountConfigured(secondary)) {
      const result = await operationFn(secondary);
      return {
        result,
        usedAccount: secondary,
        accountTag: getAccountTag(secondary),
        fallbackUsed: true,
      };
    }
    throw primaryError;
  }
}