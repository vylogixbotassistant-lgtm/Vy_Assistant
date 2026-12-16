import 'dotenv/config';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GoogleGenAI, Type } from '@google/genai';
import {
  extractGoogleResourceId,
  getAccountTag,
  isAccountConfigured,
  normalizeGoogleAccount,
  runWithAccountFallback,
} from './googleAuth.js';
import {
  appendSheetRow,
  checkSheetAccess,
  createSheetTab,
  createSpreadsheet,
  deleteSheetRow,
  listSheetTabs,
  readSheetRows,
  updateSheetRow,
} from './googleSheets.js';
import {
  checkDriveAccess,
  createDriveFolder,
  downloadDriveFileBuffer,
  readDriveFileContent,
  renameDriveFile,
  searchDriveFiles,
  searchMemberDriveFiles,
  shareDriveResource,
  trashDriveFile,
  uploadDriveFileBuffer,
} from './googleDrive.js';
import {
  GROUP_CHAT_LIMIT,
  cleanupMemoryData,
  ensureMemoryCompaction,
  getDatabaseMemoryStats,
  getMemoryContext,
  getTodayChatHistory,
  saveChatMessage,
  saveUserFact,
} from '../memoryManager.js';
import {
  getBotSchedules,
  refreshScheduleCache,
  resetBotSchedule,
  upsertBotSchedule,
} from './scheduleManager.js';
import { getTokenUsageStats, logTokenUsage } from './tokenTracker.js';
import {
  addWakeWord,
  clearWakeWordScope,
  enforceMemberSandbox,
  grantMemberAccess,
  listMembersAndLogs,
  listWakeWords,
  lockdownAllMembers,
  logActivity,
  normalizePhoneNumber,
  removeWakeWord,
  revokeMemberAccess,
} from '../accessControl.js';
import { getPassiveGroupContext } from './groupContextBuffer.js';
import { findSentMessageKey, listSentMessages } from './waMessageStore.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL_NAME = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const MAX_TOOL_ITERATIONS = 8;
const MAX_INLINE_MEDIA_BYTES = 18 * 1024 * 1024;
const RETRY_DELAYS_MS = [1200, 2500];

function isTransientGeminiError(error) {
  const status = Number(error?.status || error?.code || 0);
  if (status === 429 || status === 500 || status === 503) return true;
  const msg = String(error?.message || '');
  return /503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded/i.test(msg);
}

async function generateContentWithRetry(params) {
  let lastError;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_DELAYS_MS.length && isTransientGeminiError(error)) {
        const waitMs = RETRY_DELAYS_MS[attempt];
        console.warn(
          `Gemini API sementara sibuk (percobaan ${attempt + 1}), mencoba ulang dalam ${waitMs}ms...`
        );
        await delay(waitMs);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

let groupLister = null;
let waMessageHandlers = null;
let wakeWordRefresher = null;

export function setGroupLister(listerFn) {
  groupLister = typeof listerFn === 'function' ? listerFn : null;
}

/**
 * Registers a callback to reload in-memory wake-word cache from Supabase in real time.
 * @param {() => Promise<void>} refresherFn
 */
export function setWakeWordRefresher(refresherFn) {
  wakeWordRefresher = typeof refresherFn === 'function' ? refresherFn : null;
}

/**
 * Registers WhatsApp send/edit/delete handlers powered by active Baileys socket.
 * @param {{ sendMessage: Function, editMessage: Function, deleteMessage: Function }} handlers
 */
export function setWaMessageHandlers(handlers) {
  waMessageHandlers = handlers && typeof handlers === 'object' ? handlers : null;
}

const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'application/json': '.json',
};

// --- Tool Declarations ---

const FACT_TOOL = {
  name: 'save_user_fact',
  description:
    'Menyimpan fakta atau preferensi jangka panjang penting milik user ke memori inti permanen (user_facts).',
  parameters: {
    type: Type.OBJECT,
    properties: {
      fact_key: {
        type: Type.STRING,
        description:
          'Kunci fakta singkat dan unik, contoh: "panggilan_favorit", "format_laporan", "lokasi_domisili".',
      },
      fact_value: {
        type: Type.STRING,
        description: 'Nilai fakta yang ingin diingat secara permanen.',
      },
    },
    required: ['fact_key', 'fact_value'],
  },
};

const ACCOUNT_PARAM = {
  type: Type.STRING,
  enum: ['acc1', 'acc2'],
  description:
    "Target akun Google: 'acc1' untuk Akun Utama (400 GB), 'acc2' untuk Akun Kedua (5 GB).",
};

const SPREADSHEET_ID_PARAM = {
  type: Type.STRING,
  description:
    'Opsional: ID atau URL Google Sheets jika user mengirim link/ID spesifik di chat. Kosongkan untuk memakai sheet default milik akun.',
};

const SHEET_TOOLS = [
  {
    name: 'append_sheet_row',
    description:
      'Menambahkan satu baris data baru ke tab tertentu pada Google Sheets milik user.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description:
            'Nama tab tujuan atau range kolom di Google Sheet, contoh: "Keuangan", "Catatan", atau "Keuangan!A:E".',
        },
        values: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Daftar nilai tiap kolom dalam 1 baris secara berurutan sebagai array of strings.',
        },
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
      required: ['tabName', 'values'],
    },
  },
  {
    name: 'read_sheet_rows',
    description:
      'Membaca baris data dari tab/range tertentu pada Google Sheets beserta nomor baris aslinya (Row 2: [...], dst.). Wajib dipanggil sebelum update_sheet_row atau delete_sheet_row.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        range: {
          type: Type.STRING,
          description: 'Range A1 notation yang ingin dibaca, contoh: "Keuangan!A1:E50".',
        },
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
      required: ['range'],
    },
  },
  {
    name: 'delete_sheet_row',
    description:
      'Menghapus satu baris pada Google Sheets berdasarkan nomor baris 1-indexed (rowNumber >= 2). Pastikan sudah memverifikasi nomor baris via read_sheet_rows terlebih dahulu.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description: 'Nama tab sheet tujuan, contoh: "Keuangan" atau "Catatan".',
        },
        rowNumber: {
          type: Type.INTEGER,
          description: 'Nomor baris 1-indexed yang akan dihapus (wajib >= 2 agar header aman).',
        },
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
      required: ['tabName', 'rowNumber'],
    },
  },
  {
    name: 'update_sheet_row',
    description:
      'Memperbarui isi baris tertentu pada Google Sheets berdasarkan nomor baris 1-indexed. Pastikan sudah memverifikasi nomor baris via read_sheet_rows terlebih dahulu.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tabName: {
          type: Type.STRING,
          description: 'Nama tab sheet tujuan, contoh: "Keuangan" atau "Catatan".',
        },
        rowNumber: {
          type: Type.INTEGER,
          description: 'Nomor baris 1-indexed yang akan diperbarui.',
        },
        values: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            'Daftar nilai kolom pengganti untuk baris tersebut secara berurutan sebagai array of strings.',
        },
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
      required: ['tabName', 'rowNumber', 'values'],
    },
  },
  {
    name: 'create_spreadsheet',
    description:
      'Membuat file Google Spreadsheet baru di akun Google tertentu (acc1 = 400 GB, acc2 = 5 GB) beserta daftar nama tab awal jika diminta.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: 'Judul file Google Spreadsheet baru.',
        },
        tab_names: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Daftar nama tab awal opsional, misal ["Proyek", "Biaya"].',
        },
        account: ACCOUNT_PARAM,
      },
      required: ['title'],
    },
  },
  {
    name: 'check_google_access',
    description:
      'Mengecek status koneksi, email, kuota penyimpanan (400 GB vs 5 GB), dan akses Google Drive serta Google Sheets pada acc1 dan acc2.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        account: ACCOUNT_PARAM,
        spreadsheetId: SPREADSHEET_ID_PARAM,
        folderId: {
          type: Type.STRING,
          description: 'Opsional: ID atau URL folder Google Drive yang ingin dicek aksesnya.',
        },
      },
    },
  },
];

