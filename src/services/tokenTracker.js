import { supabase } from './supabaseClient.js';

function getWibDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
  }).format(date);
}

/**
 * Records Gemini API token usage into `token_usage_logs` (non-blocking safe).
 * @param {object} params
 * @param {string} params.phoneNumber
 * @param {string} params.model
 * @param {string} params.operation
 * @param {{ promptTokenCount?: number, candidatesTokenCount?: number, totalTokenCount?: number }|null|undefined} params.usageMetadata
 */
export async function logTokenUsage({
  phoneNumber = 'system',
  model = 'unknown',
  operation = 'chat',
  usageMetadata = null,
}) {
  if (!usageMetadata) return;
  const promptTokens = Number(usageMetadata.promptTokenCount || 0);
  const candidatesTokens = Number(usageMetadata.candidatesTokenCount || 0);
  const totalTokens = Number(usageMetadata.totalTokenCount || promptTokens + candidatesTokens);

  if (totalTokens <= 0) return;

  try {
    const { error } = await supabase.from('token_usage_logs').insert({
      date_str: getWibDateStr(),
      phone_number: String(phoneNumber || 'system'),
      model: String(model || 'unknown'),
      operation: String(operation || 'chat'),
      prompt_tokens: promptTokens,
      candidates_tokens: candidatesTokens,
      total_tokens: totalTokens,
    });
    if (error) {
      console.warn('Gagal mencatat token_usage_logs:', error.message);
    }
  } catch (err) {
    console.warn('Error logTokenUsage:', err.message);
  }
}

/**
 * Aggregates Gemini token usage for `today`, `week`, `month`, or `all`.
 * @param {{ period?: 'today'|'week'|'month'|'all', phoneNumber?: string|null }} [options]
 */
export async function getTokenUsageStats({ period = 'today', phoneNumber = null } = {}) {
  const now = new Date();
  const todayStr = getWibDateStr(now);

  let query = supabase
    .from('token_usage_logs')
    .select('date_str, phone_number, model, operation, prompt_tokens, candidates_tokens, total_tokens');

  if (period === 'today') {
    query = query.eq('date_str', todayStr);
  } else if (period === 'week') {
    const weekAgo = new Date(now.getTime() - 6 * 86400000);
    query = query.gte('date_str', getWibDateStr(weekAgo));
  } else if (period === 'month') {
    query = query.like('date_str', `${todayStr.slice(0, 7)}%`);
  }

  if (phoneNumber) {
    query = query.eq('phone_number', String(phoneNumber).trim());
  }

  const { data, error } = await query;
  if (error) {
    throw new Error(`Gagal membaca statistik token: ${error.message}`);
  }

  const rows = data || [];
  let promptTokens = 0;
  let candidatesTokens = 0;
  let totalTokens = 0;
  const byOperation = {};
  const byUser = {};

  for (const row of rows) {
    const p = Number(row.prompt_tokens || 0);
    const c = Number(row.candidates_tokens || 0);
    const t = Number(row.total_tokens || 0);
    promptTokens += p;
    candidatesTokens += c;
    totalTokens += t;

    const op = row.operation || 'other';
    if (!byOperation[op]) byOperation[op] = { requests: 0, totalTokens: 0 };
    byOperation[op].requests += 1;
    byOperation[op].totalTokens += t;

    const u = row.phone_number || 'unknown';
    if (!byUser[u]) byUser[u] = { requests: 0, totalTokens: 0 };
    byUser[u].requests += 1;
    byUser[u].totalTokens += t;
  }

  const topUsers = Object.entries(byUser)
    .map(([user, stats]) => ({ user, ...stats }))
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 10);

  return {
    period,
    dateTodayWib: todayStr,
    totalRequests: rows.length,
    promptTokens,
    candidatesTokens,
    totalTokens,
    byOperation,
    topUsers,
  };
}
