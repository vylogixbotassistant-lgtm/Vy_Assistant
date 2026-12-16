import { supabase } from './supabaseClient.js';

export const scheduleCache = {
  globalRule: null,
  groupRules: new Map(),
};

/**
 * Parses `HH:MM` into minutes since midnight (`0..1439`). Returns null if invalid.
 * @param {string|null|undefined} hhmm
 * @returns {number|null}
 */
export function parseTimeToMinutes(hhmm) {
  const raw = String(hhmm || '').trim();
  if (!raw) return null;
  const match = raw.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    throw new Error(`Format jam "${raw}" tidak valid. Gunakan format HH:MM (misal 07:00 atau 22:30).`);
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Returns current WIB (`Asia/Jakarta`) minutes since midnight (`0..1439`).
 * @param {Date} [now]
 * @returns {number}
 */
export function getCurrentWibMinutes(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Jakarta',
  }).formatToParts(now);

  const hour = Number(parts.find((p) => p.type === 'hour')?.value || 0);
  const minute = Number(parts.find((p) => p.type === 'minute')?.value || 0);
  return (hour % 24) * 60 + minute;
}

/**
 * Evaluates whether a single schedule rule allows the bot to respond right now.
 * @param {object|null} rule
 * @param {boolean} isSuperAdmin
 * @param {Date} [now]
 * @returns {boolean}
 */
export function evaluateScheduleRule(rule, isSuperAdmin, now = new Date()) {
  if (!rule) return true;
  if (isSuperAdmin && rule.allow_super_admin !== false) return true;
  if (!rule.is_enabled) return false;

  if (rule.active_start && rule.active_end) {
    const startMin = parseTimeToMinutes(rule.active_start);
    const endMin = parseTimeToMinutes(rule.active_end);
    const nowMin = getCurrentWibMinutes(now);

    if (startMin !== null && endMin !== null) {
      if (startMin <= endMin) {
        return nowMin >= startMin && nowMin <= endMin;
      }
      // Overnight active window (e.g. 20:00 -> 06:00)
      return nowMin >= startMin || nowMin <= endMin;
    }
  }

  return true;
}

/**
 * Checks in-memory schedule cache (0 ms) whether the bot is active for the given context.
 * Group-specific schedule overrides global schedule when present.
 * @param {{ isGroup?: boolean, groupJid?: string|null, isSuperAdmin?: boolean, now?: Date }} params
 * @returns {boolean}
 */
export function isBotActiveBySchedule({
  isGroup = false,
  groupJid = null,
  isSuperAdmin = false,
  now = new Date(),
} = {}) {
  const rule =
    (isGroup && groupJid ? scheduleCache.groupRules.get(groupJid) : null) ||
    scheduleCache.globalRule;
  return evaluateScheduleRule(rule, isSuperAdmin, now);
}

/**
 * Populates the in-memory schedule cache from DB rows.
 * @param {Array<object>} rows
 */
export function populateScheduleCache(rows = []) {
  let nextGlobal = null;
  const nextGroups = new Map();

  for (const row of rows || []) {
    if (row.scope === 'global') {
      nextGlobal = row;
    } else if (row.scope === 'group' && row.target_id) {
      nextGroups.set(row.target_id, row);
    }
  }

  scheduleCache.globalRule = nextGlobal;
  scheduleCache.groupRules = nextGroups;
}

/**
 * Loads all bot schedules from Supabase into memory. Falls back cleanly if table is missing.
 */
export async function refreshScheduleCache() {
  try {
    const { data, error } = await supabase
      .from('bot_schedules')
      .select('id, scope, target_id, is_enabled, active_start, active_end, allow_super_admin, updated_at')
      .order('id', { ascending: true });

    if (error) throw error;
    populateScheduleCache(data || []);
    console.log(
      `Schedule cache dimuat: global=${scheduleCache.globalRule ? 'custom' : 'always-on'}, group_overrides=${scheduleCache.groupRules.size}.`
    );
  } catch (error) {
    console.warn(
      `Gagal memuat bot_schedules dari Supabase (default selalu aktif): ${error.message}`
    );
    scheduleCache.globalRule = null;
    scheduleCache.groupRules = new Map();
  }
}

/**
 * Returns all stored schedules from Supabase.
 */
export async function getBotSchedules() {
  const { data, error } = await supabase
    .from('bot_schedules')
    .select('id, scope, target_id, is_enabled, active_start, active_end, allow_super_admin, updated_at')
    .order('scope', { ascending: true });

  if (error) {
    throw new Error(`Gagal membaca bot_schedules: ${error.message}`);
  }
  return data || [];
}

/**
 * Creates or updates a bot schedule rule in `bot_schedules`.
 */
export async function upsertBotSchedule({
  scope = 'global',
  target_id = null,
  is_enabled = true,
  active_start = null,
  active_end = null,
  allow_super_admin = true,
}) {
  if (scope !== 'global' && scope !== 'group') {
    throw new Error('scope jadwal harus "global" atau "group".');
  }
  const cleanTarget = scope === 'group' ? String(target_id || '').trim() : null;
  if (scope === 'group' && (!cleanTarget || !cleanTarget.endsWith('@g.us'))) {
    throw new Error('target_id untuk scope "group" harus berupa Group JID (@g.us).');
  }

  const cleanStart = active_start ? String(active_start).trim() : null;
  const cleanEnd = active_end ? String(active_end).trim() : null;
  if (cleanStart) parseTimeToMinutes(cleanStart);
  if (cleanEnd) parseTimeToMinutes(cleanEnd);
  if ((cleanStart && !cleanEnd) || (!cleanStart && cleanEnd)) {
    throw new Error('active_start dan active_end harus diisi berpasangan (atau kosongkan keduanya).');
  }

  let existingQuery = supabase.from('bot_schedules').select('id').eq('scope', scope);
  existingQuery = cleanTarget === null ? existingQuery.is('target_id', null) : existingQuery.eq('target_id', cleanTarget);
  const { data: existing, error: findErr } = await existingQuery.maybeSingle();
  if (findErr) throw new Error(`Gagal memeriksa jadwal: ${findErr.message}`);

  const payload = {
    scope,
    target_id: cleanTarget,
    is_enabled: Boolean(is_enabled),
    active_start: cleanStart,
    active_end: cleanEnd,
    allow_super_admin: Boolean(allow_super_admin),
    updated_at: new Date().toISOString(),
  };

  if (existing?.id) {
    const { data, error } = await supabase
      .from('bot_schedules')
      .update(payload)
      .eq('id', existing.id)
      .select()
      .single();
    if (error) throw new Error(`Gagal memperbarui jadwal: ${error.message}`);
    return data;
  }

  const { data, error } = await supabase
    .from('bot_schedules')
    .insert(payload)
    .select()
    .single();
  if (error) throw new Error(`Gagal menyimpan jadwal: ${error.message}`);
  return data;
}

/**
 * Deletes a custom schedule rule (restores default always-on behavior).
 */
export async function resetBotSchedule({ scope = 'global', target_id = null } = {}) {
  const cleanTarget = scope === 'group' ? String(target_id || '').trim() : null;
  let query = supabase.from('bot_schedules').delete().eq('scope', scope);
  query = cleanTarget === null ? query.is('target_id', null) : query.eq('target_id', cleanTarget);
  const { data, error } = await query.select('id');
  if (error) throw new Error(`Gagal mereset jadwal: ${error.message}`);
  return { deletedCount: data?.length || 0 };
}
