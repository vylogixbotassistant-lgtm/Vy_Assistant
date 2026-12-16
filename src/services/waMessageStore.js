import fs from 'node:fs/promises';
import path from 'node:path';

const STORE_DIR = path.resolve(process.cwd(), 'logs');
const STORE_FILE = path.join(STORE_DIR, 'sent_messages.json');
const MAX_STORED_MESSAGES = 200;

let writeQueue = Promise.resolve();

/**
 * Reads all stored sent message records from `logs/sent_messages.json`.
 * @returns {Promise<Array<{ id: string, remoteJid: string, fromMe: boolean, participant: string|null, text: string, timestamp: string }>>}
 */
async function readStore() {
  try {
    const raw = await fs.readFile(STORE_FILE, 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    console.error('Gagal membaca logs/sent_messages.json:', error.message);
    return [];
  }
}

/**
 * Writes records atomically via serialized queue to `logs/sent_messages.json`.
 * @param {Array<object>} records
 */
async function writeStore(records) {
  await fs.mkdir(STORE_DIR, { recursive: true });
  await fs.writeFile(STORE_FILE, JSON.stringify(records, null, 2), 'utf8');
}

function enqueueStoreTask(taskFn) {
  const next = writeQueue.then(taskFn);
  writeQueue = next.catch((error) => {
    console.error('Error pada waMessageStore:', error.message);
  });
  return next;
}

/**
 * Saves a sent Baileys message key & preview text into `logs/sent_messages.json`.
 * @param {{ key?: import('@whiskeysockets/baileys').WAMessageKey|null, text?: string }} params
 * @returns {Promise<object|null>}
 */
export function recordSentMessage({ key, text = '' }) {
  if (!key?.id || !key?.remoteJid) {
    return Promise.resolve(null);
  }

  const entry = {
    id: String(key.id),
    remoteJid: String(key.remoteJid),
    fromMe: Boolean(key.fromMe ?? true),
    participant: key.participant ? String(key.participant) : null,
    text: String(text || '').slice(0, 500),
    timestamp: new Date().toISOString(),
  };

  return enqueueStoreTask(async () => {
    const existing = await readStore();
    const filtered = existing.filter(
      (item) => !(item.id === entry.id && item.remoteJid === entry.remoteJid)
    );
    filtered.push(entry);
    const trimmed = filtered.slice(-MAX_STORED_MESSAGES);
    await writeStore(trimmed);
    return entry;
  });
}

/**
 * Updates stored preview text after a sent message is edited.
 * @param {string} messageId
 * @param {string} remoteJid
 * @param {string} newText
 * @returns {Promise<void>}
 */
export function updateSentMessageText(messageId, remoteJid, newText) {
  if (!messageId) return Promise.resolve();
  return enqueueStoreTask(async () => {
    const records = await readStore();
    let changed = false;
    for (const item of records) {
      if (item.id === messageId && (!remoteJid || item.remoteJid === remoteJid)) {
        item.text = String(newText || '').slice(0, 500);
        item.timestamp = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) {
      await writeStore(records);
    }
  });
}

/**
 * Removes a sent message record after it has been deleted/revoked.
 * @param {string} messageId
 * @param {string} [remoteJid]
 * @returns {Promise<void>}
 */
export function removeSentMessage(messageId, remoteJid = '') {
  if (!messageId) return Promise.resolve();
  return enqueueStoreTask(async () => {
    const records = await readStore();
    const filtered = records.filter(
      (item) => !(item.id === messageId && (!remoteJid || item.remoteJid === remoteJid))
    );
    if (filtered.length !== records.length) {
      await writeStore(filtered);
    }
  });
}

/**
 * Finds a stored message key by `messageId` (and optional `remoteJid`).
 * @param {string} messageId
 * @param {string|null} [remoteJid=null]
 * @returns {Promise<import('@whiskeysockets/baileys').WAMessageKey|null>}
 */
export async function findSentMessageKey(messageId, remoteJid = null) {
  if (!messageId) return null;
  const records = await readStore();
  const match = [...records]
    .reverse()
    .find((item) => item.id === messageId && (!remoteJid || item.remoteJid === remoteJid));
  if (!match) return null;

  return {
    id: match.id,
    remoteJid: match.remoteJid,
    fromMe: Boolean(match.fromMe),
    ...(match.participant ? { participant: match.participant } : {}),
  };
}

/**
 * Lists recent bot-sent messages (newest first), optionally filtered by `remoteJid`.
 * @param {{ remoteJid?: string|null, limit?: number }} [options]
 * @returns {Promise<Array<{ id: string, remoteJid: string, fromMe: boolean, participant: string|null, text: string, timestamp: string }>>}
 */
export async function listSentMessages({ remoteJid = null, limit = 10 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 25);
  const records = await readStore();
  const filtered = remoteJid
    ? records.filter((item) => item.remoteJid === remoteJid)
    : records;
  return [...filtered].reverse().slice(0, safeLimit);
}
