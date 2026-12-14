'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pipeline } = require('stream/promises');

const FINAL_SUFFIX = '-final';
const MIN_SHORT_WIDTH = 720;
const MIN_LONG_HEIGHT = 1080;
const MIN_ARCHIVE_BIT_RATE = 650000;

// These five R2 objects were independently probed on 13 December 2026.
// The size is part of the key so a replacement is probed again.
const verifiedR2 = new Map([
  ['1d3ef992-27e3-4b93-a1d1-6a13683c5976:267980555', [1080, 1920]],
  ['13eeee57-3dce-4da9-942b-826c372f14ee:1820089267', [3840, 2160]],
  ['e798f47b-3349-4af9-b88c-375fa7d55c43:4398170211', [3840, 2160]],
  ['b3f83c79-30f5-4a66-bab4-000209fa476f:4491002863', [3840, 2160]],
  ['9b9381d8-7e8e-4c96-8159-b56c541b1c4c:2768720173', [3840, 2160]]
]);

function videoDimensions(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name,bit_rate', '-of', 'json', file],
  { encoding: 'utf8', timeout: 20000, maxBuffer: 128 * 1024 });
  if (result.status !== 0) return null;
  try {
    const stream = JSON.parse(result.stdout).streams[0];
    if (stream.codec_name !== 'h264' || !stream.width || !stream.height) return null;
    return { width: stream.width, height: stream.height, bitRate: Number(stream.bit_rate) || 0 };
  } catch (_) { return null; }
}

function acceptable(piece, dimensions) {
  if (!dimensions) return false;
  const kind = String(piece.contentType || piece.type || '');
  if (kind === 'longform') return dimensions.width >= 1920 && dimensions.height >= MIN_LONG_HEIGHT;
  if (kind === 'short' || kind === 'long_short' || kind === 'ultra_short') {
    return dimensions.width >= 1080 && dimensions.height >= 1920 ||
      dimensions.width >= MIN_SHORT_WIDTH && dimensions.height >= 1280 &&
      dimensions.bitRate >= MIN_ARCHIVE_BIT_RATE;
  }
  return false;
}

