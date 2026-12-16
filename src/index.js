import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  extractMessageContent,
  fetchLatestBaileysVersion,
  getContentType,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { useSupabaseAuthState } from './supabaseAuth.js';
import { startKeepAliveServer } from './server.js';
import {
  authorizeIncomingUser,
  ensureSuperAdminSeeded,
  extractSenderPhone,
  getSuperAdminPhone,
  loadAllWakeWords,
  logActivity,
  normalizePhoneNumber,
  seedDefaultWakeWordsIfEmpty,
  setAdminNotifier,
} from './accessControl.js';
import { startMemoryScheduler } from './memoryManager.js';
import {
  processUserMessage,
  setGroupLister,
  setWaMessageHandlers,
  setWakeWordRefresher,
} from './services/gemini.js';
import { resolveAccountConfig } from './services/googleAuth.js';
import {
  appendPassiveGroupMessage,
  getPassiveGroupContext,
} from './services/groupContextBuffer.js';
import {
  isBotActiveBySchedule,
  refreshScheduleCache,
} from './services/scheduleManager.js';
import {
  recordSentMessage,
  removeSentMessage,
  updateSentMessageText,
} from './services/waMessageStore.js';

const logger = pino({ level: 'silent' });

const DEFAULT_VN_PROMPT =
  'User mengirim Voice Note, dengarkan dan jalankan perintah atau tanggapi isinya.';

const IMAGE_EXTENSION_MAP = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const AUDIO_EXTENSION_MAP = {
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'audio/webm': '.webm',
};

const EXT_TO_MIME_MAP = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
};

let isWaConnected = false;
let activeSock = null;
const userProcessingQueues = new Map();

const DEFAULT_BOT_WAKE_WORDS = [
  'lolo',
  'vy',
  'vy_assistant',
  'my_assisten',
  'asisten',
  'bot',
];

function stripJidDevice(jid) {
  if (!jid) return '';
  return String(jid).trim().replace(/:\d+(?=@)/, '');
}

/**
 * Extracts the user/ID portion before `:` and `@` from a WhatsApp JID or LID.
 * @param {string} jid
 * @returns {string}
 */
export function extractJidUserPart(jid) {
  if (!jid) return '';
  return String(jid).trim().split('@')[0].split(':')[0];
}

/**
 * Extracts bot JID, LID, user parts, and normalized phone digits from active Baileys socket user.
 * @param {object} sock
 * @returns {{ botJid: string, botLid: string, botPhone: string, botUserPart: string, botLidUser: string }}
 */
export function getBotIdentities(sock) {
  const botJid = stripJidDevice(sock?.user?.id || '');
  const botLid = stripJidDevice(sock?.user?.lid || '');
  const botUserPart = extractJidUserPart(sock?.user?.id || '');
  const botLidUser = extractJidUserPart(sock?.user?.lid || '');
  const botPhone = normalizePhoneNumber(
    sock?.user?.phoneNumber || sock?.user?.id || process.env.MAIN_WA_NUMBER || ''
  );
  return { botJid, botLid, botPhone, botUserPart, botLidUser };
}

/**
 * Parses comma-separated `ALLOWED_GROUP_JIDS` environment variable.
 * @param {string} [rawEnv]
 * @returns {string[]}
 */
