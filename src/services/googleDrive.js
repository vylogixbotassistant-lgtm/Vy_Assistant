import { Readable } from 'node:stream';
import {
  extractGoogleResourceId,
  getGoogleClients,
} from './googleAuth.js';

export { extractGoogleResourceId, getGoogleClients };

const MAX_READ_TEXT_CHARS = 15000;
const MAX_READ_BINARY_BYTES = 15 * 1024 * 1024;

const GOOGLE_EXPORT_MAP = {
  'application/vnd.google-apps.document': {
    mimeType: 'text/plain',
    extension: '.txt',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'text/csv',
    extension: '.csv',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'text/plain',
    extension: '.txt',
  },
};

const DOWNLOAD_EXPORT_MAP = {
  'application/vnd.google-apps.document': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: '.xlsx',
  },
  'application/vnd.google-apps.presentation': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
  'application/vnd.google-apps.drawing': {
    mimeType: 'application/pdf',
    extension: '.pdf',
  },
};

const TEXT_COMPATIBLE_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/x-yaml',
  'application/sql',
  'application/csv',
]);

/**
 * Escapes backslashes and single quotes for Google Drive search queries.
 * @param {string} value
 * @returns {string}
 */
function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Builds the Drive keyword filter clause matching filename OR fullText content.
 * @param {string} query
 * @returns {string}
 */
function buildKeywordClause(query) {
  const trimmedQuery = String(query || '').trim();
  const terms = trimmedQuery.split(/\s+/).filter(Boolean);

  if (terms.length === 1) {
    const safeQuery = escapeDriveQuery(terms[0]);
    return `(name contains '${safeQuery}' or fullText contains '${safeQuery}')`;
  }
  if (terms.length > 1) {
    return terms
      .map((term) => {
        const safeTerm = escapeDriveQuery(term);
        return `(name contains '${safeTerm}' or fullText contains '${safeTerm}')`;
      })
      .join(' and ');
  }
  return '';
}

/**
 * Verifies that a folder ID exists and is accessible on the given Drive client; returns null if missing/inaccessible.
 * @param {import('googleapis').drive_v3.Drive} drive
 * @param {string|null|undefined} folderId
 * @returns {Promise<string|null>}
 */