const ADMIN_TOOLS = [
  {
    name: 'grant_member_access',
    description:
      'Memberikan atau memperbarui akses Google Drive terbatas (sandbox) untuk member/tamu baru di bot_users.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        phone_number: {
          type: Type.STRING,
          description: 'Nomor HP/WA member (misal "08123456789" atau "628123456789").',
        },
        name: {
          type: Type.STRING,
          description: 'Nama panggilan member.',
        },
        folder_name_or_id: {
          type: Type.STRING,
          description:
            'Nama folder baru/existing di dalam Drive (misal "Referensi Artikel") atau Google Drive Folder ID/URL.',
        },
        account: ACCOUNT_PARAM,
        can_view: {
          type: Type.BOOLEAN,
          description: 'Izinkan melihat, mencari, membaca, dan mengunduh file (default true).',
        },
        can_upload: {
          type: Type.BOOLEAN,
          description: 'Izinkan mengunggah file ke folder tersebut (default true).',
        },
        can_edit: {
          type: Type.BOOLEAN,
          description: 'Izinkan mengubah/rename file di folder tersebut (default false).',
        },
        can_delete: {
          type: Type.BOOLEAN,
          description: 'Izinkan menghapus (memindahkan ke trash) file di folder tersebut (default false).',
        },
        duration_hours: {
          type: Type.NUMBER,
          description:
            'Durasi masa berlaku akses dalam jam (misal 72 untuk 3 hari). Kosongkan/null jika tanpa batas waktu.',
        },
      },
      required: ['phone_number', 'name', 'folder_name_or_id'],
    },
  },
  {
    name: 'revoke_member_access',
    description:
      'Mencabut akses member tertentu (set is_active = false) berdasarkan nomor HP atau nama.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        phone_number_or_name: {
          type: Type.STRING,
          description: 'Nomor HP atau nama member yang aksesnya ingin dicabut.',
        },
      },
      required: ['phone_number_or_name'],
    },
  },
  {
    name: 'lockdown_all_members',
    description:
      'Tombol darurat untuk menonaktifkan seluruh user ber-role member sekaligus (is_active = false).',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'list_members_and_logs',
    description:
      'Menampilkan daftar seluruh member (status aktif, sisa masa aktif, izin aksi, folder Drive) serta 10 log aktivitas terakhir.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'list_sheet_tabs',
    description:
      'Membaca daftar seluruh nama tab/sheet pada Google Spreadsheet default akun atau ID/URL spesifik.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
    },
  },
  {
    name: 'create_sheet_tab',
    description:
      'Membuat tab/sheet baru pada Google Spreadsheet dan mengisi baris header pertama.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        tab_name: {
          type: Type.STRING,
          description: 'Nama tab baru yang ingin dibuat.',
        },
        headers_array: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Daftar judul kolom pada baris pertama tab baru.',
        },
        spreadsheetId: SPREADSHEET_ID_PARAM,
        account: ACCOUNT_PARAM,
      },
      required: ['tab_name'],
    },
  },
];

const LIST_GROUPS_TOOL = {
  name: 'list_joined_groups',
  description:
    'Menampilkan daftar grup WhatsApp tempat bot tergabung beserta nama grup, Group JID (@g.us), dan jumlah anggota (khusus Super Admin di chat pribadi).',
  parameters: {
    type: Type.OBJECT,
    properties: {},
  },
};

const SEND_WA_MESSAGE_TOOL = {
  name: 'send_whatsapp_message',
  description:
    'Mengirim pesan teks WhatsApp langsung ke Group JID (@g.us) atau nomor WhatsApp tujuan tanpa perlu di-tag di grup (khusus Super Admin di chat pribadi).',
  parameters: {
    type: Type.OBJECT,
    properties: {
      target: {
        type: Type.STRING,
        description:
          'JID grup (@g.us dari list_joined_groups), JID WA (@s.whatsapp.net), atau nomor HP tujuan (misal 08123456789 / 628123456789).',
      },
      text: {
        type: Type.STRING,
        description: 'Isi pesan teks yang akan dikirim.',
      },
    },
    required: ['target', 'text'],
  },
};

const WA_MANAGE_TOOLS = [
  {
    name: 'edit_whatsapp_message',
    description:
      'Mengedit pesan WhatsApp yang sebelumnya dikirim bot (baik lewat reply langsung di grup maupun perintah dari chat pribadi).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        new_text: {
          type: Type.STRING,
          description: 'Teks baru pengganti isi pesan sebelumnya.',
        },
        message_id: {
          type: Type.STRING,
          description:
            'ID pesan yang akan diedit. Opsional jika user me-reply langsung pesan target; bisa diambil dari list_sent_messages.',
        },
        target_jid: {
          type: Type.STRING,
          description:
            'JID chat/grup tujuan (@g.us atau @s.whatsapp.net). Opsional jika me-reply pesan target.',
        },
      },
      required: ['new_text'],
    },
  },
  {
    name: 'delete_whatsapp_message',
    description:
      'Menghapus/menarik pesan WhatsApp (for everyone) berdasarkan reply langsung atau ID pesan dari list_sent_messages.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        message_id: {
          type: Type.STRING,
          description: 'ID pesan yang akan dihapus. Opsional jika user me-reply pesan target.',
        },
        target_jid: {
          type: Type.STRING,
          description: 'JID chat/grup tujuan (@g.us atau @s.whatsapp.net).',
        },
        from_me: {
          type: Type.BOOLEAN,
          description:
            'True jika menghapus pesan milik bot (default true), false jika admin menghapus pesan anggota lain di grup.',
        },
        participant: {
          type: Type.STRING,
          description: 'JID/LID pengirim asli pesan jika from_me=false di dalam grup.',
        },
      },
    },
  },
  {
    name: 'list_sent_messages',
    description:
      'Menampilkan daftar pesan terakhir yang pernah dikirim bot (id, remoteJid, teks, waktu) untuk keperluan edit atau hapus pesan.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        target_jid: {
          type: Type.STRING,
          description: 'Opsional: filter berdasarkan JID grup (@g.us) atau nomor tujuan.',
        },
        limit: {
          type: Type.INTEGER,
          description: 'Jumlah maksimal riwayat pesan yang ditampilkan (default 10, maks 25).',
        },
      },
    },
  },
];

const MANAGE_WAKE_WORDS_TOOL = {
  name: 'manage_wake_words',
  description:
    'Mengelola kata pemicu (wake-words) bot secara granular pada 3 lapis: global, group (@g.us), atau user (628xxx@s.whatsapp.net) di Supabase dan langsung me-refresh cache bot.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      action: {
        type: Type.STRING,
        format: 'enum',
        enum: ['list', 'add', 'remove', 'clear_scope'],
        description: 'Aksi: list, add, remove, atau clear_scope.',
      },
      scope: {
        type: Type.STRING,
        format: 'enum',
        enum: ['global', 'group', 'user'],
        description: 'Lapis scope aturan: global, group, atau user.',
      },
      target_id: {
        type: Type.STRING,
        description:
          'Opsional untuk global; wajib untuk group (JID @g.us dari list_joined_groups) atau user (nomor HP / @s.whatsapp.net dari list_members_and_logs).',
      },
      word: {
        type: Type.STRING,
        description: 'Kata pemicu (wajib untuk action add dan remove).',
      },
    },
    required: ['action'],
  },
};

const GET_GROUP_RECAP_TOOL = {
  name: 'get_group_chat_recap',
  description:
    'Membaca isi rolling buffer percakapan grup terbaru (maks 60 pesan terakhir yang disimpan secara pasif) untuk merangkum/merekap obrolan grup dari chat pribadi.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      group_jid: {
        type: Type.STRING,
        description: 'Group JID (@g.us) target dari list_joined_groups.',
      },
      limit: {
        type: Type.INTEGER,
        description: 'Jumlah pesan terakhir yang diambil (default 30, maks 60).',
      },
    },
    required: ['group_jid'],
  },
};

const MANAGE_BOT_SCHEDULE_TOOL = {
  name: 'manage_bot_schedule',
  description:
    'Mengatur jadwal ON/OFF otomatis bot (global atau per grup @g.us) zona WIB agar bot aktif/pause sesuai jam yang ditentukan lewat obrolan.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      action: {
        type: Type.STRING,
        format: 'enum',
        enum: ['get', 'set', 'reset'],
        description: 'Aksi: get (lihat jadwal), set (atur/ubah jadwal), reset (kembali selalu aktif).',
      },
      scope: {
        type: Type.STRING,
        format: 'enum',
        enum: ['global', 'group'],
        description: 'Target scope jadwal: global atau group.',
      },
      target_id: {
        type: Type.STRING,
        description: 'Wajib diisi Group JID (@g.us) bila scope adalah group.',
      },
      is_enabled: {
        type: Type.BOOLEAN,
        description: 'True = bot aktif (mengikuti jam jika diisi), False = matikan/pause bot.',
      },
      active_start: {
        type: Type.STRING,
        description: 'Jam mulai aktif format HH:MM WIB (misal "07:00"). Kosongkan jika tanpa batas jam.',
      },
      active_end: {
        type: Type.STRING,
        description: 'Jam selesai aktif format HH:MM WIB (misal "22:00"). Kosongkan jika tanpa batas jam.',
      },
      allow_super_admin: {
        type: Type.BOOLEAN,
        description: 'True = Super Admin tetap dilayani di jam OFF agar tetap bisa kontrol bot (default true).',
      },
    },
    required: ['action'],
  },
};