function setup(options) {
  const { dataDir, listPieces, analytics, r2 } = options;
  const cacheFile = path.join(dataDir, 'manual-facebook-quality.json');
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch (_) {}
  const pending = new Map();

  function remember(identity, dimensions) {
    cache[identity] = dimensions || false;
    const temp = cacheFile + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(cache));
    fs.renameSync(temp, cacheFile);
  }

  async function inspectR2(piece, remote) {
    const identity = 'r2:' + remote.key + ':' + remote.sizeBytes;
    if (Object.prototype.hasOwnProperty.call(cache, identity)) return cache[identity] || null;
    const audited = verifiedR2.get(piece.id + ':' + remote.sizeBytes);
    if (audited) {
      const dimensions = { width: audited[0], height: audited[1] };
      remember(identity, dimensions);
      return dimensions;
    }
    if (pending.has(identity)) return pending.get(identity);
    const job = (async function () {
      const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'manual-fb-probe-'));
      try {
        const file = path.join(dir, 'head.mp4');
        const lastByte = Math.min(remote.sizeBytes, 8 * 1024 * 1024) - 1;
        const stream = await r2.readStream(remote.key, 'bytes=0-' + lastByte);
        await pipeline(stream.body, fs.createWriteStream(file));
        const dimensions = videoDimensions(file);
        // A partial MP4 without an early moov atom cannot be reliably probed.
        // Leave it unlisted rather than guessing its quality.
        if (dimensions) remember(identity, dimensions);
        return dimensions;
      } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
    })().finally(function () { pending.delete(identity); });
    pending.set(identity, job);
    return job;
  }

  async function sourceFor(piece) {
    const local = path.join(dataDir, 'uploads', 'videos', piece.id + FINAL_SUFFIX);
    let best = null;
    try {
      const stat = await fs.promises.stat(local);
      if (stat.isFile() && stat.size > 0) {
        const dimensions = videoDimensions(local);
        if (acceptable(piece, dimensions)) best = { kind: 'local', sizeBytes: stat.size,
          sourceLabel: 'Finished master',
          width: dimensions.width, height: dimensions.height, path: local };
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (piece.storageStatus === 'ready' && piece.storageObjectKey && r2.configured) {
      try {
        const remote = await r2.headKey(piece.storageObjectKey);
        const dimensions = await inspectR2(piece, remote);
        if (acceptable(piece, dimensions)) {
          const contender = { kind: 'r2', key: remote.key, sizeBytes: remote.sizeBytes,
            sourceLabel: 'Finished master',
            width: dimensions.width, height: dimensions.height };
          if (!best || contender.width * contender.height > best.width * best.height ||
              contender.width * contender.height === best.width * best.height && contender.sizeBytes > best.sizeBytes) best = contender;
        }
      } catch (error) { console.error('[manual-facebook] Media inspection failed for', piece.id, error.message); }
    }
    // A few older 4K masters survive only on the VPS. Keep the local master,
    // but serve a verified byte-identical R2 copy directly when one exists.
    // This avoids routing multi-gigabyte downloads through Express/nginx.
    if (piece.contentType === 'longform' && best?.kind === 'local' && r2.configured &&
        typeof r2.manualFacebookOriginalKey === 'function') {
      try {
        const remote = await r2.headKey(r2.manualFacebookOriginalKey(piece.id, best.sizeBytes));
        if (remote.sizeBytes === best.sizeBytes) {
          const dimensions = await inspectR2(piece, remote);
          if (dimensions && dimensions.width === best.width && dimensions.height === best.height) {
            best = { ...best, kind: 'r2', key: remote.key, sourceLabel: 'Finished master' };
            delete best.path;
          }
        }
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound')
          console.error('[manual-facebook] 4K copy unavailable for', piece.id, error.message);
      }
    }
    // The normal publish-ready object was historically purged 14 days after
    // release. A separate, size-verified backup retained Facebook's finished
    // Reel rendition. Offer only its genuinely usable 720p+ copies, never
    // the 360p archive or an unedited Editor camera original.
    if (r2.configured && piece.facebookVideoId && piece.contentType !== 'longform' &&
        (!best || best.width < 1080)) {
      const key = 'facebook-repost/2026-11-17/' + piece.id + '.mp4';
      try {
        const remote = await r2.headKey(key);
        const dimensions = await inspectR2(piece, remote);
        if (acceptable(piece, dimensions)) {
          const contender = { kind: 'r2', key: remote.key, sizeBytes: remote.sizeBytes,
            sourceLabel: 'Facebook 720p archive',
            width: dimensions.width, height: dimensions.height };
          if (!best || contender.width * contender.height > best.width * best.height ||
              contender.width * contender.height === best.width * best.height && contender.sizeBytes > best.sizeBytes) best = contender;
        }
      } catch (error) {
        if (error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound')
          console.error('[manual-facebook] Reel backup unavailable for', piece.id, error.message);
      }
    }
    return best;
  }

  async function fastSourceFor(piece, source) {
    if (!source || piece.contentType !== 'longform' || !r2.configured) return null;
    try {
      const remote = await r2.headKey(r2.manualFacebookCopyKey(piece.id, source.sizeBytes));
      const dimensions = await inspectR2(piece, remote);
      if (dimensions && dimensions.width === 1920 && dimensions.height === 1080 &&
          remote.sizeBytes > 0 && remote.sizeBytes < source.sizeBytes) {
        return { kind: 'r2', key: remote.key, sizeBytes: remote.sizeBytes,
          width: dimensions.width, height: dimensions.height };
      }
    } catch (error) {
      if (error.$metadata?.httpStatusCode !== 404 && error.name !== 'NotFound') {
        console.error('[manual-facebook] 1080p copy unavailable for', piece.id, error.message);
      }
    }
    return null;
  }

  async function list() {
    const scores = new Map(analytics.dashboard().pieces.map(function (row) { return [row.id, row]; }));
    const pieces = listPieces().filter(function (piece) {
      return piece.stage === 'live' && piece.postedAt &&
        ['short', 'long_short', 'ultra_short', 'longform'].includes(piece.contentType);
    });
    const inspected = await Promise.all(pieces.map(async function (piece) {
      const source = await sourceFor(piece);
      if (!source) return null;
      const fastSource = await fastSourceFor(piece, source);
      const score = scores.get(piece.id) || {};
      const title = String(piece.title || '').trim();
      if (!title) return null;
      const body = String(piece.socialDescriptionText || '').trim();
      return { id: piece.id, title, description: title + (body ? '\n\n' + body : ''),
        contentType: piece.contentType, postedAt: piece.postedAt, views: score.views == null ? null : score.views,
        width: source.width, height: source.height, sizeBytes: source.sizeBytes,
        sourceLabel: source.sourceLabel,
        downloadUrl: '/api/manual-facebook/posts/' + piece.id + '/download',
        fastDownloadUrl: fastSource ? '/api/manual-facebook/posts/' + piece.id + '/download?quality=1080p' : null,
        fastSizeBytes: fastSource ? fastSource.sizeBytes : null };
    }));
    return inspected.filter(Boolean).sort(function (a, b) {
      return (b.views == null ? -1 : b.views) - (a.views == null ? -1 : a.views) ||
        String(b.postedAt).localeCompare(String(a.postedAt));
    });
  }

  async function downloadSource(id, quality) {
    const piece = listPieces().find(function (row) { return row.id === id && row.stage === 'live'; });
    if (!piece) return null;
    const source = await sourceFor(piece);
    return quality === '1080p' ? fastSourceFor(piece, source) : source;
  }

  return { list, downloadSource, acceptable, videoDimensions };
}

module.exports = { setup, acceptable, videoDimensions };
