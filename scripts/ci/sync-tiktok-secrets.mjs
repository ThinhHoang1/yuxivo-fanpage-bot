import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const file = 'data/tiktok-accounts.json';
if (!fs.existsSync(file)) {
  console.log('TikTok token unchanged; no secret update needed.');
  process.exit(0);
}

const repo = process.env.GITHUB_REPOSITORY || '';
const openId = process.env.TIKTOK_OPEN_ID || '';
if (!repo || !openId || !process.env.GH_TOKEN) {
  throw new Error('Missing GitHub token, repository, or TikTok account identity');
}

const accounts = JSON.parse(fs.readFileSync(file, 'utf8'));
const account = accounts.find((item) => item.openId === openId);
if (!account?.accessToken || !account?.refreshToken || !Number.isFinite(account.expiresAtMs)) {
  throw new Error('Primary TikTok account token was not saved by this run');
}

for (const [name, value] of Object.entries({
  TIKTOK_ACCESS_TOKEN: account.accessToken,
  TIKTOK_REFRESH_TOKEN: account.refreshToken,
  TIKTOK_TOKEN_EXPIRES_AT: String(account.expiresAtMs),
})) {
  const result = spawnSync('gh', ['secret', 'set', name, '--repo', repo], {
    input: value, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000,
  });
  if (result.status !== 0) throw new Error(`Could not persist rotated ${name}`);
  console.log(`${name}: updated`);
}