const MANAGE_MEMORY_DB_TOOL = {
  name: 'manage_memory_database',
  description:
    'Mengecek jumlah baris & kapasitas tabel database memori di Supabase atau membersihkan/menghapus riwayat lama (chat_messages, memory_summaries, activity_logs, token_usage_logs).',
  parameters: {
    type: Type.OBJECT,
    properties: {
      action: {
        type: Type.STRING,
        format: 'enum',
        enum: ['stats', 'cleanup'],
        description: 'stats = cek jumlah baris tabel; cleanup = hapus data lama.',
      },
      target: {
        type: Type.STRING,
        format: 'enum',
        enum: ['chat_messages', 'memory_summaries', 'activity_logs', 'token_usage_logs', 'all_old'],
        description: 'Tabel target yang dibersihkan saat action=cleanup.',
      },
      older_than_days: {
        type: Type.INTEGER,
        description: 'Hapus data yang lebih tua dari N hari (misal 7 atau 30; 0 untuk hapus semua pada target).',
      },
      phone_number: {
        type: Type.STRING,
        description: 'Opsional: filter nomor HP (628xxx) atau group_<jid> tertentu saja.',
      },
    },
    required: ['action'],
  },
};

const GET_TOKEN_USAGE_TOOL = {
  name: 'get_token_usage_stats',
  description:
    'Melihat laporan pemakaian token Gemini API (prompt, output, total request, per operasi & per user) dari Supabase.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      period: {
        type: Type.STRING,
        format: 'enum',
        enum: ['today', 'week', 'month', 'all'],
        description: 'Rentang waktu laporan: today, week, month, atau all (default today).',
      },
      phone_number: {
        type: Type.STRING,
        description: 'Opsional: filter pemakaian untuk nomor HP tertentu.',
      },
    },
  },
};

function buildDriveTools(isSuperAdmin) {
  return [
    {
      name: 'search_drive_files',
      description: isSuperAdmin
        ? 'Mencari file di Google Drive pada acc1 (400 GB), acc2 (5 GB), atau otomatis mencari di kedua akun bila parameter account tidak diisi.'
        : 'Mencari file di dalam folder Drive yang diizinkan untuk Anda berdasarkan kecocokan nama atau isi file.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          keyword: {
            type: Type.STRING,
            description:
              'Kata kunci pencarian nama atau isi file. Gunakan string kosong "" untuk melihat daftar file terbaru.',
          },
          ...(isSuperAdmin
            ? {
                account: ACCOUNT_PARAM,
                folderId: {
                  type: Type.STRING,
                  description:
                    'Opsional: ID atau URL folder Google Drive spesifik jika user menyebut link/ID folder.',
                },
              }
            : {}),
        },
        required: ['keyword'],
      },
    },
    {
      name: 'read_drive_file_content',
      description:
        'Mengintip dan membaca isi file di Google Drive berdasarkan fileId atau URL file (Google Docs, Sheets, teks/CSV/JSON, PDF, gambar).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID atau URL file Google Drive.',
          },
          ...(isSuperAdmin ? { account: ACCOUNT_PARAM } : {}),
        },
        required: ['fileId'],
      },
    },
    {
      name: 'send_drive_file_to_wa',
      description:
        'Mengunduh file dari Google Drive berdasarkan fileId atau URL agar dikirimkan ke chat WhatsApp user.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID atau URL file Google Drive.',
          },
          ...(isSuperAdmin ? { account: ACCOUNT_PARAM } : {}),
        },
        required: ['fileId'],
      },
    },
    {
      name: 'upload_wa_file_to_drive',
      description:
        'Mengunggah file, foto, PDF, atau voice note yang dikirim user pada pesan WhatsApp saat ini ke Google Drive (acc1 = 400 GB, acc2 = 5 GB).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          targetFileName: {
            type: Type.STRING,
            description:
              'Nama file tujuan di Google Drive lengkap dengan ekstensinya, contoh: "Struk_Belanja_2026-12-13.jpg".',
          },
          ...(isSuperAdmin
            ? {
                account: ACCOUNT_PARAM,
                subfolderName: {
                  type: Type.STRING,
                  description:
                    'Nama subfolder opsional di dalam Drive akun target. Jika belum ada akan dibuatkan otomatis.',
                },
                targetFolderId: {
                  type: Type.STRING,
                  description:
                    'Opsional: ID atau URL folder Drive tujuan spesifik jika user memberikan link/ID folder.',
                },
              }
            : {}),
        },
        required: [],
      },
    },
    {
      name: 'rename_drive_file',
      description: 'Mengubah nama file Google Drive berdasarkan fileId atau URL.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          fileId: {
            type: Type.STRING,
            description: 'ID atau URL file Google Drive yang ingin diubah namanya.',
          },
          newName: {
            type: Type.STRING,
            description: 'Nama file baru lengkap dengan ekstensi jika ada.',
          },
          ...(isSuperAdmin ? { account: ACCOUNT_PARAM } : {}),
        },
        required: ['fileId', 'newName'],
      },
    },
    ...(isSuperAdmin
      ? [
          {
            name: 'create_drive_folder',
            description:
              'Membuat folder baru di Google Drive pada akun target (acc1 = 400 GB atau acc2 = 5 GB).',
            parameters: {
              type: Type.OBJECT,
              properties: {
                folderName: {
                  type: Type.STRING,
                  description: 'Nama folder baru yang akan dibuat.',
                },
                parentFolderId: {
                  type: Type.STRING,
                  description:
                    'Opsional: ID atau URL folder induk. Kosongkan untuk membuat di dalam folder default/root akun.',
                },
                account: ACCOUNT_PARAM,
              },
              required: ['folderName'],
            },
          },
          {
            name: 'share_drive_file',
            description:
              'Membagikan akses file atau folder Google Drive kepada alamat email tertentu.',
            parameters: {
              type: Type.OBJECT,
              properties: {
                fileId: {
                  type: Type.STRING,
                  description: 'ID atau URL file/folder Google Drive yang akan dibagikan.',
                },
                email: {
                  type: Type.STRING,
                  description: 'Alamat email Google penerima akses.',
                },
                role: {
                  type: Type.STRING,
                  enum: ['reader', 'writer', 'commenter'],
                  description: 'Peran akses: reader (lihat), commenter (komentar), atau writer (edit).',
                },
                account: ACCOUNT_PARAM,
              },
              required: ['fileId', 'email'],
            },
          },
        ]
      : [
          {
            name: 'delete_drive_file',
            description:
              'Memindahkan file di folder sandbox member ke trash Google Drive (memerlukan izin can_delete).',
            parameters: {
              type: Type.OBJECT,
              properties: {
                fileId: {
                  type: Type.STRING,
                  description: 'ID file Google Drive yang akan dihapus (dipindahkan ke trash).',
                },
              },
              required: ['fileId'],
            },
          },
        ]),
  ];
}

