import {
  extractGoogleResourceId,
  getGoogleClients,
} from './googleAuth.js';

export { extractGoogleResourceId, getGoogleClients };

/**
 * Extracts a clean tab title from a tabName or A1 range string.
 * @param {string} tabName
 * @returns {string}
 */
function extractTabName(tabName) {
  const raw = String(tabName || '').trim();
  if (!raw) {
    throw new Error('Nama tab sheet (tabName) tidak boleh kosong.');
  }
  const beforeBang = raw.includes('!') ? raw.split('!')[0].trim() : raw;
  if (beforeBang.startsWith("'") && beforeBang.endsWith("'") && beforeBang.length >= 2) {
    return beforeBang.slice(1, -1).replace(/''/g, "'");
  }
  return beforeBang;
}

/**
 * Formats a tab name for A1 range notation.
 * @param {string} cleanTabName
 * @returns {string}
 */
function formatTabForA1(cleanTabName) {
  return /[\s'!]/.test(cleanTabName)
    ? `'${cleanTabName.replace(/'/g, "''")}'`
    : cleanTabName;
}

/**
 * Normalizes a tab name or A1 range for Google Sheets append operations.
 * @param {string} tabName
 * @returns {string}
 */
function normalizeAppendRange(tabName) {
  const clean = String(tabName || '').trim();
  if (!clean) {
    throw new Error('Nama tab sheet (tabName) tidak boleh kosong.');
  }
  if (clean.includes('!')) {
    return clean;
  }
  return `${formatTabForA1(extractTabName(clean))}!A1`;
}

/**
 * Parses the starting 1-indexed row number from an A1 range string.
 * @param {string} range
 * @returns {number}
 */
function parseStartRow(range) {
  const cellPart = String(range || '').includes('!')
    ? String(range).split('!')[1]
    : String(range || '');
  const startCell = cellPart.split(':')[0] || '';
  const match = startCell.match(/^[A-Z$]*(\d+)/i);
  if (!match) return 1;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

/**
 * Resolves the target spreadsheet ID from an explicit ID/URL or the account's defaultSheetId.
 * @param {string|null|undefined} sheetIdOrUrl
 * @param {string} defaultSheetId
 * @param {string} account
 * @returns {string}
 */
function resolveTargetSheetId(sheetIdOrUrl, defaultSheetId, account) {
  const resolved = extractGoogleResourceId(sheetIdOrUrl) || defaultSheetId;
  if (!resolved) {
    throw new Error(
      `Spreadsheet ID untuk ${account === 'acc2' ? 'Akun Baru (acc2)' : 'Akun Utama (acc1)'} belum dikonfigurasi.`
    );
  }
  return resolved;
}

/**
 * Fetches sheet metadata (sheetId gid and title) for a spreadsheet.
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {string} sheetId
 * @returns {Promise<Array<{ sheetId: number, title: string }>>}
 */
async function getSheetMetadata(sheets, sheetId) {
  try {
    const meta = await sheets.spreadsheets.get({
      spreadsheetId: sheetId,
      fields: 'sheets.properties(sheetId,title)',
    });
    return (meta.data.sheets || [])
      .map((sheet) => ({
        sheetId: sheet.properties?.sheetId,
        title: sheet.properties?.title,
      }))
      .filter((item) => item.title && typeof item.sheetId === 'number');
  } catch {
    return [];
  }
}

/**
 * Fetches available sheet tab names to provide helpful diagnostics on range errors.
 * @param {import('googleapis').sheets_v4.Sheets} sheets
 * @param {string} sheetId
 * @returns {Promise<string[]>}
 */
async function getAvailableTabs(sheets, sheetId) {
  const sheetsMeta = await getSheetMetadata(sheets, sheetId);
  return sheetsMeta.map((item) => item.title);
}

/**
 * Lists all sheet tab titles in the spreadsheet.
 * @param {string|null} [sheetId=null]
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<Array<{ sheetId: number, title: string }>>}
 */
export async function listSheetTabs(sheetId = null, account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: targetId,
    fields: 'sheets.properties(sheetId,title)',
  });
  return (meta.data.sheets || [])
    .map((sheet) => ({
      sheetId: sheet.properties?.sheetId,
      title: sheet.properties?.title,
    }))
    .filter((item) => item.title);
}

/**
 * Creates a new tab in the spreadsheet via batchUpdate (addSheet) and populates row 1 with headers.
 * @param {string|null} sheetId
 * @param {string} tabName
 * @param {string[]} [headersArray=[]]
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ sheetId: number|null|undefined, title: string, headers: string[], spreadsheetId: string }>}
 */
