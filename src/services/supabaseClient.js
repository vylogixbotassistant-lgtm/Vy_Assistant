import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
const supabaseSecretKey = (process.env.SUPABASE_SECRET_KEYS || '').trim();

if (!supabaseUrl || !supabaseSecretKey) {
  throw new Error(
    'SUPABASE_URL dan SUPABASE_SECRET_KEYS wajib dikonfigurasi di environment variables.'
  );
}

export const supabase = createClient(supabaseUrl, supabaseSecretKey, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
});
