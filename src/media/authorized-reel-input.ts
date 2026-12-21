import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, lstat, open, realpath, rm } from 'node:fs/promises';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const MAX = 128 * 1024 * 1024;
const blocked = new BlockList();
for (const [network,prefix] of Object.entries({
  '0.0.0.0':8,'10.0.0.0':8,'100.64.0.0':10,'127.0.0.0':8,'169.254.0.0':16,
  '172.16.0.0':12,'192.0.0.0':24,'192.0.2.0':24,'192.88.99.0':24,'192.168.0.0':16,
  '198.18.0.0':15,'198.51.100.0':24,'203.0.113.0':24,'224.0.0.0':3,
})) blocked.addSubnet(network,prefix,'ipv4');

async function verifyMp4(file: string) {
  const { stdout } = await promisify(execFile)('ffprobe', [
    '-v','error','-protocol_whitelist','file','-f','mov','-show_entries',
    'format=duration:stream=codec_type,width,height','-of','json',file,
  ], { timeout: 15_000,maxBuffer: 128*1024 });
  const info = JSON.parse(stdout);
  const duration = Number(info.format?.duration);
  if (!(duration > 0 && duration <= 600) || !info.streams?.some(
    (s: {codec_type: string; width?: number; height?: number}) =>
      s.codec_type === 'video' && (s.width ?? 0) > 0 && (s.height ?? 0) > 0,
  )) throw new Error('MP4 must contain video and be at most 10 minutes');
}

export async function withAuthorizedReelInput<T>(
  target: string, inboxDir: string, output: (video: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'yuxivo-ingest-'));
  const file = path.join(dir, 'input.mp4');
  const signal = AbortSignal.timeout(30_000);
  const copy = async (src: Readable) => {
    let total = 0;
    const limit = new Transform({ transform(chunk, _encoding, cb) {
      total += chunk.length;
      cb(total > MAX ? new Error('MP4 exceeds 128 MiB') : null, chunk);
    }});
    await pipeline(src,limit,createWriteStream(file,{flags:'wx',mode:0o600}),{ signal });
  };
  try {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
      const url = new URL(target);
      const host = url.hostname;
      const allowed = new Set((process.env.YUXIVO_AUTHORIZED_MP4_HOSTS ?? '').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean));
      if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
          !host.includes('.') || isIP(host) || !allowed.has(host) || !/\.mp4$/i.test(url.pathname)) {
        throw new Error('Supply an authorized HTTPS MP4 from an explicitly allowed hostname');
      }
      // Resolve once, validate all IPv4 answers, and pin the actual TLS connection.
      const ips = await Promise.race([lookup(host,{family:4,all:true}), new Promise<never>((_,reject)=>
        signal.addEventListener('abort',()=>reject(new Error('DNS timed out')),{once:true}))]);
      if (!ips.length || ips.some(x=>blocked.check(x.address,'ipv4'))) throw new Error('Non-public address rejected');
      const ip = ips[0].address;
      await new Promise<void>((resolve,reject)=>{
        const requestOptions: RequestOptions & { autoSelectFamily: boolean } = {
          signal, agent:false, family:4, autoSelectFamily:false,
          lookup: (_host,_options,cb)=>cb(null,ip,4),
        };
        get(url, requestOptions, res=>{
          if (res.statusCode !== 200 || !/^video\/mp4(?:\s*;|$)/i.test(res.headers['content-type'] ?? '') ||
              Number(res.headers['content-length'] ?? 0) > MAX) {
            res.destroy();
            reject(new Error('Expected direct HTTP 200 video/mp4; redirects are not followed'));
          } else void copy(res).then(resolve,reject);
        }).once('error',reject);
      });
    } else {
      if (!/^[^\\/:]+\.mp4$/i.test(target)) throw new Error('Supply an inbox MP4 filename, not a path');
      const input = path.join(await realpath(inboxDir), target);
      const before = await lstat(input, { bigint: true });
      if (!before.isFile() || before.size > BigInt(MAX)) throw new Error('Expected a regular inbox MP4 up to 128 MiB');
      const fd = await open(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const actual = await fd.stat({ bigint: true });
        // Windows path stats may return dev=0 even for the same file handle.
        const deviceChanged = before.dev !== 0n && actual.dev !== 0n && before.dev !== actual.dev;
        if (!actual.isFile() || actual.size > BigInt(MAX) || actual.ino !== before.ino ||
            actual.birthtimeNs !== before.birthtimeNs || deviceChanged)
          throw new Error('Inbox file changed during open');
        await copy(fd.createReadStream({autoClose:false}));
      } finally { await fd.close(); }
    }
    await verifyMp4(file);
    return await output(file);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}