export async function createSheetTab(sheetId = null, tabName, headersArray = [], account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);
  const cleanTab = extractTabName(tabName);

  const batchRes = await sheets.spreadsheets.batchUpdate({
    spreadsheetId: targetId,
    requestBody: {
      requests: [
        {
          addSheet: {
            properties: {
              title: cleanTab,
            },
          },
        },
      ],
    },
  });

  const createdProps = batchRes.data.replies?.[0]?.addSheet?.properties;
  const cleanHeaders = Array.isArray(headersArray)
    ? headersArray.map((h) => String(h ?? '').trim()).filter((h) => h.length > 0)
    : [];

  if (cleanHeaders.length > 0) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: targetId,
      range: `${formatTabForA1(cleanTab)}!A1`,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [cleanHeaders],
      },
    });
  }

  return {
    spreadsheetId: targetId,
    sheetId: createdProps?.sheetId,
    title: createdProps?.title || cleanTab,
    headers: cleanHeaders,
  };
}

/**
 * Creates a brand-new Google Spreadsheet under the selected account (and moves it to rootFolderId if set).
 * @param {string} title
 * @param {string[]} [tabNames=[]]
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ spreadsheetId: string, title: string, spreadsheetUrl: string, tabs: string[] }>}
 */
export async function createSpreadsheet(title, tabNames = [], account = 'acc1') {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    throw new Error('Judul spreadsheet baru tidak boleh kosong.');
  }

  const { sheets, drive, rootFolderId } = getGoogleClients(account);
  const cleanTabs = Array.isArray(tabNames)
    ? tabNames.map((t) => String(t || '').trim()).filter(Boolean)
    : [];

  const requestBody = {
    properties: { title: cleanTitle },
    ...(cleanTabs.length > 0
      ? {
          sheets: cleanTabs.map((t) => ({ properties: { title: t } })),
        }
      : {}),
  };

  const res = await sheets.spreadsheets.create({
    requestBody,
    fields: 'spreadsheetId,spreadsheetUrl,properties.title,sheets.properties.title',
  });

  const spreadsheetId = res.data.spreadsheetId;
  if (spreadsheetId && rootFolderId) {
    try {
      const fileMeta = await drive.files.get({
        fileId: spreadsheetId,
        fields: 'parents',
        supportsAllDrives: true,
      });
      const previousParents = (fileMeta.data.parents || []).join(',');
      await drive.files.update({
        fileId: spreadsheetId,
        addParents: rootFolderId,
        ...(previousParents ? { removeParents: previousParents } : {}),
        fields: 'id, parents',
        supportsAllDrives: true,
      });
    } catch {
      // Spreadsheet still exists in account root Drive even if moving parent fails.
    }
  }

  return {
    spreadsheetId,
    title: res.data.properties?.title || cleanTitle,
    spreadsheetUrl: res.data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}`,
    tabs: (res.data.sheets || []).map((s) => s.properties?.title).filter(Boolean),
  };
}

/**
 * Checks access to a Google Spreadsheet (title, tabs, URL) using the specified account.
 * @param {string|null} [sheetId=null]
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ accessible: boolean, spreadsheetId: string, title: string, spreadsheetUrl: string, tabs: string[], account: string, label: string }>}
 */
export async function checkSheetAccess(sheetId = null, account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc, label } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  const meta = await sheets.spreadsheets.get({
    spreadsheetId: targetId,
    fields: 'spreadsheetId,spreadsheetUrl,properties.title,sheets.properties.title',
  });

  return {
    accessible: true,
    account: resolvedAcc,
    label,
    spreadsheetId: meta.data.spreadsheetId || targetId,
    title: meta.data.properties?.title || '(Tanpa Judul)',
    spreadsheetUrl: meta.data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${targetId}`,
    tabs: (meta.data.sheets || []).map((s) => s.properties?.title).filter(Boolean),
  };
}

/**
 * Appends a single row to the specified Google Sheet tab.
 * @param {string|null} sheetId
 * @param {string} tabName
 * @param {Array<string|number|boolean>} valuesArray
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ spreadsheetId: string, updatedRange: string|null|undefined, updatedRows: number, values: Array<string|number|boolean> }>}
 */
