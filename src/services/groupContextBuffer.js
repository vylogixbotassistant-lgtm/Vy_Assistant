import fs from 'node:fs/promises';
import path from 'node:path';

const BUFFER_DIR = path.resolve(process.cwd(), 'logs');
const BUFFER_FILE = path.join(BUFFER_DIR, 'group_passive_context.json');
export const MAX_PASSIVE_MESSAGES_PER_GROUP = 60;

let writeQueue = Promise.resolve();

/**
 * Reads the entire passive group context map from `logs/group_passive_context.json`.
 * @returns {Promise<Record<string, Array<{ timestamp: string, senderName: string, senderJid: string, text: string }>>>}
 */
async function readBufferFile() {
  try {
    const raw = await fs.readFile(BUFFER_FILE, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    if (error.code === 'ENOENT') {
      return {};
    }
    console.error('Gagal membaca logs/group_passive_context.json:', error.message);
    return {};
  }
}

async function writeBufferFile(data) {
  await fs.mkdir(BUFFER_DIR, { recursive: true });
  await fs.writeFile(BUFFER_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function enqueueBufferTask(taskFn) {
  const next = writeQueue.then(taskFn);
  writeQueue = next.catch((error) => {
    console.error('Error pada groupContextBuffer:', error.message);
  });
  return next;
}

/**
 * Appends a passive group message into the rolling buffer (max 60 messages per groupJid).
 * @param {object} params
 * @param {string} params.groupJid
 * @param {string} params.senderName
 * @param {string} params.senderJid
 * @param {string} params.text
 * @param {string} [params.timestamp]
 * @returns {Promise<void>}
 */
export function appendPassiveGroupMessage({
  groupJid,
  senderName,
  senderJid,
  text,
  timestamp = new Date().toISOString(),
}) {
  const cleanGroup = String(groupJid || '').trim();
  const cleanText = String(text || '').trim();
  if (!cleanGroup || !cleanText) {
    return Promise.resolve();
  }

  const entry = {
    timestamp,
    senderName: String(senderName || senderJid || 'User').trim(),
    senderJid: String(senderJid || '').trim(),
    text: cleanText.slice(0, 500),
  };

  return enqueueBufferTask(async () => {
    const store = await readBufferFile();
    const list = Array.isArray(store[cleanGroup]) ? store[cleanGroup] : [];
    list.push(entry);
    store[cleanGroup] = list.slice(-MAX_PASSIVE_MESSAGES_PER_GROUP);
    await writeBufferFile(store);
  });
}

/**
 * Returns the latest passive context messages for a specific group JID (chronological order).
 * @param {string} groupJid
 * @param {number} [limit=60]
 * @returns {Promise<Array<{ timestamp: string, senderName: string, senderJid: string, text: string }>>}
 */
export async function getPassiveGroupContext(
  groupJid,
  limit = MAX_PASSIVE_MESSAGES_PER_GROUP
) {
  const cleanGroup = String(groupJid || '').trim();
  if (!cleanGroup) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), MAX_PASSIVE_MESSAGES_PER_GROUP);
  const store = await readBufferFile();
  const list = Array.isArray(store[cleanGroup]) ? store[cleanGroup] : [];
  return list.slice(-safeLimit);
}