export function parseAllowedGroupJids(rawEnv = process.env.ALLOWED_GROUP_JIDS) {
  return String(rawEnv || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Returns merged default and env-configured wake words for group trigger without @mention.
 * @param {string} [rawEnv]
 * @returns {string[]}
 */
export function parseBotWakeWords(rawEnv = process.env.BOT_WAKE_WORDS) {
  const custom = String(rawEnv || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set([...DEFAULT_BOT_WAKE_WORDS, ...custom])];
}

export const wakeWordCache = {
  globalSet: new Set(parseBotWakeWords()),
  groupMap: new Map(),
  userMap: new Map(),
};

/**
 * Replaces the in-memory 3-layer wake-word cache from Supabase rows.
 * @param {Array<{ scope: string, target_id: string|null, word: string }>} rows
 */
export function populateWakeWordCache(rows = []) {
  const nextGlobal = new Set();
  const nextGroup = new Map();
  const nextUser = new Map();

  for (const row of rows || []) {
    const word = String(row?.word || '').trim().toLowerCase();
    if (!word) continue;
    if (row.scope === 'global') {
      nextGlobal.add(word);
    } else if (row.scope === 'group' && row.target_id) {
      if (!nextGroup.has(row.target_id)) nextGroup.set(row.target_id, new Set());
      nextGroup.get(row.target_id).add(word);
    } else if (row.scope === 'user' && row.target_id) {
      if (!nextUser.has(row.target_id)) nextUser.set(row.target_id, new Set());
      nextUser.get(row.target_id).add(word);
    }
  }

  wakeWordCache.globalSet = nextGlobal;
  wakeWordCache.groupMap = nextGroup;
  wakeWordCache.userMap = nextUser;
}

/**
 * Seeds default wake-words if `bot_wake_words` is empty, then reloads cache from Supabase.
 * Falls back safely to env defaults if Supabase table has not been created yet.
 */
export async function refreshWakeWordCache() {
  try {
    await seedDefaultWakeWordsIfEmpty(parseBotWakeWords());
    const rows = await loadAllWakeWords();
    populateWakeWordCache(rows);
    console.log(
      `Wake-word cache dimuat: ${wakeWordCache.globalSet.size} global, ${wakeWordCache.groupMap.size} grup, ${wakeWordCache.userMap.size} user.`
    );
  } catch (error) {
    console.warn(
      `Gagal memuat bot_wake_words dari Supabase (fallback ke default BOT_WAKE_WORDS): ${error.message}`
    );
    wakeWordCache.globalSet = new Set(parseBotWakeWords());
    wakeWordCache.groupMap = new Map();
    wakeWordCache.userMap = new Map();
  }
}

/**
 * Returns combined active wake-words for a group message from globalSet + groupMap + userMap (0 ms).
 * @param {string} [remoteJid]
 * @param {string} [resolvedSenderJid]
 * @returns {string[]}
 */
export function getEffectiveWakeWords(remoteJid = '', resolvedSenderJid = '') {
  const merged = new Set(wakeWordCache.globalSet);
  const groupWords = remoteJid ? wakeWordCache.groupMap.get(remoteJid) : null;
  if (groupWords) {
    for (const w of groupWords) merged.add(w);
  }
  const userWords = resolvedSenderJid ? wakeWordCache.userMap.get(resolvedSenderJid) : null;
  if (userWords) {
    for (const w of userWords) merged.add(w);
  }
  return [...merged];
}

/**
 * Checks whether text/caption contains any configured bot wake word on word boundaries.
 * @param {string} text
 * @param {string[]} [wakeWords]
 * @returns {boolean}
 */
export function hasBotWakeWord(text, wakeWords = parseBotWakeWords()) {
  const cleanText = String(text || '').trim();
  if (!cleanText || !Array.isArray(wakeWords) || wakeWords.length === 0) {
    return false;
  }
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = wakeWords.map(escapeRegex).join('|');
  const regex = new RegExp(`(?:^|[^a-z0-9_])(?:${pattern})(?:$|[^a-z0-9_])`, 'i');
  return regex.test(cleanText);
}

function matchesBotIdentity(candidateJid, botIds) {
  const clean = stripJidDevice(candidateJid);
  if (!clean) return false;
  if (botIds?.botJid && clean === botIds.botJid) return true;
  if (botIds?.botLid && clean === botIds.botLid) return true;

  const userPart = extractJidUserPart(candidateJid);
  if (botIds?.botUserPart && userPart && userPart === botIds.botUserPart) return true;
  if (botIds?.botLidUser && userPart && userPart === botIds.botLidUser) return true;

  if (!clean.endsWith('@lid')) {
    const digits = normalizePhoneNumber(clean);
    if (botIds?.botPhone && digits && digits === botIds.botPhone) return true;
  }

  return false;
}

/**
 * Extracts raw text/caption and `contextInfo` from any supported Baileys message wrapper without downloading media.
 * @param {object} message
 * @returns {{ rawText: string, contextInfo: object|null }}
 */
export function extractRawTextAndContextInfo(message) {
  const content = extractMessageContent(message);
  if (!content) {
    return { rawText: '', contextInfo: null };
  }

  const contentType = getContentType(content);
  const activeNode = contentType ? content[contentType] : null;
  const contextInfo =
    activeNode && typeof activeNode === 'object' ? activeNode.contextInfo || null : null;

  let rawText = '';
  if (contentType === 'conversation') {
    rawText = content.conversation || '';
  } else if (contentType === 'extendedTextMessage') {
    rawText = content.extendedTextMessage?.text || '';
  } else if (activeNode && typeof activeNode === 'object') {
    rawText = activeNode.caption || activeNode.text || '';
  }

  return { rawText, contextInfo };
}

/**
 * Checks whether a group message explicitly mentions/tags the bot, replies to a bot message,
 * or calls the bot using a wake word.
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @param {{ botJid: string, botLid: string, botPhone: string, botUserPart?: string, botLidUser: string }} botIds
 * @param {string[]} [wakeWords]
 * @returns {boolean}
 */
export function isGroupMessageTriggered(msg, botIds, wakeWords = parseBotWakeWords()) {
  const { rawText, contextInfo } = extractRawTextAndContextInfo(msg?.message);

  const mentionedJids = Array.isArray(contextInfo?.mentionedJid)
    ? contextInfo.mentionedJid
    : [];
  const isMentionedInContext = mentionedJids.some((jid) => matchesBotIdentity(jid, botIds));

  const text = String(rawText || '');
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hasPhoneTag =
    Boolean(botIds?.botPhone) &&
    new RegExp(`@${escapeRegex(botIds.botPhone)}(?!\\d)`, 'i').test(text);
  const hasLidTag =
    Boolean(botIds?.botLidUser) &&
    new RegExp(`@${escapeRegex(botIds.botLidUser)}(?!\\d)`, 'i').test(text);

  const isReplyToBot = Boolean(
    contextInfo?.quotedMessage && matchesBotIdentity(contextInfo?.participant, botIds)
  );

  const hasWakeWord = hasBotWakeWord(text, wakeWords);

  return isMentionedInContext || hasPhoneTag || hasLidTag || isReplyToBot || hasWakeWord;
}

/**
 * Extracts quoted/replied message metadata (`stanzaId`, `jid`, `fromMe`, `participant`) if present.
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @param {object} botIds
 * @returns {{ messageId: string, jid: string, fromMe: boolean, participant: string|null, quotedText: string }|null}
 */
export function extractQuotedContext(msg, botIds) {
  const { contextInfo } = extractRawTextAndContextInfo(msg?.message);
  if (!contextInfo?.stanzaId) return null;

  const qMsg = contextInfo.quotedMessage || {};
  const quotedText =
    qMsg.conversation ||
    qMsg.extendedTextMessage?.text ||
    qMsg.imageMessage?.caption ||
    qMsg.documentMessage?.caption ||
    qMsg.videoMessage?.caption ||
    '';

  return {
    messageId: String(contextInfo.stanzaId),
    jid: String(msg?.key?.remoteJid || ''),
    fromMe: matchesBotIdentity(contextInfo.participant, botIds),
    participant: contextInfo.participant ? String(contextInfo.participant) : null,
    quotedText: String(quotedText || '').trim(),
  };
}

/**
 * Resolves group sender phone number, converting `@lid` participants via `participantAlt`,
 * `sock.signalRepository.lidMapping.getPNForLID()`, or `sock.groupMetadata(remoteJid)` fallback.
 * @param {object} sock
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {Promise<string>}
 */
export async function resolveGroupSenderPhone(sock, msg) {
  const key = msg?.key || {};
  const candidates = [key.participant, key.participantAlt].filter(Boolean);
  const directSJid = candidates.find((jid) => String(jid).endsWith('@s.whatsapp.net'));
  if (directSJid) {
    return normalizePhoneNumber(directSJid);
  }

  const lidCandidate = candidates.find((jid) => String(jid).endsWith('@lid'));
  if (!lidCandidate) {
    return extractSenderPhone(key);
  }

  // 1. Try Baileys signalRepository lidMapping
  try {
    const lidMapping = sock?.signalRepository?.lidMapping;
    if (lidMapping && typeof lidMapping.getPNForLID === 'function') {
      const pn =
        (await lidMapping.getPNForLID(lidCandidate)) ||
        (await lidMapping.getPNForLID(stripJidDevice(lidCandidate)));
      if (pn) {
        const normalized = normalizePhoneNumber(pn);
        if (normalized) return normalized;
      }
    }
  } catch {
    // Continue to groupMetadata fallback
  }

  // 2. Fallback: look up participant in sock.groupMetadata(remoteJid)
  try {
    if (key.remoteJid && typeof sock?.groupMetadata === 'function') {
      const meta = await sock.groupMetadata(key.remoteJid);
      const targetLidUser = extractJidUserPart(lidCandidate);
      const matched = (meta?.participants || []).find(
        (p) =>
          (p.lid && extractJidUserPart(p.lid) === targetLidUser) ||
          (p.id && extractJidUserPart(p.id) === targetLidUser)
      );
      if (matched) {
        const pnSource =
          matched.phoneNumber ||
          (matched.id && String(matched.id).endsWith('@s.whatsapp.net') ? matched.id : '') ||
          matched.jid ||
          '';
        const normalized = normalizePhoneNumber(pnSource);
        if (normalized) return normalized;
      }
    }
  } catch {
    // Ignore metadata fetch errors
  }

  return '';
}

/**
 * Strips bot `@<phone>` and `@<lid>` tags from incoming group message text before sending to Gemini.
 * @param {string} text
 * @param {{ botPhone?: string, botLidUser?: string }} botIds
 * @returns {string}
 */
export function stripBotMentions(text, botIds) {
  let cleaned = String(text || '');
  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (botIds?.botPhone) {
    cleaned = cleaned.replace(new RegExp(`@${escapeRegex(botIds.botPhone)}(?!\\d)`, 'gi'), '');
  }
  if (botIds?.botLidUser) {
    cleaned = cleaned.replace(new RegExp(`@${escapeRegex(botIds.botLidUser)}(?!\\d)`, 'gi'), '');
  }
  return cleaned.replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * Serializes message handling per memory scope (`phoneNumber` or `group_<groupJid>`) so turns stay ordered.
 * @param {string} queueKey
 * @param {() => Promise<void>} taskFn
 * @returns {Promise<void>}
 */
function enqueueUserTask(queueKey, taskFn) {
  const prev = userProcessingQueues.get(queueKey) || Promise.resolve();
  const next = prev.then(taskFn).catch((err) => {
    console.error(`Error pada antrean pesan (${queueKey}):`, err);
  });
  userProcessingQueues.set(queueKey, next);
  next.finally(() => {
    if (userProcessingQueues.get(queueKey) === next) {
      userProcessingQueues.delete(queueKey);
    }
  });
  return next;
}

/**
 * Downloads media bytes from an incoming Baileys message as a Buffer.
 * @param {object} sock
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {Promise<Buffer>}
 */
async function downloadIncomingMediaBuffer(sock, msg) {
  return downloadMediaMessage(
    msg,
    'buffer',
    {},
    {
      logger,
      reuploadRequest: sock.updateMediaMessage,
    }
  );
}

/**
 * Resolves a useful MIME type for uploaded documents if WhatsApp reports application/octet-stream.
 * @param {string|undefined|null} rawMime
 * @param {string} fileName
 * @returns {string}
 */
function resolveDocumentMimeType(rawMime, fileName) {
  const clean = String(rawMime || '').trim();
  if (clean && clean !== 'application/octet-stream') {
    return clean;
  }
  const ext = path.extname(fileName || '').toLowerCase();
  return EXT_TO_MIME_MAP[ext] || clean || 'application/octet-stream';
}

/**
 * Extracts text/caption and downloadable media (image, document, or voice note/audio) from a Baileys message.
 * @param {object} sock
 * @param {import('@whiskeysockets/baileys').WAMessage} msg
 * @returns {Promise<{ userText: string, mediaFile: { buffer: Buffer, mimeType: string, originalFileName: string } | null }>}
 */
async function extractIncomingPayload(sock, msg) {
  const content = extractMessageContent(msg.message);
  if (!content) {
    return { userText: '', mediaFile: null };
  }

  const contentType = getContentType(content);

  let userText = '';
  let mediaFile = null;

  if (contentType === 'conversation') {
    userText = content.conversation || '';
  } else if (contentType === 'extendedTextMessage') {
    userText = content.extendedTextMessage?.text || '';
  } else if (contentType === 'documentMessage') {
    const doc = content.documentMessage;
    const originalFileName = doc?.fileName || 'Document';
    const mimeType = resolveDocumentMimeType(doc?.mimetype, originalFileName);
    userText = doc?.caption || '';
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = { buffer, mimeType, originalFileName };
  } else if (contentType === 'imageMessage') {
    const img = content.imageMessage;
    const mimeType = img?.mimetype || 'image/jpeg';
    const baseMime = mimeType.split(';')[0].trim().toLowerCase();
    const ext = IMAGE_EXTENSION_MAP[baseMime] || '.jpg';
    userText = img?.caption || '';
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = {
      buffer,
      mimeType,
      originalFileName: `IMG-${Date.now()}${ext}`,
    };
  } else if (contentType === 'audioMessage') {
    const audio = content.audioMessage;
    const mimeType = audio?.mimetype || 'audio/ogg; codecs=opus';
    const baseMime = mimeType.split(';')[0].trim().toLowerCase();
    const ext = AUDIO_EXTENSION_MAP[baseMime] || '.ogg';
    const prefix = audio?.ptt ? 'PTT' : 'AUD';
    userText = DEFAULT_VN_PROMPT;
    const buffer = await downloadIncomingMediaBuffer(sock, msg);
    mediaFile = {
      buffer,
      mimeType,
      originalFileName: `${prefix}-${Date.now()}${ext}`,
    };
  }

  return { userText: userText.trim(), mediaFile };
}

/**
 * Connects WhatsApp Baileys using Supabase persistent auth state.
 */
async function connectWhatsApp() {
  const { state, saveCreds, clearSession } = await useSupabaseAuthState('main');

  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
  });

  activeSock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\nScan QR WhatsApp berikut untuk login (tersimpan permanen ke Supabase):');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'open') {
      isWaConnected = true;
      console.log('Bot asisten WhatsApp terhubung dan sesi tersinkron dengan Supabase!');
    }

    if (connection === 'close') {
      isWaConnected = false;
      const error = lastDisconnect?.error;
      const statusCode =
        error?.output?.statusCode ??
        (error ? new Boom(error).output?.statusCode : undefined);

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(
        `Koneksi WhatsApp terputus (status: ${statusCode ?? 'unknown'}). ${
          shouldReconnect ? 'Mencoba menghubungkan ulang...' : 'Sesi logged out.'
        }`
      );

      if (shouldReconnect) {
        setTimeout(() => {
          connectWhatsApp().catch((err) => console.error('Gagal reconnect WhatsApp:', err));
        }, 3000);
      } else {
        console.log('Membersihkan sesi Supabase agar bisa scan QR ulang saat restart...');
        await clearSession().catch((err) => console.error('Gagal hapus sesi:', err.message));
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.fromMe) continue;

        const remoteJid = msg.key.remoteJid;
        if (!remoteJid) continue;
        if (remoteJid === 'status@broadcast') continue;

        const isGroup = remoteJid.endsWith('@g.us');
        const botIds = getBotIdentities(sock);

        const senderPhone = isGroup
          ? await resolveGroupSenderPhone(sock, msg)
          : extractSenderPhone(msg.key);
        const resolvedSenderJid = senderPhone ? `${senderPhone}@s.whatsapp.net` : '';

        if (isGroup) {
          const allowedGroups = parseAllowedGroupJids();
          if (allowedGroups.length > 0 && !allowedGroups.includes(remoteJid)) {
            continue;
          }

          const effectiveWakeWords = getEffectiveWakeWords(remoteJid, resolvedSenderJid);
          if (!isGroupMessageTriggered(msg, botIds, effectiveWakeWords)) {
            // Silent Listener: buffer text/caption from registered users without calling Gemini
            if (senderPhone) {
              const passiveUser = await authorizeIncomingUser(senderPhone);
              if (passiveUser) {
                const { rawText } = extractRawTextAndContextInfo(msg.message);
                if (rawText && rawText.trim()) {
                  await appendPassiveGroupMessage({
                    groupJid: remoteJid,
                    senderName: passiveUser.name || msg.pushName || senderPhone,
                    senderJid: resolvedSenderJid,
                    text: rawText,
                  });
                }
              }
            }
            continue;
          }
        }

        if (!senderPhone) {
          if (isGroup) {
            await logActivity({
              phoneNumber: String(msg.key.participant || msg.key.participantAlt || 'unknown'),
              userName: msg.pushName || 'Unknown',
              actionType: 'group_message',
              targetResource: remoteJid,
              status: 'denied',
              details: 'Pengirim di grup tidak memiliki nomor telepon yang dapat dinormalisasi.',
            });
          }
          continue;
        }

        // Layer 1 Door Filter: silently ignore unknown, inactive, or expired users
        const user = await authorizeIncomingUser(senderPhone);
        if (!user) {
          if (isGroup) {
            await logActivity({
              phoneNumber: senderPhone,
              userName: msg.pushName || 'Unknown',
              actionType: 'group_message',
              targetResource: remoteJid,
              status: 'denied',
              details: 'Pengirim di grup tidak terdaftar, nonaktif, atau kadaluarsa di bot_users.',
            });
          }
          continue;
        }

        // Bot ON/OFF schedule check (0 ms in-memory)
        const isSuperAdminSender =
          user.role === 'super_admin' || senderPhone === getSuperAdminPhone();
        if (
          !isBotActiveBySchedule({
            isGroup,
            groupJid: isGroup ? remoteJid : null,
            isSuperAdmin: isSuperAdminSender,
          })
        ) {
          continue;
        }

        const queueKey = isGroup ? `group_${remoteJid}` : user.phone_number;
        const quotedContext = extractQuotedContext(msg, botIds);

        await enqueueUserTask(queueKey, async () => {
          const { userText: rawUserText, mediaFile } = await extractIncomingPayload(sock, msg);
          const userText = isGroup ? stripBotMentions(rawUserText, botIds) : rawUserText;
          if (!userText && !mediaFile) return;

          await sock.sendPresenceUpdate('composing', remoteJid).catch(() => {});

          try {
            const passiveGroupContext = isGroup
              ? await getPassiveGroupContext(remoteJid, 25)
              : [];

            const { replyText, filesToSend } = await processUserMessage({
              user,
              userText,
              mediaFile,
              isGroup,
              groupJid: isGroup ? remoteJid : null,
              quotedContext,
              passiveGroupContext,
            });

            if (replyText) {
              const sentMsg = await sock.sendMessage(remoteJid, { text: replyText }, { quoted: msg });
              await recordSentMessage({ key: sentMsg?.key, text: replyText });
            }

            for (const file of filesToSend) {
              const sentDoc = await sock.sendMessage(
                remoteJid,
                {
                  document: file.buffer,
                  mimetype: file.mimeType,
                  fileName: file.name,
                },
                { quoted: msg }
              );
              await recordSentMessage({ key: sentDoc?.key, text: `[File: ${file.name}]` });
            }
          } catch (error) {
            console.error('Error saat memproses pesan:', error);
            const rawMsg = String(error?.message || 'Terjadi kesalahan internal.');
            let userMessage = `Maaf, proses gagal: ${rawMsg}`;
            if (/503|UNAVAILABLE|high demand/i.test(rawMsg)) {
              userMessage =
                'Maaf, server AI Gemini sedang mengalami lonjakan trafik sementara (503). Coba kirim ulang pesanmu beberapa detik lagi ya.';
            } else if (/429|RESOURCE_EXHAUSTED|quota/i.test(rawMsg)) {
              userMessage =
                'Maaf, batas permintaan AI sementara tercapai (429). Tunggu beberapa detik lalu coba lagi ya.';
            }
            await sock
              .sendMessage(remoteJid, { text: userMessage }, { quoted: msg })
              .catch(() => {});
          } finally {
            await sock.sendPresenceUpdate('paused', remoteJid).catch(() => {});
          }
        });
      } catch (outerError) {
        console.error('Error pada handler messages.upsert:', outerError);
      }
    }
  });
}

