#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function translateDraftPathsToWindows(draftId) {
  const hostRoot = String(process.env.YUXIVO_HOST_ROOT || '').trim();
  if (!/^[a-z]:[\\/]/i.test(hostRoot)) throw new Error('YUXIVO_HOST_ROOT chưa được cấu hình.');
  const statePath = path.join(projectRoot, 'data', 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const draft = (state.drafts || []).find((item) => item.id === draftId);
  if (!draft) throw new Error('Không tìm thấy bản nháp vừa tạo trong state.json.');
  draft.mediaPaths = (draft.mediaPaths || []).map((mediaPath) => {
    const absolute = path.resolve(mediaPath);
    const relative = path.relative(path.join(projectRoot, 'data'), absolute);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error('Đường dẫn media nằm ngoài data của dự án.');
    }
    return path.win32.resolve(hostRoot.replaceAll('/', '\\'), 'data', ...relative.split(path.sep));
  });
  const tempPath = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tempPath, statePath);
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const encoded = process.argv[2] || '';
if (!/^(?:[a-f\d]{2})+$/i.test(encoded)) fail('Payload không hợp lệ.');

let payload;
try {
  payload = JSON.parse(Buffer.from(encoded, 'hex').toString('utf8'));
} catch {
  fail('Không đọc được dữ liệu workflow.');
}

const mode = payload?.mode;
const args = [path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(projectRoot, 'src', 'cli.ts')];
if (mode === 'link') {
  const rawUrl = String(payload.url || '').trim();
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    fail('Link video không hợp lệ.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    fail('Chỉ nhận URL HTTP/HTTPS công khai.');
  }
  args.push('reel', parsed.toString(), '--dub', '--notify');
} else if (mode === 'discover') {
  const topic = String(payload.topic || '').trim().slice(0, 120);
  if (!topic) fail('Cần nhập chủ đề để săn video.');
  args.push('viral-reel', '--topic', topic, '--dub', '--notify');
} else if (mode === 'watchlist') {
  args.push('watch', 'scan', '--dub', '--notify');
} else {
  fail('Chế độ workflow không được hỗ trợ.');
}

try {
  const { stdout } = await execFileAsync(process.execPath, args, {
    cwd: projectRoot,
    shell: false,
    windowsHide: true,
    timeout: 30 * 60 * 1000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const draftId = /(?:thành công|tạo Reels mới)[^\n]*?(fp_[a-zA-Z0-9_-]+)/i.exec(stdout)?.[1] ||
    /\b(fp_[a-zA-Z0-9_-]+)\b/.exec(stdout)?.[1] || null;
  if (draftId) translateDraftPathsToWindows(draftId);
  process.stdout.write(JSON.stringify({
    ok: true,
    draftId,
    status: 'pending_approval',
    summary: draftId
      ? `Đã tạo bản nháp ${draftId}, đã gửi preview qua Zalo nếu kênh đang bật.`
      : 'Đã chạy xong pipeline. Kiểm tra hàng chờ bản nháp trong bot.',
  }));
} catch (error) {
  const detail = String(error?.stderr || error?.message || 'Pipeline thất bại.')
    .replace(/[\r\n]+/g, ' ')
    .replaceAll(projectRoot, '[đường dẫn nội bộ]')
    .replace(/[A-Z]:\\[^ ]+/gi, '[đường dẫn nội bộ]')
    .slice(-500);
  process.stderr.write(JSON.stringify({ ok: false, error: detail }));
  process.exit(1);
}
