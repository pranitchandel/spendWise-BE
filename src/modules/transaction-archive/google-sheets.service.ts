import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { env } from '../../config/env.js';
import { ConflictError, ValidationError } from '../../shared/errors/AppError.js';
import { GoogleArchiveConnectionModel } from './archive.model.js';

const OAUTH_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const ARCHIVE_HEADERS = ['Archive batch ID', 'Record type', 'Record ID', 'Payload SHA-256', 'JSON payload'];
const LEGACY_SHEET_NAME = 'Transactions';

type GoogleTokenResponse = {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
};

function assertOAuthConfigured() {
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_REDIRECT_URI) {
    throw new ConflictError('Google Sheets archive is not configured on the server.');
  }
  archiveEncryptionKey();
}

function archiveEncryptionKey() {
  const key = Buffer.from(env.ARCHIVE_TOKEN_ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) {
    throw new ConflictError('Google Sheets archive encryption is not configured correctly.');
  }
  return key;
}

function signState(payload: string) {
  return createHmac('sha256', env.JWT_ACCESS_SECRET).update(payload).digest('base64url');
}

function createState(userId: string) {
  const payload = `${userId}.${Date.now()}.${randomBytes(16).toString('hex')}`;
  return `${payload}.${signState(payload)}`;
}

function verifyState(state: string) {
  const parts = state.split('.');
  if (parts.length !== 4) throw new ValidationError('Invalid Google authorization state.');
  const [userId, timestampText, nonce, signature] = parts;
  const payload = `${userId}.${timestampText}.${nonce}`;
  const expected = Buffer.from(signState(payload));
  const received = Buffer.from(signature);
  const timestamp = Number(timestampText);
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received) ||
    !/^[a-f\d]{24}$/i.test(userId) ||
    !/^\w{32}$/.test(nonce) ||
    !Number.isFinite(timestamp) ||
    Math.abs(Date.now() - timestamp) > 10 * 60 * 1000
  ) {
    throw new ValidationError('Google authorization state is invalid or expired.');
  }
  return userId;
}

function encryptRefreshToken(refreshToken: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', archiveEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(refreshToken, 'utf8'), cipher.final()]);
  return {
    encryptedRefreshToken: encrypted.toString('base64'),
    encryptionIv: iv.toString('base64'),
    encryptionTag: cipher.getAuthTag().toString('base64'),
  };
}

