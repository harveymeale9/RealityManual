#!/usr/bin/env node
'use strict';

// One-off recovery build. This never edits the live project database or the
// original camera media. It renders the two saved Editor decisions from their
// archived 4K originals, then stream-copies the adjacent 4K programmes.
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('child_process');
const Database = require('better-sqlite3');
const editor = require('../src/videoEditorService');
const r2 = require('../src/r2Storage');

const run = promisify(execFile);
const dataDir = '/root/ops-service-data';
const ids = [
  '7ac855a5-c729-4009-9e2c-09ac26d23ab5',
  '40d24755-dc99-4aa2-a286-bf6bd8155beb'
];
const mergedId = 'b3f83c79-30f5-4a66-bab4-000209fa476f';
const expectedRevisions = [89, 38];
const destination = path.join(dataDir, 'editor', mergedId, '4k-master.mp4');
const scratch = fs.mkdtempSync(path.join(dataDir, 'tmp', 'merge-304-308-4k-'));
const reusePartsFrom = process.argv[2] === '--reuse-parts-from' ? path.resolve(process.argv[3] || '') : '';
if (reusePartsFrom && !reusePartsFrom.startsWith(path.join(dataDir, 'tmp', 'merge-304-308-4k-'))) {
  throw new Error('Refusing to reuse parts from outside this one-off render workspace.');
}

