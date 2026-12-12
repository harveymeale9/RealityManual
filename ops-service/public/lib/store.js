// Shared data layer for the Reality Manual control panel.
// Talks to the rm-ops-service backend (ops.realitymanual.com) instead of
// browser-local IndexedDB, so data syncs across devices. Used by both the
// main dashboard (app.js) and the quick-add shortcut (quick-add.html).
window.RMStore = (function () {
  var API_BASE = ''; // same-origin now that the panel is served by rm-ops-service itself
  var FILE_STORES = ['videos', 'audioTracks'];
  var pieceWriteQueues = {};

  function rememberPieceBase(record, saved) {
    if (!record || !saved) return record;
    Object.defineProperty(record, '_pieceBase', {
      value: JSON.parse(JSON.stringify(saved)), writable: true, configurable: true
    });
    return record;
  }

  function sameValue(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

  function pieceChanges(base, body) {
    if (!base) return null;
    var changes = [];
    Object.keys(Object.assign({}, base, body)).forEach(function (key) {
      if (key !== 'id' && key !== '_recordVersion' && key !== 'updatedAt' &&
          !sameValue(base[key], body[key])) changes.push(key);
    });
    return changes;
  }

  function mergeNonOverlappingPiece(base, body, latest, changes) {
    if (!base || !latest || !latest._recordVersion || !changes) return null;
    var merged = Object.assign({}, latest);
    for (var i = 0; i < changes.length; i++) {
      var key = changes[i];
      // A genuine same-field edit from another tab/device must still stop.
      if (!sameValue(latest[key], base[key]) && !sameValue(latest[key], body[key])) return null;
      if (Object.prototype.hasOwnProperty.call(body, key)) merged[key] = body[key];
      else delete merged[key];
    }
    if (changes.length) merged.updatedAt = body.updatedAt || new Date().toISOString();
    return merged;
  }

  // A real same-field conflict needs the writer to choose their visible
  // draft explicitly. Rebase only the fields changed by that draft onto a
  // fresh server record; unrelated fields from the newer record survive.
  function rebasePieceDraft(base, body, latest, formValues) {
    if (!base || !body || !latest || !latest._recordVersion) return null;
    var changes = pieceChanges(base, body);
    if (!changes) return null;
    var currentForm = formValues || {};
    Object.keys(currentForm).forEach(function (key) {
      if (key === 'id' || key === '_recordVersion' || key === 'updatedAt') return;
      if (!sameValue(currentForm[key], base[key]) || changes.indexOf(key) !== -1) {
        if (changes.indexOf(key) === -1) changes.push(key);
      }
    });
    var rebased = Object.assign({}, latest);
    changes.forEach(function (key) {
      if (Object.prototype.hasOwnProperty.call(currentForm, key)) rebased[key] = currentForm[key];
      else if (Object.prototype.hasOwnProperty.call(body, key)) rebased[key] = body[key];
      else delete rebased[key];
    });
    return rememberPieceBase(rebased, latest);
  }

  function apiFetch(path, opts) {
    opts = opts || {};
    opts.credentials = 'include';
    return fetch(API_BASE + path, opts);
  }

  function attachBlob(storeName, record) {
    return apiFetch('/api/files/' + storeName + '/' + encodeURIComponent(record.id))
      .then(function (r) {
        if (!r.ok) return record;
        return r.blob().then(function (blob) { record.blob = blob; return record; });
      })
      .catch(function () { return record; });
  }

  function getAll(storeName, view) {
    var path = '/api/store/' + storeName + (view ? '?view=' + encodeURIComponent(view) : '');
    var required = storeName === 'pieces' && (view === 'cards' || view === 'priority-cards' || view === 'production');
    return apiFetch(path)
      .then(function (r) {
        if (!r.ok && required) throw new Error('Could not load cards (' + r.status + ')');
        return r.ok ? r.json() : [];
      })
      .then(function (records) {
        if (storeName === 'pieces') records.forEach(function (record) { rememberPieceBase(record, record); });
        if (FILE_STORES.indexOf(storeName) === -1) return records;
        return Promise.all(records.map(function (rec) { return attachBlob(storeName, rec); }));
      })
      .catch(function (error) { if (required) throw error; return []; });
  }

  function searchPieces(query) {
    return apiFetch('/api/store/pieces?view=search&q=' + encodeURIComponent(query))
      .then(function (response) {
        if (!response.ok) throw new Error('Could not search cards');
        return response.json();
      });
  }

  // File-backed stores normally hydrate every record with its full Blob.
  // Callers that only need names/ids must not pay that cost before they can
  // render; the metadata already lives in the ordinary store response.
  function getAllMetadata(storeName) {
    return apiFetch('/api/store/' + storeName)
      .then(function (r) { return r.ok ? r.json() : []; })
      .catch(function () { return []; });
  }

  function get(storeName, id) {
    return apiFetch('/api/store/' + storeName + '/' + encodeURIComponent(id))
      .then(function (r) { return r.ok ? r.json() : undefined; })
      .then(function (record) {
        if (record && storeName === 'pieces') rememberPieceBase(record, record);
        if (!record || FILE_STORES.indexOf(storeName) === -1) return record;
        return attachBlob(storeName, record);
      })
      .catch(function () { return undefined; });
  }

  function signalConflict(storeName, id, data, base, body, changes) {
    window.dispatchEvent(new CustomEvent('rm-store-conflict', { detail: {
      storeName: storeName,
      id: id,
      latest: data && data.latest,
      message: data && data.message,
      base: storeName === 'pieces' ? base : null,
      body: storeName === 'pieces' ? body : null,
      changes: storeName === 'pieces' ? changes : null
    } }));
  }

  function putNow(storeName, record) {
    if (FILE_STORES.indexOf(storeName) !== -1 && record.blob instanceof Blob) {
      var fd = new FormData();
      var meta = {};
      Object.keys(record).forEach(function (k) { if (k !== 'blob') meta[k] = record[k]; });
      fd.append('file', record.blob, record.fileName || record.name || 'file');
      fd.append('meta', JSON.stringify(meta));
      return apiFetch('/api/files/' + storeName + '/' + encodeURIComponent(record.id), {
        method: 'POST',
        body: fd
      }).then(function (r) { return r.ok ? r.json() : undefined; }).catch(function () {});
    }
    var body = {};
    Object.keys(record).forEach(function (k) { if (k !== 'blob') body[k] = record[k]; });
    var base = storeName === 'pieces' ? record._pieceBase : null;
    var changes = storeName === 'pieces' ? pieceChanges(base, body) : null;
    // Closing an untouched card previously issued a full-record PUT, which
    // could warn about an unrelated worker update despite no user edit.
    if (changes && !changes.length) return Promise.resolve(base);
    function write(candidate, retryCount) {
      return apiFetch('/api/store/' + storeName + '/' + encodeURIComponent(record.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(candidate)
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (r.status === 409 && data.error === 'stale_write' && retryCount < 2) {
            var merged = mergeNonOverlappingPiece(base, body, data.latest, changes);
            if (merged) return write(merged, retryCount + 1);
          }
          if (r.status === 409) {
            signalConflict(storeName, record.id, data, base, body, changes);
            var conflict = new Error(data.message || 'A newer version exists.');
            conflict.code = 'stale_write';
            throw conflict;
          }
          if (!r.ok) throw new Error(data.error || 'Could not save.');
          if (storeName === 'pieces' && data && data._recordVersion) {
            // The user may have typed again during this request. Keep those
            // newer in-memory edits while advancing the acknowledged base.
            Object.keys(data).forEach(function (key) {
              if (key === '_recordVersion' || sameValue(record[key], body[key])) record[key] = data[key];
            });
            rememberPieceBase(record, data);
          }
          return data;
        });
      });
    }
    return write(body, 0);
  }

  function put(storeName, record) {
    if (storeName !== 'pieces') return putNow(storeName, record);
    var id = record.id;
    var previous = pieceWriteQueues[id] || Promise.resolve();
    var task = previous.catch(function () {}).then(function () { return putNow(storeName, record); });
    pieceWriteQueues[id] = task;
    task.finally(function () { if (pieceWriteQueues[id] === task) delete pieceWriteQueues[id]; }).catch(function () {});
    return task;
  }

  function delNow(storeName, id, record) {
    var headers = {};
    if (storeName === 'pieces' && record && record._recordVersion) headers['X-Record-Version'] = record._recordVersion;
    return apiFetch('/api/store/' + storeName + '/' + encodeURIComponent(id), { method: 'DELETE', headers: headers })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (data) {
          if (r.status === 409) {
            signalConflict(storeName, id, data, null, null, null);
            var conflict = new Error(data.message || 'A newer version exists.');
            conflict.code = 'stale_write';
            throw conflict;
          }
          if (!r.ok) throw new Error(data.message || data.error || 'Could not delete.');
          return data;
        });
      });
  }

  function del(storeName, id, record) {
    if (storeName !== 'pieces') return delNow(storeName, id, record);
    // A Production row can still have a debounced title/platform save in
    // flight when Harvey right-clicks Delete. Serialize the delete behind
    // any already-started write for this piece so a late PUT cannot recreate
    // the card immediately after it disappears.
    var previous = pieceWriteQueues[id] || Promise.resolve();
    var task = previous.catch(function () {}).then(function () { return delNow(storeName, id, record); });
    pieceWriteQueues[id] = task;
    task.finally(function () { if (pieceWriteQueues[id] === task) delete pieceWriteQueues[id]; }).catch(function () {});
    return task;
  }

  function genId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function nowIso() { return new Date().toISOString(); }

  // "Thumbnail Selected" used to be its own stage — replaced (Harvey's
  // call) with a "thumbnail selected" tag shown on the card instead (see
  // TAGS below and app.js's cardHtml/tagsFor), since it was really a
  // sub-state of "In Production," not a genuinely separate stage worth its
  // own kanban column. "Final Check" is new — a video sits here after
  // Harvey explicitly sends it for review (thumbnail/audio/titles all
  // picked) and before he approves it into "Scheduled"; approving is what
  // actually assigns its scheduledAt now, not picking a thumbnail/audio
  // combination automatically the way it used to. Publishing Queue is the
  // natural set of approved videos waiting for their next cadence slot.
  var STAGES = [
    { id: 'archived', label: 'Archived Ideas' },
    { id: 'ideation', label: 'Rough Ideas' },
    { id: 'big_ideas', label: 'Big Ideas' },
    { id: 'outline_started', label: 'Outline Started' },
    { id: 'active_pieces', label: 'Active Pieces' },
    { id: 'outline_completed', label: 'Outline Completed' },
    { id: 'to_film', label: 'To Film' },
    { id: 'uploaded', label: 'Filmed' },
    { id: 'in_editor', label: 'In Editor' },
    { id: 'in_production', label: 'In Production' },
    { id: 'final_check', label: 'Final Check' },
    { id: 'publishing_queue', label: 'Publishing Queue' },
    { id: 'scheduled', label: 'Scheduled' },
    { id: 'live', label: 'Posted / Live' },
    { id: 'removed', label: 'Deleted / Removed / Private' }
  ];

  // Replaces the old "Thumbnail Selected" stage — set automatically by the
  // app the moment each corresponding action happens (never something
  // Harvey picks manually), shown as small chips on a video card.
  var TAGS = [
    { id: 'thumbnail_selected', label: 'Thumbnail selected' },
    { id: 'thumbnail_caption_cleanup_requested', label: 'Caption cleanup requested' },
    { id: 'titles_selected', label: 'Titles selected' },
    { id: 'music_added', label: 'Music added' }
  ];

  var CONTENT_TYPES = [
    { id: 'ultra_short', label: 'Ultra-short', hint: '10–20 sec', color: '#4a9b96' },
    { id: 'short', label: 'Short', hint: '~1 min', color: '#b8577e' },
    { id: 'long_short', label: 'Long-short', hint: 'up to 3 min', color: '#c9a24d' },
    { id: 'longform', label: 'Longform', hint: 'YT / FB', color: '#5b80b0' }
  ];

  var PLATFORMS = [
    { id: 'ytlong', label: 'YT · Long', color: '#c9683a' },
    { id: 'ytshort', label: 'YT · Shorts', color: '#c9683a' },
    { id: 'tiktok', label: 'TikTok', color: '#4a9b96' },
    { id: 'instagram', label: 'Instagram', color: '#b8577e' },
    { id: 'facebook', label: 'Facebook', color: '#5b80b0' }
  ];

  // Only two cadences now, per Harvey — "shorts" covers ultra_short/short/
  // long_short collectively (app.js rotates which of the three gets the
  // next slot; see scheduleShorts), "longform" is its own timeline.
  var SHORT_TYPES = ['ultra_short', 'short', 'long_short'];
  var DEFAULT_CADENCE = {
    shorts: { every: 8, unit: 'hours' },
    longform: { every: 168, unit: 'hours' }
  };

  var SETTINGS_ID = 'settings';

  function defaultSettings() {
    return {
      id: SETTINGS_ID,
      cadence: JSON.parse(JSON.stringify(DEFAULT_CADENCE)),
      longformScheduleAnchor: '2026-10-23T16:00:00.000Z',
      longformIntervalHours: 168,
      longformReleaseOnNext: true,
      lastShortType: '',
      // Captions are organized by content shape, per Harvey (2026-09-20) —
      // one field per platform that shape can actually be tagged with,
      // mirroring app.js's PLATFORM_PRESET_BY_TYPE exactly: a shortform
      // piece (ultra-short/short/long-short) can be tagged ytshort/tiktok/
      // instagram/facebook; a longform piece only ytlong/facebook. Facebook
      // deliberately gets its own field in *both* groups, since a piece
      // posted to both YouTube and Facebook (a longform upload going to
      // both) needs an independently-editable description for each — see
      // app.js's captionsForPiece, which is what lets the Final Check card
      // show both at once with a toggle. Facebook and long-form YouTube
      // captions are rendered through a publish-time policy: Facebook and
      // long-form YouTube support optional "[LINK]", while Shorts/Instagram/
      // TikTok remove it.
      // This replaces an older
      // flat shape (captions.shorts/longform/tiktok/instagram/facebook, and
      // before that a combined "igfb" field) — see getSettings()'s
      // migration below, which preserves any real text saved under either
      // older shape.
      captions: {
        shortform: { ytshort: '[DESCRIPTION]', tiktok: '[DESCRIPTION]', instagram: '[DESCRIPTION]', facebook: '[DESCRIPTION]' },
        longform: { ytlong: '[DESCRIPTION]', facebook: '[DESCRIPTION]' }
      },
      // Final Check defaults to measured loudness matching. The percentage
      // value remains available only as an explicit Legacy A/B fallback.
      audioMixMode: 'loudness',
      dialogueLufsTarget: -16,
      musicBelowDialogueDb: 20,
      audioTruePeakDbtp: -1.5,
      musicDuckingEnabled: false,
      ambientMusicVolumePercent: 10,
      baseLinkUrl: 'https://realitymanual.com',
      apiKeys: { youtube: '', instagram: '', facebook: '', tiktok: '', transcriptionProvider: '', transcriptionKey: '' }
    };
  }

  function getSettings() {
    return get('settings', SETTINGS_ID).then(function (s) {
      if (!s) return defaultSettings();
      var d = defaultSettings();
      // Migrate the old per-content-type cadence/single-caption shape
      // (four cadence keys, one sharedCaption string) if this settings row
      // predates today's restructure — best-effort, not a precise mapping.
      if (s.cadence && (s.cadence.ultra_short || s.cadence.short || s.cadence.long_short) && !s.cadence.shorts) {
        s.cadence = { shorts: s.cadence.ultra_short || d.cadence.shorts, longform: s.cadence.longform || d.cadence.longform };
      }
      s.cadence = Object.assign(d.cadence, s.cadence || {});
      s.apiKeys = Object.assign(d.apiKeys, s.apiKeys || {});
      if (!s.captions) s.captions = {};
      if (typeof s.sharedCaption === 'string' && !s.captions.shorts && !s.captions.longform) {
        s.captions.shorts = s.sharedCaption;
        s.captions.longform = s.sharedCaption;
      }
      // Migrate the old flat caption shape (captions.shorts/longform/
      // tiktok/igfb, or the briefly-split .../instagram/facebook variant)
      // into the current { shortform: {...}, longform: {...} } shape if
      // this settings row predates the 2026-09-20 restructure — detected
      // by captions.shortform not already being an object. Real saved
      // text (shorts → shortform.ytshort, longform → longform.ytlong,
      // tiktok → shortform.tiktok, instagram/facebook/igfb → both
      // groups' facebook/instagram fields) is preserved; nothing is
      // dropped even if the mapping isn't a perfect 1:1.
      if (typeof s.captions.shortform !== 'object') {
        var old = s.captions;
        s.captions = {
          shortform: {
            ytshort: old.shorts || '',
            tiktok: old.tiktok || '',
            instagram: old.instagram || '',
            facebook: old.facebook || old.igfb || ''
          },
          longform: {
            ytlong: old.longform || '',
            facebook: old.facebook || old.igfb || ''
          }
        };
      }
      s.captions.shortform = Object.assign({}, d.captions.shortform, s.captions.shortform || {});
      s.captions.longform = Object.assign({}, d.captions.longform, s.captions.longform || {});
      var ambientVolume = Math.round(Number(s.ambientMusicVolumePercent));
      s.ambientMusicVolumePercent = Number.isFinite(ambientVolume) ? Math.max(5, Math.min(30, ambientVolume)) : d.ambientMusicVolumePercent;
      s.audioMixMode = s.audioMixMode === 'legacy_percent' ? 'legacy_percent' : d.audioMixMode;
      var dialogueLufs = Math.round(Number(s.dialogueLufsTarget));
      s.dialogueLufsTarget = Number.isFinite(dialogueLufs) ? Math.max(-18, Math.min(-14, dialogueLufs)) : d.dialogueLufsTarget;
      var musicBelow = Math.round(Number(s.musicBelowDialogueDb));
      s.musicBelowDialogueDb = Number.isFinite(musicBelow) ? Math.max(15, Math.min(25, musicBelow)) : d.musicBelowDialogueDb;
      var truePeak = Math.round(Number(s.audioTruePeakDbtp) * 2) / 2;
      s.audioTruePeakDbtp = Number.isFinite(truePeak) ? Math.max(-3, Math.min(-1, truePeak)) : d.audioTruePeakDbtp;
      s.musicDuckingEnabled = s.musicDuckingEnabled === true;
      if (typeof s.baseLinkUrl !== 'string') s.baseLinkUrl = d.baseLinkUrl;
      if (typeof s.lastShortType !== 'string') s.lastShortType = '';
      delete s.publishingQueueTarget;
      delete s.publishingQueueShortTarget;
      delete s.publishingQueueLongformTarget;
      if (!Number.isFinite(Date.parse(s.longformScheduleAnchor || ''))) s.longformScheduleAnchor = d.longformScheduleAnchor;
      var longformHours = Number(s.longformIntervalHours);
      s.longformIntervalHours = Number.isInteger(longformHours) && longformHours >= 1 && longformHours <= 720
        ? longformHours : d.longformIntervalHours;
      s.longformReleaseOnNext = s.longformReleaseOnNext !== false;
      s.cadence.longform = { every: s.longformIntervalHours, unit: 'hours' };
      return s;
    });
  }

  function saveSettings(s) {
    s.id = SETTINGS_ID;
    return put('settings', s);
  }

  function cadenceMs(cfg) {
    var n = (cfg && cfg.every) || 1;
    var unit = (cfg && cfg.unit) || 'days';
    return unit === 'hours' ? n * 3600000 : n * 86400000;
  }

  // Sequential, human-friendly card IDs ("047", not the internal uuid) —
  // computed from whatever's already loaded rather than a separate
  // persisted counter, so quick-add.html (which already fetches all
  // pieces to compute ordering) and app.js both get the same next number
  // without a shared counter to keep in sync. Never reused after a
  // deletion (always max+1), so a number Harvey references by voice stays
  // meaningful even if an earlier piece is later removed.
  function nextSeq(rows) {
    var max = -1;
    (rows || []).forEach(function (r) { if (typeof r.seq === 'number' && r.seq > max) max = r.seq; });
    return max + 1;
  }

  // Substitutes the "[LINK]" shortcode in a caption template with a real
  // per-piece link (case-insensitive, e.g. "[link]" also matches).
  function applyCaptionLink(template, link) {
    return (template || '').replace(/\[LINK\]/gi, link);
  }

  // Facebook and long-form YouTube support the optional tracked storefront
  // shortcode. Harvey controls whether Facebook contains a link by what he
  // writes in its caption field; the renderer neither forces nor suppresses
  // one. YouTube Shorts makes description URLs non-clickable, and Instagram/
  // TikTok captions remain link-free.
  function captionAllowsTrackedLink(platform) {
    return platform === 'facebook' || platform === 'ytlong';
  }

  function stripCaptionLink(template) {
    return String(template || '')
      .replace(/[ \t]*\[LINK\][ \t]*[!.,;:]?/gi, '')
      .replace(/[ \t]+([,.;!?])/g, '$1')
      .replace(/[:;,][ \t]*(?=\n|$)/gm, '')
      .split('\n')
      .map(function (line) { return line.replace(/[ \t]+$/g, ''); })
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function renderPlatformCaption(template, platform, link, description) {
    var text = String(template || '').trim();
    if (!captionAllowsTrackedLink(platform)) text = stripCaptionLink(text);
    else if (/\[LINK\]/i.test(text)) text = applyCaptionLink(text, link).trim();
    if (platform !== 'ytlong' && platform !== 'ytshort' && platform !== 'tiktok' && platform !== 'instagram' && platform !== 'facebook') {
      return text.replace(/[ \t]*\[(?:DESCRIPTION|DESC)\][ \t]*/gi, '').replace(/\n{3,}/g, '\n\n').trim();
    }
    // Keep the token intact in supported publish payloads; the server expands
    // it from the saved edited transcript immediately before each upload.
    if (description !== undefined) {
      return text.replace(/\[(?:DESCRIPTION|DESC)\]/gi, String(description || '').trim())
        .replace(/\n{3,}/g, '\n\n').trim();
    }
    // Supported platforms preserve opt-in behavior: [LINK] expands, but no URL
    // is added when the selected template does not contain the shortcode.
    return text;
  }

  return {
    API_BASE: API_BASE,
    SHORT_TYPES: SHORT_TYPES,
    nextSeq: nextSeq,
    rebasePieceDraft: rebasePieceDraft,
    applyCaptionLink: applyCaptionLink,
    captionAllowsTrackedLink: captionAllowsTrackedLink,
    stripCaptionLink: stripCaptionLink,
    renderPlatformCaption: renderPlatformCaption,
    getAll: getAll, getAllMetadata: getAllMetadata, searchPieces: searchPieces, get: get, put: put, del: del,
    genId: genId, nowIso: nowIso,
    STAGES: STAGES, TAGS: TAGS, CONTENT_TYPES: CONTENT_TYPES, PLATFORMS: PLATFORMS,
    DEFAULT_CADENCE: DEFAULT_CADENCE,
    getSettings: getSettings, saveSettings: saveSettings, cadenceMs: cadenceMs
  };
})();