function decryptRefreshToken(connection: {
  encryptedRefreshToken: string;
  encryptionIv: string;
  encryptionTag: string;
}) {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    archiveEncryptionKey(),
    Buffer.from(connection.encryptionIv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(connection.encryptionTag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(connection.encryptedRefreshToken, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

async function exchangeToken(params: URLSearchParams): Promise<GoogleTokenResponse> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params,
  });
  const body = await response.json() as GoogleTokenResponse & { error_description?: string };
  if (!response.ok || !body.access_token) {
    throw new ConflictError(body.error_description ?? 'Google authorization failed.');
  }
  return body;
}

async function getAccessToken(userId: string) {
  const connection = await GoogleArchiveConnectionModel.findOne({ userId }).lean();
  if (!connection) throw new ConflictError('Connect Google Drive before archiving transactions.');
  const refreshToken = decryptRefreshToken(connection);
  const token = await exchangeToken(new URLSearchParams({
    client_id: env.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  }));
  return { accessToken: token.access_token, spreadsheetId: connection.spreadsheetId };
}

async function sheetsRequest<T>(accessToken: string, url: string, init: RequestInit = {}) {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  const body = await response.json().catch(() => ({})) as T & { error?: { message?: string; status?: string } };
  if (!response.ok) {
    const status = body.error?.status ?? `HTTP_${response.status}`;
    const message = body.error?.message ?? 'Google Sheets request failed.';
    throw new ConflictError(`Google Sheets API ${status}: ${message}`);
  }
  return body;
}

export function googleArchiveConnectionStatus(userId: string) {
  const keyLength = Buffer.from(env.ARCHIVE_TOKEN_ENCRYPTION_KEY, 'base64').length;
  const configured = Boolean(
    env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET && env.GOOGLE_OAUTH_REDIRECT_URI && keyLength === 32,
  );
  return GoogleArchiveConnectionModel.findOne({ userId }).select('spreadsheetId connectedAt').lean().then((connection) => ({
    configured,
    connected: Boolean(connection),
    connectedAt: connection?.connectedAt.toISOString() ?? null,
  }));
}

export function createGoogleConnectUrl(userId: string) {
  assertOAuthConfigured();
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', env.GOOGLE_OAUTH_CLIENT_ID);
  url.searchParams.set('redirect_uri', env.GOOGLE_OAUTH_REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', OAUTH_SCOPE);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', createState(userId));
  return url.toString();
}

export async function completeGoogleConnect(code: string, state: string) {
  assertOAuthConfigured();
  const userId = verifyState(state);
  const token = await exchangeToken(new URLSearchParams({
    code,
    client_id: env.GOOGLE_OAUTH_CLIENT_ID,
    client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    redirect_uri: env.GOOGLE_OAUTH_REDIRECT_URI,
    grant_type: 'authorization_code',
  }));
  if (!token.refresh_token) throw new ConflictError('Google did not provide offline access. Revoke SpendWise access and connect again.');

  const existing = await GoogleArchiveConnectionModel.findOne({ userId }).lean();
  let spreadsheetId = existing?.spreadsheetId;
  if (!spreadsheetId) {
    const spreadsheet = await sheetsRequest<{ spreadsheetId: string }>(token.access_token, SHEETS_API, {
      method: 'POST',
      body: JSON.stringify({
        properties: { title: 'SpendWise Transaction Archive' },
        sheets: [{ properties: { title: 'Transactions' } }],
      }),
    });
    spreadsheetId = spreadsheet.spreadsheetId;
  } else {
    await sheetsRequest(token.access_token, `${SHEETS_API}/${spreadsheetId}?fields=spreadsheetId`);
  }
  await sheetsRequest(token.access_token, `${SHEETS_API}/${spreadsheetId}/values/Transactions!A1:E1?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [ARCHIVE_HEADERS] }),
  });

  await GoogleArchiveConnectionModel.findOneAndUpdate(
    { userId },
    {
      userId,
      ...encryptRefreshToken(token.refresh_token),
      spreadsheetId,
      connectedAt: new Date(),
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );
  return userId;
}

function assertArchiveMonth(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ConflictError('Archive month must use YYYY-MM format.');
  }
}

function a1Range(sheetName: string, cells: string) {
  return `'${sheetName.replaceAll("'", "''")}'!${cells}`;
}

async function ensureMonthlySheet(accessToken: string, spreadsheetId: string, month: string) {
  assertArchiveMonth(month);
  const metadata = await sheetsRequest<{
    sheets?: Array<{ properties?: { title?: string } }>;
  }>(accessToken, `${SHEETS_API}/${spreadsheetId}?fields=sheets.properties.title`);
  if (!metadata.sheets?.some((sheet) => sheet.properties?.title === month)) {
    await sheetsRequest(accessToken, `${SHEETS_API}/${spreadsheetId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: month } } }] }),
    });
  }
  const range = encodeURIComponent(a1Range(month, 'A1:E1'));
  await sheetsRequest(accessToken, `${SHEETS_API}/${spreadsheetId}/values/${range}?valueInputOption=RAW`, {
    method: 'PUT',
    body: JSON.stringify({ values: [ARCHIVE_HEADERS] }),
  });
}

export async function appendArchiveRows(userId: string, month: string, rows: string[][]) {
  if (rows.some((row) => row.some((cell) => cell.length > 45_000))) {
    throw new ConflictError('An archive record exceeds Google Sheets cell limits; no source rows were deleted.');
  }
  const { accessToken, spreadsheetId } = await getAccessToken(userId);
  await ensureMonthlySheet(accessToken, spreadsheetId, month);
  const range = encodeURIComponent(a1Range(month, 'A:E'));
  await sheetsRequest(accessToken, `${SHEETS_API}/${spreadsheetId}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
    method: 'POST',
    body: JSON.stringify({ values: rows }),
  });
  return spreadsheetId;
}

export async function readArchiveRows(userId: string, sheetNames: string[] = [LEGACY_SHEET_NAME]) {
  const uniqueSheetNames = [...new Set(sheetNames)];
  for (const sheetName of uniqueSheetNames) {
    if (sheetName !== LEGACY_SHEET_NAME) assertArchiveMonth(sheetName);
  }
  if (!uniqueSheetNames.length) return [];
  const { accessToken, spreadsheetId } = await getAccessToken(userId);
  const ranges = uniqueSheetNames.map((sheetName) => a1Range(sheetName, 'A:E'));
  const valueRanges: string[][][] = [];
  for (let index = 0; index < ranges.length; index += 50) {
    const url = new URL(`${SHEETS_API}/${spreadsheetId}/values:batchGet`);
    for (const range of ranges.slice(index, index + 50)) url.searchParams.append('ranges', range);
    const result = await sheetsRequest<{
      valueRanges?: Array<{ values?: string[][] }>;
    }>(accessToken, url.toString());
    valueRanges.push(...(result.valueRanges ?? []).map((valueRange) => valueRange.values ?? []));
  }
  return valueRanges.flatMap((values) => values.slice(1));
}