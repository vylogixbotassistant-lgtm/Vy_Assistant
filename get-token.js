import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { google } from 'googleapis';

const SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/spreadsheets',
];

const targetArg = String(process.argv[2] || '').trim().toLowerCase();
const forcedAccount =
  targetArg === 'acc2' || targetArg === '2' || targetArg === 'kedua'
    ? 'acc2'
    : targetArg === 'acc1' || targetArg === '1' || targetArg === 'utama'
      ? 'acc1'
      : null;

function loadOAuthCredentials(accountHint) {
  const jsonPath = path.resolve(process.cwd(), 'json2.json');
  let fileClientId = '';
  let fileClientSecret = '';

  if (fs.existsSync(jsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    const cfg = parsed.installed || parsed.web;
    if (cfg?.client_id && cfg?.client_secret) {
      fileClientId = cfg.client_id;
      fileClientSecret = cfg.client_secret;
    }
  }

  if (accountHint === 'acc2') {
    const clientId = (
      process.env.ACC2_CLIENT_ID ||
      process.env.GOOGLE_OAUTH_CLIENT_ID ||
      fileClientId
    ).trim();
    const clientSecret = (
      process.env.ACC2_CLIENT_SECRET ||
      process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
      fileClientSecret
    ).trim();
    if (clientId && clientSecret) {
      return { clientId, clientSecret };
    }
  }

  const clientId = (
    process.env.ACC1_CLIENT_ID ||
    process.env.GOOGLE_OAUTH_CLIENT_ID ||
    fileClientId
  ).trim();
  const clientSecret = (
    process.env.ACC1_CLIENT_SECRET ||
    process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
    fileClientSecret
  ).trim();

  if (clientId && clientSecret) {
    return { clientId, clientSecret };
  }

  throw new Error(
    'File json2.json atau env GOOGLE_OAUTH_CLIENT_ID & GOOGLE_OAUTH_CLIENT_SECRET tidak ditemukan.'
  );
}

function upsertEnvVariable(envKey, envValue) {
  const envPath = path.resolve(process.cwd(), '.env');
  let content = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const lineRegex = new RegExp(`^${envKey}=.*$`, 'm');
  const newLine = `${envKey}=${envValue}`;

  if (lineRegex.test(content)) {
    content = content.replace(lineRegex, newLine);
  } else {
    const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';
    content = `${content}${separator}${newLine}\n`;
  }

  fs.writeFileSync(envPath, content, 'utf8');
}

const { clientId, clientSecret } = loadOAuthCredentials(forcedAccount);

let redirectUri = '';
let oAuth2Client = null;

async function exchangeAndVerify(code) {
  const { tokens } = await oAuth2Client.getToken(code);
  oAuth2Client.setCredentials(tokens);

  const drive = google.drive({ version: 'v3', auth: oAuth2Client });
  let accountInfo = '';
  let detectedAccount = forcedAccount || 'acc1';
  let limitGbNum = 0;

  try {
    const about = await drive.about.get({
      fields: 'user(emailAddress), storageQuota(limit, usage)',
    });
    const email = about.data.user?.emailAddress || '-';
    const limitBytes = Number(about.data.storageQuota?.limit || 0);
    limitGbNum = limitBytes > 0 ? limitBytes / 1024 ** 3 : 0;
    const limitGb = limitBytes > 0 ? `${limitGbNum.toFixed(1)} GB` : 'Unlimited';

    if (!forcedAccount) {
      // Auto-deteksi: kapasitas <= 20 GB diarahkan ke acc2, di atas itu ke acc1
      detectedAccount = limitGbNum > 0 && limitGbNum <= 20 ? 'acc2' : 'acc1';
    }

    accountInfo = `Akun terhubung: ${email} (Kapasitas Drive: ${limitGb}) -> Target: ${detectedAccount.toUpperCase()}`;
  } catch (err) {
    accountInfo = `Peringatan cek Drive API: ${err.message} (Pastikan Google Drive API & Google Sheets API sudah ENABLED di Google Cloud Console!).`;
  }

  const refreshToken = tokens.refresh_token || '';
  const targetEnvKey =
    detectedAccount === 'acc2' ? 'ACC2_REFRESH_TOKEN' : 'ACC1_REFRESH_TOKEN';

  if (refreshToken) {
    upsertEnvVariable(targetEnvKey, refreshToken);
    if (detectedAccount === 'acc1') {
      upsertEnvVariable('GOOGLE_OAUTH_REFRESH_TOKEN', refreshToken);
    }
  }

  console.log('\n========================================');
  console.log(accountInfo);
  if (refreshToken) {
    console.log(`Otomatis tersimpan ke .env -> ${targetEnvKey}`);
  } else {
    console.log(
      'Refresh token kosong! Buka https://myaccount.google.com/permissions, hapus izin aplikasi lama, lalu jalankan ulang script ini.'
    );
  }
  console.log(`\n${targetEnvKey}=${refreshToken || '(kosong)'}`);
  console.log('========================================\n');
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url, redirectUri);
    const errorParam = urlObj.searchParams.get('error');
    if (errorParam) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`OAuth ditolak: ${errorParam}`);
      console.error('OAuth ditolak oleh Google:', errorParam);
      server.close();
      process.exit(1);
      return;
    }

    const code = urlObj.searchParams.get('code');
    if (!code) {
      res.writeHead(204);
      res.end();
      return;
    }

    await exchangeAndVerify(code);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Berhasil! Refresh token sudah otomatis disimpan ke file .env.');
    server.close();
    process.exit(0);
  } catch (err) {
    console.error('Gagal menukar token:', err.message);
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Gagal menukar token: ${err.message}`);
    server.close();
    process.exit(1);
  }
});

server.on('error', (err) => {
  console.error('Server OAuth error:', err.message);
  process.exit(1);
});

server.listen(0, () => {
  const { port } = server.address();
  redirectUri = `http://localhost:${port}`;
  oAuth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

  const authUrl = oAuth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
  });

  const labelHint =
    forcedAccount === 'acc2'
      ? 'Akun Kedua (5 GB)'
      : forcedAccount === 'acc1'
        ? 'Akun Utama (400 GB)'
        : 'Akun Utama (400 GB) atau Akun Kedua (5 GB)';

  console.log(`\nCallback server aktif di ${redirectUri}`);
  console.log(`\nBuka link ini di browser dan login pakai ${labelHint}:\n${authUrl}\n`);
  console.log(
    'Atau jika dijalankan via Termux/HP dan tidak redirect otomatis, copy URL lengkap dari address bar browser lalu paste di sini:\n'
  );

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('URL/Code (opsional): ', async (input) => {
    rl.close();
    const trimmed = (input || '').trim();
    if (!trimmed) return;
    try {
      const code = trimmed.includes('code=')
        ? new URL(trimmed).searchParams.get('code')
        : trimmed;
      await exchangeAndVerify(code);
      server.close();
      process.exit(0);
    } catch (err) {
      console.error('Gagal memproses input:', err.message);
      server.close();
      process.exit(1);
    }
  });
});