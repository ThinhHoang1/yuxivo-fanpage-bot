import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const output = process.argv[2];
if (!output || !fs.statSync(output).isDirectory()) {
  throw new Error('Cần cung cấp thư mục tạm đã tồn tại.');
}

const dataRoot = path.join(root, 'data');
const assetsRoot = path.join(root, 'assets');
const state = JSON.parse(fs.readFileSync(path.join(dataRoot, 'state.json'), 'utf8'));
const files = new Map();

function relativeWithin(base, file) {
  const relative = path.relative(base, file);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    ? relative
    : null;
}

function archivePath(relative) {
  return relative.split(path.sep).join('/');
}

for (const draft of state.drafts ?? []) {
  if (!Array.isArray(draft.mediaPaths)) continue;
  draft.mediaPaths = draft.mediaPaths.map((mediaPath) => {
    const absolute = path.resolve(mediaPath);
    const dataRelative = relativeWithin(dataRoot, absolute);
    const assetRelative = relativeWithin(assetsRoot, absolute);
    if (!dataRelative && !assetRelative) {
      throw new Error('Có media nằm ngoài thư mục data hoặc assets. Hãy kiểm tra trước khi chuyển.');
    }
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      throw new Error('Có media của bản nháp không còn trên đĩa. Hãy kiểm tra trước khi chuyển.');
    }
    const relative = dataRelative
      ? `data/${archivePath(dataRelative)}`
      : `assets/${archivePath(assetRelative)}`;
    if (dataRelative) files.set(relative, absolute);
    return `/workspace/${relative}`;
  });
}

function collectModels(directory) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) collectModels(absolute);
    else if (entry.isFile()) files.set(`data/${archivePath(path.relative(dataRoot, absolute))}`, absolute);
  }
}

collectModels(path.join(dataRoot, 'models'));
// Chat history and pending chat edits are not needed to resume the publishing queue.
state.chatSessions = {};
state.antigravityConversations = {};
state.pendingCaptionEdits = {};
fs.writeFileSync(path.join(output, 'state.json'), JSON.stringify(state, null, 2));
fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(
  [...files].map(([entry, source]) => ({ entry, source })),
));
process.stdout.write(`Đã chuẩn bị ${state.drafts?.length ?? 0} bản nháp và ${files.size} tệp.\n`);
