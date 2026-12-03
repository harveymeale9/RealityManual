'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

// This is only a lightweight viewing copy. Publishing always uses <id>-final.
// Copying the AAC stream means the audio Harvey checks is bit-for-bit the
// mastered audio in that publish file. Long reviews use 480p to keep their
// encode and browser playback costs reasonable.
function reviewHeightForDuration(duration) {
  return Number(duration) > 20 * 60 ? 480 : 720;
}

function sourceDuration(source) {
  try {
    return Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1', source], { timeout: 10000 }).toString().trim());
  } catch (error) { return NaN; }
}

function ffmpegArgs(source, output, picture) {
  const height = reviewHeightForDuration(sourceDuration(source));
  const width = height === 480 ? 854 : 1280;
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', picture || source,
    ...(picture ? ['-i', source] : []),
    '-map', '0:v:0', '-map', picture ? '1:a:0?' : '0:a:0?', '-sn', '-dn',
    ...(picture ? ['-c:v', 'copy'] : [
      '-vf', 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '29', '-pix_fmt', 'yuv420p'
    ]),
    '-threads', '2', '-c:a', 'copy', '-movflags', '+faststart', output
  ];
}

function openingBrightness(file) {
  const frame = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', file,
    '-frames:v', '1', '-vf', 'scale=16:16,format=gray', '-f', 'rawvideo', 'pipe:1'], { timeout: 15000 });
  if (frame.length !== 256) throw new Error('Could not inspect the opening frame.');
  return frame.reduce(function (total, value) { return total + value; }, 0) / frame.length;
}

function blackOpeningMismatch(source, picture) {
  // The publish master is authoritative. Old Editor decision previews can
  // have a black first frame despite the corrected master starting on the
  // book. They must never be reused as Final Check picture or accepted as a
  // fresh review copy.
  return openingBrightness(picture) < 25 && openingBrightness(source) > 40;
}

function matchingPicture(source, picture) {
  if (!picture || !fs.existsSync(picture)) return '';
  try {
    function probe(file) {
      const result = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=duration,width,height', '-of', 'json', file], { timeout: 10000 }));
      return result.streams && result.streams[0];
    }
    const master = probe(source);
    const small = probe(picture);
    if (!master || !small || !Number.isFinite(Number(master.duration)) || !Number.isFinite(Number(small.duration))) return '';
    // The 4K master can contain a few extra tenths of a second of black/audio
    // tail after the Editor picture. That must not force a full 4K transcode.
    if (Math.abs(Number(master.duration) - Number(small.duration)) > 0.5) return '';
    const height = reviewHeightForDuration(sourceDuration(source));
    if (Number(small.width) > (height === 480 ? 854 : 1280) || Number(small.height) > height) return '';
    if (blackOpeningMismatch(source, picture)) return '';
    return picture;
  } catch (error) { return ''; }
}

function fresh(source, output) {
  try {
    const original = fs.statSync(source);
    const preview = fs.statSync(output);
    return preview.size > 1024 && preview.mtimeMs >= original.mtimeMs;
  } catch (error) { return false; }
}

function setup(options) {
  const onSettled = options && options.onSettled;
  const run = options && options.run || function (source, output, picture) {
    return new Promise(function (resolve, reject) {
      const child = spawn('ffmpeg', ffmpegArgs(source, output, picture), { stdio: ['ignore', 'ignore', 'pipe'] });
      let errorText = '';
      child.stderr.on('data', function (chunk) { errorText = (errorText + chunk.toString()).slice(-1000); });
      child.on('error', reject);
      child.on('close', function (code) {
        if (code === 0) resolve();
        else reject(new Error('Review encode failed (' + code + '): ' + errorText.trim()));
      });
    });
  };
  const jobs = new Map();
  const errors = new Map();
  const openingChecks = new Map();

  function reviewIsFresh(source, output) {
    if (!fresh(source, output)) return false;
    const original = fs.statSync(source);
    const preview = fs.statSync(output);
    const key = [source, original.size, original.mtimeMs, output, preview.size, preview.mtimeMs].join(':');
    if (openingChecks.has(key)) return openingChecks.get(key);
    let aligned = false;
    try { aligned = !blackOpeningMismatch(source, output); }
    catch (error) { /* Regenerate from the verified master if inspection fails. */ }
    if (openingChecks.size >= 256) openingChecks.clear();
    openingChecks.set(key, aligned);
    return aligned;
  }

  function start(id, source, output, picture, force) {
    if (!force && reviewIsFresh(source, output)) {
      const stat = fs.statSync(output);
      return { status: 'ready', version: Math.round(stat.mtimeMs) + '-' + stat.size };
    }
    if (jobs.has(id)) return { status: 'preparing' };
    if (errors.has(id)) return { status: 'error', message: errors.get(id) };
    if (!fs.existsSync(source)) return { status: 'missing' };
    const sourceStat = fs.statSync(source);
    const temp = path.join(path.dirname(output), path.basename(output) + '.' + crypto.randomUUID() + '.tmp.mp4');
    const reviewPicture = matchingPicture(source, picture);
    const job = Promise.resolve().then(function () { return run(source, temp, reviewPicture); }).then(function () {
      const current = fs.statSync(source);
      if (current.size !== sourceStat.size || current.mtimeMs !== sourceStat.mtimeMs) {
        throw new Error('The publish master changed while its review copy was being made.');
      }
      if (fs.statSync(temp).size <= 1024) throw new Error('The review copy was empty.');
      fs.renameSync(temp, output);
      errors.delete(id);
    }).catch(function (error) {
      errors.set(id, String(error.message || error).slice(0, 300));
    }).finally(function () {
      fs.rm(temp, { force: true }, function () {});
      jobs.delete(id);
      if (onSettled) {
        let result;
        if (errors.has(id)) result = { status: 'error', message: errors.get(id) };
        else if (reviewIsFresh(source, output)) {
          const stat = fs.statSync(output);
          result = { status: 'ready', version: Math.round(stat.mtimeMs) + '-' + stat.size };
        } else {
          const message = 'Review copy did not pass playback verification.';
          errors.set(id, message);
          result = { status: 'error', message: message };
        }
        try { onSettled(id, result); }
        catch (error) { console.error('Review handoff failed for ' + id + ':', error.message); }
      }
    });
    jobs.set(id, job);
    return { status: 'preparing' };
  }

  function retry(id, source, output, picture) {
    errors.delete(id);
    return start(id, source, output, picture, true);
  }

  return { start: start, retry: retry, fresh: fresh, jobs: jobs };
}

module.exports = { setup: setup, ffmpegArgs: ffmpegArgs, fresh: fresh, matchingPicture: matchingPicture,
  reviewHeightForDuration: reviewHeightForDuration, sourceDuration: sourceDuration };