async function resolveAccessibleFolderId(drive, folderId) {
  const cleanId = extractGoogleResourceId(folderId);
  if (!cleanId) return null;
  try {
    const meta = await drive.files.get({
      fileId: cleanId,
      fields: 'id, mimeType, trashed',
      supportsAllDrives: true,
    });
    if (
      meta.data.id &&
      meta.data.mimeType === 'application/vnd.google-apps.folder' &&
      !meta.data.trashed
    ) {
      return meta.data.id;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fetches metadata (including parents) of a Google Drive file for sandbox and shortcut checks.
 * @param {string} fileIdOrUrl
 * @param {'acc1'|'acc2'} [account='acc1']
 */
export async function getDriveFileMetadata(fileIdOrUrl, account = 'acc1') {
  const fileId = extractGoogleResourceId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const { drive } = getGoogleClients(account);
  const res = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, parents, webViewLink, shortcutDetails',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name || 'file',
    mimeType: res.data.mimeType || 'application/octet-stream',
    parents: res.data.parents || [],
    webViewLink: res.data.webViewLink || '',
    shortcutDetails: res.data.shortcutDetails,
  };
}

/**
 * Checks access to a Google Drive folder (or the account's default rootFolderId) and returns Drive quota summary.
 * @param {string|null} [folderIdOrUrl=null]
 * @param {'acc1'|'acc2'} [account='acc1']
 */
export async function checkDriveAccess(folderIdOrUrl = null, account = 'acc1') {
  const { drive, rootFolderId, account: resolvedAcc, label, authType } = getGoogleClients(account);
  const targetFolderId = extractGoogleResourceId(folderIdOrUrl) || rootFolderId || null;

  const aboutRes = await drive.about.get({
    fields: 'user(emailAddress,displayName),storageQuota(limit,usage)',
  });

  const limitBytes = Number(aboutRes.data.storageQuota?.limit || 0);
  const usageBytes = Number(aboutRes.data.storageQuota?.usage || 0);
  const limitGb = limitBytes > 0 ? `${(limitBytes / 1024 ** 3).toFixed(1)} GB` : 'Unlimited';
  const usedGb = `${(usageBytes / 1024 ** 3).toFixed(2)} GB`;

  let folderMeta = null;
  let folderWarning = null;
  if (targetFolderId) {
    try {
      const metaRes = await drive.files.get({
        fileId: targetFolderId,
        fields: 'id, name, capabilities(canAddChildren), webViewLink',
        supportsAllDrives: true,
      });
      folderMeta = metaRes.data;
    } catch (err) {
      folderWarning = `Default folder ID (${targetFolderId}) tidak ditemukan di akun ini (${err.message}); upload akan otomatis masuk ke Root My Drive.`;
    }
  }

  return {
    accessible: true,
    account: resolvedAcc,
    label,
    authType,
    userEmail: aboutRes.data.user?.emailAddress || '-',
    storageSummary: `${usedGb} terpakai dari ${limitGb}`,
    folderId: folderMeta?.id || null,
    folderName: folderMeta?.name || 'My Drive (Root)',
    canAddChildren: folderMeta?.capabilities?.canAddChildren ?? true,
    ...(folderWarning ? { folderWarning } : {}),
  };
}

/**
 * Collects root folder IDs and their descendant subfolder IDs up to a bounded depth.
 * @param {import('googleapis').drive_v3.Drive} drive
 * @param {string[]} rootFolderIds
 * @param {number} [maxDepth=3]
 * @param {number} [maxFolders=100]
 * @returns {Promise<string[]>}
 */
async function collectSearchFolderIds(drive, rootFolderIds, maxDepth = 3, maxFolders = 100) {
  const visited = new Set(rootFolderIds);
  let frontier = [...rootFolderIds];

  for (let depth = 0; depth < maxDepth && frontier.length > 0 && visited.size < maxFolders; depth++) {
    const nextFrontier = [];
    for (let i = 0; i < frontier.length; i += 20) {
      const chunk = frontier.slice(i, i + 20);
      const parentsClause = chunk
        .map((id) => `'${escapeDriveQuery(id)}' in parents`)
        .join(' or ');

      const res = await drive.files.list({
        q: `(${parentsClause}) and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'files(id)',
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      });

      for (const folder of res.data.files || []) {
        if (folder.id && !visited.has(folder.id)) {
          visited.add(folder.id);
          nextFrontier.push(folder.id);
          if (visited.size >= maxFolders) break;
        }
      }
      if (visited.size >= maxFolders) break;
    }
    frontier = nextFrontier;
  }

  return [...visited];
}

/**
 * Searches files across the entire Google Drive of the chosen account, or scoped to `folderIdsArray` when explicitly provided.
 * @param {string[]|null} folderIdsArray
 * @param {string} query
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<Array<{ id: string, name: string, mimeType: string, webViewLink: string }>>}
 */
export async function searchDriveFiles(folderIdsArray = null, query = '', account = 'acc1') {
  const { drive } = getGoogleClients(account);

  const explicitIds = [
    ...new Set(
      (Array.isArray(folderIdsArray) ? folderIdsArray : [])
        .map((id) => extractGoogleResourceId(id))
        .filter(Boolean)
    ),
  ];

  const keywordClause = buildKeywordClause(query);
  const foundMap = new Map();

  // Search the entire Drive of this account unless explicit folderIds were requested.
  if (explicitIds.length === 0) {
    const qParts = ['trashed = false'];
    if (keywordClause) {
      qParts.push(`(${keywordClause})`);
    }
    const res = await drive.files.list({
      q: qParts.join(' and '),
      fields: 'files(id, name, mimeType, webViewLink, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 25,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    return (res.data.files || []).map((file) => ({
      id: file.id,
      name: file.name || 'tanpa-nama',
      mimeType: file.mimeType || 'application/octet-stream',
      webViewLink: file.webViewLink || '',
    }));
  }

  await drive.files.get({
    fileId: explicitIds[0],
    fields: 'id',
    supportsAllDrives: true,
  });

  const allFolderIds = await collectSearchFolderIds(drive, explicitIds);

  for (let i = 0; i < allFolderIds.length; i += 20) {
    const chunk = allFolderIds.slice(i, i + 20);
    const parentsClause = chunk
      .map((id) => `'${escapeDriveQuery(id)}' in parents`)
      .join(' or ');

    const qParts = [`(${parentsClause})`, 'trashed = false'];
    if (keywordClause) {
      qParts.push(`(${keywordClause})`);
    }

    const res = await drive.files.list({
      q: qParts.join(' and '),
      fields: 'files(id, name, mimeType, webViewLink, modifiedTime)',
      orderBy: 'modifiedTime desc',
      pageSize: 25,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    for (const file of res.data.files || []) {
      if (file.id && !foundMap.has(file.id)) {
        foundMap.set(file.id, {
          id: file.id,
          name: file.name || 'tanpa-nama',
          mimeType: file.mimeType || 'application/octet-stream',
          webViewLink: file.webViewLink || '',
        });
      }
    }
  }

  return [...foundMap.values()].slice(0, 25);
}

/**
 * Hard-sandboxed Drive search strictly locked to `'allowedFolderId' in parents and trashed = false`.
 * @param {string} allowedFolderId
 * @param {string} query
 * @param {'acc1'|'acc2'} [account='acc1']
 */
export async function searchMemberDriveFiles(allowedFolderId, query, account = 'acc1') {
  const cleanFolder = extractGoogleResourceId(allowedFolderId);
  if (!cleanFolder) {
    throw new Error('allowed_drive_folder_id member belum dikonfigurasi.');
  }

  const { drive } = getGoogleClients(account);
  const safeFolder = escapeDriveQuery(cleanFolder);
  const keywordClause = buildKeywordClause(query);
  const qParts = [`'${safeFolder}' in parents`, 'trashed = false'];
  if (keywordClause) {
    qParts.push(`(${keywordClause})`);
  }

  const res = await drive.files.list({
    q: qParts.join(' and '),
    fields: 'files(id, name, mimeType, webViewLink, modifiedTime)',
    orderBy: 'modifiedTime desc',
    pageSize: 25,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  return (res.data.files || []).map((file) => ({
    id: file.id,
    name: file.name || 'tanpa-nama',
    mimeType: file.mimeType || 'application/octet-stream',
    webViewLink: file.webViewLink || '',
  }));
}

function truncateTextContent(text) {
  const fullText = String(text || '');
  const truncated = fullText.length > MAX_READ_TEXT_CHARS;
  return {
    content: truncated ? fullText.slice(0, MAX_READ_TEXT_CHARS) : fullText,
    truncated,
    totalChars: fullText.length,
  };
}

/**
 * Reads a file's text content or returns base64 binary payload (PDF/image) for multimodal inspection.
 * @param {string} fileIdOrUrl
 * @param {'acc1'|'acc2'} [account='acc1']
 */
export async function readDriveFileContent(fileIdOrUrl, account = 'acc1') {
  const fileId = extractGoogleResourceId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const { drive } = getGoogleClients(account);
  const metaRes = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size, shortcutDetails',
    supportsAllDrives: true,
  });

  const { id, name = 'file', mimeType = 'application/octet-stream', size, shortcutDetails } =
    metaRes.data;

  if (mimeType === 'application/vnd.google-apps.shortcut' && shortcutDetails?.targetId) {
    return readDriveFileContent(shortcutDetails.targetId, account);
  }

  if (mimeType === 'application/vnd.google-apps.folder') {
    throw new Error(`"${name}" adalah folder, bukan file dokumen.`);
  }

  const textExport = GOOGLE_EXPORT_MAP[mimeType];
  if (textExport) {
    const res = await drive.files.export(
      { fileId: id, mimeType: textExport.mimeType },
      { responseType: 'arraybuffer' }
    );
    const textData = Buffer.from(res.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType,
      exportedAs: textExport.mimeType,
      ...truncateTextContent(textData),
    };
  }

  const baseMime = mimeType.split(';')[0].trim().toLowerCase();

  if (baseMime.startsWith('text/') || TEXT_COMPATIBLE_MIMES.has(baseMime)) {
    const fileRes = await drive.files.get(
      { fileId: id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    const utf8Text = Buffer.from(fileRes.data).toString('utf8');
    return {
      isBinary: false,
      name,
      mimeType: baseMime,
      ...truncateTextContent(utf8Text),
    };
  }

  if (baseMime === 'application/pdf' || baseMime.startsWith('image/')) {
    const numericSize = Number(size || 0);
    if (numericSize > MAX_READ_BINARY_BYTES) {
      throw new Error(
        `Ukuran file "${name}" terlalu besar (${Math.round(numericSize / (1024 * 1024))} MB) untuk dibaca langsung.`
      );
    }

    const fileRes = await drive.files.get(
      { fileId: id, alt: 'media', supportsAllDrives: true },
      { responseType: 'arraybuffer' }
    );
    const buffer = Buffer.from(fileRes.data);
    if (buffer.length > MAX_READ_BINARY_BYTES) {
      throw new Error(`Ukuran file "${name}" melebihi batas 15 MB untuk pratinjau langsung.`);
    }

    return {
      isBinary: true,
      mimeType: baseMime,
      base64Data: buffer.toString('base64'),
      name,
    };
  }

  return {
    isBinary: false,
    unsupported: true,
    name,
    mimeType: baseMime,
    message: `Format file "${mimeType}" tidak bisa dibaca teksnya secara langsung. Gunakan send_drive_file_to_wa jika ingin mengirim file ke WhatsApp.`,
  };
}

/**
 * Downloads a Google Drive file as a Buffer, exporting native Google Workspace files to PDF/XLSX.
 * @param {string} fileIdOrUrl
 * @param {'acc1'|'acc2'} [account='acc1']
 * @returns {Promise<{ buffer: Buffer, name: string, mimeType: string }>}
 */
export async function downloadDriveFileBuffer(fileIdOrUrl, account = 'acc1') {
  const fileId = extractGoogleResourceId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const { drive } = getGoogleClients(account);
  const metaRes = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, shortcutDetails',
    supportsAllDrives: true,
  });

  const { id, name, mimeType, shortcutDetails } = metaRes.data;

  if (mimeType === 'application/vnd.google-apps.shortcut' && shortcutDetails?.targetId) {
    return downloadDriveFileBuffer(shortcutDetails.targetId, account);
  }

  if (mimeType === 'application/vnd.google-apps.folder') {
    throw new Error(`"${name}" adalah folder, bukan file dokumen.`);
  }

  const exportConfig = DOWNLOAD_EXPORT_MAP[mimeType];
  if (exportConfig) {
    const exportRes = await drive.files.export(
      {
        fileId: id,
        mimeType: exportConfig.mimeType,
      },
      { responseType: 'arraybuffer' }
    );

    const safeName = name || 'dokumen';
    const finalName = safeName.toLowerCase().endsWith(exportConfig.extension)
      ? safeName
      : `${safeName}${exportConfig.extension}`;

    return {
      buffer: Buffer.from(exportRes.data),
      name: finalName,
      mimeType: exportConfig.mimeType,
    };
  }

  if (mimeType?.startsWith('application/vnd.google-apps.')) {
    throw new Error(`Tipe file Google native "${mimeType}" belum mendukung ekspor otomatis.`);
  }

  const fileRes = await drive.files.get(
    {
      fileId: id,
      alt: 'media',
      supportsAllDrives: true,
    },
    { responseType: 'arraybuffer' }
  );

  return {
    buffer: Buffer.from(fileRes.data),
    name: name || 'file',
    mimeType: mimeType || 'application/octet-stream',
  };
}

/**
 * Finds an existing subfolder inside parentFolderId (or Drive root if parentFolderId is empty) or creates it.
 */
async function resolveOrCreateSubfolder(drive, parentFolderId, subfolderName) {
  const cleanName = subfolderName.trim();
  const validParentId = await resolveAccessibleFolderId(drive, parentFolderId);
  const parentFilter = validParentId
    ? `'${escapeDriveQuery(validParentId)}' in parents and `
    : `'root' in parents and `;

  const res = await drive.files.list({
    q: `${parentFilter}mimeType = 'application/vnd.google-apps.folder' and name = '${escapeDriveQuery(cleanName)}' and trashed = false`,
    fields: 'files(id, name, webViewLink)',
    pageSize: 5,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });

  const existing = res.data.files?.[0];
  if (existing?.id) {
    return {
      id: existing.id,
      name: existing.name || cleanName,
      webViewLink: existing.webViewLink || '',
      created: false,
    };
  }

  const created = await drive.files.create({
    requestBody: {
      name: cleanName,
      mimeType: 'application/vnd.google-apps.folder',
      ...(validParentId ? { parents: [validParentId] } : {}),
    },
    fields: 'id, name, webViewLink',
    supportsAllDrives: true,
  });

  if (!created.data.id) {
    throw new Error(`Gagal membuat subfolder "${cleanName}" di Google Drive.`);
  }

  return {
    id: created.data.id,
    name: created.data.name || cleanName,
    webViewLink: created.data.webViewLink || '',
    created: true,
  };
}

/**
 * Resolves a folder by Drive ID/URL or finds/creates a subfolder inside rootFolderId by name.
 */
export async function resolveOrCreateFolderByNameOrId(
  rootFolderId = null,
  folderNameOrId,
  account = 'acc1'
) {
  const input = String(folderNameOrId || '').trim();
  if (!input) {
    throw new Error('folder_name_or_id tidak boleh kosong.');
  }

  const { drive, rootFolderId: defaultRoot } = getGoogleClients(account);
  const extractedId = extractGoogleResourceId(input);

  if (/^[A-Za-z0-9_-]{15,}$/.test(extractedId)) {
    try {
      const meta = await drive.files.get({
        fileId: extractedId,
        fields: 'id, name, mimeType, trashed, webViewLink',
        supportsAllDrives: true,
      });
      if (
        meta.data.id &&
        meta.data.mimeType === 'application/vnd.google-apps.folder' &&
        !meta.data.trashed
      ) {
        return {
          id: meta.data.id,
          name: meta.data.name || extractedId,
          webViewLink: meta.data.webViewLink || '',
        };
      }
    } catch {
      // Treat as folder name under rootFolderId.
    }
  }

  const targetParent = extractGoogleResourceId(rootFolderId) || defaultRoot || null;
  return resolveOrCreateSubfolder(drive, targetParent, input);
}

/**
 * Creates a Google Drive folder (or returns existing matching folder) inside parentFolderId or the account's rootFolderId.
 */
export async function createDriveFolder(folderName, parentFolderId = null, account = 'acc1') {
  const cleanName = String(folderName || '').trim();
  if (!cleanName) {
    throw new Error('Nama folder baru tidak boleh kosong.');
  }
  const { drive, rootFolderId } = getGoogleClients(account);
  const explicitParent = extractGoogleResourceId(parentFolderId);
  const candidateParent = explicitParent || rootFolderId || null;
  return resolveOrCreateSubfolder(drive, candidateParent, cleanName);
}

/**
 * Shares a Google Drive file or folder with a user email address.
 */
export async function shareDriveResource(
  fileOrFolderIdOrUrl,
  email,
  role = 'reader',
  account = 'acc1'
) {
  const fileId = extractGoogleResourceId(fileOrFolderIdOrUrl);
  const cleanEmail = String(email || '').trim();
  if (!fileId) {
    throw new Error('fileId atau URL Drive yang ingin dibagikan tidak boleh kosong.');
  }
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Alamat email penerima akses Drive tidak valid.');
  }

  const normalizedRole = ['reader', 'writer', 'commenter'].includes(String(role).toLowerCase())
    ? String(role).toLowerCase()
    : 'reader';

  const { drive } = getGoogleClients(account);
  const res = await drive.permissions.create({
    fileId,
    sendNotificationEmail: true,
    supportsAllDrives: true,
    requestBody: {
      type: 'user',
      role: normalizedRole,
      emailAddress: cleanEmail,
    },
    fields: 'id, role, emailAddress',
  });

  return {
    permissionId: res.data.id || '',
    fileId,
    email: res.data.emailAddress || cleanEmail,
    role: res.data.role || normalizedRole,
  };
}

/**
 * Uploads a file buffer to targetFolderId (or account's accessible rootFolderId / Drive root) or a subfolder inside it.
 */
export async function uploadDriveFileBuffer(
  targetFolderId = null,
  fileName,
  mimeType,
  buffer,
  subfolderName,
  account = 'acc1'
) {
  if (!fileName || !String(fileName).trim()) {
    throw new Error('fileName tidak boleh kosong.');
  }
  if (!Buffer.isBuffer(buffer)) {
    throw new Error('Data file harus berupa Buffer yang valid.');
  }

  const { drive, rootFolderId } = getGoogleClients(account);
  const explicitTarget = extractGoogleResourceId(targetFolderId);

  let parentFolderId = explicitTarget
    ? explicitTarget
    : await resolveAccessibleFolderId(drive, rootFolderId);

  if (subfolderName && String(subfolderName).trim()) {
    const sub = await resolveOrCreateSubfolder(drive, parentFolderId, String(subfolderName));
    parentFolderId = sub.id;
  }

  const uploadRes = await drive.files.create({
    requestBody: {
      name: String(fileName).trim(),
      ...(parentFolderId ? { parents: [parentFolderId] } : {}),
    },
    media: {
      mimeType: mimeType || 'application/octet-stream',
      body: Readable.from(buffer),
    },
    fields: 'id, name, mimeType, webViewLink',
    supportsAllDrives: true,
  });

  return {
    id: uploadRes.data.id,
    name: uploadRes.data.name,
    mimeType: uploadRes.data.mimeType,
    webViewLink: uploadRes.data.webViewLink || '',
  };
}

/**
 * Renames an existing file in Google Drive.
 */
export async function renameDriveFile(fileIdOrUrl, newName, account = 'acc1') {
  const fileId = extractGoogleResourceId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('fileId tidak boleh kosong.');
  }
  const cleanName = String(newName || '').trim();
  if (!cleanName) {
    throw new Error('newName tidak boleh kosong.');
  }

  const { drive } = getGoogleClients(account);
  const res = await drive.files.update({
    fileId,
    requestBody: { name: cleanName },
    fields: 'id, name, mimeType, webViewLink',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name,
    mimeType: res.data.mimeType,
    webViewLink: res.data.webViewLink || '',
  };
}

/**
 * Moves a file in Google Drive to trash (recoverable soft delete).
 */
export async function trashDriveFile(fileIdOrUrl, account = 'acc1') {
  const fileId = extractGoogleResourceId(fileIdOrUrl);
  if (!fileId) {
    throw new Error('fileId tidak boleh kosong.');
  }

  const { drive } = getGoogleClients(account);
  const res = await drive.files.update({
    fileId,
    requestBody: { trashed: true },
    fields: 'id, name, trashed',
    supportsAllDrives: true,
  });

  return {
    id: res.data.id,
    name: res.data.name,
    trashed: Boolean(res.data.trashed),
  };
}