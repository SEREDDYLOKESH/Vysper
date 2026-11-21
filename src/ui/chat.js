// Vysper Chat UI - IIFE (manual voice-to-editable-text, synced question inputs, streaming answers)
(function () {
  'use strict';

  if (typeof window !== 'undefined') {
    if (window.__VYSPER_CHAT_INITIALIZED__) return;
    window.__VYSPER_CHAT_INITIALIZED__ = true;
  }

  const SAMPLE_RATE = 16000;

  function $(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function getIpc() {
    if (typeof window !== 'undefined') {
      if (window.ipcRenderer && typeof window.ipcRenderer.send === 'function') return window.ipcRenderer;
      if (window.electronAPI && typeof window.electronAPI.send === 'function') return window.electronAPI;
    }
    try {
      const { ipcRenderer } = require('electron');
      if (ipcRenderer) return ipcRenderer;
    } catch (_) {}
    return null;
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatContent(text) {
    const raw = String(text == null ? '' : text);
    // Prefer marked if available (chat.html loads it), otherwise minimal escaping.
    try {
      if (typeof marked !== 'undefined' && marked.parse) return marked.parse(raw);
      if (typeof markdown !== 'undefined' && markdown.toHTML) return markdown.toHTML(raw);
    } catch (_) {}
    return escapeHtml(raw).replace(/\n/g, '<br>');
  }

  function ts() {
    return new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  const state = {
    isRecording: false,
    isTranscribing: false,
    isGeneratingAnswer: false,
    isSubmitting: false,
    submitLockUntil: 0,
    audioContext: null,
    processor: null,
    analyser: null,
    micSource: null,
    sysSource: null,
    micStream: null,
    sysStream: null,
    mixedGain: null,
    pcmChunks: [],
    activeAssistantEl: null,
    answerCount: 0,
    visualizerRaf: null,
    loopbackAttached: false,
  };

  function getEls() {
    return {
      input: $('chat-input') || $('messageInput') || document.querySelector('.input-field'),
      sendBtn: $('send-btn') || $('sendButton') || document.querySelector('.send-button'),
      micBtn: $('mic-btn') || $('micButton') || document.querySelector('.mic-button'),
      clearBtn: $('clear-context-btn'),
      messages: $('chat-messages') || $('chatMessages') || document.querySelector('.messages-list') || document.querySelector('.chat-messages'),
      recordingIndicator: $('recordingIndicator'),
      listeningIndicator: $('listeningIndicator'),
      listeningText: $('listeningText'),
      audioStatusBadge: $('audioStatusBadge'),
      audioVisualizer: $('audioVisualizerContainer'),
      interimOverlay: $('interimOverlay'),
      loopbackStatusBadge: $('loopbackStatusBadge') || document.querySelector('.loopback-status-badge'),
      loopbackBannerBadge: $('loopbackBannerBadge'),
      screenshotQueueBadge: $('screenshotQueueBadge'),
    };
  }

  function setScreenshotQueueBadge(count, message) {
    const { screenshotQueueBadge } = getEls();
    if (!screenshotQueueBadge) return;
    const n = Number.isFinite(count) ? count : 0;
    screenshotQueueBadge.textContent = message || `📸 Screenshots Queued: ${n}${n > 0 ? ' (Press Ctrl+Enter to Solve)' : ''}`;
  }

  function appendMessage(sender, text, opts = {}) {
    const { messages } = getEls();
    if (!messages) return null;
    const wrap = document.createElement('div');
    const type = opts.type || (sender === 'You' ? 'user' : sender === 'System' ? 'system' : 'assistant');
    const classes = [opts.className || `message ${type}`];
    if (opts.card) classes.push('chat-card');
    if (opts.isAnswerCard) classes.push('answer-card');
    wrap.className = classes.join(' ').trim();

    const timeDiv = document.createElement('div');
    timeDiv.className = 'message-time';
    const answerLabel = opts.answerIndex ? `Answer #${opts.answerIndex} • ` : '';
    timeDiv.textContent = `${answerLabel}${sender} • ${ts()}`;

    const textDiv = document.createElement('div');
    textDiv.className = 'message-text';
    if (opts.raw) textDiv.textContent = String(text || '');
    else if (type === 'assistant' || opts.markdown) textDiv.innerHTML = formatContent(text);
    else textDiv.textContent = String(text || '');

    wrap.appendChild(timeDiv);
    wrap.appendChild(textDiv);
    messages.appendChild(wrap);
    messages.scrollTop = messages.scrollHeight;
    return wrap;
  }

  function beginNewAssistantAnswerCard(initialText = '...', raw = true) {
    // Permanent append-only chat history: every new valid answer gets a new card
    state.answerCount += 1;
    state.activeAssistantEl = appendMessage('Gemini', initialText, {
      type: 'assistant',
      raw,
      card: true,
      isAnswerCard: true,
      answerIndex: state.answerCount,
    });
    return state.activeAssistantEl;
  }

  function setStatus(text) {
    const { listeningText, audioStatusBadge } = getEls();
    if (listeningText) listeningText.textContent = text;
    if (audioStatusBadge) audioStatusBadge.textContent = text;
  }

  function setLoopbackStatus(stateName, detail) {
    const { loopbackStatusBadge, loopbackBannerBadge } = getEls();
    const badges = [loopbackStatusBadge, loopbackBannerBadge].filter(Boolean);
    if (!badges.length) return;
    const config = {
      attached: { text: 'Loopback: Attached', cls: 'attached', title: detail || 'System audio loopback attached successfully.' },
      detached: { text: 'Loopback: Mic only', cls: 'detached', title: detail || 'System audio loopback not attached; using microphone only.' },
      checking: { text: 'Loopback: Checking…', cls: 'idle', title: detail || 'Checking system audio loopback availability.' },
      idle: { text: 'Loopback: Idle', cls: 'idle', title: detail || 'System audio loopback status (idle).' },
      error: { text: 'Loopback: Error', cls: 'detached', title: detail || 'System audio loopback failed; using microphone only.' },
    }[stateName] || { text: 'Loopback: Idle', cls: 'idle', title: detail || '' };
    badges.forEach((el) => {
      el.textContent = config.text;
      el.classList.remove('attached', 'detached', 'idle');
      el.classList.add(config.cls);
      if (config.title) el.title = config.title;
    });
  }

  function setRecordingUI(on) {
    const { recordingIndicator, micBtn, listeningIndicator, audioVisualizer } = getEls();
    if (recordingIndicator) recordingIndicator.style.display = on ? 'block' : 'none';
    if (micBtn) {
      micBtn.classList.toggle('recording', !!on);
      micBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
      micBtn.title = on ? 'Stop & Transcribe (Alt+R)' : 'Start Recording (Alt+R)';
    }
    if (listeningIndicator) listeningIndicator.classList.toggle('active', !!on);
    if (audioVisualizer) audioVisualizer.style.display = on ? 'flex' : 'none';
    if (!on) setLoopbackStatus('idle');
  }

  function toIpcBuffer(int16Array) {
    // Prefer Buffer in Electron renderers, fallback to Uint8Array
    const u8 = new Uint8Array(int16Array.buffer, int16Array.byteOffset, int16Array.byteLength);
    try {
      if (typeof Buffer !== 'undefined' && Buffer.from) return Buffer.from(u8);
    } catch (_) {}
    return u8;
  }

  async function getSystemAudioStream() {
    const ipc = getIpc();
    if (!ipc) return null;
    try {
      let sources = [];
      if (typeof ipc.invoke === 'function') {
        sources = await ipc.invoke('get-desktop-sources', { types: ['screen'] });
      } else if (window.electronAPI && typeof window.electronAPI.getDesktopSources === 'function') {
        sources = await window.electronAPI.getDesktopSources();
      }
      if (!Array.isArray(sources) || sources.length === 0) return null;
      const source = sources.find((s) => /screen|entire|display/i.test(s.name || '')) || sources[0];
      const constraints = {
        audio: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
          },
        },
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: source.id,
            maxWidth: 2,
            maxHeight: 2,
          },
        },
      };
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      // We only need audio; stop any accidental video track
      stream.getVideoTracks().forEach((t) => { try { t.stop(); } catch (_) {} stream.removeTrack(t); });
      if (!stream.getAudioTracks().length) {
        stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
        return null;
      }
      return stream;
    } catch (err) {
      console.warn('[Audio] System audio loopback unavailable, using microphone only:', err?.message || err);
      return null;
    }
  }

  function syncQuestionInput(text, source = 'chat') {
    const value = String(text == null ? '' : text);
    const ipc = getIpc();
    if (ipc && ipc.send) {
      ipc.send('question-input-sync', { text: value, source });
    }
  }

  function setQuestionInputText(text, { append = false, focus = false } = {}) {
    const { input } = getEls();
    if (!input) return;
    const incoming = String(text == null ? '' : text).trim();
    if (!incoming) return;
    if (append && input.value && input.value.trim()) {
      const sep = /\s$/.test(input.value) ? '' : ' ';
      input.value = `${input.value}${sep}${incoming}`;
    } else {
      input.value = incoming;
    }
    syncQuestionInput(input.value, 'chat');
    if (focus) {
      try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (_) {}
    }
  }

  async function startCapture() {
    if (state.isRecording || state.isTranscribing) return;
    const ipc = getIpc();
    state.pcmChunks = [];

    try {
      const micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          sampleRate: SAMPLE_RATE,
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
      state.micStream = micStream;

      // Best-effort dual capture: mic + system audio loopback
      setLoopbackStatus('checking', 'Checking system audio loopback availability...');
      state.sysStream = await getSystemAudioStream();

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      state.audioContext = new AudioCtx({ sampleRate: SAMPLE_RATE });
      state.mixedGain = state.audioContext.createGain();
      state.mixedGain.gain.value = 1.0;

      state.micSource = state.audioContext.createMediaStreamSource(micStream);
      state.micSource.connect(state.mixedGain);

      let loopbackAttached = false;
      if (state.sysStream) {
        try {
          state.sysSource = state.audioContext.createMediaStreamSource(state.sysStream);
          const sysGain = state.audioContext.createGain();
          sysGain.gain.value = 1.0;
          state.sysSource.connect(sysGain);
          sysGain.connect(state.mixedGain);
          loopbackAttached = !!(state.sysStream.getAudioTracks && state.sysStream.getAudioTracks().length);
        } catch (e) {
          console.warn('[Audio] Failed to attach system loopback source:', e);
          loopbackAttached = false;
        }
      }

      if (loopbackAttached) {
        setLoopbackStatus('attached', 'System audio loopback attached successfully.');
      } else if (state.sysStream) {
        setLoopbackStatus('error', 'System audio stream found but could not be attached; using microphone only.');
      } else {
        setLoopbackStatus('detached', 'System audio loopback not available; using microphone only.');
      }

      // Visualizer tap (no silence auto-submit)
      state.analyser = state.audioContext.createAnalyser();
      state.analyser.fftSize = 256;
      state.mixedGain.connect(state.analyser);

      // PCM encoding via ScriptProcessorNode (16-bit Int16 in memory, no temp files)
      state.processor = state.audioContext.createScriptProcessor(4096, 1, 1);
      state.processor.onaudioprocess = (e) => {
        if (!state.isRecording) return;
        const input = e.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        state.pcmChunks.push(toIpcBuffer(pcm));
      };
      state.mixedGain.connect(state.processor);
      state.processor.connect(state.audioContext.destination);

      state.isRecording = true;
      state.loopbackAttached = loopbackAttached;
      setRecordingUI(true);
      setStatus(loopbackAttached ? 'Recording... Click mic to stop & transcribe (mic + system audio)' : 'Recording... Click mic to stop & transcribe (microphone)');
      appendMessage('System', `Recording started at ${SAMPLE_RATE / 1000}kHz PCM${loopbackAttached ? ' (mic + system loopback attached)' : ' (microphone only; loopback not attached)'}. Click mic again to stop and transcribe into the editable question box.`, { type: 'system' });
      startVisualizer();
    } catch (err) {
      console.error('[Audio] Capture start failed:', err);
      appendMessage('System', `Microphone/capture error: ${err?.message || err}`, { type: 'error' });
      setStatus('Capture error');
      cleanupCapture();
      setRecordingUI(false);
      state.isRecording = false;
    }
  }

  function concatChunks(chunks) {
    if (!chunks || chunks.length === 0) return null;
    try {
      if (typeof Buffer !== 'undefined' && Buffer.concat) {
        const bufs = chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c.buffer || c, c.byteOffset || 0, c.byteLength || c.length)));
        return Buffer.concat(bufs);
      }
    } catch (_) {}
    let total = 0;
    for (const c of chunks) total += c.byteLength || c.length || 0;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      const u8 = c instanceof Uint8Array ? c : new Uint8Array(c.buffer || c, c.byteOffset || 0, c.byteLength || c.length);
      out.set(u8, off);
      off += u8.length;
    }
    return out;
  }

  function downsampleInt16PcmBuffer(buffer, fromRate = 16000, toRate = 8000) {
    if (!buffer) return buffer;
    if (!fromRate || !toRate || toRate >= fromRate) return buffer;
    const ratio = fromRate / toRate;
    if (!Number.isFinite(ratio) || ratio <= 1) return buffer;

    const byteOffset = buffer.byteOffset || 0;
    const byteLength = buffer.byteLength || buffer.length || 0;
    const sampleCount = Math.floor(byteLength / 2);
    if (sampleCount <= 1) return buffer;

    let input;
    try {
      const ab = buffer.buffer ? buffer.buffer : (buffer instanceof ArrayBuffer ? buffer : null);
      if (ab) input = new Int16Array(ab, byteOffset, sampleCount);
    } catch (_) {}
    if (!input) {
      // Fallback: copy bytes into a new Int16Array
      const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      input = new Int16Array(u8.buffer, u8.byteOffset, Math.floor((u8.byteLength || u8.length) / 2));
    }

    const outLength = Math.max(1, Math.floor(input.length / ratio));
    const output = new Int16Array(outLength);
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.floor((i + 1) * ratio));
      let sum = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        sum += input[j];
        count++;
      }
      if (count === 0) {
        output[i] = input[Math.min(start, input.length - 1)] || 0;
      } else {
        const avg = sum / count;
        output[i] = Math.max(-32768, Math.min(32767, Math.round(avg)));
      }
    }

    const outU8 = new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
    try {
      if (typeof Buffer !== 'undefined' && Buffer.from) return Buffer.from(outU8);
    } catch (_) {}
    return outU8;
  }

  function toUint8ArrayBytes(buffer) {
    if (!buffer) return null;
    if (buffer instanceof Uint8Array && !(typeof Buffer !== 'undefined' && Buffer.isBuffer(buffer))) {
      return buffer.byteOffset === 0 && buffer.byteLength === buffer.buffer.byteLength
        ? buffer
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(buffer)) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    if (ArrayBuffer.isView(buffer)) {
      return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    if (buffer instanceof ArrayBuffer) return new Uint8Array(buffer);
    if (Array.isArray(buffer)) return Uint8Array.from(buffer);
    return null;
  }

  function encodeWavPcm16Mono(pcmInt16Buffer, sampleRate = 8000, numChannels = 1, bitsPerSample = 16) {
    const pcmU8 = toUint8ArrayBytes(pcmInt16Buffer);
    const pcmByteLength = pcmU8 ? pcmU8.byteLength : 0;
    const blockAlign = (numChannels * bitsPerSample) / 8;
    const byteRate = sampleRate * blockAlign;
    const header = new ArrayBuffer(44);
    const view = new DataView(header);
    let offset = 0;
    const writeString = (s) => { for (let i = 0; i < s.length; i++) view.setUint8(offset++, s.charCodeAt(i)); };

    writeString('RIFF');
    view.setUint32(offset, 36 + pcmByteLength, true); offset += 4;
    writeString('WAVE');
    writeString('fmt ');
    view.setUint32(offset, 16, true); offset += 4;      // Subchunk1Size
    view.setUint16(offset, 1, true); offset += 2;       // AudioFormat PCM
    view.setUint16(offset, numChannels, true); offset += 2;
    view.setUint32(offset, sampleRate, true); offset += 4;
    view.setUint32(offset, byteRate, true); offset += 4;
    view.setUint16(offset, blockAlign, true); offset += 2;
    view.setUint16(offset, bitsPerSample, true); offset += 2;
    writeString('data');
    view.setUint32(offset, pcmByteLength, true); offset += 4;

    const wavU8 = new Uint8Array(44 + pcmByteLength);
    wavU8.set(new Uint8Array(header), 0);
    if (pcmU8 && pcmByteLength) wavU8.set(pcmU8, 44);
    try {
      if (typeof Buffer !== 'undefined' && Buffer.from) return Buffer.from(wavU8.buffer, wavU8.byteOffset, wavU8.byteLength);
    } catch (_) {}
    return wavU8;
  }

  function encodeWav8kMono(pcmInt16Buffer) {
    return encodeWavPcm16Mono(pcmInt16Buffer, 8000, 1, 16);
  }

  async function stopAndTranscribe(reason = 'manual-stop') {
    if (!state.isRecording) return;
    const ipc = getIpc();

    const full = concatChunks(state.pcmChunks);
    state.pcmChunks = [];
    state.isRecording = false;
    setRecordingUI(false);
    cleanupCapture();

    const capturedBytes = full ? (full.byteLength || full.length || 0) : 0;
    if (!full || !capturedBytes) {
      setStatus('No audio captured');
      appendMessage('System', 'Recording stopped. No audio captured to transcribe.', { type: 'system' });
      return;
    }

    // Downsample 16kHz mono PCM -> 8kHz mono PCM to cut upload/tokenization time (~50% smaller)
    let pcm8kBuffer = full;
    try {
      if (SAMPLE_RATE > 8000) {
        pcm8kBuffer = downsampleInt16PcmBuffer(full, SAMPLE_RATE, 8000) || full;
      }
    } catch (e) {
      console.warn('[Audio] 8kHz downsample failed, using original PCM:', e);
      pcm8kBuffer = full;
    }

    // Wrap raw 8kHz 16-bit mono PCM in a valid RIFF/WAV header for Gemini inlineData
    let uploadBuffer;
    try {
      uploadBuffer = encodeWav8kMono(pcm8kBuffer);
    } catch (e) {
      console.warn('[Audio] WAV encoding failed, sending downsampled PCM buffer:', e);
      uploadBuffer = pcm8kBuffer;
    }

    const pcmBytes = uploadBuffer ? (uploadBuffer.byteLength || uploadBuffer.length || 0) : 0;
    if (!uploadBuffer || !pcmBytes) {
      setStatus('No audio captured');
      appendMessage('System', 'Recording stopped. No audio captured to transcribe.', { type: 'system' });
      return;
    }

    const audioPayload = {
      buffer: uploadBuffer,
      pcmBuffer: uploadBuffer,
      sampleRate: 8000,
      mimeType: 'audio/wav',
    };

    state.isTranscribing = true;
    setStatus('Transcribing audio...');
    appendMessage('System', `Transcribing ${(pcmBytes / 1024).toFixed(1)} KB WAV audio (8kHz mono) into editable text...`, { type: 'system' });

    try {
      if (ipc && typeof ipc.invoke === 'function') {
        const result = await ipc.invoke('transcribe-pcm-audio', audioPayload);
        const transcript = typeof result === 'string' ? result : (result?.text || result?.transcript || '');
        if (transcript && transcript.trim()) {
          // Append so user can record multiple parts into the same question
          setQuestionInputText(transcript, { append: true, focus: true });
          setStatus('Transcript ready (editable)');
          appendMessage('System', 'Transcript added to editable question input. Review/edit, then press Enter or click Answer.', { type: 'system' });
        } else {
          setStatus('No speech transcribed');
          appendMessage('System', 'Transcription completed but no text was returned. You can record again or type manually.', { type: 'system' });
        }
      } else if (ipc && ipc.send) {
        // Fallback fire-and-forget channel; main should reply via voice-transcription-result
        ipc.send('transcribe-pcm-audio', audioPayload);
      } else {
        throw new Error('IPC bridge unavailable for transcription');
      }
    } catch (err) {
      console.error('[Audio] Transcription failed:', err);
      setStatus('Transcription failed');
      appendMessage('System', `Transcription failed: ${err?.message || err}`, { type: 'error' });
    } finally {
      state.isTranscribing = false;
      if (!state.isRecording) setStatus(state.isGeneratingAnswer ? 'Generating answer...' : 'Ready');
    }
  }

  function toggleCapture() {
    if (state.isRecording) {
      // Manual stop => transcribe to editable text (no auto-answer)
      stopAndTranscribe('manual-stop');
    } else {
      startCapture();
    }
  }

  function cleanupCapture() {
    if (state.visualizerRaf) { try { cancelAnimationFrame(state.visualizerRaf); } catch (_) {} state.visualizerRaf = null; }
    if (state.processor) { try { state.processor.disconnect(); state.processor.onaudioprocess = null; } catch (_) {} state.processor = null; }
    if (state.analyser) { try { state.analyser.disconnect(); } catch (_) {} state.analyser = null; }
    if (state.micSource) { try { state.micSource.disconnect(); } catch (_) {} state.micSource = null; }
    if (state.sysSource) { try { state.sysSource.disconnect(); } catch (_) {} state.sysSource = null; }
    if (state.mixedGain) { try { state.mixedGain.disconnect(); } catch (_) {} state.mixedGain = null; }
    if (state.micStream) { try { state.micStream.getTracks().forEach((t) => t.stop()); } catch (_) {} state.micStream = null; }
    if (state.sysStream) { try { state.sysStream.getTracks().forEach((t) => t.stop()); } catch (_) {} state.sysStream = null; }
    if (state.audioContext) { try { state.audioContext.close(); } catch (_) {} state.audioContext = null; }
    state.loopbackAttached = false;
  }

  function startVisualizer() {
    const bars = typeof document !== 'undefined' ? document.querySelectorAll('.v-bar, .wave-bar') : [];
    if (!bars.length || !state.analyser) return;
    const data = new Uint8Array(state.analyser.frequencyBinCount);
    const render = () => {
      if (!state.isRecording || !state.analyser) return;
      state.analyser.getByteFrequencyData(data);
      const step = Math.max(1, Math.floor(data.length / bars.length));
      bars.forEach((bar, i) => {
        const v = data[i * step] || 0;
        const h = Math.max(3, Math.min(18, Math.round((v / 255) * 18)));
        bar.style.height = `${h}px`;
      });
      state.visualizerRaf = requestAnimationFrame(render);
    };
    render();
  }

  function setAnswerButtonState(answering) {
    const { sendBtn } = getEls();
    if (!sendBtn) return;
    if (answering) {
      if (!sendBtn.dataset.originalText) sendBtn.dataset.originalText = sendBtn.textContent || 'Answer';
      sendBtn.disabled = true;
      sendBtn.textContent = 'Answering...';
      sendBtn.setAttribute('aria-busy', 'true');
    } else {
      sendBtn.disabled = false;
      sendBtn.textContent = sendBtn.dataset.originalText || sendBtn.textContent || 'Send';
      sendBtn.removeAttribute('aria-busy');
    }
  }

  function submitText() {
    const { input } = getEls();
    const ipc = getIpc();
    if (!input) return;

    const now = Date.now();
    if (state.isSubmitting || now < state.submitLockUntil) return;
    if (state.isTranscribing) return;

    const query = String(input.value || '').trim();
    if (!query) return;

    // 500ms debounce/in-flight lock and single unified submit channel
    state.isSubmitting = true;
    state.submitLockUntil = now + 500;
    state.isGeneratingAnswer = true;
    setStatus('Generating answer...');
    setAnswerButtonState(true);

    // Clear local input immediately; main process orchestrates chat/overlay streaming and history
    input.value = '';
    syncQuestionInput('', 'chat-submit');

    try {
      if (ipc && typeof ipc.invoke === 'function') {
        ipc.invoke('submit-question', query).catch((err) => {
          console.error('[Chat] submit-question invoke failed:', err);
          setStatus('Submit failed');
          appendMessage('System', `Submit failed: ${err?.message || err}`, { type: 'error' });
          state.isGeneratingAnswer = false;
          setAnswerButtonState(false);
        });
      } else if (ipc && ipc.send) {
        ipc.send('submit-question', query);
      }
    } finally {
      setTimeout(() => { state.isSubmitting = false; }, 500);
    }
  }

  function onToken(token) {
    const t = String(token == null ? '' : token);
    if (!t) return;
    // Receiving tokens means generation is in progress
    state.isGeneratingAnswer = true;
    setAnswerButtonState(false);
    if (!state.activeAssistantEl) beginNewAssistantAnswerCard('', true);
    const el = state.activeAssistantEl.querySelector('.message-text') || state.activeAssistantEl;
    if (el.textContent === '...' || el.textContent === 'Thinking...') el.textContent = '';
    el.textContent += t;
    const { messages } = getEls();
    if (messages) messages.scrollTop = messages.scrollHeight;
  }

  function clearResponse() {
    state.activeAssistantEl = null;
  }

  function finalizeGenerationCycle(errorText) {
    state.isGeneratingAnswer = false;
    setAnswerButtonState(false);
    clearResponse();
    if (errorText) appendMessage('System', String(errorText), { type: 'error' });
    if (!state.isRecording && !state.isTranscribing) setStatus('Ready');
  }

  function clearConversationContextUI(reason) {
    const ipc = getIpc();
    state.activeAssistantEl = null;
    if (ipc && ipc.send) {
      ipc.send('clear-conversation-history', { reason: reason || 'ui' });
    }
  }

  function bindIpc() {
    const ipc = getIpc();
    if (!ipc) return;
    // Clean up existing IPC listeners before registering new ones (prevents duplicate accumulation/crashes)
    const channels = [
      'stream-chat-token',
      'stream-chat-end',
      'clear-response-panel',
      'speech-status-update',
      'add-chat-message',
      'trigger-mic-toggle',
      'start-renderer-recognition',
      'stop-renderer-recognition',
      'diagnostics-report',
      'conversation-history-cleared',
      'skill-mode-changed',
      'screenshot-queue-updated',
      'screenshot-buffered',
      'screenshot-buffer-cleared',
      'screenshot-submitting',
      'question-input-sync',
      'voice-transcription-result',
      'voice-transcription-error',
      'submit-question-trigger',
    ];
    if (typeof ipc.removeAllListeners === 'function') {
      channels.forEach((ch) => { try { ipc.removeAllListeners(ch); } catch (_) {} });
    }

    const on = (ch, fn) => {
      if (typeof ipc.on === 'function') ipc.on(ch, fn);
    };

    on('stream-chat-token', (event, token) => onToken(typeof token === 'string' ? token : (typeof event === 'string' ? event : token?.token ?? token?.chunk ?? '')));
    on('stream-chat-end', () => { finalizeGenerationCycle(); });
    on('clear-response-panel', () => {
      // IMPORTANT (append-only chat history): never wipe #chat-messages/.messages-list.
      // Only reset active assistant card so the next answer streams into a new permanent card.
      clearResponse();
    });
    on('speech-status-update', (event, status) => {
      const text = typeof status === 'string' ? status : (event && typeof event === 'string' ? event : status?.status || '');
      if (text) {
        setStatus(text);
        appendMessage('System', text, { type: 'system' });
        // Release generation guard on terminal error statuses
        if (state.isGeneratingAnswer && /^error\b|response error|failed|quota|exhausted|transcription failed/i.test(text)) {
          finalizeGenerationCycle();
        }
      }
    });
    on('voice-transcription-result', (event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : { text: payload };
      const transcript = String(data?.text || data?.transcript || '').trim();
      if (!transcript) return;
      setQuestionInputText(transcript, { append: true, focus: true });
      state.isTranscribing = false;
      setStatus('Transcript ready (editable)');
    });
    on('voice-transcription-error', (event, payload) => {
      state.isTranscribing = false;
      const msg = (payload && payload.message) || (typeof payload === 'string' ? payload : 'Transcription failed');
      setStatus('Transcription failed');
      appendMessage('System', `Transcription failed: ${msg}`, { type: 'error' });
    });
    on('question-input-sync', (event, payload) => {
      const data = payload && typeof payload === 'object' ? payload : { text: payload };
      if (data?.source === 'chat' || data?.source === 'chat-submit') return;
      const { input } = getEls();
      if (!input) return;
      const next = String(data?.text == null ? '' : data.text);
      if (input.value !== next) input.value = next;
    });
    on('submit-question-trigger', () => submitText());
    on('add-chat-message', (event, data) => {
      const msg = data && typeof data === 'object' ? data : event;
      const sender = msg?.sender || 'Interviewer';
      const text = msg?.text || (typeof msg === 'string' ? msg : '');
      if (text) appendMessage(sender, text, { type: sender === 'Interviewer' ? 'transcription' : 'system', raw: false });
    });
    on('trigger-mic-toggle', () => toggleCapture());
    on('start-renderer-recognition', () => { if (!state.isRecording) startCapture(); });
    on('stop-renderer-recognition', (event, payload) => {
      // Manual stop => transcribe to editable text (no auto-answer)
      if (state.isRecording) {
        stopAndTranscribe(payload?.reason || 'manual-stop');
      } else {
        setRecordingUI(false);
      }
    });
    const onHistoryCleared = (event, payload) => {
      const reason = (payload && payload.reason) || (typeof event === 'string' ? event : 'manual');
      const skill = payload && payload.skill ? ` (${payload.skill})` : '';
      const msg = reason === 'skill-mode-changed'
        ? `Conversation context cleared for new skill${skill}.`
        : 'Conversation context cleared. New topic ready.';
      state.activeAssistantEl = null;
      appendMessage('System', msg, { type: 'system' });
      setStatus('New topic ready');
    };
    on('conversation-history-cleared', onHistoryCleared);
    on('skill-mode-changed', (event, payload) => onHistoryCleared(event, { ...(payload || {}), reason: 'skill-mode-changed' }));
    on('screenshot-queue-updated', (event, payload) => {
      const data = (payload && typeof payload === 'object') ? payload : ((event && typeof event === 'object' && !event.sender) ? event : {});
      setScreenshotQueueBadge(data.count || 0, data.message);
      if (data.message) setStatus(data.message);
    });
    on('screenshot-buffered', (event, payload) => {
      const data = (payload && typeof payload === 'object') ? payload : ((event && typeof event === 'object' && !event.sender) ? event : {});
      setScreenshotQueueBadge(data.count || 0, data.message);
    });
    on('screenshot-buffer-cleared', () => setScreenshotQueueBadge(0, '📸 Screenshots Queued: 0'));
    on('screenshot-submitting', (event, payload) => {
      const data = (payload && typeof payload === 'object') ? payload : {};
      if (data.count) setStatus(`Analyzing ${data.count} screenshot(s)...`);
    });

    on('diagnostics-report', (event, report) => {
      const data = report?.api ? report : event?.api ? event : report;
      if (data) appendMessage('System', `Diagnostics @ ${data.timestamp || ts()}: API ${data.api?.success ? 'OK' : 'ERR'}; Mic ${data.permissions?.success ? 'OK' : 'ERR'}; Model ${data.activeModel || 'n/a'}`, { type: 'system' });
    });
  }

  function bindUI() {
    const { input, sendBtn, micBtn, clearBtn } = getEls();
    if (sendBtn && !sendBtn.__vysperBound) {
      sendBtn.__vysperBound = true;
      sendBtn.addEventListener('click', (e) => { e.preventDefault(); submitText(); });
    }
    if (input && !input.__vysperBound) {
      input.__vysperBound = true;
      input.addEventListener('input', () => syncQuestionInput(input.value || '', 'chat'));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submitText(); }
      });
    }
    if (micBtn && !micBtn.__vysperBound) {
      micBtn.__vysperBound = true;
      micBtn.title = 'Start Recording (Alt+R)';
      micBtn.addEventListener('click', (e) => {
        e.preventDefault();
        toggleCapture();
      });
    }
    if (clearBtn && !clearBtn.__vysperBound) {
      clearBtn.__vysperBound = true;
      clearBtn.addEventListener('click', (e) => {
        e.preventDefault();
        clearConversationContextUI('button');
      });
    }
    if (!document.__vysperClearShortcutBound) {
      document.__vysperClearShortcutBound = true;
      document.addEventListener('keydown', (e) => {
        if (e.ctrlKey && e.shiftKey && (e.key === 'x' || e.key === 'X')) {
          e.preventDefault();
          clearConversationContextUI('shortcut');
        }
      });
    }
  }

  function init() {
    if (typeof document === 'undefined') return;
    bindIpc();
    bindUI();
    appendMessage('System', 'Vysper chat ready. Use mic to record & transcribe into the editable question box, review/edit, then press Enter or Answer.', { type: 'system' });
    setStatus('Ready');
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  // Exports for tests/other callers
  const api = {
    init,
    bindIpc,
    bindUI,
    appendBubble: (sender, text, isUser) => appendMessage(sender, text, { type: isUser ? 'user' : 'assistant' }),
    appendMessage,
    submitText,
    toggleCapture,
    startCapture,
    stopCapture: stopAndTranscribe,
    syncQuestionInput,
    getIpc,
    getState: () => ({ ...state, pcmChunks: state.pcmChunks.length }),
  };
  if (typeof window !== 'undefined') Object.assign(window, { vysperChat: api, appendBubble: api.appendBubble, initChatPipeline: init });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