function normalizeMimeType(mimeType) {
  return String(mimeType || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function isInlineDataSupported(baseMime) {
  return (
    baseMime.startsWith('image/') ||
    baseMime.startsWith('audio/') ||
    baseMime === 'application/pdf' ||
    baseMime.startsWith('text/')
  );
}

function resolveUploadFileName(requestedName, originalFileName, baseMime) {
  const sanitized = String(requestedName || originalFileName || 'file')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();

  const fallbackExt = path.extname(originalFileName || '') || MIME_TO_EXT[baseMime] || '';
  if (!path.extname(sanitized) && fallbackExt) {
    return `${sanitized}${fallbackExt}`;
  }
  return sanitized;
}

function formatMemorySection(memoryCtx) {
  const lines = ['Memori Jangka Panjang & Ringkasan Riwayat User Ini:'];

  if (memoryCtx.facts.length > 0) {
    lines.push('- Fakta Permanen (user_facts):');
    for (const f of memoryCtx.facts) {
      lines.push(`  • ${f.fact_key}: ${f.fact_value}`);
    }
  } else {
    lines.push('- Fakta Permanen: (belum ada fakta tersimpan)');
  }

  if (memoryCtx.daily.length > 0) {
    lines.push('- Ringkasan Harian Terakhir (maks 7 hari):');
    for (const d of memoryCtx.daily) {
      lines.push(`  [${d.period_key}]\n  ${d.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  if (memoryCtx.weekly.length > 0) {
    lines.push('- Ringkasan Mingguan Terbaru:');
    for (const w of memoryCtx.weekly) {
      lines.push(`  [${w.period_key}]\n  ${w.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  if (memoryCtx.monthly.length > 0) {
    lines.push('- Ringkasan Bulanan Terbaru:');
    for (const m of memoryCtx.monthly) {
      lines.push(`  [${m.period_key}]\n  ${m.summary_text.replace(/\n/g, '\n  ')}`);
    }
  }

  return lines.join('\n');
}

export function getActiveToolDeclarations({ isSuperAdmin, isGroup }) {
  if (isGroup) {
    // In public groups, strictly disable Sheets, Admin, group-listing, send_whatsapp_message, wake-word mgmt, recap, and personal fact tools.
    return isSuperAdmin
      ? [...buildDriveTools(true), ...WA_MANAGE_TOOLS]
      : [...buildDriveTools(false)];
  }
  return isSuperAdmin
    ? [
        ...SHEET_TOOLS,
        ...buildDriveTools(true),
        FACT_TOOL,
        ...ADMIN_TOOLS,
        LIST_GROUPS_TOOL,
        SEND_WA_MESSAGE_TOOL,
        ...WA_MANAGE_TOOLS,
        MANAGE_WAKE_WORDS_TOOL,
        GET_GROUP_RECAP_TOOL,
        MANAGE_BOT_SCHEDULE_TOOL,
        MANAGE_MEMORY_DB_TOOL,
        GET_TOKEN_USAGE_TOOL,
      ]
    : [...buildDriveTools(false), FACT_TOOL];
}

export function buildSystemInstruction(user, memoryCtx, { isGroup = false, groupJid = null } = {}) {
  const nowWib = new Intl.DateTimeFormat('id-ID', {
    dateStyle: 'full',
    timeStyle: 'short',
    timeZone: 'Asia/Jakarta',
  }).format(new Date());

  const todayIso = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
  }).format(new Date());

  const groupPrivacyNotice = isGroup
    ? [
        '',
        'KONTEKS GRUP WHATSAPP PUBLIK & ISOLASI PRIVASI (WAJIB DIPATUHI):',
        `- Kamu sedang berada di dalam grup WhatsApp publik (Group JID: ${groupJid || '-'}), dan sedang merespons pesan dari "${user.name || user.phone_number}" (role: ${user.role}).`,
        '- DILARANG KERAS menyebutkan, membocorkan, atau mengarang data pribadi admin, catatan keuangan, isi Google Sheets, daftar member, riwayat chat pribadi, maupun fakta/memori jangka panjang milik Super Admin di dalam grup ini.',
        '- Tool Google Sheets, manajemen admin/member, daftar grup, dan save_user_fact dinonaktifkan selama di dalam grup demi menjaga kerahasiaan data pribadi admin.',
      ]
    : [];

  const memoryBlock = isGroup ? '' : formatMemorySection(memoryCtx);

  if (user.role !== 'super_admin') {
    return [
      `Kamu adalah asisten WhatsApp yang membantu ${user.name} mengakses ruang kerja Google Drive khusus miliknya.`,
      `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
      ...groupPrivacyNotice,
      '',
      'Gaya komunikasi:',
      '- Gunakan Bahasa Indonesia yang ramah, santai, profesional, to-the-point, dan mudah dibaca di WhatsApp.',
      '',
      'Hak Akses & Batasan Sandbox Anda (WAJIB DIPATUHI):',
      `- Folder Drive yang diizinkan: "${user.allowed_drive_folder_name || 'Folder Khusus'}" (ID: ${user.allowed_drive_folder_id || '-'}).`,
      `- Izin aksi aktif: view/download=${Boolean(user.can_view)}, upload=${Boolean(user.can_upload)}, edit/rename=${Boolean(user.can_edit)}, delete=${Boolean(user.can_delete)}.`,
      '- Anda hanya boleh mengelola file di dalam folder sandbox tersebut.',
      '- Anda TIDAK memiliki akses ke Google Sheets, Drive lain, data user lain, maupun perintah admin.',
      '',
      'Kemampuan Multimodal & Auto-Rename:',
      '- Dengarkan Voice Note (audio/*), analisis gambar (image/*) dan dokumen PDF secara langsung.',
      '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]` dan user meminta simpan/upload ke Drive, LANGSUNG panggil tool `upload_wa_file_to_drive` (abaikan riwayat kegagalan lama di chat sebelumnya).',
      '- Saat upload dengan nama bawaan generik (IMG-..., AUD-..., PTT-..., Document), ganti dengan nama file yang rapi dan deskriptif dengan ekstensi asli.',
      ...(isGroup
        ? []
        : [
            '- Gunakan save_user_fact bila user menyampaikan preferensi atau fakta penting miliknya sendiri.',
          ]),
      ...(memoryBlock ? ['', memoryBlock] : []),
    ].join('\n');
  }

  if (isGroup) {
    return [
      `Kamu adalah asisten WhatsApp yang merespons ${user.name || 'Zaqi'} (Super Admin) di dalam grup WhatsApp.`,
      `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
      ...groupPrivacyNotice,
      '',
      'Gaya komunikasi:',
      '- Gunakan Bahasa Indonesia yang ramah, ringkas, sopan, profesional, dan nyaman dibaca di grup WhatsApp.',
      '- Saat menampilkan hasil pencarian Drive, sertakan nama file beserta fileId secara ringkas bila diperlukan.',
      '',
      'Kemampuan Multimodal & Google Drive di Grup:',
      '- Dengarkan Voice Note (audio/*), analisis gambar (image/*) serta dokumen PDF/teks sesuai kebutuhan diskusi grup.',
      '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]` dan user meminta simpan/upload ke Drive, LANGSUNG panggil tool `upload_wa_file_to_drive`.',
      '- Routing Dual-Account Google: `account: "acc1"` ([Akun Utama] 400 GB) untuk kuliah/penelitian/tugas kelompok/catatan utama; `account: "acc2"` ([Akun Kedua] 5 GB) untuk proyek kedua/freelance/cadangan. Selalu sertakan label `[Akun Utama]` atau `[Akun Kedua]` pada balasan sukses Drive.',
      '- Manajemen Pesan WA: Jika Super Admin me-reply pesan dan meminta mengedit/menghapusnya, gunakan `edit_whatsapp_message` atau `delete_whatsapp_message` (atau cek `list_sent_messages`).',
      '- JANGAN PERNAH menghapus file Google Drive secara permanen.',
      '- Jangan mengarang isi file, ID file, atau link. Selalu verifikasi melalui tool Drive bila diminta.',
    ].join('\n');
  }

  return [
    `Kamu adalah asisten pribadi serba bisa untuk ${user.name || 'Zaqi'} (Super Admin) via WhatsApp.`,
    `Waktu saat ini (WIB): ${nowWib} (tanggal ISO: ${todayIso}).`,
    '',
    'Gaya komunikasi:',
    '- Gunakan Bahasa Indonesia yang santai, adaptif, to-the-point, dan cerdas layaknya rekan kerja teknis yang cekatan.',
    '- Format balasan rapi dan ringkas agar nyaman dibaca di layar WhatsApp.',
    '- Saat menampilkan hasil pencarian Drive, sertakan nama file beserta fileId dan label akunnya.',
    '- WAJIB: Pada setiap balasan sukses untuk aksi Google Drive atau Google Sheets, sertakan label singkat akun yang dipakai (`[Akun Utama]` untuk 400 GB atau `[Akun Kedua]` untuk 5 GB) sesuai `accountTag` hasil tool.',
    '',
    'Kemampuan Multimodal (Voice Note, Foto/Vision, PDF/Dokumen):',
    '- Voice Note (audio/*): Dengarkan langsung isi audio/VN yang dikirim user dan langsung jalankan perintah di dalamnya.',
    '- Foto/Vision & PDF: Analisis gambar (struk belanja, nota, catatan, screenshot) maupun isi PDF/teks secara langsung.',
    '',
    'Dual-Account Google Router (`acc1` = 400 GB dan `acc2` = 5 GB):',
    '- `acc1` ([Akun Utama] - kapasitas 400 GB): Gunakan saat user menyebut "akun utama", "akun 1", "400 gb", atau sebagai default untuk kuliah, penelitian, jadwal, dan catatan utama.',
    '- `acc2` ([Akun Kedua] - kapasitas 5 GB): Gunakan saat user menyebut "akun kedua", "akun 2", "5 gb", "akun baru", "cadangan", atau proyek freelance/sekunder.',
    '- Pencarian Lintas Akun: Saat user meminta mencari file (`search_drive_files`) tanpa menyebut akun spesifik, kosongkan parameter `account` agar sistem otomatis mencari di KEDUA Drive (`acc1` dan `acc2`) sekaligus.',
    '- Jangan mengulang alasan error lama dari riwayat chat sebelumnya jika kredensial OAuth2 sudah diperbarui—selalu jalankan tool langsung untuk memverifikasi kondisi terbaru.',
    '- URL/ID Dinamis: Jika user mengirim URL atau ID Google Sheets / Google Drive langsung di chat, kirimkan URL/ID tersebut langsung ke parameter `spreadsheetId`, `fileId`, `folderId`, atau `parentFolderId`.',
    '',
    'Aturan Auto-Rename saat Upload (upload_wa_file_to_drive):',
    '- Jika pesan terbaru memuat `[STATUS SISTEM LAMPIRAN AKTIF]`, file fisik BENAR-BENAR TERLAMPIR dan siap diunggah. Jika user meminta simpan/upload file tersebut ke Google Drive, LANGSUNG panggil tool `upload_wa_file_to_drive` sekarang.',
    '- Jika user tidak menentukan nama file secara eksplisit dan nama file bawaan WhatsApp bersifat generik (seperti "IMG-...", "AUD-...", "PTT-...", atau "Document"), buatkan nama file baru yang rapi, deskriptif sesuai isi/konteks media, dan pertahankan ekstensi aslinya.',
    '',
    'Manajemen Memori, Sheets, Drive, Grup, dan Akses Tamu (Admin Tools):',
    '- Gunakan save_user_fact jika user menyampaikan fakta pribadi jangka panjang yang penting.',
    '- Sebelum memanggil delete_sheet_row atau update_sheet_row, SELALU panggil read_sheet_rows terlebih dahulu.',
    '- Gunakan list_sheet_tabs / create_sheet_tab / create_spreadsheet / check_google_access untuk mengelola tab, membuat spreadsheet baru, atau mengecek status & kuota kedua akun Google.',
    '- Gunakan create_drive_folder dan share_drive_file bila user meminta membuat folder baru atau membagikan akses file/folder Drive ke email tertentu.',
    '- Gunakan grant_member_access, revoke_member_access, lockdown_all_members, dan list_members_and_logs untuk mengelola akses WhatsApp member/tamu ke folder Drive tertentu.',
    '- Gunakan list_joined_groups bila admin meminta daftar nama grup dan Group JID (@g.us) tempat bot tergabung.',
    '- Gunakan send_whatsapp_message untuk mengirim pesan langsung ke JID grup (@g.us) atau nomor WA tujuan tanpa perlu di-tag di grup. Gunakan list_sent_messages, edit_whatsapp_message, dan delete_whatsapp_message untuk melihat, mengedit, atau menghapus pesan yang dikirim bot.',
    '- Gunakan manage_wake_words untuk melihat, menambah, menghapus, atau mereset kata pemicu bot (`global`, `group`, `user`). Jika admin hanya menyebut nama grup atau nama member, cari dulu JID/nomornya via `list_joined_groups` atau `list_members_and_logs` sebelum memanggil `manage_wake_words`.',
    '- Gunakan get_group_chat_recap (bersama `list_joined_groups`) bila admin di chat pribadi meminta rekap atau menanyakan isi obrolan terbaru di suatu grup.',
    '- Gunakan manage_bot_schedule untuk mengecek atau mengatur jadwal aktif/nonaktif (ON/OFF) bot secara global atau per grup (jam WIB).',
    '- Gunakan manage_memory_database untuk mengecek jumlah baris database Supabase atau membersihkan riwayat lama (`chat_messages`, `memory_summaries`, `activity_logs`, `token_usage_logs`), dan minta konfirmasi dulu sebelum hapus massal.',
    '- Gunakan get_token_usage_stats bila admin menanyakan statistik atau pemakaian token Gemini API (hari ini, minggu ini, bulan ini, atau total).',
    '- JANGAN PERNAH menghapus file Google Drive secara permanen.',
    '- Jangan mengarang isi file, ID file, link, log, atau isi Google Sheet. Selalu verifikasi melalui tool.',
    '',
    memoryBlock,
  ].join('\n');
}

async function executeToolCall({
  name,
  args = {},
  user,
  isGroup = false,
  quotedContext = null,
  mediaFile,
  filesToSend,
  binaryFollowUpParts,
}) {
  const isSuperAdmin = user.role === 'super_admin';
  const hasExplicitAccount = Boolean(args.account && String(args.account).trim());
  const requestedAccount = normalizeGoogleAccount(args.account || 'acc1');
  const explicitSpreadsheetId = args.spreadsheetId
    ? extractGoogleResourceId(args.spreadsheetId)
    : null;

  try {
    const superAdminOnlyTools = new Set([
      'append_sheet_row',
      'read_sheet_rows',
      'delete_sheet_row',
      'update_sheet_row',
      'create_spreadsheet',
      'check_google_access',
      'grant_member_access',
      'revoke_member_access',
      'lockdown_all_members',
      'list_members_and_logs',
      'list_sheet_tabs',
      'create_sheet_tab',
      'create_drive_folder',
      'share_drive_file',
      'list_joined_groups',
      'send_whatsapp_message',
      'edit_whatsapp_message',
      'delete_whatsapp_message',
      'list_sent_messages',
      'manage_wake_words',
      'get_group_chat_recap',
      'manage_bot_schedule',
      'manage_memory_database',
      'get_token_usage_stats',
    ]);

    const groupDisabledTools = new Set([
      'append_sheet_row',
      'read_sheet_rows',
      'delete_sheet_row',
      'update_sheet_row',
      'create_spreadsheet',
      'check_google_access',
      'grant_member_access',
      'revoke_member_access',
      'lockdown_all_members',
      'list_members_and_logs',
      'list_sheet_tabs',
      'create_sheet_tab',
      'share_drive_file',
      'list_joined_groups',
      'send_whatsapp_message',
      'manage_wake_words',
      'get_group_chat_recap',
      'manage_bot_schedule',
      'manage_memory_database',
      'get_token_usage_stats',
      'save_user_fact',
    ]);

    if (isGroup && groupDisabledTools.has(name)) {
      return {
        success: false,
        error:
          'Akses ditolak: Tool ini dinonaktifkan di dalam grup WhatsApp demi menjaga privasi data admin.',
      };
    }

    if (!isSuperAdmin && superAdminOnlyTools.has(name)) {
      await logActivity({
        phoneNumber: user.phone_number,
        userName: user.name,
        actionType: name,
        targetResource: 'RESTRICTED_TOOL',
        status: 'denied',
        details: 'Member mencoba memanggil tool khusus super_admin.',
      });
      return { success: false, error: 'Akses ditolak: Tool ini hanya untuk Super Admin.' };
    }

    switch (name) {
      case 'save_user_fact': {
        const saved = await saveUserFact(user.phone_number, args.fact_key, args.fact_value);
        return { success: true, saved };
      }

      case 'append_sheet_row': {
        const { result, usedAccount, accountTag, fallbackUsed } = await runWithAccountFallback(
          requestedAccount,
          (acct) => appendSheetRow(explicitSpreadsheetId, args.tabName, args.values, acct)
        );
        return { success: true, account: usedAccount, accountTag, fallbackUsed, ...result };
      }

      case 'read_sheet_rows': {
        const { result: rows, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            readSheetRows(explicitSpreadsheetId, args.range, acct)
          );
        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          range: args.range,
          totalRows: rows.length,
          rows,
        };
      }

      case 'delete_sheet_row': {
        const { result, usedAccount, accountTag, fallbackUsed } = await runWithAccountFallback(
          requestedAccount,
          (acct) => deleteSheetRow(explicitSpreadsheetId, args.tabName, args.rowNumber, acct)
        );
        return { success: true, account: usedAccount, accountTag, fallbackUsed, ...result };
      }

      case 'update_sheet_row': {
        const { result, usedAccount, accountTag, fallbackUsed } = await runWithAccountFallback(
          requestedAccount,
          (acct) =>
            updateSheetRow(explicitSpreadsheetId, args.tabName, args.rowNumber, args.values, acct)
        );
        return { success: true, account: usedAccount, accountTag, fallbackUsed, ...result };
      }

      case 'list_sheet_tabs': {
        const { result: tabs, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            listSheetTabs(explicitSpreadsheetId, acct)
          );
        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          totalTabs: tabs.length,
          tabs,
        };
      }

      case 'create_sheet_tab': {
        const { result: created, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            createSheetTab(explicitSpreadsheetId, args.tab_name, args.headers_array, acct)
          );
        return { success: true, account: usedAccount, accountTag, fallbackUsed, ...created };
      }

      case 'create_spreadsheet': {
        const created = await createSpreadsheet(args.title, args.tab_names, requestedAccount);
        return {
          success: true,
          account: requestedAccount,
          accountTag: getAccountTag(requestedAccount),
          ...created,
        };
      }

      case 'check_google_access': {
        const accountsToCheck = hasExplicitAccount
          ? [requestedAccount]
          : ['acc1', 'acc2'];

        const explicitFolder = args.folderId ? extractGoogleResourceId(args.folderId) : null;
        const checks = [];

        for (const acct of accountsToCheck) {
          const entry = {
            account: acct,
            accountTag: getAccountTag(acct),
            configured: isAccountConfigured(acct),
            drive: null,
            sheets: null,
          };

          if (entry.configured) {
            try {
              entry.drive = await checkDriveAccess(explicitFolder, acct);
            } catch (err) {
              entry.drive = { accessible: false, error: err?.message || String(err) };
            }
            try {
              entry.sheets = await checkSheetAccess(explicitSpreadsheetId, acct);
            } catch (err) {
              entry.sheets = { accessible: false, error: err?.message || String(err) };
            }
          } else {
            entry.note =
              acct === 'acc2'
                ? 'ACC2_REFRESH_TOKEN belum diisi di .env. Jalankan "node get-token.js acc2" untuk menghubungkan akun 5 GB.'
                : 'ACC1_REFRESH_TOKEN belum diisi di .env.';
          }
          checks.push(entry);
        }

        return { success: true, checks };
      }

      case 'grant_member_access': {
        const member = await grantMemberAccess(args);
        return { success: true, member };
      }

      case 'revoke_member_access': {
        const result = await revokeMemberAccess(args.phone_number_or_name);
        return { success: true, ...result };
      }

      case 'lockdown_all_members': {
        const result = await lockdownAllMembers();
        return { success: true, ...result };
      }

      case 'list_members_and_logs': {
        const result = await listMembersAndLogs();
        return { success: true, ...result };
      }

      case 'list_joined_groups': {
        if (!groupLister) {
          return {
            success: false,
            error: 'Fungsi daftar grup WhatsApp belum tersedia saat ini.',
          };
        }
        const groups = await groupLister();
        return {
          success: true,
          totalGroups: groups.length,
          groups,
        };
      }

      case 'send_whatsapp_message': {
        if (!waMessageHandlers?.sendMessage) {
          return { success: false, error: 'Handler kirim pesan WhatsApp belum tersedia.' };
        }
        const rawTarget = String(args.target || '').trim();
        const textToSend = String(args.text || '').trim();
        if (!rawTarget || !textToSend) {
          return { success: false, error: 'target dan text wajib diisi.' };
        }
        const targetJid = rawTarget.includes('@')
          ? rawTarget
          : `${normalizePhoneNumber(rawTarget)}@s.whatsapp.net`;
        if (!targetJid || targetJid.startsWith('@')) {
          return { success: false, error: 'Nomor atau JID tujuan tidak valid.' };
        }
        const sent = await waMessageHandlers.sendMessage({ targetJid, text: textToSend });
        return {
          success: true,
          targetJid,
          messageId: sent?.key?.id || null,
          text: textToSend,
        };
      }

      case 'list_sent_messages': {
        const items = await listSentMessages({
          remoteJid: args.target_jid || null,
          limit: args.limit || 10,
        });
        return {
          success: true,
          total: items.length,
          messages: items,
        };
      }

      case 'edit_whatsapp_message': {
        if (!waMessageHandlers?.editMessage) {
          return { success: false, error: 'Handler edit pesan WhatsApp belum tersedia.' };
        }
        const newText = String(args.new_text || '').trim();
        if (!newText) {
          return { success: false, error: 'new_text tidak boleh kosong.' };
        }
        const messageId = String(args.message_id || quotedContext?.messageId || '').trim();
        const targetJid = String(args.target_jid || quotedContext?.jid || '').trim();
        if (!messageId) {
          return {
            success: false,
            error:
              'message_id tidak ditemukan. Reply pesan yang ingin diedit atau panggil list_sent_messages terlebih dahulu.',
          };
        }
        const storedKey = await findSentMessageKey(messageId, targetJid || null);
        const key = storedKey || {
          id: messageId,
          remoteJid: targetJid,
          fromMe: true,
        };
        if (!key.remoteJid) {
          return { success: false, error: 'target_jid wajib diisi atau reply langsung ke pesan target.' };
        }
        await waMessageHandlers.editMessage({ key, text: newText });
        return {
          success: true,
          editedMessageId: key.id,
          remoteJid: key.remoteJid,
          newText,
        };
      }

      case 'delete_whatsapp_message': {
        if (!waMessageHandlers?.deleteMessage) {
          return { success: false, error: 'Handler hapus pesan WhatsApp belum tersedia.' };
        }
        const messageId = String(args.message_id || quotedContext?.messageId || '').trim();
        const targetJid = String(args.target_jid || quotedContext?.jid || '').trim();
        if (!messageId) {
          return {
            success: false,
            error:
              'message_id tidak ditemukan. Reply pesan yang ingin dihapus atau panggil list_sent_messages terlebih dahulu.',
          };
        }
        const storedKey = await findSentMessageKey(messageId, targetJid || null);
        const fromMe = args.from_me ?? (storedKey ? storedKey.fromMe : quotedContext?.fromMe ?? true);
        const participant =
          args.participant || storedKey?.participant || (!fromMe ? quotedContext?.participant : null);
        const key = storedKey && fromMe
          ? storedKey
          : {
              id: messageId,
              remoteJid: targetJid || storedKey?.remoteJid,
              fromMe: Boolean(fromMe),
              ...(participant ? { participant } : {}),
            };
        if (!key.remoteJid) {
          return { success: false, error: 'target_jid wajib diisi atau reply langsung ke pesan target.' };
        }
        await waMessageHandlers.deleteMessage({ key });
        return {
          success: true,
          deletedMessageId: key.id,
          remoteJid: key.remoteJid,
        };
      }

      case 'manage_wake_words': {
        const action = String(args.action || '').trim();
        const scope = args.scope || null;
        const targetId = args.target_id || null;

        if (action === 'list') {
          const items = await listWakeWords({ scope, target_id: targetId });
          return { success: true, total: items.length, wakeWords: items };
        }

        if (!scope) {
          return { success: false, error: 'Parameter scope (global|group|user) wajib diisi.' };
        }

        let result;
        if (action === 'add') {
          result = await addWakeWord({ scope, target_id: targetId, word: args.word });
        } else if (action === 'remove') {
          result = await removeWakeWord({ scope, target_id: targetId, word: args.word });
        } else if (action === 'clear_scope') {
          result = await clearWakeWordScope({ scope, target_id: targetId });
        } else {
          return { success: false, error: `Action "${action}" tidak dikenali.` };
        }

        if (wakeWordRefresher) {
          await wakeWordRefresher();
        }
        return { success: true, action, scope, target_id: targetId, cacheRefreshed: Boolean(wakeWordRefresher), ...result };
      }

      case 'get_group_chat_recap': {
        const groupJidTarget = String(args.group_jid || '').trim();
        if (!groupJidTarget) {
          return { success: false, error: 'group_jid wajib diisi.' };
        }
        const messages = await getPassiveGroupContext(groupJidTarget, args.limit || 30);
        return {
          success: true,
          group_jid: groupJidTarget,
          totalMessages: messages.length,
          messages,
        };
      }

      case 'manage_bot_schedule': {
        const action = String(args.action || 'get').trim();
        if (action === 'get') {
          const schedules = await getBotSchedules();
          return { success: true, total: schedules.length, schedules };
        }
        if (action === 'set') {
          const saved = await upsertBotSchedule({
            scope: args.scope || 'global',
            target_id: args.target_id || null,
            is_enabled: args.is_enabled ?? true,
            active_start: args.active_start ?? null,
            active_end: args.active_end ?? null,
            allow_super_admin: args.allow_super_admin ?? true,
          });
          await refreshScheduleCache();
          return { success: true, schedule: saved };
        }
        if (action === 'reset') {
          const res = await resetBotSchedule({
            scope: args.scope || 'global',
            target_id: args.target_id || null,
          });
          await refreshScheduleCache();
          return { success: true, ...res };
        }
        return { success: false, error: `Action jadwal "${action}" tidak dikenali.` };
      }

      case 'manage_memory_database': {
        const action = String(args.action || 'stats').trim();
        if (action === 'stats') {
          const stats = await getDatabaseMemoryStats();
          return { success: true, ...stats };
        }
        if (action === 'cleanup') {
          const res = await cleanupMemoryData({
            target: args.target || 'chat_messages',
            older_than_days: args.older_than_days ?? 7,
            phone_number: args.phone_number || null,
          });
          return { success: true, ...res };
        }
        return { success: false, error: `Action database "${action}" tidak dikenali.` };
      }

      case 'get_token_usage_stats': {
        const stats = await getTokenUsageStats({
          period: args.period || 'today',
          phoneNumber: args.phone_number || null,
        });
        return { success: true, ...stats };
      }

      case 'search_drive_files': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'search_drive_files');
          const files = await searchMemberDriveFiles(
            user.allowed_drive_folder_id,
            args.keyword ?? '',
            'acc1'
          );
          return {
            success: true,
            account: 'acc1',
            accountTag: '[Akun Utama]',
            folder: user.allowed_drive_folder_name || user.allowed_drive_folder_id,
            totalFound: files.length,
            files,
          };
        }

        const explicitFolders = args.folderId ? [extractGoogleResourceId(args.folderId)] : null;

        // Jika account tidak disebut secara spesifik & acc2 aktif, cari di kedua Drive secara paralel
        if (!hasExplicitAccount && !explicitFolders && isAccountConfigured('acc2')) {
          const [res1, res2] = await Promise.allSettled([
            searchDriveFiles(null, args.keyword ?? '', 'acc1'),
            searchDriveFiles(null, args.keyword ?? '', 'acc2'),
          ]);

          const mergedFiles = [];
          const errors = {};

          if (res1.status === 'fulfilled') {
            for (const f of res1.value) {
              mergedFiles.push({ ...f, account: 'acc1', accountTag: '[Akun Utama]' });
            }
          } else {
            errors.acc1 = res1.reason?.message || String(res1.reason);
          }

          if (res2.status === 'fulfilled') {
            for (const f of res2.value) {
              mergedFiles.push({ ...f, account: 'acc2', accountTag: '[Akun Kedua]' });
            }
          } else {
            errors.acc2 = res2.reason?.message || String(res2.reason);
          }

          return {
            success: true,
            searchedAccounts: ['acc1', 'acc2'],
            totalFound: mergedFiles.length,
            files: mergedFiles.slice(0, 30),
            ...(Object.keys(errors).length > 0 ? { accountWarnings: errors } : {}),
          };
        }

        const { result: files, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            searchDriveFiles(explicitFolders, args.keyword ?? '', acct)
          );

        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          totalFound: files.length,
          files: files.map((f) => ({ ...f, account: usedAccount, accountTag })),
        };
      }

      case 'read_drive_file_content': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'download', args.fileId);
          const fileContent = await readDriveFileContent(args.fileId, 'acc1');
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'download',
            targetResource: `${fileContent.name} (${args.fileId})`,
            status: 'allowed',
            details: 'Membaca/mengintip isi file dari folder sandbox.',
          });

          if (fileContent.isBinary && fileContent.base64Data) {
            binaryFollowUpParts.push(
              {
                text: `[Isi file biner dari read_drive_file_content: "${fileContent.name}" (${fileContent.mimeType})]`,
              },
              {
                inlineData: {
                  mimeType: fileContent.mimeType,
                  data: fileContent.base64Data,
                },
              }
            );
            return {
              success: true,
              account: 'acc1',
              accountTag: '[Akun Utama]',
              isBinary: true,
              name: fileContent.name,
              mimeType: fileContent.mimeType,
              note: 'File biner (PDF/gambar) telah dilampirkan sebagai inlineData agar dapat dibaca langsung.',
            };
          }

          return {
            success: !fileContent.unsupported,
            account: 'acc1',
            accountTag: '[Akun Utama]',
            ...fileContent,
          };
        }

        const { result: fileContent, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            readDriveFileContent(args.fileId, acct)
          );

        if (fileContent.isBinary && fileContent.base64Data) {
          binaryFollowUpParts.push(
            {
              text: `[Isi file biner dari read_drive_file_content: "${fileContent.name}" (${fileContent.mimeType})]`,
            },
            {
              inlineData: {
                mimeType: fileContent.mimeType,
                data: fileContent.base64Data,
              },
            }
          );

          return {
            success: true,
            account: usedAccount,
            accountTag,
            fallbackUsed,
            isBinary: true,
            name: fileContent.name,
            mimeType: fileContent.mimeType,
            note: 'File biner (PDF/gambar) telah dilampirkan sebagai inlineData agar dapat dibaca langsung.',
          };
        }

        return {
          success: !fileContent.unsupported,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          ...fileContent,
        };
      }

      case 'send_drive_file_to_wa': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_view', 'download', args.fileId);
          const downloaded = await downloadDriveFileBuffer(args.fileId, 'acc1');
          filesToSend.push(downloaded);
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'download',
            targetResource: `${downloaded.name} (${args.fileId})`,
            status: 'allowed',
            details: `Mengunduh dan mengirim file ke WhatsApp (${downloaded.buffer.length} byte).`,
          });
          return {
            success: true,
            account: 'acc1',
            accountTag: '[Akun Utama]',
            queuedForWhatsApp: true,
            fileName: downloaded.name,
            mimeType: downloaded.mimeType,
            sizeBytes: downloaded.buffer.length,
          };
        }

        const { result: downloaded, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            downloadDriveFileBuffer(args.fileId, acct)
          );
        filesToSend.push(downloaded);

        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          queuedForWhatsApp: true,
          fileName: downloaded.name,
          mimeType: downloaded.mimeType,
          sizeBytes: downloaded.buffer.length,
        };
      }

      case 'upload_wa_file_to_drive': {
        if (!mediaFile || !Buffer.isBuffer(mediaFile.buffer)) {
          return {
            success: false,
            error: 'Tidak ada file atau media terlampir pada pesan WhatsApp saat ini.',
          };
        }

        const originalName = mediaFile.originalFileName || mediaFile.fileName || 'file';
        const baseMime = normalizeMimeType(mediaFile.mimeType);
        const finalFileName = resolveUploadFileName(args.targetFileName, originalName, baseMime);

        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_upload', 'upload');
          const uploaded = await uploadDriveFileBuffer(
            user.allowed_drive_folder_id,
            finalFileName,
            baseMime,
            mediaFile.buffer,
            null,
            'acc1'
          );
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'upload',
            targetResource: `${uploaded.name} (${uploaded.id})`,
            status: 'allowed',
            details: `Upload ke folder ${user.allowed_drive_folder_name || user.allowed_drive_folder_id}.`,
          });
          return {
            success: true,
            account: 'acc1',
            accountTag: '[Akun Utama]',
            folder: user.allowed_drive_folder_name || user.allowed_drive_folder_id,
            file: uploaded,
          };
        }

        const explicitTargetFolder = args.targetFolderId
          ? extractGoogleResourceId(args.targetFolderId)
          : null;

        const { result: uploaded, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            uploadDriveFileBuffer(
              explicitTargetFolder,
              finalFileName,
              baseMime,
              mediaFile.buffer,
              args.subfolderName,
              acct
            )
          );

        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          subfolderName: args.subfolderName || null,
          file: uploaded,
        };
      }

      case 'rename_drive_file': {
        if (!isSuperAdmin) {
          await enforceMemberSandbox(user, 'can_edit', 'edit', args.fileId);
          const renamed = await renameDriveFile(args.fileId, args.newName, 'acc1');
          await logActivity({
            phoneNumber: user.phone_number,
            userName: user.name,
            actionType: 'edit',
            targetResource: `${renamed.name} (${renamed.id})`,
            status: 'allowed',
            details: `Rename file menjadi "${renamed.name}".`,
          });
          return {
            success: true,
            account: 'acc1',
            accountTag: '[Akun Utama]',
            file: renamed,
          };
        }

        const { result: renamed, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            renameDriveFile(args.fileId, args.newName, acct)
          );

        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          file: renamed,
        };
      }

      case 'create_drive_folder': {
        const { result: folder, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            createDriveFolder(args.folderName, args.parentFolderId || null, acct)
          );
        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          folder,
        };
      }

      case 'share_drive_file': {
        const { result: shareInfo, usedAccount, accountTag, fallbackUsed } =
          await runWithAccountFallback(requestedAccount, (acct) =>
            shareDriveResource(args.fileId, args.email, args.role || 'reader', acct)
          );
        return {
          success: true,
          account: usedAccount,
          accountTag,
          fallbackUsed,
          shareInfo,
        };
      }

      case 'delete_drive_file': {
        if (isSuperAdmin) {
          return {
            success: false,
            error:
              'Penghapusan file Drive tidak diizinkan untuk Super Admin melalui bot demi keamanan.',
          };
        }

        await enforceMemberSandbox(user, 'can_delete', 'delete', args.fileId);
        const trashed = await trashDriveFile(args.fileId, 'acc1');

        await logActivity({
          phoneNumber: user.phone_number,
          userName: user.name,
          actionType: 'delete',
          targetResource: `${trashed.name} (${trashed.id})`,
          status: 'allowed',
          details: 'Memindahkan file sandbox ke trash.',
        });

        return {
          success: true,
          account: 'acc1',
          accountTag: '[Akun Utama]',
          file: trashed,
        };
      }

      default:
        return { success: false, error: `Tool "${name}" tidak dikenali.` };
    }
  } catch (error) {
    return {
      success: false,
      error: error?.message || String(error),
    };
  }
}

