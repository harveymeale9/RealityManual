'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const {
  S3Client,
  HeadBucketCommand,
  HeadObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand
} = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

function clean(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max || 1000);
}

function setup(options) {
  options = options || {};
  const endpoint = clean(options.endpoint, 500).replace(/\/$/, '');
  const bucket = clean(options.bucket, 255);
  const accessKeyId = clean(options.accessKeyId, 500);
  const secretAccessKey = clean(options.secretAccessKey, 1000);
  const missing = [];
  if (!endpoint) missing.push('R2_ENDPOINT');
  if (!bucket) missing.push('R2_BUCKET_NAME');
  if (!accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  const configured = missing.length === 0;
  const commandTypes = options.commandTypes || {
    HeadBucketCommand: HeadBucketCommand,
    HeadObjectCommand: HeadObjectCommand,
    GetObjectCommand: GetObjectCommand,
    DeleteObjectCommand: DeleteObjectCommand,
    ListObjectsV2Command: ListObjectsV2Command,
    CreateMultipartUploadCommand: CreateMultipartUploadCommand,
    UploadPartCommand: UploadPartCommand,
    CompleteMultipartUploadCommand: CompleteMultipartUploadCommand,
    AbortMultipartUploadCommand: AbortMultipartUploadCommand
  };
  const client = options.client || (configured ? new S3Client({
    region: 'auto',
    endpoint: endpoint,
    credentials: { accessKeyId: accessKeyId, secretAccessKey: secretAccessKey }
  }) : null);
  const uploadFactory = options.uploadFactory || function (input) { return new Upload(input); };
  const signUrl = options.getSignedUrl || getSignedUrl;

  function requireConfigured() {
    if (!configured) throw new Error('R2 storage is not configured: missing ' + missing.join(', '));
  }

  function objectKey(pieceId) {
    const id = clean(pieceId, 128);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid media object id.');
    return 'publish-ready/' + id + '/final.mp4';
  }

  function editorSourceKey(projectId) {
    const id = clean(projectId, 128);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Invalid Editor project id.');
    return 'editor-sources/' + id + '/original.mp4';
  }

  function editorPreviewKey(projectId, kind, digest) {
    const id = clean(projectId, 128);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^(source|render)$/.test(kind) || !/^[a-f0-9]{16}$/.test(digest)) {
      throw new Error('Invalid Editor preview identity.');
    }
    return 'editor-previews/' + id + '/' + kind + '-v3-' + digest + '.mp4';
  }

  function finalReviewKey(pieceId, version) {
    const id = clean(pieceId, 128);
    const revision = clean(version, 80);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !/^\d+-\d+$/.test(revision)) {
      throw new Error('Invalid final review identity.');
    }
    return 'review-previews/' + id + '/' + revision + '.mp4';
  }

  async function headKey(key) {
    requireConfigured();
    const result = await client.send(new commandTypes.HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      key: key,
      sizeBytes: Number(result.ContentLength) || 0,
      etag: clean(result.ETag, 300).replace(/^"|"$/g, ''),
      contentType: clean(result.ContentType, 100) || 'video/mp4',
      metadata: result.Metadata && typeof result.Metadata === 'object' ? result.Metadata : {}
    };
  }

  async function uploadPath(key, filePath, contentType, metadata) {
    requireConfigured();
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error('The media file is missing or empty.');
    const upload = uploadFactory({
      client: client,
      params: {
        Bucket: bucket,
        Key: key,
        Body: fs.createReadStream(filePath),
        ContentType: clean(contentType, 100) || 'video/mp4',
        Metadata: metadata || {}
      },
      queueSize: 3,
      partSize: 16 * 1024 * 1024,
      leavePartsOnError: false
    });
    await upload.done();
    const remote = await headKey(key);
    if (remote.sizeBytes !== stat.size) {
      throw new Error('R2 upload verification failed: remote size did not match the media file.');
    }
    return remote;
  }

  async function uploadFile(pieceId, filePath, contentType) {
    return uploadPath(objectKey(pieceId), filePath, contentType, { pieceid: clean(pieceId, 128) });
  }

  async function uploadEditorSource(projectId, filePath, contentType) {
    return uploadPath(editorSourceKey(projectId), filePath, contentType, { editorprojectid: clean(projectId, 128) });
  }

  async function uploadEditorPreview(projectId, kind, digest, filePath) {
    return uploadPath(editorPreviewKey(projectId, kind, digest), filePath, 'video/mp4', {
      editorprojectid: clean(projectId, 128), previewkind: kind
    });
  }

  async function uploadFinalReview(pieceId, version, filePath) {
    return uploadPath(finalReviewKey(pieceId, version), filePath, 'video/mp4', {
      pieceid: clean(pieceId, 128), reviewversion: clean(version, 80)
    });
  }

  function manualFacebookCopyKey(pieceId, sourceBytes) {
    const id = clean(pieceId, 128);
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(sourceBytes) || sourceBytes <= 0) {
      throw new Error('Invalid manual Facebook source identity.');
    }
    return 'manual-facebook-1080p/' + id + '/' + sourceBytes + '.mp4';
  }

  async function uploadManualFacebookCopy(pieceId, sourceBytes, filePath) {
    return uploadPath(manualFacebookCopyKey(pieceId, sourceBytes), filePath, 'video/mp4', {
      pieceid: pieceId, sourcebytes: String(sourceBytes), purpose: 'manual-facebook-1080p'
    });
  }

  function manualFacebookOriginalKey(pieceId, sourceBytes) {
    const id = clean(pieceId, 128);
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(sourceBytes) || sourceBytes <= 0) {
      throw new Error('Invalid manual Facebook original identity.');
    }
    return 'manual-facebook-4k/' + id + '/' + sourceBytes + '.mp4';
  }

  async function uploadManualFacebookOriginal(pieceId, sourceBytes, filePath) {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size !== sourceBytes) throw new Error('Original size changed before R2 upload.');
    return uploadPath(manualFacebookOriginalKey(pieceId, sourceBytes), filePath, 'video/mp4', {
      pieceid: pieceId, sourcebytes: String(sourceBytes), purpose: 'manual-facebook-4k'
    });
  }

  async function deleteEditorPreviews(projectId) {
    requireConfigured();
    // Validate the project ID with the same boundary as preview uploads.
    const prefix = editorPreviewKey(projectId, 'source', '0000000000000000').replace(/source-v3-.*$/, '');
    let continuationToken;
    do {
      const page = await client.send(new commandTypes.ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken }));
      for (const item of page.Contents || []) {
        if (item.Key && item.Key.startsWith(prefix)) await deleteKey(item.Key);
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  async function beginEditorSource(projectId, contentType) {
    requireConfigured();
    const key = editorSourceKey(projectId);
    const result = await client.send(new commandTypes.CreateMultipartUploadCommand({
      Bucket: bucket, Key: key, ContentType: clean(contentType, 100) || 'video/mp4',
      Metadata: { editorprojectid: clean(projectId, 128) }
    }));
    if (!result.UploadId) throw new Error('R2 did not return a multipart upload id.');
    return { key: key, uploadId: result.UploadId };
  }

  async function uploadEditorSourcePart(projectId, uploadId, partNumber, body) {
    requireConfigured();
    if (!uploadId || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000 || !Buffer.isBuffer(body)) {
      throw new Error('Invalid Editor source part.');
    }
    const result = await client.send(new commandTypes.UploadPartCommand({
      Bucket: bucket, Key: editorSourceKey(projectId), UploadId: uploadId,
      PartNumber: partNumber, Body: body, ContentLength: body.length
    }));
    if (!result.ETag) throw new Error('R2 did not acknowledge the uploaded part.');
    return { PartNumber: partNumber, ETag: result.ETag };
  }

  async function finishEditorSource(projectId, uploadId, parts, expectedBytes) {
    requireConfigured();
    if (!uploadId || !Array.isArray(parts) || !parts.length || parts.length > 10000 ||
        parts.some(function (part, index) { return part.PartNumber !== index + 1 || !part.ETag; })) {
      throw new Error('Editor source multipart upload is incomplete.');
    }
    const key = editorSourceKey(projectId);
    await client.send(new commandTypes.CompleteMultipartUploadCommand({
      Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts }
    }));
    const remote = await headKey(key);
    if (remote.sizeBytes !== expectedBytes) throw new Error('R2 source verification failed: remote size did not match the recording.');
    return remote;
  }

  async function abortEditorSource(projectId, uploadId) {
    requireConfigured();
    if (!uploadId) return;
    await client.send(new commandTypes.AbortMultipartUploadCommand({
      Bucket: bucket, Key: editorSourceKey(projectId), UploadId: uploadId
    }));
  }

  function safeDataKey(value) {
    const key = clean(value, 1000);
    if (!/^(?:backups|facebook-repost)\/[A-Za-z0-9_./-]+\.json$/.test(key) || key.includes('..')) {
      throw new Error('Invalid R2 JSON object key.');
    }
    return key;
  }

  async function uploadJson(key, value) {
    requireConfigured();
    key = safeDataKey(key);
    const body = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
    const upload = uploadFactory({
      client: client,
      params: { Bucket: bucket, Key: key, Body: body, ContentType: 'application/json' },
      queueSize: 1,
      partSize: 5 * 1024 * 1024,
      leavePartsOnError: false
    });
    await upload.done();
    const remote = await headKey(key);
    if (remote.sizeBytes !== body.length) throw new Error('R2 JSON upload verification failed: remote size did not match.');
    return remote;
  }

  async function readJson(key) {
    requireConfigured();
    key = safeDataKey(key);
    const response = await client.send(new commandTypes.GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!response.Body) throw new Error('R2 returned an empty JSON object body.');
    let body;
    if (typeof response.Body.transformToString === 'function') body = await response.Body.transformToString('utf8');
    else {
      const chunks = [];
      for await (const chunk of response.Body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      body = Buffer.concat(chunks).toString('utf8');
    }
    return JSON.parse(body);
  }

  async function listKeys(prefix) {
    requireConfigured();
    prefix = clean(prefix, 900);
    if (!/^backups\/[A-Za-z0-9_./-]*$/.test(prefix) || prefix.includes('..')) throw new Error('Invalid R2 list prefix.');
    const objects = [];
    let continuationToken;
    do {
      const response = await client.send(new commandTypes.ListObjectsV2Command({
        Bucket: bucket, Prefix: prefix, ContinuationToken: continuationToken
      }));
      (response.Contents || []).forEach(function (item) {
        if (item.Key) objects.push({
          key: item.Key,
          sizeBytes: Number(item.Size) || 0,
          lastModified: item.LastModified ? new Date(item.LastModified).toISOString() : ''
        });
      });
      continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
    } while (continuationToken);
    return objects;
  }

  async function downloadKey(key, destination, options) {
    requireConfigured();
    options = options || {};
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    const response = await client.send(new commandTypes.GetObjectCommand({ Bucket: bucket, Key: key }));
    if (!response.Body) throw new Error('R2 returned an empty object body.');
    try {
      const minimumFreeBytes = Math.max(0, Number(options.minimumFreeBytes) || 0);
      if (minimumFreeBytes) {
        const guard = new Transform({ transform: function (chunk, encoding, callback) {
          try {
            const stat = fs.statfsSync(path.dirname(destination));
            if (Number(stat.bavail) * Number(stat.bsize || stat.frsize || 4096) < minimumFreeBytes + chunk.length) {
              return callback(new Error('Local editing workspace filled while restoring the R2 recording.'));
            }
            callback(null, chunk);
          } catch (error) { callback(error); }
        } });
        await pipeline(response.Body, guard, fs.createWriteStream(destination, { flags: 'wx' }));
      } else {
        await pipeline(response.Body, fs.createWriteStream(destination, { flags: 'wx' }));
      }
      const stat = await fs.promises.stat(destination);
      if (!stat.isFile() || stat.size <= 0) throw new Error('R2 download was empty.');
      return { path: destination, sizeBytes: stat.size, contentType: clean(response.ContentType, 100) || 'video/mp4' };
    } catch (error) {
      await fs.promises.rm(destination, { force: true });
      throw error;
    }
  }

  async function readStream(key, range) {
    requireConfigured();
    const input = { Bucket: bucket, Key: clean(key, 1000) };
    if (range) input.Range = clean(range, 100);
    const response = await client.send(new commandTypes.GetObjectCommand(input));
    if (!response.Body) throw new Error('R2 returned an empty object body.');
    return {
      body: response.Body,
      contentLength: Number(response.ContentLength) || 0,
      contentRange: clean(response.ContentRange, 200),
      contentType: clean(response.ContentType, 100) || 'application/octet-stream'
    };
  }

  async function signedGetUrl(key, expiresInSeconds, downloadName) {
    requireConfigured();
    const expiresIn = Math.max(60, Math.min(7 * 24 * 60 * 60, Math.round(Number(expiresInSeconds) || 3600)));
    const input = { Bucket: bucket, Key: key };
    if (downloadName) {
      const safeName = clean(downloadName, 180).replace(/[^A-Za-z0-9._-]/g, '_');
      if (!safeName) throw new Error('Invalid download filename.');
      input.ResponseContentDisposition = 'attachment; filename="' + safeName + '"';
    }
    return signUrl(client, new commandTypes.GetObjectCommand(input), { expiresIn: expiresIn });
  }

  async function deleteKey(key) {
    requireConfigured();
    await client.send(new commandTypes.DeleteObjectCommand({ Bucket: bucket, Key: key }));
  }

  async function health() {
    if (!configured) return { configured: false, connected: false, missing: missing.slice() };
    try {
      await client.send(new commandTypes.HeadBucketCommand({ Bucket: bucket }));
      return { configured: true, connected: true, bucket: bucket };
    } catch (error) {
      return { configured: true, connected: false, bucket: bucket, error: clean(error && error.message, 300) || 'R2 connection failed.' };
    }
  }

  return {
    configured: configured,
    bucket: bucket,
    missing: missing.slice(),
    objectKey: objectKey,
    editorSourceKey: editorSourceKey,
    editorPreviewKey: editorPreviewKey,
    finalReviewKey: finalReviewKey,
    manualFacebookCopyKey: manualFacebookCopyKey,
    manualFacebookOriginalKey: manualFacebookOriginalKey,
    headKey: headKey,
    uploadFile: uploadFile,
    uploadEditorSource: uploadEditorSource,
    uploadEditorPreview: uploadEditorPreview,
    uploadFinalReview: uploadFinalReview,
    uploadManualFacebookCopy: uploadManualFacebookCopy,
    uploadManualFacebookOriginal: uploadManualFacebookOriginal,
    deleteEditorPreviews: deleteEditorPreviews,
    beginEditorSource: beginEditorSource,
    uploadEditorSourcePart: uploadEditorSourcePart,
    finishEditorSource: finishEditorSource,
    abortEditorSource: abortEditorSource,
    uploadJson: uploadJson,
    readJson: readJson,
    listKeys: listKeys,
    downloadKey: downloadKey,
    readStream: readStream,
    signedGetUrl: signedGetUrl,
    deleteKey: deleteKey,
    health: health
  };
}

module.exports = { setup: setup };
