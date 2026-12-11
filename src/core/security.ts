import net from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  if (lower.startsWith('fe80:')) return true;
  if (lower.startsWith('::ffff:')) {
    const v4 = lower.slice('::ffff:'.length);
    if (net.isIPv4(v4)) return isPrivateIpv4(v4);
  }
  return false;
}

/**
 * Validates external URLs before passing them to yt-dlp or fetch.
 * Blocks non-HTTP(S) schemes, credentials-in-URL, loopback, link-local, and RFC1918 targets.
 */
export function assertSafePublicUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) {
    throw new Error('URL không hợp lệ hoặc vượt quá độ dài cho phép.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL không đúng định dạng http/https.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Chỉ hỗ trợ giao thức http/https (nhận được: ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Không cho phép URL chứa thông tin đăng nhập nhúng.');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new Error('URL trỏ tới địa chỉ nội bộ bị chặn vì lý do bảo mật.');
  }
  const ipVersion = net.isIP(hostname);
  if (ipVersion === 4 && isPrivateIpv4(hostname)) {
    throw new Error('Không cho phép truy cập dải IP nội bộ (IPv4).');
  }
  if (ipVersion === 6 && isPrivateIpv6(hostname)) {
    throw new Error('Không cho phép truy cập dải IP nội bộ (IPv6).');
  }
  return parsed;
}

/**
 * Extracts the first HTTP(S) URL found in a free-form message (e.g., Douyin share text).
 */
export function extractFirstUrl(text: string): string | null {
  const match = /https?:\/\/[^\s<>"{}|\\^`[\]]+/i.exec(text);
  if (!match) return null;
  return match[0].replace(/[.,!?;:)\]]+$/, '');
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitizes text inserted into ASS subtitle events so speakers cannot inject ASS override tags.
 */
export function sanitizeAssText(input: string): string {
  return input
    .replace(/[{}]/g, '')
    .replace(/\\/g, '')
    .replace(/\r?\n/g, '\\N')
    .trim();
}

/**
 * Escapes Windows/POSIX absolute paths for FFmpeg filter arguments (e.g. `ass='...'`).
 */
export function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

export function sanitizeSlug(input: string, maxLen = 48): string {
  const clean = input
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .toLowerCase();
  return (clean || 'item').slice(0, maxLen);
}

export function redactSecret(secret: string | undefined): string {
  if (!secret || secret.length < 10) return secret ? '***' : '(chưa cấu hình)';
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

export function isAuthorizedTelegramChat(
  chatId: string | number,
  allowedIds: Set<string>,
): boolean {
  if (allowedIds.size === 0) return false;
  return allowedIds.has(String(chatId));
}
