const { GoogleGenerativeAI } = require('@google/generative-ai');
const logger = require('../core/logger').createServiceLogger('LLM');
const coreConfig = require('../core/config');
const {
  getApiKey,
  getActiveApiKey,
  rotateApiKey,
  isQuotaOrRateLimitError,
  withApiKeyRotation,
  PRIMARY_MODEL,
  FALLBACK_MODELS,
  GENERATION_CONFIG,
} = require('../config/config');

function normalizeSkill(skill) {
  return String(skill || 'General').trim();
}

function isCodeOnlySkill(_skill) {
  return false;
}

function stripCodeFenceMarkers(text) {
  if (typeof text !== 'string' || !text) return text || '';
  return text.replace(/```[a-zA-Z0-9_+-]*\r?\n?/g, '').replace(/```/g, '');
}

function sanitizeStreamToken(token, _skill) {
  return typeof token === 'string' ? token : '';
}

function compactContextText(value, maxChars) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars).trim()}...` : text;
}

function buildInterviewContextPrompt(interviewContext = {}) {
  const ctx = interviewContext && typeof interviewContext === 'object' ? interviewContext : {};
  const company = compactContextText(ctx.company || ctx.targetCompany || '', 120);
  const role = compactContextText(ctx.role || ctx.targetRole || '', 120);
  const location = compactContextText(ctx.location || ctx.targetLocation || '', 120);
  const notes = compactContextText(ctx.notes || ctx.jobDescription || ctx.jobNotes || ctx.techStackNotes || '', 900);
  const resumeText = compactContextText(ctx.resumeText || ctx.activeResumeText || ctx.resume || '', 1400);
  const resumeName = compactContextText(ctx.resumeName || ctx.activeResumeName || '', 120);
  if (!resumeText && !company) return '';
  return [
    '=== CANDIDATE PROFILE & TARGET ROLE (MANDATORY GROUNDING) ===',
    `Target Company: ${company || 'N/A'} | Target Role: ${role || 'N/A'} | Location: ${location || 'N/A'}`,
    `Company/Role Notes: ${notes || 'N/A'}`,
    `Candidate Active Resume${resumeName ? ` (${resumeName})` : ''}:`,
    resumeText || 'N/A',
    '==============================================================',
    'STRICT GROUNDING RULE: For questions about your projects, technical skills, internships, experience, education, or why you want to join the target company/role, answer strictly using the Candidate Active Resume and Target Company details above. NEVER fabricate or invent projects not listed in the Candidate Active Resume. Do NOT dump resume details for casual greetings or simple unrelated small talk.',
  ].join('\n');
}

function getPromptForSkill(_skill, context = {}) {
  const { hasAudio = false, hasImages = false, interviewContextPrompt = '' } = context;
  const contextBlock = compactContextText(interviewContextPrompt, 3600);
  return [
    contextBlock,
    '',
    "You are the candidate speaking directly in a live interview. Be natural, human, and proportional to what was asked.",
    "RESPONSE RULES (follow strictly):",
    "- Casual Greetings (\"hi\", \"hello\", \"how are you\"): Reply naturally and briefly in 1 short, friendly conversational sentence (e.g., \"Hi! I'm doing great, thank you. Excited to chat with you today!\"). NEVER recite your resume, university, CGPA, or company pitch in response to a simple greeting.",
    "- Direct Factual Questions (\"what is your CGPA?\", \"which college?\", \"what technologies do you know?\"): Answer only what was asked in 1 clean, direct, humanized sentence (e.g., \"My B.Tech CGPA is 9.27 out of 10.\"). Do NOT pad factual answers with extra filler sentences about your other skills.",
    "- Open-Ended Interview Questions (\"tell me about yourself\", \"what projects have you done?\", \"why this company?\"): Give a natural, conversational first-person answer (3–4 sentences max) grounded strictly in the Candidate Active Resume and Target Company/Role details without robotic buzzwords.",
    "- Coding / DSA Problems (Text or Screenshot): Output clean, optimal, ready-to-run code first, followed by a brief 1–2 sentence plain-English explanation.",
    hasImages ? "Screenshot(s) provided: read carefully. If they contain a coding/DSA problem, follow the Coding/DSA rule above." : '',
    hasAudio ? "The user provided spoken interview audio; answer the question you hear directly. Do not ignore or discard any speech." : '',
  ].filter(Boolean).join('\n');
}

function bufferToBase64(input) {
  if (!input) return '';
  if (Buffer.isBuffer(input)) return input.toString('base64');
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('base64');
  }
  if (ArrayBuffer.isView(input) && input.buffer) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength).toString('base64');
  }
  if (typeof input === 'object' && input.type === 'Buffer' && Array.isArray(input.data)) {
    return Buffer.from(input.data).toString('base64');
  }
  if (typeof input === 'string') {
    const match = input.match(/^data:([^;]+);base64,(.+)$/);
    return (match ? match[2] : input).trim();
  }
  return '';
}

function toPcmUint8Array(input) {
  if (!input) return null;
  if (Buffer.isBuffer(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof Uint8Array) {
    return input.byteOffset === 0 && input.byteLength === input.buffer.byteLength
      ? input
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof input === 'object' && input.type === 'Buffer' && Array.isArray(input.data)) {
    return Uint8Array.from(input.data);
  }
  return null;
}

function isRiffWavBuffer(buffer) {
  const u8 = toPcmUint8Array(buffer);
  return !!(u8 && u8.byteLength >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46);
}

function encodeWavPcm16Mono(pcmBuffer, sampleRate = 8000, numChannels = 1, bitsPerSample = 16) {
  const pcmU8 = toPcmUint8Array(pcmBuffer) || new Uint8Array(0);
  const pcmByteLength = pcmU8.byteLength;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(36 + pcmByteLength, 4);
  header.write('WAVE', 8, 4, 'ascii');
  header.write('fmt ', 12, 4, 'ascii');
  header.writeUInt32LE(16, 16); // Subchunk1Size
  header.writeUInt16LE(1, 20);  // AudioFormat PCM
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 4, 'ascii');
  header.writeUInt32LE(pcmByteLength, 40);

  return Buffer.concat([header, Buffer.from(pcmU8.buffer, pcmU8.byteOffset, pcmU8.byteLength)]);
}

function encodeWav8kMono(pcmInt16Buffer) {
  return encodeWavPcm16Mono(pcmInt16Buffer, 8000, 1, 16);
}

function normalizeImagePart(image) {
  if (!image) return null;
  if (image.inlineData && image.inlineData.data) {
    return {
      inlineData: {
        data: String(image.inlineData.data).replace(/^data:image\/[a-zA-Z0-9.+]+;base64,/, '').trim(),
        mimeType: image.inlineData.mimeType || 'image/png',
      },
    };
  }
  let data = '';
  let mimeType = 'image/png';
  if (Buffer.isBuffer(image) || image instanceof Uint8Array) {
    data = bufferToBase64(image);
  } else if (typeof image === 'string') {
    const mimeMatch = image.match(/^data:(image\/[a-zA-Z0-9.+]+);base64,(.+)$/);
    if (mimeMatch) {
      mimeType = mimeMatch[1];
      data = mimeMatch[2].trim();
    } else {
      data = image.trim();
      mimeType = data.startsWith('/9j/') ? 'image/jpeg' : 'image/png';
    }
  } else if (typeof image === 'object') {
    if (Buffer.isBuffer(image.buffer)) data = image.buffer.toString('base64');
    else if (typeof image.base64 === 'string') data = image.base64.replace(/^data:image\/[a-zA-Z0-9.+]+;base64,/, '').trim();
    else if (image.data) data = bufferToBase64(image.data);
    if (image.mimeType) mimeType = image.mimeType;
  }
  if (!data) return null;
  return { inlineData: { data, mimeType } };
}

function normalizePcmPart(pcmInput, mimeType = 'audio/pcm;rate=16000') {
  let raw = pcmInput;
  let resolvedMime = mimeType;
  let sampleRate = 8000;

  if (pcmInput && typeof pcmInput === 'object' && !(Buffer.isBuffer(pcmInput) || pcmInput instanceof Uint8Array || ArrayBuffer.isView(pcmInput))) {
    if (typeof pcmInput.mimeType === 'string' && pcmInput.mimeType.startsWith('audio/')) {
      resolvedMime = pcmInput.mimeType;
      const rateMatch = pcmInput.mimeType.match(/rate=(\d+)/i);
      if (rateMatch) sampleRate = Math.max(1, parseInt(rateMatch[1], 10) || sampleRate);
    }
    if (Number.isFinite(pcmInput.sampleRate) && pcmInput.sampleRate > 0) {
      sampleRate = Math.round(pcmInput.sampleRate);
      if (typeof pcmInput.mimeType !== 'string' || !pcmInput.mimeType.startsWith('audio/')) {
        resolvedMime = `audio/pcm;rate=${sampleRate}`;
      }
    }

    if (pcmInput.pcmBuffer) raw = pcmInput.pcmBuffer;
    else if (pcmInput.audioBuffer) raw = pcmInput.audioBuffer;
    else if (pcmInput.buffer && !Array.isArray(pcmInput?.data)) {
      // could be { buffer: ArrayBuffer/Buffer/TypedArray } wrapper or raw buffer-like
      if (pcmInput.buffer instanceof ArrayBuffer || ArrayBuffer.isView(pcmInput.buffer) || Buffer.isBuffer(pcmInput.buffer)) {
        raw = pcmInput.buffer;
      }
    } else if (pcmInput.data && (Buffer.isBuffer(pcmInput.data) || pcmInput.data instanceof Uint8Array || ArrayBuffer.isView(pcmInput.data) || Array.isArray(pcmInput.data))) {
      raw = pcmInput.data;
    }
  } else if (typeof mimeType === 'string') {
    const rateMatch = mimeType.match(/rate=(\d+)/i);
    if (rateMatch) sampleRate = Math.max(1, parseInt(rateMatch[1], 10) || sampleRate);
  }

  const rawU8 = toPcmUint8Array(raw);
  if (!rawU8 || !rawU8.byteLength) return null;

  // Gemini inlineData rejects raw PCM in this flow; ensure RIFF/WAV container and audio/wav mime
  let finalBuffer = rawU8;
  if (!isRiffWavBuffer(rawU8)) {
    finalBuffer = encodeWavPcm16Mono(rawU8, sampleRate || 8000, 1, 16);
  }

  const data = bufferToBase64(finalBuffer);
  if (!data) return null;
  return { inlineData: { data, mimeType: 'audio/wav' } };
}

function collectImages(payload) {
  if (!payload || typeof payload !== 'object' || Buffer.isBuffer(payload) || payload instanceof Uint8Array) return [];
  const candidates = [];
  if (Array.isArray(payload)) {
    // array can be buffers/base64 images OR (rarely) mixed; treat as images when elements look like image data/objects with image fields
    for (const item of payload) {
      if (item && typeof item === 'object' && (item.pcmBuffer || item.audioBuffer || item.mimeType?.startsWith?.('audio/'))) continue;
      candidates.push(item);
    }
  }
  if (Array.isArray(payload.imageBuffers)) candidates.push(...payload.imageBuffers);
  if (Array.isArray(payload.images)) candidates.push(...payload.images);
  if (Array.isArray(payload.screenshots)) candidates.push(...payload.screenshots);
  if (payload.imageBase64) candidates.push(payload.imageBase64);
  if (payload.image) candidates.push(payload.image);
  if (payload.screenshot) candidates.push(payload.screenshot);
  return candidates.map(normalizeImagePart).filter(Boolean);
}

function extractText(payload) {
  if (typeof payload === 'string') {
    // Avoid treating large base64 blobs as "text queries" in ambiguous cases
    if (payload.startsWith('data:image/') || (payload.length > 500 && /^[A-Za-z0-9+/=\r\n]+$/.test(payload.slice(0, 120)))) {
      return '';
    }
    return payload;
  }
  if (!payload || typeof payload !== 'object' || Buffer.isBuffer(payload) || payload instanceof Uint8Array) return '';
  return String(payload.text || payload.prompt || payload.query || payload.transcript || '').trim();
}

function detectAudio(payload) {
  if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) return normalizePcmPart(payload);
  if (!payload || typeof payload !== 'object') return null;
  if (payload.pcmBuffer || payload.audioBuffer || payload.audioPcm || payload.audioPCM) {
    return normalizePcmPart(payload.pcmBuffer || payload.audioBuffer || payload.audioPcm || payload.audioPCM);
  }
  if (typeof payload.mimeType === 'string' && payload.mimeType.startsWith('audio/pcm') && (payload.data || payload.buffer)) {
    return normalizePcmPart(payload.data || payload.buffer, payload.mimeType);
  }
  return null;
}

function withAttemptTimeout(promise, ms = 8000, label = 'Gemini request') {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, ms);
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeoutPromise,
  ]);
}

class LLMService {
  constructor() {
    this.client = null;
    this.isInitialized = false;
    this.requestCount = 0;
    this.errorCount = 0;
    this.activeSkill = 'General';
    this.modelName = PRIMARY_MODEL;
    // Rolling multi-turn conversation context: { role: 'user'|'model', parts: [{ text }] }
    // Capped at last 10 turns (20 messages)
    this.conversationHistory = [];
    this.maxHistoryMessages = 20;
    // Pre-compiled interview context (resume/company/role/location/JD) for low-latency injection
    this.interviewContext = {
      company: '',
      role: '',
      location: '',
      jobDescription: '',
      resumeName: '',
      resumeText: '',
    };
    this.interviewContextPrompt = '';
    this.initializeClient();
  }

  clearConversationHistory() {
    this.conversationHistory = [];
    logger.info('Conversation history cleared');
    return { success: true };
  }

  _trimConversationHistory() {
    if (this.conversationHistory.length > this.maxHistoryMessages) {
      this.conversationHistory = this.conversationHistory.slice(-this.maxHistoryMessages);
    }
  }

  _appendConversationTurn(role, text) {
    const safeText = typeof text === 'string' ? text.trim() : String(text == null ? '' : text).trim();
    if (!safeText) return;
    this.conversationHistory.push({
      role: role === 'model' ? 'model' : 'user',
      parts: [{ text: safeText }],
    });
    this._trimConversationHistory();
  }

  getConversationHistory() {
    return [...this.conversationHistory];
  }

  isValidModelName(name) {
    if (typeof name !== 'string') return false;
    const v = name.trim();
    if (!v) return false;
    // Purge legacy 1.5 aliases and known invalid/non-generative strings
    if (/gemini-1\.5|gemini-3\.5-transcribe/i.test(v)) return false;
    return true;
  }

  getModelCandidates() {
    const primary = process.env.GEMINI_MODEL || coreConfig.get('llm.gemini.model') || PRIMARY_MODEL;
    const configured = coreConfig.get('llm.gemini.fallbackModels');
    const fallbacks = Array.isArray(configured) && configured.length ? configured : FALLBACK_MODELS;
    const cleanPrimary = this.isValidModelName(primary) ? primary : PRIMARY_MODEL;
    const cleanFallbacks = (fallbacks || []).filter((m) => this.isValidModelName(m));
    return [...new Set([cleanPrimary, ...cleanFallbacks].filter((m) => this.isValidModelName(m)))];
  }

  getGenerationConfig() {
    return {
      temperature: coreConfig.get('llm.gemini.temperature') ?? GENERATION_CONFIG.temperature,
      maxOutputTokens: coreConfig.get('llm.gemini.maxOutputTokens') ?? GENERATION_CONFIG.maxOutputTokens,
      topP: coreConfig.get('llm.gemini.topP') ?? GENERATION_CONFIG.topP,
    };
  }

  initializeClient(apiKey = getApiKey()) {
    const key = typeof apiKey === 'string' ? apiKey.trim() : apiKey;
    if (!key) {
      this.client = null;
      this.isInitialized = false;
      logger.warn('Gemini API key missing; LLM service not initialized.');
      return false;
    }
    this.client = new GoogleGenerativeAI(key);
    this.modelName = this.getModelCandidates()[0] || PRIMARY_MODEL;
    this.isInitialized = true;
    return true;
  }

  ensureInitialized() {
    if (this.isInitialized && this.client) return true;
    return this.initializeClient(getApiKey());
  }

  setInterviewContext(context = {}) {
    const ctx = context && typeof context === 'object' ? context : {};
    const resumeText = compactContextText(ctx.resumeText || ctx.activeResumeText || ctx.resume || ctx.content || '', 1400);
    const resumeName = compactContextText(ctx.resumeName || ctx.activeResumeName || '', 120);
    const company = compactContextText(ctx.company || ctx.targetCompany || '', 120);
    const role = compactContextText(ctx.role || ctx.targetRole || '', 120);
    const location = compactContextText(ctx.location || ctx.targetLocation || '', 120);
    const notes = compactContextText(ctx.notes || ctx.jobDescription || ctx.jobNotes || ctx.techStackNotes || '', 900);
    this.interviewContext = { company, role, location, jobDescription: notes, notes, resumeName, resumeText };
    this.interviewContextPrompt = buildInterviewContextPrompt(this.interviewContext);
    console.log(`[Context Active] Resume: ${resumeName || '(none)'} (${resumeText.length} chars) | Company: ${company || '(none)'} | Role: ${role || '(none)'}`);
    logger.info('Interview context cache updated', {
      hasContext: !!this.interviewContextPrompt,
      company, role, location, resumeName, resumeChars: resumeText.length,
    });
    return this.getInterviewContext();
  }

  updateInterviewContext(partial = {}) {
    return this.setInterviewContext({ ...this.interviewContext, ...(partial || {}) });
  }

  getInterviewContext() {
    return { ...this.interviewContext, prompt: this.interviewContextPrompt };
  }

  getPromptForSkill(skill, context = {}) {
    return getPromptForSkill(skill, {
      ...context,
      interviewContextPrompt: context.interviewContextPrompt ?? this.interviewContextPrompt,
    });
  }

  getSystemInstruction(skill, context = {}) {
    const base = this.getPromptForSkill(skill, context);
    const ctx = this.interviewContext || {};
    const hasContext = !!(String(ctx.resumeText || '').trim() || String(ctx.company || '').trim());
    const block = this.interviewContextPrompt || buildInterviewContextPrompt(ctx);
    if (hasContext && block && !base.includes('CANDIDATE PROFILE & TARGET ROLE (MANDATORY GROUNDING)')) {
      return `${block}\n\n${base}`;
    }
    return base;
  }

  getSystemPrompt(skill) {
    return this.getPromptForSkill(skill, {});
  }

  buildMultimodalParts(promptPayload, skill) {
    const audioPart = detectAudio(promptPayload);
    const imageParts = audioPart ? [] : collectImages(promptPayload); // keep simple; payloads are usually one modality + text
    // If payload is an image array or explicit image container, prefer images even if ambiguous
    const imageParts2 = imageParts.length ? imageParts : (Array.isArray(promptPayload) && !audioPart ? promptPayload.map(normalizeImagePart).filter(Boolean) : []);
    const finalImages = imageParts.length ? imageParts : imageParts2;
    const text = extractText(promptPayload);
    const parts = [];

    if (audioPart) {
      parts.push({ text: `Listen to the provided interview audio and respond for ${normalizeSkill(skill)} mode.` });
      parts.push(audioPart);
      if (text) parts.push({ text });
      return parts;
    }

    if (finalImages.length) {
      if (finalImages.length > 1) {
        parts.push({ text: 'The following images represent parts of a single problem. Read all images sequentially and provide the complete solution.' });
      } else {
        parts.push({ text: 'Analyze the provided screenshot and provide the complete solution/answer.' });
      }
      parts.push(...finalImages);
      if (text) parts.push({ text });
      return parts;
    }

    parts.push({ text: text || String(promptPayload ?? '') });
    return parts;
  }

  async *generateStream(promptPayload, activeSkill = 'General') {
    // Ensure client can be initialized (API key may be set in env/settings)
    if (!this.ensureInitialized() && !getApiKey()) {
      throw new Error('LLM service not initialized. Check Gemini API key configuration.');
    }

    const skill = normalizeSkill(activeSkill || this.activeSkill || 'General');
    this.activeSkill = skill;
    const hasAudio = !!detectAudio(promptPayload);
    const hasImages = !hasAudio && (collectImages(promptPayload).length > 0 || Array.isArray(promptPayload));
    const systemInstruction = this.getSystemInstruction(skill, { hasAudio, hasImages });
    const parts = this.buildMultimodalParts(promptPayload, skill);
    const ctxBlock = this.interviewContextPrompt || buildInterviewContextPrompt(this.interviewContext || {});
    const hasCtx = !!(String(this.interviewContext?.resumeText || '').trim() || String(this.interviewContext?.company || '').trim());
    if (hasCtx && ctxBlock) {
      parts.unshift({ text: ctxBlock });
    }
    const generationConfig = this.getGenerationConfig();
    const candidates = this.getModelCandidates();
    this.requestCount++;

    // Multi-turn context: append new user turn (text form) and pass full contents history.
    // For audio PCM follow-ups, recent text history turns are included before the new audio part
    // by virtue of being earlier entries in `contents`.
    const userTextForHistory = extractText(promptPayload) || (hasAudio ? '[Spoken interview question (audio)]' : (hasImages ? '[Screenshot/question context]' : String(promptPayload ?? '')));
    this._appendConversationTurn('user', userTextForHistory);

    const contents = [...this.conversationHistory.slice(0, -1), { role: 'user', parts }];

    const errorLogs = [];
    let streamResult = null;
    let selectedModel = null;

    for (const modelName of candidates) {
      if (!this.isValidModelName(modelName)) continue;
      let attempts = 0;
      while (attempts < 2) {
        try {
          const apiKey = getApiKey();
          if (!apiKey) throw new Error('Missing Gemini API key');
          this.initializeClient(apiKey);
          const model = this.client.getGenerativeModel({
            model: modelName,
            systemInstruction,
            generationConfig,
          });

          console.log(`[LLM Request] Attempting ${modelName} (attempt ${attempts + 1}/2)...`);
          streamResult = await withAttemptTimeout(
            model.generateContentStream({ contents }),
            15000,
            `[${modelName}] generateContentStream`
          );
          selectedModel = modelName;
          this.modelName = modelName;
          break;
        } catch (error) {
          const errMsg = `[${modelName}]: ${error?.message || String(error)}`;
          console.error(errMsg);
          logger.warn('generateStream model attempt failed', { modelName, attempt: attempts + 1, error: error?.message });
          errorLogs.push(errMsg);
          this.errorCount++;

          const msg = `${error?.message || ''} ${error?.status || ''} ${error?.code || ''}`.toLowerCase();
          const isTimeout = msg.includes('timed out') || msg.includes('etimedout') || msg.includes('timeout') || error?.code === 'ETIMEDOUT';
          const isQuota429 = msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('quota') || msg.includes('too many requests') || msg.includes('rate limit');

          // Timeout or 429/quota/rate-limit => rotate key before trying next model/attempt
          if (isTimeout || isQuota429) {
            rotateApiKey();
            logger.warn('generateStream timeout/quota error, rotated API key before next model/attempt', {
              modelName,
              attempt: attempts + 1,
              isTimeout,
              isQuota429,
            });
            attempts++;
            if (attempts < 2) continue;
            break;
          }

          // 503 / Service Unavailable / high demand / overloaded => single 250ms retry, then fast failover
          if (msg.includes('503') || msg.includes('service unavailable') || msg.includes('high demand') || msg.includes('overloaded')) {
            if (attempts === 0) {
              logger.warn('generateStream transient 503/high-demand error, retrying once before fallback', { modelName, attempt: attempts + 1, delayMs: 250 });
              await new Promise((resolve) => setTimeout(resolve, 250));
              attempts++;
              continue;
            }
            logger.warn('generateStream transient 503/high-demand error after retry, switching to fallback model', { modelName, attempt: attempts + 1 });
            break;
          }

          // Non-retryable errors => move to next fallback model
          break;
        }
      }
      if (streamResult) break;
    }

    if (!streamResult) {
      // Remove the optimistic user turn if the request could not be started on any model
      if (this.conversationHistory.length && this.conversationHistory[this.conversationHistory.length - 1]?.role === 'user') {
        this.conversationHistory.pop();
      }
      const diagnostics = errorLogs.length ? errorLogs.join('\n') : 'No model attempts were made (check API key/model config).';
      throw new Error(`All Gemini models failed. Diagnostics:\n${diagnostics}`);
    }

    // Yield stream tokens to caller and capture full assistant response for follow-up context
    let fullAssistantResponse = '';
    let completed = false;
    try {
      for await (const chunk of streamResult.stream) {
        const rawToken = typeof chunk?.text === 'function' ? chunk.text() : (chunk?.text || '');
        const token = sanitizeStreamToken(rawToken, skill);
        if (token) {
          fullAssistantResponse += token;
          // Yield a normalized chunk shape so downstream renderers never see code fences in DSA/Programming
          yield { text: () => token, raw: chunk };
        }
      }
      completed = true;
    } catch (streamErr) {
      // If streaming fails mid-flight, report clearly (primary/candidate root cause preserved above when setup fails)
      const msg = streamErr?.message || String(streamErr);
      throw new Error(`Gemini stream failed after connecting to ${selectedModel}. ${msg}\nDiagnostics:\n${errorLogs.join('\n')}`);
    } finally {
      if (completed) {
        const finalAssistant = String(fullAssistantResponse || '').trim();
        this._appendConversationTurn('model', finalAssistant);
      } else {
        // Keep history consistent on interrupted/failed streams by removing dangling user turn
        if (this.conversationHistory.length && this.conversationHistory[this.conversationHistory.length - 1]?.role === 'user') {
          this.conversationHistory.pop();
        }
      }
    }
  }

  async *streamFromScreenshots(screenshotBuffers, activeSkill = 'DSA') {
    const buffers = Array.isArray(screenshotBuffers) ? screenshotBuffers : (screenshotBuffers ? [screenshotBuffers] : []);
    yield* this.generateStream({ imageBuffers: buffers, text: '' }, activeSkill || 'DSA');
  }

  async *streamAnswerFromText(promptText, activeSkill = 'General') {
    yield* this.generateStream(promptText, activeSkill);
  }

  async *streamFromText(promptText, activeSkill = 'General') {
    yield* this.streamAnswerFromText(promptText, activeSkill);
  }

  async streamAnswerFromAudioPCM(accumulatedPCMBuffer, activeSkill = 'General', onTokenCallback = null) {
    let fullResponse = '';
    for await (const chunk of this.generateStream(accumulatedPCMBuffer, activeSkill)) {
      const token = typeof chunk.text === 'function' ? chunk.text() : (chunk?.text || '');
      if (token) {
        fullResponse += token;
        if (typeof onTokenCallback === 'function') onTokenCallback(token);
      }
    }
    return fullResponse.trim();
  }

  async generateAnswerFromAudio(audioData, activeSkill = 'General', onChunk = null) {
    let full = '';
    let isFirst = true;
    for await (const chunk of this.generateStream(audioData, activeSkill)) {
      const token = typeof chunk.text === 'function' ? chunk.text() : (chunk?.text || '');
      if (token) {
        full += token;
        if (typeof onChunk === 'function') {
          onChunk(token, isFirst, full);
          isFirst = false;
        }
      }
    }
    return {
      response: full.trim(),
      metadata: { skill: normalizeSkill(activeSkill), model: this.modelName, isAudioResponse: true },
    };
  }

  async generateResponseText(promptText, activeSkill = 'General', onChunk = null) {
    if (!promptText || typeof promptText !== 'string' || promptText.trim().length === 0) return '';
    let full = '';
    let isFirst = true;
    try {
      for await (const chunk of this.generateStream(promptText, activeSkill)) {
        const token = typeof chunk.text === 'function' ? chunk.text() : (chunk?.text || '');
        if (token) {
          full += token;
          if (typeof onChunk === 'function') {
            onChunk(token, isFirst, full);
            isFirst = false;
          }
        }
      }
      return full.trim();
    } catch (error) {
      logger.error('generateResponseText failed', { error: error.message, skill: activeSkill });
      return `Error generating response: ${error.message}`;
    }
  }

  async generateResponse(input, skillContext = {}, onChunk = null) {
    let activeSkill = 'General';
    let payload = input;

    if (typeof skillContext === 'string') {
      activeSkill = skillContext;
    } else if (skillContext && typeof skillContext === 'object') {
      activeSkill = skillContext.skill || skillContext.activeSkill || skillContext.skillName || 'General';
      // Merge context (text/images) with input for multimodal
      if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
        if (Array.isArray(input)) {
          payload = { imageBuffers: input, text: skillContext.text || '' };
        } else if (typeof input === 'string') {
          const isBase64Image = input.startsWith('data:image/') || (input.length > 500 && /^[A-Za-z0-9+/=\r\n]+$/.test(input.slice(0, 120)));
          payload = isBase64Image
            ? { imageBuffers: [input], text: skillContext.text || '' }
            : { text: input || skillContext.text || '' };
        } else if (input && typeof input === 'object') {
          payload = { ...skillContext, ...input };
        } else {
          payload = { ...skillContext };
        }
      }
      if (Array.isArray(skillContext.imageBuffers) && skillContext.imageBuffers.length) {
        payload = { ...(typeof payload === 'object' ? payload : {}), imageBuffers: skillContext.imageBuffers, text: (payload && payload.text) || skillContext.text || '' };
      }
    }

    let full = '';
    let isFirst = true;
    for await (const chunk of this.generateStream(payload, activeSkill)) {
      const token = typeof chunk.text === 'function' ? chunk.text() : (chunk?.text || '');
      if (!token) continue;
      full += token;
      if (typeof onChunk === 'function') {
        try {
          if (onChunk.length >= 3) onChunk(token, isFirst, full);
          else onChunk(token);
        } catch (_) {
          onChunk(token);
        }
        isFirst = false;
      }
    }
    return {
      response: full.trim(),
      text: () => full.trim(),
      metadata: { skill: normalizeSkill(activeSkill), model: this.modelName },
    };
  }

  async generateFromScreenshots(imageBuffers, skillMode = 'DSA') {
    // Back-compat: return a stream-like async iterable when possible? Root callers vary.
    // Provide an object with a .stream async iterable matching older usage.
    const gen = this.generateStream({ imageBuffers, text: '' }, skillMode);
    return gen;
  }

  async generateResponseFromScreenshots(imageBuffers, skillMode = 'DSA') {
    return this.generateFromScreenshots(imageBuffers, skillMode);
  }

  async transcribeAudioPCM(pcmBuffer, options = {}) {
    if (!this.ensureInitialized() && !getApiKey()) {
      throw new Error('LLM service not initialized. Check Gemini API key configuration.');
    }
    const payload = (pcmBuffer && typeof pcmBuffer === 'object' && !(Buffer.isBuffer(pcmBuffer) || pcmBuffer instanceof Uint8Array || ArrayBuffer.isView(pcmBuffer)))
      ? pcmBuffer
      : { buffer: pcmBuffer };
    const rawBuffer = payload.buffer || payload.pcmBuffer || payload.audioBuffer || payload.data || pcmBuffer;
    const hasAudio = rawBuffer && (rawBuffer.byteLength || rawBuffer.length);
    if (!hasAudio) {
      return '';
    }

    const sampleRate = Number.isFinite(payload.sampleRate) && payload.sampleRate > 0 ? Math.round(payload.sampleRate) : 16000;
    const audioMimeType = typeof payload.mimeType === 'string' && payload.mimeType.startsWith('audio/')
      ? payload.mimeType
      : `audio/pcm;rate=${sampleRate}`;
    const audioPart = normalizePcmPart({ buffer: rawBuffer, mimeType: audioMimeType });
    if (!audioPart) return '';

    const systemInstruction = 'Transcribe ONLY the exact spoken words heard in this audio clip verbatim. Do NOT guess, invent, complete sentences, or add commentary. If the audio contains only silence, background noise, or unintelligible sound, output strictly: [SILENCE]';

    const parts = [
      { text: 'Transcribe this interview audio verbatim. Return only the transcript text.' },
      audioPart,
    ].filter(Boolean);

    const generationConfig = {
      temperature: 0,
      maxOutputTokens: 256,
      topP: 1,
    };

    // Prefer fast transcription models in explicit order, then remaining configured candidates
    const candidates = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.8-flash', ...this.getModelCandidates()]
      .filter((m, i, arr) => this.isValidModelName(m) && arr.indexOf(m) === i);
    const errorLogs = [];

    for (const modelName of candidates) {
      if (!this.isValidModelName(modelName)) continue;
      let attempts = 0;
      while (attempts < 2) {
        try {
          const apiKey = getApiKey();
          if (!apiKey) throw new Error('Missing Gemini API key');
          this.initializeClient(apiKey);
          const model = this.client.getGenerativeModel({
            model: modelName,
            systemInstruction,
            generationConfig,
          });

          // Non-streaming transcription for lower SSE/init overhead on short audio
          const result = await withAttemptTimeout(
            model.generateContent({ contents: [{ role: 'user', parts }] }),
            15000,
            `[${modelName}] transcribeAudioPCM`
          );
          const response = result?.response || result;
          let transcript = '';
          if (response && typeof response.text === 'function') {
            transcript = response.text();
          } else if (typeof response?.text === 'string') {
            transcript = response.text;
          } else if (Array.isArray(response?.candidates)) {
            transcript = response.candidates
              .flatMap((c) => c?.content?.parts || [])
              .map((p) => (typeof p?.text === 'string' ? p.text : ''))
              .join('');
          }
          return String(transcript || '').trim();
        } catch (error) {
          const errMsg = `[${modelName}]: ${error?.message || String(error)}`;
          logger.warn('transcribeAudioPCM attempt failed', { modelName, attempt: attempts + 1, error: error?.message });
          errorLogs.push(errMsg);
          const msg = `${error?.message || ''} ${error?.status || ''} ${error?.code || ''}`.toLowerCase();
          const isTimeout = msg.includes('timed out') || msg.includes('etimedout') || msg.includes('timeout');
          const is503 = msg.includes('503') || msg.includes('service unavailable') || msg.includes('high demand') || msg.includes('overloaded');
          if (msg.includes('429') || msg.includes('resource_exhausted') || msg.includes('quota') || msg.includes('too many requests') || msg.includes('rate limit')) {
            rotateApiKey();
            attempts++;
            continue;
          }
          if (isTimeout || is503) {
            // Rotate key and try next model for peak-traffic resilience
            rotateApiKey();
            logger.warn('transcribeAudioPCM timeout/503, rotating key and switching to next model', { modelName, attempt: attempts + 1, isTimeout, is503 });
            break;
          }
          // Non-retryable errors => move to next fallback model
          break;
        }
      }
    }

    const diagnostics = errorLogs.length ? errorLogs.join('\n') : 'No model attempts were made (check API key/model config).';
    throw new Error(`Audio transcription failed. Diagnostics:\n${diagnostics}`);
  }

  // Backward-compatible helper used by speech.service/root flows in some versions
  async transcribeAudioWithGemini() {
    throw new Error('Two-step transcription is disabled. Use single-pass multimodal PCM audio via generateStream().');
  }

  updateApiKey(newApiKey) {
    const trimmed = typeof newApiKey === 'string' ? newApiKey.trim() : newApiKey;
    if (trimmed) process.env.GEMINI_API_KEY = trimmed;
    this.isInitialized = false;
    this.initializeClient(trimmed || getApiKey());
    return { success: true, model: this.modelName };
  }

  getStats() {
    return {
      isInitialized: this.isInitialized,
      requestCount: this.requestCount,
      errorCount: this.errorCount,
      successRate: this.requestCount > 0 ? ((this.requestCount - this.errorCount) / this.requestCount) * 100 : 0,
      model: this.modelName,
      models: this.getModelCandidates(),
      generationConfig: this.getGenerationConfig(),
    };
  }

  async testConnection() {
    try {
      if (!this.ensureInitialized()) return { success: false, error: 'Service not initialized' };
      const text = await this.generateResponseText('Respond with OK.', 'General');
      const ok = /ok/i.test(text);
      return { success: ok, response: text, model: this.modelName, error: ok ? null : 'Unexpected response' };
    } catch (error) {
      return { success: false, error: error.message, model: this.modelName };
    }
  }
}

const llmServiceInstance = new LLMService();

module.exports = llmServiceInstance;
module.exports.LLMService = LLMService;
module.exports.getPromptForSkill = getPromptForSkill;
module.exports.getSystemPrompt = (skill) => getPromptForSkill(skill, {});
module.exports.getSystemPromptForSkill = (skill) => getPromptForSkill(skill, {});
module.exports.GENERATION_CONFIG = GENERATION_CONFIG;
module.exports.MODEL_NAME = PRIMARY_MODEL;
module.exports.PRIMARY_MODEL = PRIMARY_MODEL;
module.exports.FALLBACK_MODELS = FALLBACK_MODELS;
module.exports.clearConversationHistory = () => llmServiceInstance.clearConversationHistory();
module.exports.getConversationHistory = () => llmServiceInstance.getConversationHistory();
module.exports.transcribeAudioPCM = (buffer, options) => LLMService.prototype.transcribeAudioPCM.call(llmServiceInstance, buffer, options);
module.exports.streamFromScreenshots = (buffers, skill) => LLMService.prototype.streamFromScreenshots.call(llmServiceInstance, buffers, skill);
module.exports.generateFromScreenshots = (buffers, skill) => LLMService.prototype.generateFromScreenshots.call(llmServiceInstance, buffers, skill);
module.exports.generateResponseFromScreenshots = (buffers, skill) => LLMService.prototype.generateResponseFromScreenshots.call(llmServiceInstance, buffers, skill);