function readEnv(name) {
  const env = fs.readFileSync('/root/realitymanual-repo/ops-service/.env', 'utf8');
  const line = env.match(new RegExp('^' + name + '=(.*)$', 'm'));
  return process.env[name] || (line && line[1].trim().replace(/^['"]|['"]$/g, '')) || '';
}
function freeBytes() {
  const stat = fs.statfsSync(scratch);
  return stat.bavail * stat.bsize;
}
function log(message) { process.stdout.write(new Date().toISOString() + ' ' + message + '\n'); }
async function verifiedPart(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 1024) return false;
  try {
    const result = await run('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration:stream=codec_type,width,height', '-of', 'json', file]);
    const parsed = JSON.parse(result.stdout);
    return Number(parsed.format && parsed.format.duration) > 0.1 &&
      parsed.streams.some(stream => stream.codec_type === 'video' && stream.width === 3840 && stream.height === 2160) &&
      parsed.streams.some(stream => stream.codec_type === 'audio');
  } catch (_) { return false; }
}

async function main() {
  if (fs.existsSync(destination)) throw new Error('4K destination already exists; refusing to overwrite it.');
  const source = new Database(path.join(dataDir, 'db.sqlite'), { readonly: true });
  const snapshot = new Database(path.join(scratch, 'projects.sqlite'));
  const segmentCounts = [];
  snapshot.exec('CREATE TABLE records (store_name TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(store_name,id))');
  const insert = snapshot.prepare('INSERT INTO records(store_name,id,data,updated_at) VALUES(?,?,?,?)');
  ids.forEach(function (id, index) {
    const row = source.prepare("SELECT data,updated_at FROM records WHERE store_name='editorProjects' AND id=?").get(id);
    if (!row) throw new Error('Missing original Editor project ' + id);
    const project = JSON.parse(row.data);
    if (project.editRevision !== expectedRevisions[index] || project.renderStatus !== 'ready' || project.renderDirty) {
      throw new Error('Saved edit changed for ' + id + '; refusing to render stale cuts.');
    }
    if (Number(project.originalWidth) !== 3840 || Number(project.originalHeight) !== 2160 || !project.sourceStorageObjectKey) {
      throw new Error('Verified 4K original is missing for ' + id);
    }
    project.productionPieceId = id; // Snapshot only: allows the existing master renderer to run.
    segmentCounts.push(editor.editorTimelineSegments(project, editor.cutsForProject(project)).length);
    insert.run('editorProjects', id, JSON.stringify(project), row.updated_at);
    const projectDir = path.join(scratch, 'editor', id);
    fs.mkdirSync(projectDir, { recursive: true });
    fs.symlinkSync(path.join(dataDir, 'editor', id, 'source'), path.join(projectDir, 'source'));
  });
  source.close();
  if (freeBytes() < 8 * 1024 ** 3) throw new Error('Not enough free disk for a safe 4K build.');
  const storage = r2.setup({ endpoint: readEnv('R2_ENDPOINT'), bucket: readEnv('R2_BUCKET_NAME'),
    accessKeyId: readEnv('R2_ACCESS_KEY_ID'), secretAccessKey: readEnv('R2_SECRET_ACCESS_KEY') });
  const service = editor.setup({ db: snapshot, dataDir: scratch, storage,
    transcribeDetailed: async function () { throw new Error('Transcription must not run in the 4K recovery build.'); } });
  const parts = [];
  for (let i = 0; i < ids.length; i++) {
    // A full 4K graph with 80-124 retained shots keeps every branch alive at
    // once and was OOM-killed on this 8 GB host. Each batch ends at an
    // existing transcript cut, so no editorial decision is changed.
    const batchSize = 1;
    for (let start = 0; start < segmentCounts[i]; start += batchSize) {
      const end = Math.min(start + batchSize, segmentCounts[i]);
      const part = path.join(scratch, 'part-' + i + '-' + start + '.mp4');
      parts.push(part);
      if (reusePartsFrom) {
        const previous = path.join(reusePartsFrom, path.basename(part));
        if (await verifiedPart(previous)) {
          fs.linkSync(previous, part);
          log('Reusing verified 4K/audio shot ' + (start + 1) + ' from source ' + (i + 1));
          continue;
        }
      }
      log('Rendering source ' + (i + 1) + '/2 retained shots ' + (start + 1) + '-' + end + '/' + segmentCounts[i]);
      let result;
      for (let attempt = 1; attempt <= 3; attempt++) {
        let lastLogged = -10;
        try {
          result = await service.renderProductionMaster(ids[i], part, function (percent) {
            if (percent >= lastLogged + 10 || percent === 100) { log('Source ' + (i + 1) + ' shots ' + (start + 1) + '-' + end + ': ' + percent + '%'); lastLogged = percent; }
          }, {
            segmentRange: { start: start, end: end },
            fastSeekSingleSegment: true,
            masterRateCap: '12M',
            omitOpeningPreroll: i !== 0 || start !== 0,
            omitOutro: i !== ids.length - 1 || end !== segmentCounts[i]
          });
          break;
        } catch (error) {
          fs.rmSync(part, { force: true });
          if (attempt === 3) throw error;
          log('Shot render verification failed; retrying same saved cut (' + attempt + '/3)');
        }
      }
      if (result.width !== 3840 || result.height !== 2160) throw new Error('Part rendered below 4K.');
      log('Part complete: ' + result.duration.toFixed(3) + ' seconds, ' + result.sizeBytes + ' bytes');
    }
  }
  const partBytes = parts.reduce(function (sum, file) { return sum + fs.statSync(file).size; }, 0);
  if (freeBytes() < partBytes + 512 * 1024 ** 2) throw new Error('Not enough free disk to join the verified 4K parts safely.');
  const listPath = path.join(scratch, 'concat.txt');
  fs.writeFileSync(listPath, parts.map(function (file) { return "file '" + file + "'"; }).join('\n') + '\n');
  const joined = path.join(scratch, 'joined.mp4');
  log('Joining the two encoded 4K parts without another video encode');
  await run('ffmpeg', ['-hide_banner','-loglevel','error','-y','-f','concat','-safe','0','-i',listPath,
    '-map','0:v:0','-map','0:a:0','-c','copy','-movflags','+faststart',joined], { maxBuffer: 1024 * 1024 });
  const probe = JSON.parse((await run('ffprobe', ['-v','error','-show_entries','stream=index,codec_type,width,height,codec_name:format=duration',
    '-of','json',joined])).stdout);
  const video = probe.streams.find(function (stream) { return stream.codec_type === 'video'; });
  if (!video || video.width !== 3840 || video.height !== 2160 || !probe.streams.some(function (stream) { return stream.codec_type === 'audio'; })) {
    throw new Error('Joined video failed 4K/audio verification.');
  }
  const duration = Number(probe.format.duration);
  if (Math.abs(duration - 2745.576) > 3) throw new Error('Joined video duration differs from the approved cut: ' + duration);
  // link(2) is an atomic no-overwrite publish even if an older recovery
  // process reaches the same destination while this one is still running.
  fs.linkSync(joined, destination);
  log('Verified 4K joined master ready: ' + destination + ' (' + duration.toFixed(3) + ' seconds)');
  snapshot.close();
  // The joined master is the durable output. Every file in this unique
  // mkdtemp directory is an intermediate from this one-off build; releasing
  // it before Production mixes music avoids holding three 4K copies at once.
  fs.rmSync(scratch, { recursive: true });
}

main().catch(function (error) {
  console.error('4K build stopped safely:', String(error.message || error).replace(/https:\/\/[^\s]+/g, '[archived source]'));
  console.error('Scratch retained for inspection: ' + scratch);
  process.exitCode = 1;
});