/**
 * Bootstraps keep-alive HTTP server, RBAC super_admin seed, memory scheduler, and WhatsApp socket.
 */
async function bootstrap() {
  const acc1Cfg = resolveAccountConfig('acc1');
  const acc2Cfg = resolveAccountConfig('acc2');
  console.log(
    `Google Dual-Account Router: acc1 (${acc1Cfg.hasOAuth ? 'OAuth2 aktif' : 'Service Account/belum lengkap'}), acc2 (${acc2Cfg.hasOAuth ? 'OAuth2 aktif' : 'belum dikonfigurasi'}).`
  );

  startKeepAliveServer({ isWaConnected: () => isWaConnected });

  setAdminNotifier(async (alertText) => {
    const rawAdmin = process.env.MAIN_WA_NUMBER;
    if (!rawAdmin || !activeSock || !isWaConnected) return;
    const adminJid = rawAdmin.includes('@')
      ? rawAdmin
      : `${normalizePhoneNumber(rawAdmin)}@s.whatsapp.net`;
    await activeSock.sendMessage(adminJid, { text: alertText });
  });

  setGroupLister(async () => {
    if (!activeSock || !isWaConnected) {
      throw new Error('WhatsApp belum terhubung.');
    }
    const groupsMap = await activeSock.groupFetchAllParticipating();
    return Object.values(groupsMap || {})
      .map((group) => ({
        jid: group.id,
        subject: group.subject || '(Tanpa Nama)',
        participantsCount: Array.isArray(group.participants) ? group.participants.length : 0,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
  });

  setWaMessageHandlers({
    sendMessage: async ({ targetJid, text }) => {
      if (!activeSock || !isWaConnected) {
        throw new Error('WhatsApp belum terhubung.');
      }
      const sent = await activeSock.sendMessage(targetJid, { text });
      await recordSentMessage({ key: sent?.key, text });
      return sent;
    },
    editMessage: async ({ key, text }) => {
      if (!activeSock || !isWaConnected) {
        throw new Error('WhatsApp belum terhubung.');
      }
      const sent = await activeSock.sendMessage(key.remoteJid, { text, edit: key });
      await updateSentMessageText(key.id, key.remoteJid, text);
      return sent;
    },
    deleteMessage: async ({ key }) => {
      if (!activeSock || !isWaConnected) {
        throw new Error('WhatsApp belum terhubung.');
      }
      const sent = await activeSock.sendMessage(key.remoteJid, { delete: key });
      await removeSentMessage(key.id, key.remoteJid);
      return sent;
    },
  });

  setWakeWordRefresher(refreshWakeWordCache);

  await ensureSuperAdminSeeded();
  await Promise.all([refreshWakeWordCache(), refreshScheduleCache()]);
  startMemoryScheduler();
  await connectWhatsApp();
}

const currentFilePath = fileURLToPath(import.meta.url);
const entryFilePath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectRun =
  process.platform === 'win32'
    ? currentFilePath.toLowerCase() === entryFilePath.toLowerCase()
    : currentFilePath === entryFilePath;

if (isDirectRun) {
  bootstrap().catch((error) => {
    console.error('Fatal error saat menjalankan aplikasi:', error);
    process.exit(1);
  });
}
