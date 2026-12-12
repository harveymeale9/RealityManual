// Shared client for the voice/chat app (voice-mobile.html + index.html):
// mic recording, transcription, routing messages to the headless Codex
// Project Manager, polling for a reply, and playing it back via TTS.
window.RMVoice = (function () {
  var API_BASE = window.RMStore ? window.RMStore.API_BASE : '';

  // Screen Wake Lock: held for the duration of a recording so the phone
  // doesn't auto-lock mid-sentence (Harvey couldn't find the stop button
  // again once the screen went dark). Feature-detected — Safari <16.4 and
  // any non-secure context just silently skip it, same "never break the
  // page over this" spirit as the rest of this file.
  var wakeLock = null;
  function requestWakeLock() {
    if (!('wakeLock' in navigator)) return;
    navigator.wakeLock.request('screen').then(function (lock) { wakeLock = lock; }).catch(function () {});
  }
  function releaseWakeLock() {
    if (!wakeLock) return;
    var lock = wakeLock;
    wakeLock = null;
    lock.release().catch(function () {});
  }

  // Three attempts at killing the Bluetooth "call started"/"call ended"
  // tone (§86, §103, §105) were all tried and none of them actually fixed
  // it on Harvey's real hardware — see CLAUDE.md §106 for the full
  // history and why this was reverted to the plain, simple version below
  // rather than keeping any of that added complexity around for no
  // measurable benefit. Accepted as a known, low-priority platform
  // limitation per Harvey's own call ("not a big enough deal to waste
  // more time on").
  // Android/Chrome can briefly grant a fresh microphone stream and then end
  // it again while its audio session is being established. Previously we
  // returned that already-dying recorder to the UI immediately, showed
  // "Listening", and silently captured nothing. Give a new recorder a short
  // proving window and retry one immediate interruption. This is deliberately
  // about recorder liveness, not Bluetooth routing: the three failed attempts
  // to suppress Android's headset call tone remain reverted (§106).
  // One full second is intentional pre-roll: MediaRecorder is already
  // capturing during this window, but callers do not receive the recorder
  // (and therefore must not show "recording") until the stream has remained
  // alive throughout it. This gives Harvey room to begin on the visible cue
  // without losing the opening words to Android audio-session startup.
  var RECORDING_STABILITY_MS = 1000;
  var RECORDING_START_ATTEMPTS = 2;

  function startRecording() {
    function open(attempt) {
      return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
        var mimeType = (window.MediaRecorder && MediaRecorder.isTypeSupported('audio/webm')) ? 'audio/webm' : '';
        var recorder = mimeType ? new MediaRecorder(stream, { mimeType: mimeType }) : new MediaRecorder(stream);
        var chunks = [];
        var provedStable = false;
        var stabilityTimer = null;

        function stopTracks() {
          stream.getTracks().forEach(function (track) {
            try { track.stop(); } catch (error) { /* already stopped */ }
          });
        }

        function hasLiveTrack() {
          return stream.getTracks().some(function (track) { return track.readyState !== 'ended'; });
        }

        recorder.addEventListener('dataavailable', function (event) {
          if (event.data && event.data.size) chunks.push(event.data);
        });

        return new Promise(function (resolve, reject) {
          var startupFinished = false;

          function retryOrReject(error) {
            if (startupFinished) return;
            startupFinished = true;
            if (stabilityTimer) clearTimeout(stabilityTimer);
            stopTracks();
            releaseWakeLock();
            if (attempt < RECORDING_START_ATTEMPTS) {
              setTimeout(function () { open(attempt + 1).then(resolve, reject); }, 150);
            } else {
              reject(error || new Error('The microphone stopped during startup.'));
            }
          }

          recorder.addEventListener('error', function () {
            retryOrReject(new Error('The microphone stopped during startup.'));
          });
          recorder.addEventListener('stop', function () {
            if (!provedStable) retryOrReject(new Error('The microphone stopped during startup.'));
          });

          try {
            recorder.start();
          } catch (error) {
            retryOrReject(error);
            return;
          }

          stabilityTimer = setTimeout(function () {
            if (recorder.state !== 'recording' || !hasLiveTrack()) {
              retryOrReject(new Error('The microphone stopped during startup.'));
              return;
            }
            startupFinished = true;
            provedStable = true;
            requestWakeLock();
            resolve({
              stop: function () {
                return new Promise(function (resolveStop) {
                  var finished = false;
                  function finish() {
                    if (finished) return;
                    finished = true;
                    stopTracks();
                    releaseWakeLock();
                    resolveStop(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
                  }
                  if (recorder.state === 'inactive') {
                    finish();
                    return;
                  }
                  recorder.addEventListener('stop', finish, { once: true });
                  try { recorder.stop(); } catch (error) { finish(); }
                });
              }
            });
          }, RECORDING_STABILITY_MS);
        });
      });
    }

    return open(1);
  }

  function transcribe(blob) {
    var form = new FormData();
    form.append('audio', blob, 'audio.webm');
    return fetch(API_BASE + '/api/voice/transcribe', { method: 'POST', credentials: 'include', body: form })
      .then(function (r) { if (!r.ok) throw new Error('Could not transcribe audio'); return r.json(); })
      .then(function (data) { return data.text || ''; });
  }

  // attachmentFiles (optional): one File/Blob or an array of up to eight
  // supported images/MP3s/MP4s, sent as multipart alongside text/mode.
  // replyToId (optional): the id of an earlier voice_messages row this
  // message is a tap-to-reply response to — see server.js's promptText
  // wiring for how it's used.
  function sendMessage(text, mode, attachmentFiles, replyToId, agent) {
    agent = 'codex';
    attachmentFiles = Array.isArray(attachmentFiles) ? attachmentFiles.filter(Boolean).slice(0, 8) : (attachmentFiles ? [attachmentFiles] : []);
    if (attachmentFiles.length) {
      var form = new FormData();
      form.append('text', text || '');
      form.append('mode', mode);
      form.append('agent', agent);
      if (replyToId) form.append('replyToId', replyToId);
      attachmentFiles.forEach(function (file, index) {
        form.append('attachments', file, file.name || ('attachment-' + (index + 1)));
      });
      return fetch(API_BASE + '/api/voice/messages', { method: 'POST', credentials: 'include', body: form })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (body) { if (!r.ok) throw new Error(body.message || 'Could not send message'); return body; }); });
    }
    var body = { text: text, mode: mode, agent: agent };
    if (replyToId) body.replyToId = replyToId;
    return fetch(API_BASE + '/api/voice/messages', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) throw new Error(body.message || 'Could not send message');
        return body;
      });
    });
  }

  function getMessage(id) {
    return fetch(API_BASE + '/api/voice/messages/' + encodeURIComponent(id), { credentials: 'include' })
      .then(function (r) { if (!r.ok) throw new Error('Could not fetch message'); return r.json(); });
  }

  function cancelMessage(id) {
    return fetch(API_BASE + '/api/voice/messages/' + encodeURIComponent(id) + '/cancel', {
      method: 'POST', credentials: 'include'
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (body) {
        if (!r.ok) throw new Error(body.message || 'Could not stop that task');
        return body;
      });
    });
  }

  function listMessages(limit, cursor) {
    var query = '?limit=' + (limit || 30);
    if (cursor && cursor.afterCreatedAt && cursor.afterId) {
      query += '&afterCreatedAt=' + encodeURIComponent(cursor.afterCreatedAt) +
        '&afterId=' + encodeURIComponent(cursor.afterId);
      if (cursor.activeIds && cursor.activeIds.length) query += '&activeIds=' + encodeURIComponent(cursor.activeIds.join(','));
    }
    return fetch(API_BASE + '/api/voice/messages' + query, { credentials: 'include' })
      .then(function (r) { if (!r.ok) throw new Error('Could not load history'); return r.json(); });
  }

  function getNotificationStatus() {
    return fetch(API_BASE + '/api/voice/notifications/status', { credentials: 'include' })
      .then(function (r) { if (!r.ok) throw new Error('Could not load notifications'); return r.json(); });
  }

  function markNotificationsRead(ids) {
    return fetch(API_BASE + '/api/voice/notifications/read', {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: Array.isArray(ids) ? ids : [] })
    }).then(function (r) { if (!r.ok) throw new Error('Could not update notifications'); return r.json(); });
  }

  // Best-effort installed-PWA/home-screen badge. The always-visible in-app
  // badge is the reliable fallback on browsers (notably iOS versions) that
  // do not expose the Badging API to a simple home-screen shortcut.
  function setAppBadge(count) {
    count = Number(count) || 0;
    try {
      if (count && navigator.setAppBadge) navigator.setAppBadge(count).catch(function () {});
      else if (!count && navigator.clearAppBadge) navigator.clearAppBadge().catch(function () {});
    } catch (error) { /* unsupported browser */ }
  }

  function getAgentPreference() {
    return fetch(API_BASE + '/api/voice/agent', { credentials: 'include' })
      .then(function (r) { if (!r.ok) throw new Error('Could not load agent preference'); return r.json(); })
      .then(function () { return 'codex'; });
  }

  function setAgentPreference(agent) {
    agent = 'codex';
    return fetch(API_BASE + '/api/voice/agent', {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: agent })
    }).then(function (r) {
      if (!r.ok) throw new Error('Could not save agent preference');
      return r.json();
    }).then(function (data) { return data.agent; });
  }

  function pollMessage(id, opts) {
    opts = opts || {};
    var intervalMs = opts.intervalMs || 1200;
    var timeoutMs = opts.timeoutMs || 20 * 60 * 1000;
    var onTick = opts.onTick; // called with every row, including the final one — lets a caller render activity_log live as it grows
    var started = Date.now();
    return new Promise(function (resolve, reject) {
      (function tick() {
        getMessage(id).then(function (row) {
          if (onTick) onTick(row);
          if (row.status === 'done' || row.status === 'error' || row.status === 'cancelled') return resolve(row);
          if (Date.now() - started > timeoutMs) return reject(new Error('Timed out waiting for a reply'));
          setTimeout(tick, intervalMs);
        }).catch(reject);
      })();
    });
  }

  // Strips the app's own [NEEDS_ACTION] marker and common markdown syntax
  // down to plain spoken text before anything reaches TTS — the chat still
  // renders the original markdown (see renderMarkdownLite); this only
  // affects what gets spoken. A fenced code block becomes a short spoken
  // pointer rather than being read character-by-character (that produced
  // exactly the unusable "ssh dash i tilde slash..." Harvey flagged) — a
  // link gets the same treatment for the same reason (reading a raw URL
  // aloud is unusable/"sounds ridiculous," his words).
  function stripMarkdownForSpeech(text) {
    if (!text) return '';
    var codeBlocks = 0;
    var out = String(text).replace(/^\[NEEDS_ACTION\]\s*/i, '');
    out = out.replace(/```[a-zA-Z0-9]*\n?[\s\S]*?```/g, function () {
      codeBlocks++;
      return codeBlocks === 1 ? ' I’ve put it in the chat for you to copy.' : ' Another one is in the chat too.';
    });
    // Markdown links first (so their url doesn't also get caught by the
    // bare-url pass below), keeping the human-readable label but dropping
    // the actual url in favor of a short spoken pointer to it.
    out = out.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/g, '$1 (link below)');
    // Any remaining bare url (not part of markdown link syntax).
    out = out.replace(/https?:\/\/\S+/g, 'link below');
    out = out.replace(/`([^`]+)`/g, '$1');
    out = out.replace(/^#{1,6}\s+/gm, '');
    out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
    out = out.replace(/\*([^*]+)\*/g, '$1');
    out = out.replace(/^\s*[-*+]\s+/gm, '');
    out = out.replace(/^\s*\d+\.\s+/gm, '');
    return out.replace(/\n{2,}/g, '. ').replace(/\n/g, ' ').trim();
  }

  // Very small, safe markdown-lite renderer — NOT a general markdown
  // library. Escapes HTML first (never trusts the content), then only
  // recognizes fenced code blocks (with a copy button), inline code,
  // **bold**, and *italic* — Harvey flagged bold showing up as literal
  // asterisks in the chat bubble rather than actually bold. Returns a
  // DOM fragment ready to append, not an HTML string, so there is no
  // innerHTML injection point at all.
  function copyText(text) {
    text = String(text || '');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return legacyCopy(); });
    }
    return legacyCopy();
    function legacyCopy() {
      var field = document.createElement('textarea');
      field.value = text;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.left = '-9999px';
      document.body.appendChild(field);
      field.select();
      var copied = false;
      try { copied = document.execCommand('copy'); } finally { field.remove(); }
      return copied ? Promise.resolve() : Promise.reject(new Error('Could not copy text'));
    }
  }

  function copyMessageSelectionOrText(body, messageText) {
    var selection = window.getSelection && window.getSelection();
    var selected = selection && !selection.isCollapsed &&
      body.contains(selection.anchorNode) && body.contains(selection.focusNode)
      ? selection.toString() : '';
    return copyText(selected || messageText);
  }

  function renderMarkdownLite(text) {
    var frag = document.createDocumentFragment();
    var src = String(text).replace(/^\[NEEDS_ACTION\]\s*/i, '');
    var re = /```([a-zA-Z0-9]*)\n?([\s\S]*?)```/g;
    var lastIndex = 0;
    var match;
    // Order matters: try inline code, then **bold** (two asterisks), then
    // *italic* (one) — bold has to be attempted before italic or a "**"
    // pair would first get eaten as two separate unmatched single
    // asterisks instead of one bold span.
    function appendTextWithInlineCode(str) {
      var parts = str.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g);
      parts.forEach(function (part) {
        if (!part) return;
        if (part.charAt(0) === '`' && part.charAt(part.length - 1) === '`' && part.length > 1) {
          var code = document.createElement('code');
          code.className = 'pm-inline-code';
          code.textContent = part.slice(1, -1);
          frag.appendChild(code);
        } else if (part.length > 4 && part.slice(0, 2) === '**' && part.slice(-2) === '**') {
          var strong = document.createElement('strong');
          strong.textContent = part.slice(2, -2);
          frag.appendChild(strong);
        } else if (part.length > 2 && part.charAt(0) === '*' && part.charAt(part.length - 1) === '*') {
          var em = document.createElement('em');
          em.textContent = part.slice(1, -1);
          frag.appendChild(em);
        } else {
          frag.appendChild(document.createTextNode(part));
        }
      });
    }
    while ((match = re.exec(src))) {
      if (match.index > lastIndex) appendTextWithInlineCode(src.slice(lastIndex, match.index));
      // `let`, not `var`, is load-bearing here: a message can contain more
      // than one fenced code block, so this loop can run more than once.
      // `var` is function-scoped, not per-iteration, so every click
      // handler created below would have closed over the *same* pre/
      // codeEl/copyBtn bindings — whichever block happened to be the last
      // one in the message — meaning every earlier copy button in a
      // multi-block message silently copied the wrong (last) block's text
      // and updated the wrong (last) button's "Copied" label instead of
      // its own. `let` gives each iteration its own binding, which is
      // what makes each button's closure actually refer to itself.
      let pre = document.createElement('pre');
      pre.className = 'pm-code-block';
      let codeEl = document.createElement('code');
      codeEl.textContent = match[2].replace(/\n$/, '');
      pre.appendChild(codeEl);
      let copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'pm-code-copy';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', function () {
        var text2 = codeEl.textContent;
        copyText(text2)
          .then(function () { copyBtn.textContent = 'Copied'; setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1500); })
          .catch(function () {});
      });
      pre.appendChild(copyBtn);
      frag.appendChild(pre);
      lastIndex = re.lastIndex;
    }
    if (lastIndex < src.length) appendTextWithInlineCode(src.slice(lastIndex));
    return frag;
  }

  var currentAudio = null;
  var currentAudioCleanup = null;
  var currentAudioReader = null;
  var currentSpeechController = null;
  // A manual per-message Play click owns the speech channel until that
  // request is stopped, fails, or its audio ends. Automatic acknowledgments
  // and replies may still replace one another, but they must never queue in
  // front of, or interrupt, something Harvey explicitly chose to hear.
  var currentSpeechMode = null;
  var currentSpeechToken = null;
  var TTS_LOAD_TIMEOUT_MS = 45000;
  // Newly-completed replies are warmed before their bubble is revealed. The
  // first bounded MP3 part then lives here so autoplay and a later manual Play
  // tap can both begin from a local Blob instead of starting another TTS
  // request while Harvey is already waiting to hear it.
  var preparedSpeechCache = Object.create(null);
  var preparedSpeechOrder = [];
  var PREPARED_SPEECH_LIMIT = 40;
  var AUTO_SPEECH_KEY = 'rm_project_manager_auto_speech';
  var autoSpeechListeners = [];
  function readAutoSpeechPreference() {
    try { return window.localStorage.getItem(AUTO_SPEECH_KEY) !== 'off'; } catch (e) { return true; }
  }
  var autoSpeechEnabled = readAutoSpeechPreference();
  // Which message a currently-playing (or about-to-play) audio belongs to,
  // and a tiny pub-sub so any page can keep its UI (a per-message Play/Stop
  // button, a "speaking" highlight) in sync regardless of whether playback
  // was triggered by that exact button or started automatically elsewhere
  // (the early-ack/final-answer auto-speak paths) — a desktop bug Harvey
  // hit was the per-bubble button's own "am I playing" state only ever
  // being set from its own click handler, so auto-speak starting audio
  // behind its back left the button stuck showing "Play" while audio was
  // actually going, and clicking it then restarted the same text from
  // scratch instead of stopping it.
  var speakingMsgId = null;
  var speakingListeners = [];
  // Returns an unsubscribe function — callers that re-register on every
  // tab visit (e.g. bootProjectManager running again each time Project
  // Manager is reopened) should call it before registering again, or the
  // listener list grows once per visit for the lifetime of the page.
  function onSpeakingChange(fn) {
    speakingListeners.push(fn);
    return function unsubscribe() {
      var idx = speakingListeners.indexOf(fn);
      if (idx !== -1) speakingListeners.splice(idx, 1);
    };
  }
  function notifySpeakingChange() {
    speakingListeners.forEach(function (fn) { try { fn(speakingMsgId); } catch (e) { /* ignore */ } });
  }
  function currentlySpeaking() { return speakingMsgId; }

  // Auto speech is a device/browser preference, shared by the desktop and
  // mobile views through localStorage. It gates only automatic acknowledgments
  // and replies at their call sites; the per-message Play button still calls
  // speak() directly and therefore always remains available.
  function isAutoSpeechEnabled() { return autoSpeechEnabled; }
  function notifyAutoSpeechChange() {
    autoSpeechListeners.forEach(function (fn) { try { fn(autoSpeechEnabled); } catch (e) { /* ignore */ } });
  }
  function setAutoSpeechEnabled(enabled) {
    autoSpeechEnabled = !!enabled;
    try { window.localStorage.setItem(AUTO_SPEECH_KEY, autoSpeechEnabled ? 'on' : 'off'); } catch (e) { /* preference remains valid for this page */ }
    if (!autoSpeechEnabled) stopSpeaking();
    notifyAutoSpeechChange();
    return autoSpeechEnabled;
  }
  function onAutoSpeechChange(fn) {
    autoSpeechListeners.push(fn);
    return function unsubscribe() {
      var idx = autoSpeechListeners.indexOf(fn);
      if (idx !== -1) autoSpeechListeners.splice(idx, 1);
    };
  }
  if (window.addEventListener) window.addEventListener('storage', function (event) {
    if (event.key !== AUTO_SPEECH_KEY) return;
    autoSpeechEnabled = event.newValue !== 'off';
    if (!autoSpeechEnabled) stopSpeaking();
    notifyAutoSpeechChange();
  });

  // Bumped on every stopSpeaking() (including the one speak() itself does
  // before firing off a new TTS request) — a speak() call that's still
  // waiting on its fetch when a *newer* speak()/stopSpeaking() happens
  // checks this before ever creating an Audio element, so a slow/stale
  // request can't start playing after the fact. Without this, pressing
  // Play a second time while the first request was still in flight (TTS
  // synthesis takes a beat — Harvey's exact report: "I pressed play again
  // because I didn't hear anything yet") let both requests eventually
  // resolve and both start playing, since stopSpeaking() could only ever
  // stop an Audio element that already existed, not one still being
  // fetched.
  var playToken = 0;

  // Set true for the exact duration Harvey has a mic open (either page's
  // recording flow — desktop's setRecordingUI, mobile's startFlow/cleanup —
  // calls this on every start/stop, both live-recognition and
  // record-and-upload). Per Harvey: if he's recording a second message
  // while a reply to an earlier one is still due to be spoken, he doesn't
  // want to hear it talking over what he's saying. speak() below refuses
  // to start any new playback while this is true, and starting a
  // recording immediately stops whatever's already playing.
  var recordingActive = false;
  function setRecordingActive(active) {
    recordingActive = !!active;
    if (recordingActive) stopSpeaking();
  }

  function stopSpeaking() {
    playToken++;
    currentSpeechMode = null;
    currentSpeechToken = null;
    if (currentSpeechController) {
      try { currentSpeechController.abort(); } catch (e) { /* ignore */ }
      currentSpeechController = null;
    }
    if (currentAudioReader) {
      try { currentAudioReader.cancel(); } catch (e) { /* ignore */ }
      currentAudioReader = null;
    }
    if (currentAudio) {
      if (currentAudioCleanup) currentAudioCleanup();
      else try { currentAudio.pause(); } catch (e) { /* ignore */ }
      currentAudio = null;
    }
    currentAudioCleanup = null;
    if (speakingMsgId !== null) {
      speakingMsgId = null;
      notifySpeakingChange();
    }
  }

  // msgId (optional): the voice_messages row id this audio belongs to, so
  // listeners registered via onSpeakingChange can highlight/un-highlight
  // the right UI element as playback starts and stops.
  function finishAudioLifecycle(audio, url, myToken) {
    var finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      if (currentAudio === audio) {
        currentAudio = null;
        currentAudioCleanup = null;
        currentAudioReader = null;
        if (currentSpeechToken === myToken) {
          currentSpeechMode = null;
          currentSpeechToken = null;
          currentSpeechController = null;
        }
        speakingMsgId = null;
        notifySpeakingChange();
      }
      URL.revokeObjectURL(url);
    }
    // A decoded-media failure used to leave the shared speaking state set
    // forever because only a normal `ended` event cleaned it up. Treat any
    // terminal media event the same way so Play/Stop returns to Play even if
    // the browser rejects or aborts the MP3 after audio.play() has resolved.
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
    audio.addEventListener('abort', finish);
    currentAudioCleanup = function () {
      try { audio.pause(); } catch (e) { /* ignore */ }
      finish();
    };
    return finish;
  }

  function abandonAudio(audio, reader, url, finish) {
    if (reader) {
      try { reader.cancel().catch(function () {}); } catch (e) { /* ignore */ }
    }
    try { audio.pause(); } catch (e) { /* ignore */ }
    if (finish) finish();
    else {
      if (currentAudio === audio) {
        currentAudio = null;
        if (currentAudioReader === reader) currentAudioReader = null;
        speakingMsgId = null;
        notifySpeakingChange();
      }
      URL.revokeObjectURL(url);
    }
  }

  function playBufferedResponse(response, myToken, msgId) {
    return response.blob().then(function (blob) {
      if (myToken !== playToken || recordingActive) return null;
      var url = URL.createObjectURL(blob);
      var audio = new Audio(url);
      currentAudio = audio;
      speakingMsgId = (typeof msgId !== 'undefined') ? msgId : null;
      notifySpeakingChange();
      var finish = finishAudioLifecycle(audio, url, myToken);
      return audio.play().then(function () { return audio; }).catch(function (err) {
        abandonAudio(audio, null, url, finish);
        throw err;
      });
    });
  }

  // Long replies are requested as sentence-bounded parts. Start the first as
  // soon as it is complete, prefetch exactly one part ahead while Harvey is
  // listening, and retain the same speaking owner across part boundaries.
  // This avoids both the old 4,096-character truncation and a multi-minute
  // all-or-nothing loading screen without returning to fragile raw streaming.
  function playBufferedSequence(firstResponse, fetchPart, myToken, msgId) {
    var count = Math.max(1, parseInt(firstResponse.headers && firstResponse.headers.get('X-RM-TTS-Part-Count'), 10) || 1);
    if (count === 1) return playBufferedResponse(firstResponse, myToken, msgId);

    function releaseSpeech() {
      if (currentSpeechToken !== myToken) return;
      currentAudio = null;
      currentAudioCleanup = null;
      currentSpeechController = null;
      currentSpeechMode = null;
      currentSpeechToken = null;
      if (speakingMsgId !== null) {
        speakingMsgId = null;
        notifySpeakingChange();
      }
    }

    function loadBlob(index) {
      var responsePromise = index === 0 ? Promise.resolve(firstResponse) : fetchPart(index);
      return responsePromise.then(function (response) { return response.blob(); });
    }

    function playPart(index, blob) {
      if (myToken !== playToken || recordingActive) return null;
      var next = index + 1 < count
        ? loadBlob(index + 1).then(function (value) { return { blob: value }; }, function (error) { return { error: error }; })
        : null;
      var url = URL.createObjectURL(blob);
      var audio = new Audio(url);
      var finished = false;
      currentAudio = audio;
      speakingMsgId = (typeof msgId !== 'undefined') ? msgId : null;
      notifySpeakingChange();

      function cleanPart() {
        if (finished) return;
        finished = true;
        URL.revokeObjectURL(url);
        if (currentAudio === audio) {
          currentAudio = null;
          currentAudioCleanup = null;
        }
      }
      function failPart() {
        cleanPart();
        releaseSpeech();
      }
      function finishPart() {
        cleanPart();
        if (myToken !== playToken || recordingActive) return releaseSpeech();
        if (!next) return releaseSpeech();
        next.then(function (loaded) {
          if (loaded.error) return releaseSpeech();
          var started = playPart(index + 1, loaded.blob);
          if (started && typeof started.catch === 'function') started.catch(releaseSpeech);
        });
      }
      audio.addEventListener('ended', finishPart);
      audio.addEventListener('error', failPart);
      audio.addEventListener('abort', failPart);
      currentAudioCleanup = function () {
        try { audio.pause(); } catch (e) { /* ignore */ }
        cleanPart();
      };
      return audio.play().then(function () { return audio; }).catch(function (error) {
        failPart();
        throw error;
      });
    }

    return loadBlob(0).then(function (blob) { return playPart(0, blob); });
  }

  function speechCacheKey(msgId, agent, speechKind) {
    return String(msgId || '') + '|codex|' +
      (speechKind === 'early_ack' ? 'early_ack' : 'reply');
  }

  function rememberPreparedSpeech(key, entry) {
    preparedSpeechCache[key] = entry;
    var oldIndex = preparedSpeechOrder.indexOf(key);
    if (oldIndex !== -1) preparedSpeechOrder.splice(oldIndex, 1);
    preparedSpeechOrder.push(key);
    while (preparedSpeechOrder.length > PREPARED_SPEECH_LIMIT) {
      delete preparedSpeechCache[preparedSpeechOrder.shift()];
    }
  }

  function speechRequest(clean, msgId, agent, speechKind, partIndex, signal) {
    return fetch(API_BASE + '/api/voice/tts', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      signal: signal,
      body: JSON.stringify({
        text: clean,
        messageId: msgId,
        agent: agent,
        speechKind: speechKind === 'early_ack' ? 'early_ack' : 'reply',
        partIndex: partIndex
      })
    }).then(function (r) {
      if (r.ok) return r;
      return r.json().catch(function () { return {}; }).then(function (payload) {
        var code = payload && payload.error ? payload.error : 'tts_failed';
        var message = code === 'openai_tts_not_configured'
          ? 'Codex voice needs an OpenAI API key on the server.'
          : 'Could not synthesize speech.';
        var error = new Error(message);
        error.code = code;
        throw error;
      });
    });
  }

  function ensurePreparedPart(entry, index) {
    if (entry.parts[index]) return Promise.resolve(entry.parts[index]);
    if (entry.partPromises[index]) return entry.partPromises[index];
    entry.partPromises[index] = speechRequest(entry.text, entry.msgId, entry.agent,
      entry.speechKind, index).then(function (response) {
        return response.blob();
      }).then(function (blob) {
        entry.parts[index] = blob;
        return blob;
      });
    return entry.partPromises[index];
  }

  function prepareSpeech(text, msgId, agent, speechKind) {
    var clean = stripMarkdownForSpeech(text);
    if (!clean || !msgId) return Promise.resolve(null);
    agent = 'codex';
    speechKind = speechKind === 'early_ack' ? 'early_ack' : 'reply';
    var key = speechCacheKey(msgId, agent, speechKind);
    var existing = preparedSpeechCache[key];
    if (existing && existing.text === clean) {
      if (existing.parts[0]) return Promise.resolve(existing);
      if (existing.readyPromise) return existing.readyPromise;
    }

    var entry = {
      key: key,
      text: clean,
      msgId: msgId,
      agent: agent,
      speechKind: speechKind,
      count: 1,
      parts: [],
      partPromises: []
    };
    rememberPreparedSpeech(key, entry);
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timeoutId = setTimeout(function () {
      if (controller) {
        try { controller.abort(); } catch (e) { /* ignore */ }
      }
    }, TTS_LOAD_TIMEOUT_MS);
    entry.readyPromise = speechRequest(clean, msgId, agent, speechKind, 0,
      controller ? controller.signal : undefined).then(function (response) {
        entry.count = Math.max(1, parseInt(response.headers && response.headers.get('X-RM-TTS-Part-Count'), 10) || 1);
        return response.blob();
      }).then(function (blob) {
        entry.parts[0] = blob;
        // Warm the next part while Harvey reads the newly-revealed bubble.
        // Playback therefore has a full paragraph of runway without loading
        // every long response into browser memory up front.
        if (entry.count > 1) ensurePreparedPart(entry, 1).catch(function () {});
        return entry;
      }).catch(function (error) {
        if (preparedSpeechCache[key] === entry) delete preparedSpeechCache[key];
        throw error;
      }).then(function (result) {
        clearTimeout(timeoutId);
        return result;
      }, function (error) {
        clearTimeout(timeoutId);
        throw error;
      });
    return entry.readyPromise;
  }

  function playPreparedSequence(entry, myToken, msgId) {
    function releaseSpeech() {
      if (currentSpeechToken !== myToken) return;
      currentAudio = null;
      currentAudioCleanup = null;
      currentSpeechController = null;
      currentSpeechMode = null;
      currentSpeechToken = null;
      if (speakingMsgId !== null) {
        speakingMsgId = null;
        notifySpeakingChange();
      }
    }

    function playPart(index, blob) {
      if (myToken !== playToken || recordingActive) return null;
      var next = index + 1 < entry.count
        ? ensurePreparedPart(entry, index + 1).then(function (value) { return { blob: value }; }, function (error) { return { error: error }; })
        : null;
      var url = URL.createObjectURL(blob);
      var audio = new Audio(url);
      var finished = false;
      currentAudio = audio;
      speakingMsgId = (typeof msgId !== 'undefined') ? msgId : null;
      notifySpeakingChange();

      function cleanPart() {
        if (finished) return;
        finished = true;
        URL.revokeObjectURL(url);
        if (currentAudio === audio) {
          currentAudio = null;
          currentAudioCleanup = null;
        }
      }
      function failPart() { cleanPart(); releaseSpeech(); }
      function finishPart() {
        cleanPart();
        if (myToken !== playToken || recordingActive) return releaseSpeech();
        if (!next) return releaseSpeech();
        next.then(function (loaded) {
          if (loaded.error) return releaseSpeech();
          var started = playPart(index + 1, loaded.blob);
          if (started && typeof started.catch === 'function') started.catch(releaseSpeech);
        });
      }
      audio.addEventListener('ended', finishPart);
      audio.addEventListener('error', failPart);
      audio.addEventListener('abort', failPart);
      currentAudioCleanup = function () {
        try { audio.pause(); } catch (e) { /* ignore */ }
        cleanPart();
      };
      return audio.play().then(function () { return audio; }).catch(function (error) {
        failPart();
        throw error;
      });
    }

    return playPart(0, entry.parts[0]);
  }

  // OpenAI's Speech API returns chunked MP3. MediaSource lets a supporting
  // browser start after the first decodable chunk instead of waiting for a
  // complete Blob; browsers without audio/mpeg MediaSource support use the
  // existing full-response playback path below.
  function playStreamingResponse(response, myToken, msgId) {
    var canStream = response.body && window.MediaSource &&
      typeof MediaSource.isTypeSupported === 'function' && MediaSource.isTypeSupported('audio/mpeg');
    if (!canStream) return playBufferedResponse(response, myToken, msgId);

    var mediaSource = new MediaSource();
    var url = URL.createObjectURL(mediaSource);
    var audio = new Audio(url);
    var reader = response.body.getReader();
    currentAudio = audio;
    currentAudioReader = reader;
    speakingMsgId = (typeof msgId !== 'undefined') ? msgId : null;
    notifySpeakingChange();
    var finishAudio = finishAudioLifecycle(audio, url, myToken);

    return new Promise(function (resolve, reject) {
      var sourceBuffer = null;
      var streamDone = false;
      var playbackStarted = false;
      var settled = false;

      function fail(err) {
        abandonAudio(audio, reader, url, finishAudio);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
      function finishStream() {
        if (!streamDone || !sourceBuffer || sourceBuffer.updating) return;
        try { if (mediaSource.readyState === 'open') mediaSource.endOfStream(); } catch (e) { /* playback can still finish */ }
        if (currentAudioReader === reader) currentAudioReader = null;
      }
      function readNext() {
        if (myToken !== playToken || recordingActive) {
          reader.cancel().catch(function () {});
          if (!settled) { settled = true; resolve(null); }
          return;
        }
        reader.read().then(function (part) {
          if (part.done) {
            streamDone = true;
            finishStream();
            return;
          }
          sourceBuffer.appendBuffer(part.value);
        }).catch(fail);
      }

      mediaSource.addEventListener('sourceopen', function () {
        try { sourceBuffer = mediaSource.addSourceBuffer('audio/mpeg'); } catch (e) {
          reader.cancel().catch(function () {});
          fail(e);
          return;
        }
        sourceBuffer.addEventListener('error', function () { fail(new Error('Could not stream speech audio')); });
        sourceBuffer.addEventListener('updateend', function () {
          if (!playbackStarted) {
            playbackStarted = true;
            audio.play().then(function () {
              if (!settled) { settled = true; resolve(audio); }
            }).catch(fail);
          }
          if (streamDone) finishStream();
          else readNext();
        });
        readNext();
      }, { once: true });
    });
  }

  function speak(text, msgId, agent, speechKind, options) {
    var clean = stripMarkdownForSpeech(text);
    if (!clean || recordingActive) return Promise.resolve(null);
    options = options || {};
    var speechMode = options.manual ? 'manual' : 'automatic';
    // A sync callback for a newly-arriving acknowledgment/final answer can
    // fire after Harvey has clicked Play on an older response. Ignore that
    // automatic request rather than allowing it to abort or queue ahead of
    // the explicitly selected audio.
    if (speechMode === 'automatic' && currentSpeechMode === 'manual') return Promise.resolve(null);
    agent = 'codex';
    stopSpeaking();
    var myToken = playToken;
    currentSpeechMode = speechMode;
    currentSpeechToken = myToken;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    currentSpeechController = controller;
    var timedOut = false;
    var timeoutError = null;
    var timeoutId = null;
    var timeoutPromise = new Promise(function (_, reject) {
      timeoutId = setTimeout(function () {
        timedOut = true;
        timeoutError = new Error('Audio took too long to load. Please try again.');
        timeoutError.code = 'tts_timeout';
        // Settle the timeout branch before aborting the fetch. Some browsers
        // dispatch AbortError synchronously enough to otherwise win the race
        // and obscure the useful retry message.
        reject(timeoutError);
        if (controller) {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }
        // Invalidate the still-pending response as well as rejecting the
        // caller. This matters in older browsers where aborting fetch may not
        // actually stop response.blob() from eventually resolving.
        if (myToken === playToken) stopSpeaking();
      }, TTS_LOAD_TIMEOUT_MS);
    });
    function fetchSpeechPart(partIndex) {
      return speechRequest(clean, msgId, agent, speechKind, partIndex,
        controller ? controller.signal : undefined);
    }
    var cacheKey = speechCacheKey(msgId, agent, speechKind);
    var prepared = preparedSpeechCache[cacheKey];
    var requestPromise = prepared && prepared.text === clean && prepared.parts[0]
      ? Promise.resolve(playPreparedSequence(prepared, myToken, msgId))
      : fetchSpeechPart(0).then(function (r) {
      // Do not hand a provider's network chunks straight to the audio
      // element. OpenAI can occasionally deliver a short sentence as small
      // bursts with long gaps between them; starting after the first burst
      // makes the browser speak, fall silent while its buffer is empty, and
      // then resume repeatedly. A voice reply is small enough to buffer in
      // full, which guarantees one continuous playback even when the
      // upstream transfer itself is uneven. playToken still prevents a stale
      // response from starting after Stop or a newer reply was requested.
      return playBufferedSequence(r, fetchSpeechPart, myToken, msgId);
      });
    return Promise.race([requestPromise, timeoutPromise]).catch(function (error) {
      if (timedOut) throw timeoutError;
      // Stop, recording start, disabling auto-speech, or a newer Play request
      // deliberately aborts this request. Those are cancellations, not a
      // playback error that should leave a red "Audio unavailable" button.
      if (!timedOut && (myToken !== playToken || (error && error.name === 'AbortError'))) return null;
      throw error;
    }).then(function (result) {
      if (timeoutId) clearTimeout(timeoutId);
      if (!result && currentSpeechToken === myToken) {
        if (currentSpeechController === controller) currentSpeechController = null;
        currentSpeechMode = null;
        currentSpeechToken = null;
      }
      return result;
    }, function (error) {
      if (timeoutId) clearTimeout(timeoutId);
      if (currentSpeechController === controller) currentSpeechController = null;
      if (currentSpeechToken === myToken) {
        currentSpeechMode = null;
        currentSpeechToken = null;
      }
      throw error;
    });
  }

  // Whether this device/tab looks like the one Harvey is actually looking
  // at right now — used to gate the completion ping so both an open phone
  // and an open desktop tab don't both chime for the same message.
  function isActiveHere() {
    try { return document.visibilityState === 'visible' && document.hasFocus(); } catch (e) { return true; }
  }

  // Short synthesized chime (no audio asset needed) for "a response is
  // ready" — distinct from the spoken reply itself, and safe to call even
  // when this tab isn't the active one (isActiveHere() gates it there).
  function playPing() {
    if (!isActiveHere()) return;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.32);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.34);
      osc.addEventListener('ended', function () { ctx.close().catch(function () {}); });
    } catch (e) { /* never let a chime failure affect anything else */ }
  }

  function resetSession() {
    return fetch(API_BASE + '/api/voice/session/reset', { method: 'POST', credentials: 'include' })
      .then(function (r) { return r.ok; });
  }

  // Shared cross-device thread engine used by both index.html's Project
  // Manager tab and voice-mobile.html, so "one very long chat thread" is
  // literally true rather than two independent UIs reading the same table.
  // A single polling loop does double duty as both "load history on open"
  // (its first tick, against whatever's already in the table) and "notice
  // what another device just did" (every tick after) — there's no separate
  // one-shot history fetch to keep in sync with the recurring one.
  //
  // callbacks: onNewMessage(row) — a row never seen before, fires once per id
  //            onPending(row)    — row is now queued/running (fires once per
  //                                pending->running transition too, since both
  //                                bucket to "inflight" — treat as idempotent)
  //            onEarlyAck(row)   — row.early_ack just appeared, fires once
  //            onDone(row)       — row finished successfully
  //            onError(row)      — row finished with an error
  //            onCancelled(row)  — Harvey explicitly stopped this row
  //            onUpdate(row)     — a completed row's visible content/read
  //                                state changed in place (mail alerts use
  //                                one living row per topic)
  //            onActivity(row)   — row's activity_log grew
  //            onTick(rows)      — every poll, the raw current window of rows
  //                                (oldest-last, as the API returns them) —
  //                                for a "queue" view that needs the whole
  //                                current picture rather than per-row deltas
  function syncThread(callbacks, opts) {
    opts = opts || {};
    var intervalMs = opts.intervalMs || 2500;
    var limit = opts.limit || 60;
    var known = {}; // id -> { bucket, activityLen }
    var latestCreatedAt = '';
    var latestId = '';
    var stopped = false;
    var timer = null;

    function bucketOf(status) {
      return (status === 'pending' || status === 'running') ? 'inflight' : status;
    }

    function applyRow(row) {
      var seen = known[row.id];
      var isNew = !seen;
      if (!seen) {
        known[row.id] = seen = { bucket: null, activityLen: 0, hadEarlyAck: false, contentSignature: null, row: null };
        if (callbacks.onNewMessage) callbacks.onNewMessage(row);
      }
      // Fires once, the moment early_ack first appears — well before the
      // row's bucket transitions to done/error, since it's written mid-turn
      // (see server.js's onEarlyAck / codexRunner.js's streamed messages).
      if (!seen.hadEarlyAck && row.early_ack) {
        seen.hadEarlyAck = true;
        if (callbacks.onEarlyAck) callbacks.onEarlyAck(row);
      }
      var bucket = bucketOf(row.status);
      var bucketChanged = bucket !== seen.bucket;
      if (bucketChanged) {
        seen.bucket = bucket;
        if (bucket === 'inflight' && callbacks.onPending) callbacks.onPending(row);
        else if (bucket === 'done' && callbacks.onDone) callbacks.onDone(row);
        else if (bucket === 'error' && callbacks.onError) callbacks.onError(row);
        else if (bucket === 'cancelled' && callbacks.onCancelled) callbacks.onCancelled(row);
      }
      var activityLen = (row.activity_log && row.activity_log.length) || 0;
      if (activityLen !== seen.activityLen) {
        seen.activityLen = activityLen;
        if (callbacks.onActivity) callbacks.onActivity(row);
      }
      var replyAttachmentSignature = Array.isArray(row.replyAttachments)
        ? row.replyAttachments.map(function (item) { return [item && item.url || '', item && item.name || ''].join('\u001e'); }).join('\u001d')
        : '';
      var contentSignature = [row.transcript || '', row.reply_text || '', row.error_message || '',
        row.notification_kind || '', Number(row.notification_unread) || 0, row.completed_at || '', replyAttachmentSignature].join('\u001f');
      // A bucket transition already invokes onDone/onError with the complete
      // row. onUpdate is only for later in-place changes such as generated
      // images being attached after the text bubble has rendered.
      if (!isNew && !bucketChanged && seen.contentSignature !== null && contentSignature !== seen.contentSignature && callbacks.onUpdate) {
        callbacks.onUpdate(row);
      }
      seen.contentSignature = contentSignature;
      seen.row = row;
    }

    function tick() {
      if (stopped) return;
      var recentIds = Object.keys(known).filter(function (id) {
        return known[id].row && known[id].row.created_at;
      }).sort(function (a, b) {
        var aTime = known[a].row.created_at;
        var bTime = known[b].row.created_at;
        return aTime === bTime ? (a < b ? 1 : -1) : (aTime < bTime ? 1 : -1);
      }).slice(0, 10);
      var watchedIds = Object.keys(known).filter(function (id) { return known[id].bucket === 'inflight'; });
      recentIds.forEach(function (id) { if (watchedIds.indexOf(id) === -1) watchedIds.push(id); });
      var cursor = latestCreatedAt && latestId ? {
        afterCreatedAt: latestCreatedAt,
        afterId: latestId,
        activeIds: watchedIds.slice(0, 100)
      } : null;
      listMessages(limit, cursor).then(function (rows) {
        // A view switch can stop this poll while its request is in flight.
        // Do not let its stale history repaint the newly selected window.
        if (stopped) return;
        rows.slice().reverse().forEach(function (incoming) {
          var row = incoming;
          var seen = known[row.id];
          if (row._delta && seen && seen.row) {
            row = Object.assign({}, seen.row, row);
            delete row._delta;
          }
          if (row.created_at && (row.created_at > latestCreatedAt ||
              (row.created_at === latestCreatedAt && row.id > latestId))) {
            latestCreatedAt = row.created_at;
            latestId = row.id;
          }
          applyRow(row);
        });
        if (callbacks.onTick) callbacks.onTick(Object.keys(known).map(function (id) { return known[id].row; }).filter(Boolean));
      }).catch(function () {
        // transient network hiccup or backend hiccup — just try again next
        // tick, same "never break the page" spirit as the analytics client.
      }).then(function () {
        if (!stopped) timer = setTimeout(tick, intervalMs);
      });
    }

    tick();

    return {
      stop: function () {
        stopped = true;
        if (timer) clearTimeout(timer);
      },
      // Call right after this device's own POST /api/voice/messages succeeds,
      // once it's already rendered the user bubble + typing state itself for
      // instant feedback — marks the row known so the next tick updates that
      // same message in place instead of rendering a duplicate from scratch.
      markKnown: function (row) {
        known[row.id] = { bucket: bucketOf(row.status || 'pending'), activityLen: 0, contentSignature: null, row: row };
        if (row.created_at && (row.created_at > latestCreatedAt || (row.created_at === latestCreatedAt && row.id > latestId))) {
          latestCreatedAt = row.created_at;
          latestId = row.id;
        }
      }
    };
  }

  return {
    startRecording: startRecording,
    transcribe: transcribe,
    sendMessage: sendMessage,
    getMessage: getMessage,
    cancelMessage: cancelMessage,
    listMessages: listMessages,
    getNotificationStatus: getNotificationStatus,
    markNotificationsRead: markNotificationsRead,
    setAppBadge: setAppBadge,
    getAgentPreference: getAgentPreference,
    setAgentPreference: setAgentPreference,
    pollMessage: pollMessage,
    prepareSpeech: prepareSpeech,
    speak: speak,
    stopSpeaking: stopSpeaking,
    onSpeakingChange: onSpeakingChange,
    currentlySpeaking: currentlySpeaking,
    isAutoSpeechEnabled: isAutoSpeechEnabled,
    setAutoSpeechEnabled: setAutoSpeechEnabled,
    onAutoSpeechChange: onAutoSpeechChange,
    setRecordingActive: setRecordingActive,
    playPing: playPing,
    isActiveHere: isActiveHere,
    stripMarkdownForSpeech: stripMarkdownForSpeech,
    renderMarkdownLite: renderMarkdownLite,
    copyText: copyText,
    copyMessageSelectionOrText: copyMessageSelectionOrText,
    resetSession: resetSession,
    syncThread: syncThread
  };
})();
