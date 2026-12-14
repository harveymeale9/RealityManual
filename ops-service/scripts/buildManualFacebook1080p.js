#!/usr/bin/env node
'use strict';

// Run outside ops-service so a deployment cannot interrupt an encode. This
// creates a posting copy; it never replaces the finished 4K master.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const r2 = require('../src/r2Storage').setup({
  endpoint: process.env.R2_ENDPOINT,
  bucket: process.env.R2_BUCKET_NAME,
  accessKeyId: process.env.R2_ACCESS_KEY_ID,
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY
});

function probe(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file],
  { encoding: 'utf8', timeout: 30000 });
  if (result.status !== 0) throw new Error('ffprobe failed: ' + result.stderr);
  return JSON.parse(result.stdout);
}

async function run() {
  const id = process.argv[2];
  const expectedBytes = Number(process.argv[3]);
  const sourceKey = process.argv[4] || r2.objectKey(id);
  if (!/^[a-f0-9-]{36}$/.test(id || '') || !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || !r2.configured) {
    throw new Error('Usage: node buildManualFacebook1080p.js <piece-id> <original-byte-count> with R2 credentials');
  }
  if (!sourceKey.startsWith('publish-ready/' + id + '/') || !sourceKey.endsWith('.mp4')) {
    throw new Error('Original source key must be a publish-ready MP4 for this piece.');
  }
  const destinationKey = r2.manualFacebookCopyKey(id, expectedBytes);
  try {
    const existing = await r2.headKey(destinationKey);
    if (existing.sizeBytes > 0) {
      console.log('Already uploaded:', id, existing.sizeBytes, 'bytes');
      return;
    }
  } catch (error) {
    if (error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound') throw error;
  }
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rm-manual-fb-'));
  try {
    const local = path.join(process.env.RM_OPS_DATA_DIR || '/root/ops-service-data', 'uploads', 'videos', id + '-final');
    let source;
    try {
      const stat = await fs.promises.stat(local);
      if (stat.isFile() && stat.size === expectedBytes) source = local;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!source) {
      const remote = await r2.headKey(sourceKey);
      if (remote.sizeBytes !== expectedBytes) throw new Error('Original R2 master changed; refusing stale encode.');
      source = path.join(tempDir, 'original.mp4');
      await r2.downloadKey(sourceKey, source, { minimumFreeBytes: 8 * 1024 ** 3 });
    }
    const original = probe(source);
    const video = original.streams.find((stream) => stream.codec_type === 'video');
    if (video?.codec_name !== 'h264' || video.width < 1920 || video.height < 1080 ||
        Math.abs(video.width / video.height - 16 / 9) > 0.02) {
      throw new Error('Source is not a supported 16:9 HD H.264 master.');
    }
    const prebuilt = path.join(process.env.RM_OPS_DATA_DIR || '/root/ops-service-data',
      'manual-facebook-1080p', id + '-' + expectedBytes + '.mp4');
    const output = fs.existsSync(prebuilt) ? prebuilt : path.join(tempDir, 'posting-1080p.mp4');
    if (output !== prebuilt) {
      await new Promise((resolve, reject) => {
        const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', source,
          '-vf', 'scale=1920:1080:flags=lanczos', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
          '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-y', output],
        { stdio: 'inherit' });
        child.on('error', reject);
        child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('ffmpeg exited ' + code)));
      });
    }
    const copy = probe(output);
    const copyVideo = copy.streams.find((stream) => stream.codec_type === 'video');
    const copyAudio = copy.streams.find((stream) => stream.codec_type === 'audio');
    const bytes = (await fs.promises.stat(output)).size;
    if (copyVideo?.width !== 1920 || copyVideo.height !== 1080 || copyVideo.codec_name !== 'h264' ||
        copyAudio?.codec_name !== 'aac' || Math.abs(Number(copy.format.duration) - Number(original.format.duration)) > 1 ||
        bytes >= expectedBytes) throw new Error('1080p posting copy failed quality verification.');
    await r2.uploadManualFacebookCopy(id, expectedBytes, output);
    console.log('Uploaded verified 1080p copy:', id, bytes, 'bytes,', Number(copy.format.duration).toFixed(1), 'seconds');
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error.message); process.exitCode = 1; });