export async function appendSheetRow(sheetId = null, tabName, valuesArray, account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  if (!Array.isArray(valuesArray) || valuesArray.length === 0) {
    throw new Error('valuesArray harus berupa array yang tidak kosong.');
  }

  const targetRange = normalizeAppendRange(tabName);

  try {
    const response = await sheets.spreadsheets.values.append({
      spreadsheetId: targetId,
      range: targetRange,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: {
        values: [valuesArray],
      },
    });

    return {
      spreadsheetId: targetId,
      updatedRange: response.data.updates?.updatedRange,
      updatedRows: response.data.updates?.updatedRows ?? 1,
      values: valuesArray,
    };
  } catch (error) {
    const tabs = await getAvailableTabs(sheets, targetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    error.message = `Gagal menulis ke Google Sheet (${targetRange}): ${error.message}.${tabHint}`;
    throw error;
  }
}

/**
 * Reads rows from the specified Google Sheet range and includes 1-indexed row numbers.
 * @param {string|null} sheetId
 * @param {string} range
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<string[]>}
 */
export async function readSheetRows(sheetId = null, range, account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  const cleanRange = String(range || '').trim();
  if (!cleanRange) {
    throw new Error('Parameter range tidak boleh kosong.');
  }

  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: targetId,
      range: cleanRange,
    });
    const rows = response.data.values || [];
    const startRow = parseStartRow(response.data.range || cleanRange);

    return rows.map((row, index) => `Row ${startRow + index}: ${JSON.stringify(row)}`);
  } catch (error) {
    const tabs = await getAvailableTabs(sheets, targetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    error.message = `Gagal membaca Google Sheet (${cleanRange}): ${error.message}.${tabHint}`;
    throw error;
  }
}

/**
 * Deletes a 1-indexed row from the specified tab (rejects rowNumber <= 1 to protect headers).
 * @param {string|null} sheetId
 * @param {string} tabName
 * @param {number} rowNumber
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ spreadsheetId: string, deletedTab: string, deletedRow: number, sheetGid: number }>}
 */
export async function deleteSheetRow(sheetId = null, tabName, rowNumber, account = 'acc1') {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  const parsedRow = Number(rowNumber);
  if (!Number.isInteger(parsedRow) || parsedRow <= 1) {
    throw new Error(
      'rowNumber harus berupa bilangan bulat >= 2 (baris 1 adalah header dan tidak boleh dihapus).'
    );
  }

  const targetTab = extractTabName(tabName);
  const sheetsMeta = await getSheetMetadata(sheets, targetId);
  const matchedSheet =
    sheetsMeta.find((item) => item.title === targetTab) ||
    sheetsMeta.find((item) => item.title.toLowerCase() === targetTab.toLowerCase());

  if (!matchedSheet) {
    const available = sheetsMeta.map((item) => item.title).join(', ');
    throw new Error(
      `Tab "${targetTab}" tidak ditemukan.${available ? ` Tab yang tersedia: ${available}.` : ''}`
    );
  }

  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: targetId,
    requestBody: {
      requests: [
        {
          deleteDimension: {
            range: {
              sheetId: matchedSheet.sheetId,
              dimension: 'ROWS',
              startIndex: parsedRow - 1,
              endIndex: parsedRow,
            },
          },
        },
      ],
    },
  });

  return {
    spreadsheetId: targetId,
    deletedTab: matchedSheet.title,
    deletedRow: parsedRow,
    sheetGid: matchedSheet.sheetId,
  };
}

/**
 * Updates values in a specific 1-indexed row of a Google Sheet tab.
 * @param {string|null} sheetId
 * @param {string} tabName
 * @param {number} rowNumber
 * @param {Array<string|number|boolean>} valuesArray
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ spreadsheetId: string, updatedRange: string|null|undefined, updatedRows: number, rowNumber: number, values: Array<string|number|boolean> }>}
 */
export async function updateSheetRow(
  sheetId = null,
  tabName,
  rowNumber,
  valuesArray,
  account = 'acc1'
) {
  const { sheets, defaultSheetId, account: resolvedAcc } = getGoogleClients(account);
  const targetId = resolveTargetSheetId(sheetId, defaultSheetId, resolvedAcc);

  const parsedRow = Number(rowNumber);
  if (!Number.isInteger(parsedRow) || parsedRow < 1) {
    throw new Error('rowNumber harus berupa bilangan bulat >= 1.');
  }
  if (!Array.isArray(valuesArray) || valuesArray.length === 0) {
    throw new Error('valuesArray harus berupa array yang tidak kosong.');
  }

  const cleanTab = extractTabName(tabName);
  const targetRange = `${formatTabForA1(cleanTab)}!A${parsedRow}`;

  try {
    const response = await sheets.spreadsheets.values.update({
      spreadsheetId: targetId,
      range: targetRange,
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [valuesArray],
      },
    });

    return {
      spreadsheetId: targetId,
      updatedRange: response.data.updatedRange,
      updatedRows: response.data.updatedRows ?? 1,
      rowNumber: parsedRow,
      values: valuesArray,
    };
  } catch (error) {
    const tabs = await getAvailableTabs(sheets, targetId);
    const tabHint = tabs.length > 0 ? ` Tab yang tersedia: ${tabs.join(', ')}.` : '';
    error.message = `Gagal memperbarui Google Sheet (${targetRange}): ${error.message}.${tabHint}`;
    throw error;
  }
}
