'use strict';

/**
 * Small AIMLAPI client.
 *
 * AIMLAPI is OpenAI-compatible for chat completions and image generations,
 * so this client deliberately speaks that dialect and nothing else.
 *
 * Maintenance-free by design: model names come and go on the API, so this
 * client keeps a persisted catalog of what actually exists and prefers the
 * first still-available model from an ordered list. If a saved model is
 * retired, the call is retried with a live model instead of failing a Flow.
 */

const DEFAULT_BASE_URL = 'https://api.aimlapi.com/v1';
const DEFAULT_CHAT_MODEL = 'openai/gpt-4o-mini';
const DEFAULT_IMAGE_MODEL = 'google/gemini-nano-banana-3';

const CHAT_TIMEOUT = 60000;
const IMAGE_TIMEOUT = 180000;
const MODELS_TIMEOUT = 20000;
const TTS_TIMEOUT = 90000;
const STT_TIMEOUT = 60000;
const OCR_TIMEOUT = 90000;
const EMBED_TIMEOUT = 30000;
const VIDEO_SUBMIT_TIMEOUT = 60000;
const VIDEO_POLL_TIMEOUT = 20000;

const CHAT_TYPE = 'openai/chat-completions';
const IMAGE_TYPE = 'openai/image-generations';
const VIDEO_TYPE = 'internal/video-generations/submit';
const TTS_TYPE = 'internal/text-to-speech';
const STT_TYPE = 'internal/speech-to-text/submit';
const OCR_TYPE = 'internal/optical-character-recognition';
const EMBED_TYPE = 'openai/embeddings';

/** Compact catalog codes; 0 and 1 keep the old chat/image meaning. */
const FAMILY_CODE = {
  chat: 0,
  image: 1,
  video: 2,
  tts: 3,
  stt: 4,
  ocr: 5,
  embedding: 6,
};

const CODE_TYPE = {
  0: CHAT_TYPE,
  1: IMAGE_TYPE,
  2: VIDEO_TYPE,
  3: TTS_TYPE,
  4: STT_TYPE,
  5: OCR_TYPE,
  6: EMBED_TYPE,
};

/** In-memory model list is refreshed once a day; the disk copy lasts a week. */
const MODELS_MAX_AGE = 24 * 60 * 60 * 1000;
const CATALOG_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

/**
 * Ordered preferences. The first entry that still exists in the live catalog
 * wins, so a retired model never breaks a saved default or an old Flow.
 */