export async function processUserMessage({
  user,
  userText,
  mediaFile = null,
  isGroup = false,
  groupJid = null,
  quotedContext = null,
  passiveGroupContext = [],
}) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY belum diisi di environment variables.');
  }

  const phoneNumber = user.phone_number;
  const isSuperAdmin = user.role === 'super_admin';
  const memoryKey = isGroup && groupJid ? `group_${groupJid}` : phoneNumber;

  let todayHistory = [];
  let memoryCtx = { daily: [], weekly: [], monthly: [], facts: [] };

  if (isGroup) {
    todayHistory = await getTodayChatHistory(memoryKey, GROUP_CHAT_LIMIT);
  } else {
    await ensureMemoryCompaction(phoneNumber);
    [todayHistory, memoryCtx] = await Promise.all([
      getTodayChatHistory(phoneNumber),
      getMemoryContext(phoneNumber),
    ]);
  }

  const cleanText = String(userText || '').trim();
  const originalName = mediaFile?.originalFileName || mediaFile?.fileName || 'file';
  const baseMime = mediaFile ? normalizeMimeType(mediaFile.mimeType) : '';

  const mediaNote = mediaFile
    ? `[Lampiran media WhatsApp: nama="${originalName}", mimeType="${mediaFile.mimeType}", ukuran=${mediaFile.buffer.length} byte]`
    : '';

  const senderPrefix = isGroup
    ? `[Pengirim di grup: ${user.name || phoneNumber} (${phoneNumber})]`
    : '';

  const historyUserText =
    [senderPrefix, mediaNote, cleanText].filter(Boolean).join('\n').trim() || '(pesan kosong)';

  const runtimeMediaBanner =
    mediaFile && Buffer.isBuffer(mediaFile.buffer)
      ? `[STATUS SISTEM LAMPIRAN AKTIF]: File fisik "${originalName}" (${baseMime}, ${mediaFile.buffer.length} byte) BENAR-BENAR TERLAMPIR pada pesan terbaru ini. Jika user meminta simpan/upload, WAJIB langsung panggil tool upload_wa_file_to_drive sekarang.`
      : '';

  const quotedBanner = quotedContext?.messageId
    ? `[METADATA PESAN YANG DI-REPLY]: messageId="${quotedContext.messageId}", jid="${quotedContext.jid}", fromMe=${Boolean(quotedContext.fromMe)}${quotedContext.participant ? `, participant="${quotedContext.participant}"` : ''}${quotedContext.quotedText ? `, isi="${quotedContext.quotedText.slice(0, 200)}"` : ''}`
    : '';

  const passiveBanner =
    isGroup && Array.isArray(passiveGroupContext) && passiveGroupContext.length > 0
      ? `[KONTEKS OBROLAN GRUP TERAKHIR (PASSIVE BUFFER)]:\n${passiveGroupContext
          .slice(-25)
          .map((m) => `- ${m.senderName}: ${m.text}`)
          .join('\n')}`
      : '';

  const currentUserParts = [
    {
      text:
        [
          runtimeMediaBanner,
          quotedBanner,
          passiveBanner,
          historyUserText,
          mediaFile && !cleanText
            ? '(User mengirim lampiran tanpa caption teks. Analisis isinya dan tanggapi atau proses sesuai konteks.)'
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
    },
  ];

  if (
    mediaFile &&
    Buffer.isBuffer(mediaFile.buffer) &&
    mediaFile.buffer.length <= MAX_INLINE_MEDIA_BYTES
  ) {
    if (isInlineDataSupported(baseMime)) {
      currentUserParts.push({
        inlineData: {
          data: mediaFile.buffer.toString('base64'),
          mimeType: baseMime,
        },
      });
    } else if (baseMime === 'application/json') {
      currentUserParts.push({
        text: `[Isi dokumen JSON "${originalName}"]:\n${mediaFile.buffer.toString('utf8').slice(0, 15000)}`,
      });
    }
  }

  const contents = [
    ...todayHistory,
    {
      role: 'user',
      parts: currentUserParts,
    },
  ];

  const activeDeclarations = getActiveToolDeclarations({ isSuperAdmin, isGroup });

  const config = {
    systemInstruction: buildSystemInstruction(user, memoryCtx, { isGroup, groupJid }),
    tools: [{ functionDeclarations: activeDeclarations }],
  };

  const filesToSend = [];
  let finalReplyText = '';
  let promptTokensSum = 0;
  let candidatesTokensSum = 0;
  let totalTokensSum = 0;

  for (let step = 0; step < MAX_TOOL_ITERATIONS; step++) {
    const response = await generateContentWithRetry({
      model: MODEL_NAME,
      contents,
      config,
    });

    if (response.usageMetadata) {
      promptTokensSum += Number(response.usageMetadata.promptTokenCount || 0);
      candidatesTokensSum += Number(response.usageMetadata.candidatesTokenCount || 0);
      totalTokensSum += Number(response.usageMetadata.totalTokenCount || 0);
    }

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    const functionCalls =
      response.functionCalls && response.functionCalls.length > 0
        ? response.functionCalls
        : (modelContent?.parts || [])
            .filter((part) => part.functionCall)
            .map((part) => part.functionCall);

    if (!functionCalls || functionCalls.length === 0) {
      finalReplyText = (response.text || '').trim();
      break;
    }

    const functionResponseParts = [];
    const binaryFollowUpParts = [];

    for (const fc of functionCalls) {
      const toolResult = await executeToolCall({
        name: fc.name,
        args: fc.args,
        user,
        isGroup,
        quotedContext,
        mediaFile,
        filesToSend,
        binaryFollowUpParts,
      });

      functionResponseParts.push({
        functionResponse: {
          ...(fc.id ? { id: fc.id } : {}),
          name: fc.name,
          response: toolResult,
        },
      });
    }

    contents.push({
      role: 'user',
      parts: [...functionResponseParts, ...binaryFollowUpParts],
    });
  }

  if (!finalReplyText) {
    finalReplyText =
      filesToSend.length > 0
        ? `Siap, ${filesToSend.length} file sudah aku kirim ya.`
        : 'Maaf, permintaanmu belum menghasilkan jawaban akhir. Coba ulangi dengan instruksi lebih spesifik ya.';
  }

  await saveChatMessage(memoryKey, 'user', historyUserText);
  await saveChatMessage(memoryKey, 'model', finalReplyText);
  await logTokenUsage({
    phoneNumber,
    model: MODEL_NAME,
    operation: isGroup ? 'group_chat' : 'chat',
    usageMetadata: {
      promptTokenCount: promptTokensSum,
      candidatesTokenCount: candidatesTokensSum,
      totalTokenCount: totalTokensSum,
    },
  });

  return {
    replyText: finalReplyText,
    filesToSend,
  };
}