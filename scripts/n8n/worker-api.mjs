#!/usr/bin/env node
import http from 'node:http';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const pipelineScript = path.join(projectRoot, 'scripts', 'n8n', 'run-video-pipeline.mjs');
const port = Math.max(1024, Math.min(65535, Number(process.env.YUXIVO_WORKER_PORT) || 8090));
const maxBodyBytes = 16 * 1024;
let jobRunning = false;

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBodyBytes) throw new Error('Yêu cầu vượt quá giới hạn kích thước.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { ok: true, service: 'yuxivo-video-worker' });
    return;
  }
  if (req.method !== 'POST' || req.url !== '/run') {
    sendJson(res, 404, { ok: false, error: 'Không tìm thấy endpoint.' });
    return;
  }
  if (jobRunning) {
    sendJson(res, 409, { ok: false, error: 'Đang xử lý một job video khác, thử lại sau.' });
    return;
  }

  jobRunning = true;
  try {
    const payload = await readJsonBody(req);
    if (!payload || !['link', 'discover', 'watchlist'].includes(payload.mode)) {
      sendJson(res, 400, { ok: false, error: 'Chế độ workflow không hợp lệ.' });
      return;
    }
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('hex');
    const { stdout } = await execFileAsync(process.execPath, [pipelineScript, encoded], {
      cwd: projectRoot,
      shell: false,
      timeout: 30 * 60 * 1000,
      maxBuffer: 8 * 1024 * 1024,
    });
    let result;
    try {
      result = JSON.parse(stdout);
    } catch {
      result = { ok: true, summary: 'Pipeline đã chạy xong. Kiểm tra hàng chờ bản nháp trong bot.' };
    }
    sendJson(res, 200, result);
  } catch (error) {
    const detail = String(error?.stderr || error?.message || 'Pipeline thất bại.')
      .replace(/[\r\n]+/g, ' ')
      .replaceAll(projectRoot, '[đường dẫn nội bộ]')
      .slice(-500);
    sendJson(res, 500, { ok: false, error: detail });
  } finally {
    jobRunning = false;
  }
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`Yuxivo video worker listening on ${port}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