const MODEL_PREFERENCES = {
  chat: [
    'openai/gpt-4o-mini',
    'openai/gpt-4.1-mini',
    'google/gemini-2.5-flash',
    'deepseek/deepseek-chat',
    'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  ],
  vision: [
    'google/gemini-2.5-flash',
    'openai/gpt-4o-mini',
    'google/gemini-2.5-flash-lite',
    'openai/gpt-4o',
  ],
  image: [
    'google/gemini-nano-banana-3',
    'google/gemini-nano-banana-2.1',
    'openai/gpt-image-2.6-flare',
    'alibaba/qwen-image-3',
  ],
  video: [
    'alibaba/wan2.1-t2v-turbo',
    'alibaba/wan2.1-t2v-plus',
    'pixverse/v6-max/image-to-video',
  ],
  tts: [
    'openai/tts-1',
    'openai/gpt-4o-mini-tts',
    'elevenlabs/eleven_turbo_v2_5',
    'deepgram/aura-2',
  ],
  stt: [
    'openai/gpt-4o-mini-transcribe',
    'deepgram/nova-3',
    'deepgram/whisper-large',
  ],
  ocr: [
    'mistral/mistral-ocr-latest',
    'mistral/mistral-ocr-4',
    'zhipu/glm-ocr',
  ],
  embedding: [
    'openai/text-embedding-3-small',
    'alibaba/text-embedding-v4',
  ],
};

/**
 * Preference when the same model id is served by more than one endpoint type.
 * AIMLAPI lists one model under several types (chat-completions, responses,
 * messages); the native chat dialect is the safest bet for this client.
 */
function typeRank(type) {
  const value = String(type || '').toLowerCase();
  if (value === 'openai/chat-completions') return 3;
  if (value === 'openai/image-generations') return 3;
  if (value === 'anthropic/messages') return 2;
  if (value === 'openai/responses/submit') return 1;
  return 1;
}

/** One entry per model id, keeping the best endpoint type for that id. */
function dedupeModels(models) {
  const byId = new Map();
  for (const model of models) {
    const current = byId.get(model.id);
    if (!current || typeRank(model.type) > typeRank(current.type)) byId.set(model.id, model);
  }
  return [...byId.values()];
}

function typeFamily(type) {
  const value = String(type || '').toLowerCase();
  if (!value) return null;

  // Batch, realtime, masks and moderation are not flow-card material.
  if (/batch|realtime|mask|moderation|rerank|preprocess|cancel|decision/.test(value)) {
    return null;
  }

  if (/video/.test(value)) return 'video';
  if (/text-to-speech|\btts\b/.test(value)) return 'tts';
  if (/speech-to-text|\bstt\b|transcri/.test(value)) return 'stt';
  if (/optical|ocr/.test(value)) return 'ocr';
  if (/embed/.test(value)) return 'embedding';

  if (/image|diffusion|flux|dall|banana|imagen|midjourney/.test(value)) return 'image';
  // AIMLAPI serves "responses" and "messages" models on the same
  // /chat/completions endpoint, so they belong in the chat family.
  if (/chat|completion|responses|messages|conversation/.test(value)) return 'chat';
  return null;
}

/** Kind names used by Flow cards map onto catalog families. */
function kindFamily(kind) {
  const value = String(kind || 'chat');
  if (value === 'vision') return 'chat';
  return FAMILY_CODE[value] === undefined ? 'chat' : value;
}

/**
 * Model ids that accept an image as input. AIMLAPI does not expose a
 * machine-readable "vision" flag, so this is a heuristic over the id and the
 * description; it only has to be good enough to order a picker. A model that
 * turns out to reject images is still swapped automatically at call time.
 */
const VISION_ID = /(gpt-4o|gpt-4\.1|gpt-5|gpt-6|o3|o4|gemini|claude|pixtral|qwen[\w.-]*vl|llama[\w.-]*vision|llava|internvl|molmo|idefics|glm-4[\w.-]*v|glm-5|\bvl\b|vision|multimodal)/i;
const VISION_TEXT = /image input|image understanding|vision|multimodal|visual|images? as input|takes images/i;

function looksLikeVision(model) {
  if (!model) return false;
  if (typeFamily(model.type) !== 'chat') return false;
  if (model.vision === true) return true;
  if (model.vision === false) return false;
  return VISION_ID.test(model.id || '') || VISION_TEXT.test(model.description || '');
}

/**
 * Filter + order models for a picker. Cheap and pure, so the settings page and
 * the Flow autocomplete lists agree on what "best first" means.
 */
function orderModels(models, { query = '', family = null, visionFirst = false } = {}) {
  const needle = String(query || '').trim().toLowerCase();
  const seen = new Set();
  const out = [];

  for (const model of models || []) {
    if (!model || !model.id || seen.has(model.id)) continue;
    if (family && typeFamily(model.type) !== family) continue;
    if (needle) {
      const haystack = `${model.id} ${model.name || ''} ${model.developer || ''}`.toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    seen.add(model.id);
    out.push(model);
  }

  out.sort((a, b) => {
    if (visionFirst) {
      const diff = Number(looksLikeVision(b)) - Number(looksLikeVision(a));
      if (diff !== 0) return diff;
    }
    return String(a.id).localeCompare(String(b.id));
  });

  return out;
}

const BUILTIN_BY_KIND = {
  chat: DEFAULT_CHAT_MODEL,
  vision: DEFAULT_CHAT_MODEL,
  image: DEFAULT_IMAGE_MODEL,
  video: MODEL_PREFERENCES.video[0],
  tts: MODEL_PREFERENCES.tts[0],
  stt: MODEL_PREFERENCES.stt[0],
  ocr: MODEL_PREFERENCES.ocr[0],
  embedding: MODEL_PREFERENCES.embedding[0],
};

/** Every family the app can talk to, in the order the settings page shows them. */
const FAMILIES = ['chat', 'image', 'video', 'tts', 'stt', 'ocr', 'embedding'];

class AimlApiError extends Error {
  constructor(message, { status = null, code = null, body = null } = {}) {
    super(message);
    this.name = 'AimlApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Header read that tolerates a stubbed response without a headers object. */
function readHeader(response, name) {
  if (!response || !response.headers || typeof response.headers.get !== 'function') return null;
  return response.headers.get(name);
}

/**
 * Cost of a call, preferring the value the endpoint reports in its JSON and
 * falling back to the x-aimlapi-usd-spent header. Older API shapes differ, so
 * both are checked before giving up.
 */
function pickUsd(usage, headerUsd) {
  if (usage && typeof usage.usd_spent === 'number') return usage.usd_spent;
  if (typeof headerUsd === 'number' && Number.isFinite(headerUsd)) return headerUsd;
  return null;
}

class AimlApiClient {

  /**
   * @param {object} opts
   * @param {() => ({ apiKey: string, baseUrl: string })} opts.getConfig
   * @param {(...args: any[]) => void} [opts.log]
   * @param {() => ({ at?: number, models?: any[] } | null)} [opts.loadCatalog]
   * @param {(catalog: { at: number, models: any[] }) => void} [opts.saveCatalog]
   * @param {() => (Record<string, string> | null)} [opts.loadProven]
   * @param {(proven: Record<string, string>) => void} [opts.saveProven]
   */
  constructor({
    getConfig,
    log = () => {},
    loadCatalog = null,
    saveCatalog = null,
    loadProven = null,
    saveProven = null,
  }) {
    this._getConfig = getConfig;
    this._log = log;
    this._loadCatalog = loadCatalog;
    this._saveCatalog = saveCatalog;
    this._loadProven = loadProven;
    this._saveProven = saveProven;

    this._models = null;       // normalized model objects for this run
    this._modelsAt = 0;        // ms timestamp of that list
    this._modelsPromise = null;
    this._modelsStale = false; // set when the key or endpoint changed

    this._catalog = null;      // persisted fallback, loaded once
    this._catalogAt = 0;

    this._keyCheck = null;     // cached key check result
    this._keyCheckAt = 0;

    this._proven = null;       // per-kind models that already answered
  }

  get config() {
    const raw = this._getConfig() || {};
    return {
      apiKey: typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '',
      baseUrl: (raw.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, ''),
      defaultChatModel: raw.defaultChatModel || DEFAULT_CHAT_MODEL,
      defaultImageModel: raw.defaultImageModel || DEFAULT_IMAGE_MODEL,
    };
  }

  get isConfigured() {
    return this.config.apiKey.length > 0;
  }

  invalidateModels() {
    this._models = null;
    this._modelsAt = 0;
    this._modelsPromise = null;
    this._modelsStale = true;
    this._keyCheck = null;
    this._keyCheckAt = 0;
  }

  // ---------------------------------------------------------------- catalog

  /** Normalize both live API rows and compact persisted rows. */
  _normalize(row) {
    if (!row) return null;

    if (Array.isArray(row)) {
      const [id, second, name, developer, extra, vision] = row;
      if (!id) return null;
      // New rows store just a family code so the file stays small; older rows
      // stored the raw API type string.
      const type = typeof second === 'number'
        ? (CODE_TYPE[second] || CHAT_TYPE)
        : (second || '');
      // Slot 5 was releasedAt in the first format and is contextLength now.
      const contextLength = typeof extra === 'number' ? extra : null;
      const releasedAt = typeof extra === 'string' ? extra : null;
      return {
        id,
        type,
        name: name || id,
        developer: developer || '',
        releasedAt,
        contextLength,
        // 1 = vision, 0 = not, undefined = unknown (fall back to the heuristic).
        vision: vision === 1 ? true : vision === 0 ? false : null,
      };
    }

    if (!row.id) return null;
    const info = row.info || {};
    return {
      id: row.id,
      type: row.type || '',
      name: info.name || row.name || row.id,
      developer: info.developer || row.developer || '',
      releasedAt: info.releasedAt || row.releasedAt || null,
      contextLength: typeof info.contextLength === 'number' ? info.contextLength : null,
      description: info.description || '',
      vision: null,
    };
  }

  /** Compact on-disk shape: ~35 KB instead of 260 KB of API JSON. */
  _toCompact(models) {
    return models.map((m) => [
      m.id,
      FAMILY_CODE[typeFamily(m.type)] === undefined ? 0 : FAMILY_CODE[typeFamily(m.type)],
      m.name,
      m.developer,
      m.contextLength || null,
      // 1 = vision. A miss stays null so a later, better heuristic can still
      // re-evaluate the id instead of trusting a stale "no" forever.
      looksLikeVision(m) ? 1 : null,
    ]);
  }

  /**
   * The persisted catalog. Read once per run; never hits the network, so a
   * Flow keeps working when Homey boots without internet.
   */
  catalog() {
    if (this._catalog) return this._catalog;

    let stored = null;
    try {
      stored = this._loadCatalog ? this._loadCatalog() : null;
    } catch (err) {
      stored = null;
    }

    const rows = stored && Array.isArray(stored.models) ? stored.models : [];
    this._catalog = rows.map((row) => this._normalize(row)).filter(Boolean);
    this._catalogAt = (stored && stored.at) || 0;
    return this._catalog;
  }

  get catalogAge() {
    this.catalog();
    return this._catalogAt ? Date.now() - this._catalogAt : null;
  }

  get catalogStale() {
    const age = this.catalogAge;
    return age === null || age > MODELS_MAX_AGE;
  }

  _storeCatalog(models) {
    this._catalog = models;
    this._catalogAt = Date.now();
    this._models = models;
    this._modelsAt = this._catalogAt;

    if (this._saveCatalog) {
      try {
        this._saveCatalog({ at: this._catalogAt, models: this._toCompact(models) });
      } catch (err) {
        this._log(`Could not persist the model catalog: ${err.message}`);
      }
    }
  }

  /** Fetch and persist the full chat + image catalog. */
  async refreshCatalog() {
    const all = await this._fetchModels();
    const next = dedupeModels(all.filter((m) => typeFamily(m.type) !== null));

    // A rename or a bad response must never cost a working family: keep the
    // previous entries for any family the new answer leaves empty.
    const previous = this.catalog().filter((m) => typeFamily(m.type) !== null);
    const keep = [];
    for (const family of FAMILIES) {
      const fresh = next.filter((m) => typeFamily(m.type) === family);
      const old = previous.filter((m) => typeFamily(m.type) === family);
      keep.push(...(fresh.length ? fresh : old));
    }

    if (keep.length === 0) return previous;
    this._storeCatalog(keep);
    return keep;
  }

  /**
   * Refresh at most once per day. A failure is thrown so the caller can back
   * off; the catalog itself is never touched by a failed refresh.
   */
  async refreshCatalogIfStale({ maxAgeMs = MODELS_MAX_AGE } = {}) {
    const age = this.catalogAge;
    if (age !== null && age < maxAgeMs) return this.catalog();
    return this.refreshCatalog();
  }

  /**
   * Models that already produced a real answer, per kind. This is the app's
   * own memory: if every hard-coded preference is eventually retired, the last
   * model that actually worked is still known to work.
   */
  provenModels() {
    if (this._proven) return this._proven;
    let stored = null;
    try {
      stored = this._loadProven ? this._loadProven() : null;
    } catch (err) {
      stored = null;
    }
    this._proven = stored && typeof stored === 'object' ? { ...stored } : {};
    return this._proven;
  }

  /** Remember that this model answered a call for this kind. */
  markProven(kind, modelId) {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id) return;
    const proven = this.provenModels();
    if (proven[kind] === id) return;

    proven[kind] = id;
    if (!this._saveProven) return;
    try {
      this._saveProven(proven);
    } catch (err) {
      this._log(`Could not store proven model: ${err.message}`);
    }
  }

  /**
   * Which model to use for this call, without any network access.
   * An explicit choice from the user always wins.
   */
  pickModel(kind, requested) {
    const wanted = typeof requested === 'string' ? requested.trim() : '';
    if (wanted) return { model: wanted, source: 'requested' };

    const models = this.catalog();
    const family = kindFamily(kind);
    const ofFamily = models.filter((m) => typeFamily(m.type) === family);
    // For vision, a model that cannot read an image is only a last resort.
    const candidates = kind === 'vision'
      ? (ofFamily.filter(looksLikeVision).length ? ofFamily.filter(looksLikeVision) : ofFamily)
      : ofFamily;

    // A model that already answered beats a guess, as long as it still exists.
    const proven = this.provenModels()[kind];
    if (proven && candidates.some((m) => m.id === proven)) {
      return { model: proven, source: 'proven' };
    }

    for (const id of MODEL_PREFERENCES[kind] || []) {
      if (candidates.some((m) => m.id === id)) return { model: id, source: 'preferred' };
    }

    if (candidates.length) return { model: candidates[0].id, source: 'catalog' };

    return { model: BUILTIN_BY_KIND[kind] || DEFAULT_CHAT_MODEL, source: 'builtin' };
  }

  /** Replacement for a model the API just said it does not know. */
  fallbackModel(kind, failedId) {
    const models = this.catalog();
    const family = kindFamily(kind);
    const ofFamily = models.filter((m) => typeFamily(m.type) === family);
    const candidates = kind === 'vision' && ofFamily.some(looksLikeVision)
      ? ofFamily.filter(looksLikeVision)
      : ofFamily;

    for (const id of MODEL_PREFERENCES[kind] || []) {
      if (id === failedId) continue;
      if (candidates.some((m) => m.id === id)) return id;
    }

    const other = candidates.find((m) => m.id !== failedId);
    if (other) return other.id;

    const builtin = BUILTIN_BY_KIND[kind] || DEFAULT_CHAT_MODEL;
    return builtin === failedId ? null : builtin;
  }

  /** True when a model was retired or renamed, not when auth/credit failed. */
  _isModelMissing(err) {
    if (!err) return false;
    if (err.status === 404) return true;
    const message = String(err.message || '');
    if (err.status === 400 && /model/i.test(message) && /(not found|does not exist|unknown model|not supported)/i.test(message)) {
      return true;
    }
    return /model.*(not found|does not exist|has been deprecated|is not available)/i.test(message);
  }

  /** True when the model refused the input itself, e.g. a text-only model. */
  _isModalityMismatch(err) {
    if (!err) return false;
    const message = String(err.message || '');
    return /image|vision|modality|multimodal|content[ _-]?type|unsupported input/i.test(message);
  }

  // ---------------------------------------------------------------- request

  async request(path, { method = 'GET', body = null, timeout = CHAT_TIMEOUT, auth = true, retry = false, meta = false, basePath = '' } = {}) {
    const attempts = retry ? 2 : 1;
    let lastError = null;

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await this._requestOnce(path, { method, body, timeout, auth, basePath });
        return meta ? result : result.json;
      } catch (err) {
        lastError = err;
        // Only retry when the request certainly was not processed.
        const retryable = err.code === 'network' || err.code === 'timeout' || err.status === 429
          || err.status === 502 || err.status === 503 || err.status === 504;
        if (attempt === attempts || !retryable) throw err;
        this._log(`Retrying ${method} ${path} after ${err.code || err.status}`);
        await sleep(1200 * attempt);
      }
    }

    throw lastError;
  }

  async _requestOnce(path, { method = 'GET', body = null, timeout = CHAT_TIMEOUT, auth = true, basePath = '' }) {
    const { apiKey, baseUrl } = this.config;

    // Almost every endpoint lives under /v1, but video is served from /v2.
    const root = String(baseUrl).replace(/\/v\d+(\.\d+)*$/, '');
    const prefix = basePath || '/v1';

    if (auth && !apiKey) {
      throw new AimlApiError('No AIMLAPI key set. Open the app settings and paste your key.', { code: 'no_key' });
    }

    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = `Bearer ${apiKey}`;

    let response;
    try {
      response = await fetch(`${root}${prefix}${path}`, {
        method,
        headers,
        body: body === null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new AimlApiError(`AIMLAPI did not answer within ${Math.round(timeout / 1000)}s. Try again or pick a faster model.`, { code: 'timeout' });
      }
      throw new AimlApiError(`Could not reach AIMLAPI: ${err.message}`, { code: 'network' });
    }

    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (err) {
      json = null;
    }

    if (!response.ok) {
      throw this._toError(response.status, json, text);
    }

    if (json === null) {
      throw new AimlApiError('AIMLAPI returned a response that is not JSON.', { status: response.status, code: 'bad_json' });
    }

    // AIMLAPI reports the price of every non-streaming call in a header; it is
    // the only reliable way to show cost for endpoints whose JSON has no usage.
    const rawUsd = readHeader(response, 'x-aimlapi-usd-spent');
    const usd = rawUsd === null ? null : Number(rawUsd);

    return { json, usd: Number.isFinite(usd) ? usd : null };
  }

  _toError(status, json, text) {
    const apiMessage = (json && (json.message || (json.error && json.error.message))) || '';
    const apiName = (json && json.error && json.error.name) || '';

    let message;
    let code = apiName || `http_${status}`;

    if (status === 401) {
      message = 'AIMLAPI rejected the key (401). Check the key in the app settings.';
      code = 'invalid_key';
    } else if (status === 402) {
      message = 'AIMLAPI says there is not enough credit on the account (402).';
      code = 'no_credit';
    } else if (status === 403) {
      message = apiMessage || 'This key is not allowed to call this endpoint (403).';
      code = 'forbidden';
    } else if (status === 404) {
      message = `AIMLAPI does not know this model or endpoint (404). ${apiMessage}`.trim();
      code = 'not_found';
    } else if (status === 429) {
      message = 'AIMLAPI rate limit reached (429). Try again in a moment.';
      code = 'rate_limited';
    } else if (status >= 500) {
      message = `AIMLAPI server error (${status}). ${apiMessage}`.trim();
      code = 'server_error';
    } else {
      message = `AIMLAPI error (${status}). ${apiMessage || text.slice(0, 200)}`.trim();
    }

    return new AimlApiError(message, { status, code, body: json });
  }

  // ------------------------------------------------------------------- key

  /** Cheap key check: an invalid key gives 401, a valid one gives 200 or 403. */
  async checkKey({ refresh = false, maxAgeMs = 60000 } = {}) {
    const { apiKey } = this.config;
    if (!apiKey) {
      return { ok: false, reason: 'no_key', message: 'No AIMLAPI key set.' };
    }

    // Flow conditions can run often; a key does not change every second.
    if (!refresh && this._keyCheck && (Date.now() - this._keyCheckAt) < maxAgeMs) {
      return this._keyCheck;
    }

    const result = await this._checkKeyUncached();
    this._keyCheck = result;
    this._keyCheckAt = Date.now();
    return result;
  }

  async _checkKeyUncached() {
    try {
      await this.request('/keys', { timeout: MODELS_TIMEOUT });
      return { ok: true, message: 'Key accepted.' };
    } catch (err) {
      if (err.status === 401) {
        return { ok: false, reason: 'invalid_key', message: err.message };
      }
      // 403 means the key is valid but not allowed on /keys — that is fine.
      if (err.status === 403 || err.code === 'forbidden') {
        return { ok: true, message: 'Key accepted (limited endpoint permissions).' };
      }
      if (err.code === 'network' || err.code === 'timeout') {
        return { ok: false, reason: err.code, message: err.message };
      }
      // Any other status still proves the key was not rejected outright
      // only if it is not an auth error, so do not claim success.
      return { ok: false, reason: err.code, message: err.message };
    }
  }

  // ---------------------------------------------------------------- models

  async _fetchModels() {
    const json = await this.request('/models', { timeout: MODELS_TIMEOUT, retry: true });
    const list = Array.isArray(json && json.data) ? json.data : [];
    return list.map((row) => this._normalize(row)).filter(Boolean);
  }

  /**
   * Chat + image models. Never fails when a stored catalog is available:
   * that is what keeps autocomplete alive during an API hiccup.
   */
  async listModels({ refresh = false, maxAgeMs = MODELS_MAX_AGE } = {}) {
    // A changed key or base URL invalidates everything, including the copy on
    // disk: that one may come from another endpoint.
    const mustFetch = refresh || this._modelsStale;
    this._modelsStale = false;

    if (!mustFetch) {
      if (this._models && (Date.now() - this._modelsAt) < maxAgeMs) return this._models;

      const stored = this.catalog();
      const age = this.catalogAge;
      if (stored.length && age !== null && age < CATALOG_MAX_AGE) {
        this._models = stored;
        this._modelsAt = Date.now();
        return stored;
      }

      if (this._modelsPromise) return this._modelsPromise;
    }

    this._modelsPromise = (async () => {
      const models = await this.refreshCatalog();
      return models;
    })();

    try {
      return await this._modelsPromise;
    } finally {
      this._modelsPromise = null;
    }
  }

  async listModelsByType(type, opts = {}) {
    const models = await this.listModels(opts);
    const family = typeFamily(type);
    if (!family) return models.filter((model) => model.type === type);
    return models.filter((model) => typeFamily(model.type) === family);
  }

  // ------------------------------------------------------------------ chat

  async chat({ model, messages, temperature, maxTokens, kind = 'chat', searchMode }) {
    const picked = this.pickModel(kind, model);

    try {
      const result = await this._chatOnce({ model: picked.model, messages, temperature, maxTokens, searchMode });
      this.markProven(kind, result.model || picked.model);
      return result;
    } catch (err) {
      const missing = this._isModelMissing(err);
      // A vision model that turns out not to accept images is as unusable as a
      // retired one, so try the next candidate instead of failing the Flow.
      const wrongModality = kind === 'vision' && !missing && this._isModalityMismatch(err);
      if (!missing && !wrongModality) throw err;

      const replacement = this.fallbackModel(kind, picked.model);
      if (!replacement) throw err;

      this._log(`Model "${picked.model}" cannot serve this request, using "${replacement}" instead`);
      const result = await this._chatOnce({ model: replacement, messages, temperature, maxTokens, searchMode });
      result.substitutedFrom = picked.model;
      this.markProven(kind, result.model || replacement);
      return result;
    }
  }

  async _chatOnce({ model, messages, temperature, maxTokens, searchMode }) {
    const body = { model, messages };
    if (typeof temperature === 'number') body.temperature = temperature;
    if (typeof maxTokens === 'number') body.max_tokens = maxTokens;
    // Perplexity Sonar models answer from the live web only when asked to.
    if (searchMode) body.search_mode = searchMode;

    const { json, usd: headerUsd } = await this.request('/chat/completions', {
      method: 'POST',
      body,
      timeout: CHAT_TIMEOUT,
      retry: true,
      meta: true,
    });

    const choice = json && Array.isArray(json.choices) ? json.choices[0] : null;
    const message = choice && choice.message ? choice.message : null;

    if (!message) {
      throw new AimlApiError('AIMLAPI returned no message.', { code: 'empty_response', body: json });
    }

    const content = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((part) => (typeof part === 'string' ? part : part && part.text) || '').join('')
        : '';

    return {
      text: content,
      model: json.model || body.model,
      requestedModel: body.model,
      usage: json.usage || null,
      usd: pickUsd((json.meta && json.meta.usage) || json.usage, headerUsd),
      finishReason: choice.finish_reason || null,
      raw: json,
    };
  }

  // ----------------------------------------------------------------- image

  // ------------------------------------------------------------------- tts

  /**
   * Text to speech. The endpoint answers with a public URL to an audio file;
   * a model that has been retired is swapped for a live one, exactly like the
   * image and chat paths.
   */
  async speak({ model, text, voice, speed }) {
    const picked = this.pickModel('tts', model);
    const requestedModel = picked.model;

    const body = { model: picked.model, text };
    if (voice) body.voice = voice;
    if (typeof speed === 'number' && speed !== 1) body.speed = speed;

    let substitutedFrom = null;
    let payload;
    try {
      payload = await this.request('/tts', {
        method: 'POST',
        body,
        timeout: TTS_TIMEOUT,
        meta: true,
      });
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('tts', picked.model) : null;
      if (!replacement) throw err;

      this._log(`TTS model "${picked.model}" is unavailable, using "${replacement}" instead`);
      substitutedFrom = picked.model;
      const retryBody = { ...body, model: replacement };
      payload = await this.request('/tts', {
        method: 'POST',
        body: retryBody,
        timeout: TTS_TIMEOUT,
        meta: true,
      });
      picked.model = replacement;
    }

    const audio = payload.json && payload.json.audio;
    const url = (audio && (audio.url || audio)) || null;
    if (!url || typeof url !== 'string') {
      throw new AimlApiError('AIMLAPI returned no audio.', { code: 'empty_response', body: payload.json });
    }

    const meta = (payload.json && payload.json.meta) || {};
    const usage = meta.usage || null;
    const usd = pickUsd(usage, payload.usd);

    this.markProven('tts', (meta.model) || picked.model);

    return {
      url,
      model: meta.model || picked.model,
      requestedModel,
      ...(substitutedFrom ? { substitutedFrom } : {}),
      usd,
      durationMs: (meta.metrics && meta.metrics.duration_ms) || null,
      raw: payload.json,
    };
  }

  // ------------------------------------------------------------------- stt

  /**
   * Speech to text. Submitting is asynchronous: create a job, then poll it.
   * Both steps are here so a Flow card only sees one call.
   */
  async transcribe({ model, url, language, prompt, timeoutMs = 120000 }) {
    const picked = this.pickModel('stt', model);
    const body = { model: picked.model, url };
    if (language) body.language = language;
    if (prompt) body.prompt = prompt;

    let substitutedFrom = null;
    let created;
    try {
      created = await this.request('/stt/create', {
        method: 'POST',
        body,
        timeout: STT_TIMEOUT,
        meta: true,
      });
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('stt', picked.model) : null;
      if (!replacement) throw err;

      this._log(`STT model "${picked.model}" is unavailable, using "${replacement}" instead`);
      substitutedFrom = picked.model;
      picked.model = replacement;
      created = await this.request('/stt/create', {
        method: 'POST',
        body: { ...body, model: replacement },
        timeout: STT_TIMEOUT,
        meta: true,
      });
    }

    const jobId = created.json && (created.json.generation_id || created.json.id);
    if (!jobId) {
      throw new AimlApiError('AIMLAPI did not return a transcription job.', { code: 'empty_response', body: created.json });
    }

    const outcome = await this._pollJob(`/stt/${jobId}`, {
      timeoutMs,
      model: picked.model,
      kind: 'stt',
      extract: (job) => {
        const result = job.result || {};
        const text = typeof result.text === 'string' ? result.text : '';
        return {
          text,
          language: result.language || job.language || null,
          durationSec: result.duration || (result.metrics && result.metrics.duration) || null,
        };
      },
    });

    return {
      ...outcome,
      model: picked.model,
      ...(substitutedFrom ? { substitutedFrom } : {}),
    };
  }

  // ------------------------------------------------------------------- ocr

  /** Read text out of an image or a document. One synchronous call. */
  async readText({ model, imageUrl, documentUrl }) {
    const picked = this.pickModel('ocr', model);

    const document = imageUrl
      ? { type: 'image_url', image_url: imageUrl }
      : { type: 'document_url', document_url: documentUrl };

    let substitutedFrom = null;
    let payload;
    try {
      payload = await this.request('/ocr', {
        method: 'POST',
        body: { model: picked.model, document },
        timeout: OCR_TIMEOUT,
        meta: true,
      });
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('ocr', picked.model) : null;
      if (!replacement) throw err;

      this._log(`OCR model "${picked.model}" is unavailable, using "${replacement}" instead`);
      substitutedFrom = picked.model;
      picked.model = replacement;
      payload = await this.request('/ocr', {
        method: 'POST',
        body: { model: replacement, document },
        timeout: OCR_TIMEOUT,
        meta: true,
      });
    }

    const pages = (payload.json && payload.json.pages) || [];
    const text = pages
      .map((page) => (page && typeof page.markdown === 'string' ? page.markdown : ''))
      .filter(Boolean)
      .join('\n\n')
      .trim();

    if (!text) {
      throw new AimlApiError('AIMLAPI found no text in this image.', { code: 'empty_response', body: payload.json });
    }

    this.markProven('ocr', picked.model);

    return {
      text,
      pages: pages.length,
      model: picked.model,
      ...(substitutedFrom ? { substitutedFrom } : {}),
      usd: payload.usd,
      raw: payload.json,
    };
  }

  // ------------------------------------------------------------- embeddings

  /** Embedding vectors for one or more strings. */
  async embed({ model, input }) {
    const picked = this.pickModel('embedding', model);

    let substitutedFrom = null;
    let payload;
    try {
      payload = await this.request('/embeddings', {
        method: 'POST',
        body: { model: picked.model, input },
        timeout: EMBED_TIMEOUT,
        meta: true,
      });
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('embedding', picked.model) : null;
      if (!replacement) throw err;

      this._log(`Embedding model "${picked.model}" is unavailable, using "${replacement}" instead`);
      substitutedFrom = picked.model;
      picked.model = replacement;
      payload = await this.request('/embeddings', {
        method: 'POST',
        body: { model: replacement, input },
        timeout: EMBED_TIMEOUT,
        meta: true,
      });
    }

    const rows = (payload.json && payload.json.data) || [];
    if (!rows.length) {
      throw new AimlApiError('AIMLAPI returned no embedding.', { code: 'empty_response', body: payload.json });
    }

    const usedModel = (payload.json && payload.json.model) || picked.model;
    this.markProven('embedding', usedModel);

    return {
      vectors: rows.map((row) => row.embedding).filter(Array.isArray),
      model: usedModel,
      ...(substitutedFrom ? { substitutedFrom } : {}),
      dimensions: Array.isArray(rows[0].embedding) ? rows[0].embedding.length : null,
      usd: pickUsd(payload.json && payload.json.usage, payload.usd),
      raw: payload.json,
    };
  }

  // ----------------------------------------------------------------- video

  /**
   * Text-to-video and image-to-video. Videos take minutes, so the submit and
   * the polling are one call with a far longer budget than a Flow card should
   * ever wait; the card decides how long it tolerates.
   */
  async generateVideo({ model, prompt, imageUrl, duration, aspectRatio, timeoutMs = 600000 }) {
    const picked = this.pickModel('video', model);

    const body = { model: picked.model, prompt };
    if (imageUrl) body.image_url = imageUrl;
    if (duration) body.duration = duration;
    if (aspectRatio) body.aspect_ratio = aspectRatio;

    let substitutedFrom = null;
    let created;
    try {
      created = await this.request('/video/generations', {
        method: 'POST',
        body,
        basePath: '/v2',
        timeout: VIDEO_SUBMIT_TIMEOUT,
        meta: true,
      });
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('video', picked.model) : null;
      if (!replacement) throw err;
      this._log(`Video model "${picked.model}" is unavailable, using "${replacement}" instead`);
      substitutedFrom = picked.model;
      picked.model = replacement;
      created = await this.request('/video/generations', {
        method: 'POST',
        body: { ...body, model: replacement },
        basePath: '/v2',
        timeout: VIDEO_SUBMIT_TIMEOUT,
        meta: true,
      });
    }

    const jobId = created.json && (created.json.id || created.json.generation_id);
    if (!jobId) {
      throw new AimlApiError('AIMLAPI did not return a video job.', { code: 'empty_response', body: created.json });
    }

    const outcome = await this._pollJob(`/video/generations?generation_id=${encodeURIComponent(jobId)}`, {
      timeoutMs,
      model: picked.model,
      kind: 'video',
      basePath: '/v2',
      extract: (job) => {
        const video = job.video || job.output || {};
        const url = video.url || (Array.isArray(video) ? video[0] : null) || job.url || null;
        if (!url) throw new AimlApiError('AIMLAPI returned no video URL.', { code: 'empty_response', body: job });
        return { url, durationSec: video.duration || null };
      },
    });

    return {
      ...outcome,
      model: picked.model,
      ...(substitutedFrom ? { substitutedFrom } : {}),
      prompt,
    };
  }

  /**
   * Poll an asynchronous job until it reports something terminal. Errors and
   * timeouts become real AimlApiErrors so a Flow can react to them.
   */
  async _pollJob(path, { timeoutMs = 120000, intervalMs = 3000, model = null, kind = null, extract, basePath = '' }) {
    const started = Date.now();
    let lastStatus = null;
    let lastUsd = null;

    while (Date.now() - started < timeoutMs) {
      await sleep(intervalMs);

      const payload = await this.request(path, { timeout: VIDEO_POLL_TIMEOUT, basePath, retry: true, meta: true });
      lastUsd = payload.usd === null ? lastUsd : payload.usd;

      const job = payload.json || {};
      const status = String(job.status || '').toLowerCase();
      lastStatus = status || lastStatus;

      if (status === 'error' || status === 'failed' || job.error) {
        const message = (job.error && (job.error.message || job.error.name)) || 'unknown error';
        throw new AimlApiError(`${kind || 'job'} failed at AIMLAPI: ${message}`, { code: 'job_failed', body: job });
      }

      if (status === 'completed' || status === 'succeeded' || status === 'success') {
        const value = extract(job);
        if (kind) this.markProven(kind, model);
        return {
          ...value,
          usd: pickUsd(job.meta && job.meta.usage, lastUsd),
          elapsedMs: Date.now() - started,
        };
      }

      // A longer interval for long jobs keeps the API happy without adding
      // minutes to a short one.
      if (Date.now() - started > 60000) intervalMs = Math.min(intervalMs + 2000, 10000);
    }

    throw new AimlApiError(
      `${kind || 'job'} did not finish within ${Math.round(timeoutMs / 1000)}s (last status: ${lastStatus || 'unknown'}).`,
      { code: 'job_timeout' },
    );
  }

  /**
   * Generate one image. Models differ in accepted parameters: some take
   * `aspect_ratio`, some take `size`, so we retry once with the other shape
   * when the API rejects the parameter set. A retired model is swapped for a
   * live one the same way.
   */
  async generateImage({ model, prompt, aspectRatio }) {
    const picked = this.pickModel('image', model);

    try {
      const result = await this._imageOnce({ model: picked.model, prompt, aspectRatio });
      this.markProven('image', result.model || picked.model);
      return result;
    } catch (err) {
      const replacement = this._isModelMissing(err) ? this.fallbackModel('image', picked.model) : null;
      if (!replacement) throw err;

      this._log(`Image model "${picked.model}" is unavailable, using "${replacement}" instead`);
      const result = await this._imageOnce({ model: replacement, prompt, aspectRatio });
      result.substitutedFrom = picked.model;
      this.markProven('image', result.model || replacement);
      return result;
    }
  }

  async _imageOnce({ model, prompt, aspectRatio }) {
    const first = { model, prompt, n: 1, response_format: 'url' };
    if (aspectRatio && aspectRatio !== '1:1') first.aspect_ratio = aspectRatio;

    let json;
    let headerUsd = null;
    try {
      const payload = await this.request('/images/generations', { method: 'POST', body: first, timeout: IMAGE_TIMEOUT, meta: true });
      json = payload.json;
      headerUsd = payload.usd;
    } catch (err) {
      const mentionsParam = /aspect_ratio|unknown|unexpected|not allowed|invalid.*param/i.test(err.message || '');
      if (!mentionsParam || this._isModelMissing(err)) throw err;

      const second = { model, prompt, n: 1, response_format: 'url' };
      const size = ASPECT_TO_SIZE[aspectRatio || '1:1'];
      if (size) second.size = size;

      const payload = await this.request('/images/generations', { method: 'POST', body: second, timeout: IMAGE_TIMEOUT, meta: true });
      json = payload.json;
      headerUsd = payload.usd;
    }

    const firstImage = json && Array.isArray(json.data) ? json.data[0] : null;
    if (!firstImage) {
      throw new AimlApiError('AIMLAPI returned no image.', { code: 'empty_response', body: json });
    }

    const usage = (json.meta && json.meta.usage) || null;

    return {
      url: firstImage.url || null,
      b64: firstImage.b64_json || null,
      model,
      requestedModel: model,
      usd: pickUsd(usage, headerUsd),
      raw: json,
    };
  }

}

const ASPECT_TO_SIZE = {
  '1:1': '1024x1024',
  '16:9': '1792x1024',
  '9:16': '1024x1792',
  '4:3': '1024x768',
  '3:4': '768x1024',
};

/**
 * Pull the bytes out of a Homey Image so they can be sent as a data URL.
 * Homey hands back a stream with a `meta` object (contentType/filename), but
 * older SDK builds only expose the properties directly on the stream.
 */
async function imageToDataUrl(image) {
  // A Flow normally hands over an Image instance, but a manual/API run can
  // pass the token id or a URL. Handle the URL case so both work.
  if (typeof image === 'string') {
    const url = /^https?:\/\//i.test(image) ? image : null;
    if (!url) {
      throw new AimlApiError(`Could not read the image token (${image.slice(0, 40)}).`, { code: 'bad_image_token' });
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(MODELS_TIMEOUT) });
    if (!response.ok) {
      throw new AimlApiError(`Could not download the image (${response.status}).`, { code: 'image_download' });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const mime = (response.headers.get('content-type') || '').split(';')[0] || sniffMime(buffer);
    return `data:${mime};base64,${buffer.toString('base64')}`;
  }

  if (!image || typeof image.getStream !== 'function') {
    const fallback = image && (image.cloudUrl || image.localUrl);
    if (fallback) {
      const rawUrl = String(fallback);
      let response;
      try {
        response = await fetch(rawUrl, { signal: AbortSignal.timeout(MODELS_TIMEOUT) });
      } catch (err) {
        if (!/^http:/i.test(rawUrl)) throw err;
        response = await fetch(rawUrl.replace(/^http:/i, 'https:'), { signal: AbortSignal.timeout(MODELS_TIMEOUT) });
      }
      if (!response.ok) {
        throw new AimlApiError(`Could not download the image (${response.status}).`, { code: 'image_download' });
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const mime = (response.headers.get('content-type') || '').split(';')[0] || sniffMime(buffer);
      return `data:${mime};base64,${buffer.toString('base64')}`;
    }
    throw new AimlApiError('The image token did not contain a usable image.', { code: 'bad_image_token' });
  }

  const stream = await image.getStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const buffer = Buffer.concat(chunks);
  if (buffer.length === 0) {
    throw new AimlApiError('The image tag contained no data.', { code: 'empty_image' });
  }
  const meta = (stream && stream.meta) || {};
  const mime = meta.contentType || (stream && stream.contentType) || sniffMime(buffer);
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function sniffMime(buffer) {
  if (buffer.length >= 4) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer.slice(0, 4).toString() === 'RIFF') return 'image/webp';
    if (buffer.slice(0, 3).toString() === 'GIF') return 'image/gif';
  }
  return 'image/jpeg';
}

/**
 * Where today's spending sits against the daily limit.
 *
 * Kept here so the device, the settings UI and the tests all agree on the same
 * thresholds: 'near' means 80% of the limit is used, 'over' means the limit is
 * reached or passed. A limit of 0 or nothing means the brake is off.
 */
function budgetState(usd, limit) {
  const ceiling = Number(limit);
  if (!Number.isFinite(ceiling) || ceiling <= 0) return 'off';

  const spent = Number(usd);
  const value = Number.isFinite(spent) && spent > 0 ? spent : 0;

  if (value >= ceiling) return 'over';
  if (value >= ceiling * 0.8) return 'near';
  return 'ok';
}

module.exports = {
  AimlApiClient,
  AimlApiError,
  imageToDataUrl,
  typeFamily,
  dedupeModels,
  looksLikeVision,
  orderModels,
  kindFamily,
  budgetState,
  DEFAULT_BASE_URL,
  DEFAULT_CHAT_MODEL,
  DEFAULT_IMAGE_MODEL,
  MODEL_PREFERENCES,
  CHAT_TYPE,
  IMAGE_TYPE,
  VIDEO_TYPE,
  TTS_TYPE,
  STT_TYPE,
  OCR_TYPE,
  EMBED_TYPE,
  FAMILIES,
  FAMILY_CODE,
  MODELS_MAX_AGE,
  CATALOG_MAX_AGE,
};
