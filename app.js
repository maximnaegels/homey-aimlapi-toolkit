'use strict';

const Homey = require('homey');
const {
  AimlApiClient,
  imageToDataUrl,
  typeFamily,
  looksLikeVision,
  orderModels,
  kindFamily,
} = require('./lib/aimlapi');

// Homey images stay registered until unregistered, so keep a small ring buffer.
const MAX_REGISTERED_IMAGES = 12;

// Conversation memory is capped so a long-running Flow cannot fill the
// settings store: the last N turns per conversation, and N conversations.
const MAX_MEMORY_TURNS = 20;
const MAX_MEMORY_THREADS = 20;

// Video takes minutes. The card waits, but never forever.
const VIDEO_CARD_TIMEOUT = 8 * 60 * 1000;
const STT_CARD_TIMEOUT = 3 * 60 * 1000;

// Settings keys that hold "which model" — cleared when the model is retired.
const MODEL_SETTINGS = {
  default_model: 'chat',
  default_image_model: 'image',
  vision_model: 'vision',
  default_tts_model: 'tts',
  default_stt_model: 'stt',
  default_ocr_model: 'ocr',
  default_video_model: 'video',
  default_embedding_model: 'embedding',
};

module.exports = class AimlApiToolkitApp extends Homey.App {

  async onInit() {
    this._images = [];
    this._refreshTimer = null;

    this._client = new AimlApiClient({
      getConfig: () => ({
        apiKey: this.homey.settings.get('api_key'),
        baseUrl: this.homey.settings.get('base_url'),
        defaultChatModel: this.homey.settings.get('default_model'),
        defaultImageModel: this.homey.settings.get('default_image_model'),
      }),
      log: (...args) => this.log(...args),
      // The catalog lives in Homey settings: no files, no cleanup, and a Flow
      // still knows its models right after a reboot without internet.
      loadCatalog: () => this.homey.settings.get('model_catalog') || null,
      saveCatalog: (catalog) => this.homey.settings.set('model_catalog', catalog),
      // Which model actually answered last time, per kind. Survives restarts,
      // so the app keeps preferring a model it has seen work.
      loadProven: () => this.homey.settings.get('proven_models') || null,
      saveProven: (proven) => this.homey.settings.set('proven_models', proven),
    });

    this.homey.settings.on('set', (key) => {
      // The tile shows the key state, the budget and the last answer.
      if (['api_key', 'base_url', 'spend_limit', 'last_answer'].includes(key)) this._publishStatus();

      if (key !== 'api_key' && key !== 'base_url') return;

      this._client.invalidateModels();
      // A key may have been added or replaced after start-up, so re-arm the
      // background refresh: the app stays maintenance-free either way.
      this._scheduleCatalogRefresh({ delayMs: 2000 });
    });

    this._registerFlowCards();

    await this._registerGlobalTokens();

    // Everything model-related happens in the background so app start never
    // waits on the network.
    this._scheduleCatalogRefresh();

    this.log(`AIMLAPI Toolkit initialized (${this._client.isConfigured ? 'key set' : 'no key yet'})`);
  }

  async onUninit() {
    if (this._refreshTimer) {
      this.homey.clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  /**
   * Self-maintaining model catalog. It is refreshed once a day in the
   * background; retries ramp up from 5 minutes to 6 hours so a long outage
   * never turns into a request loop. No user action is ever required.
   */
  _scheduleCatalogRefresh({ delayMs = 8000 } = {}) {
    if (this._refreshTimer) {
      this.homey.clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }

    // No key, no refresh: the timer is re-armed when a key is saved.
    if (!this._client.isConfigured) return;

    this._refreshTimer = this.homey.setTimeout(async () => {
      this._refreshTimer = null;
      let nextDelay = 6 * 60 * 60 * 1000;

      try {
        await this._client.refreshCatalogIfStale();
        this._refreshFailures = 0;
        this._pruneRetiredModelSettings();
      } catch (err) {
        nextDelay = this._nextRetryDelay();
        this.log(`Catalog refresh failed, retrying in ${Math.round(nextDelay / 60000)} min: ${err.message}`);
      }

      this._scheduleCatalogRefresh({ delayMs: nextDelay });
    }, delayMs);

    if (this._refreshTimer && typeof this._refreshTimer.unref === 'function') {
      this._refreshTimer.unref();
    }
  }

  _nextRetryDelay() {
    const failures = (this._refreshFailures || 0) + 1;
    this._refreshFailures = failures;
    return Math.min(5 * 60 * 1000 * 2 ** (failures - 1), 6 * 60 * 60 * 1000);
  }

  /**
   * If a stored preference points at a model AIMLAPI no longer serves, forget
   * it so the built-in preference order takes over. The user never has to
   * repair a setting after a model is retired.
   */
  _pruneRetiredModelSettings() {
    const models = this._client.catalog();
    if (models.length === 0) return;

    // Only prune against a catalog that is actually current; a stale list must
    // never wipe a model that still works.
    if (this._client.catalogStale) return;

    for (const [key, kind] of Object.entries(MODEL_SETTINGS)) {
      const value = this.homey.settings.get(key);
      if (typeof value !== 'string' || !value.trim()) continue;

      const wanted = value.trim();
      const family = kindFamily(kind);
      const exists = models.some((model) => model.id === wanted && typeFamily(model.type) === family);
      if (exists) continue;

      this.log(`Model "${value}" is gone from AIMLAPI, clearing setting ${key}`);
      this.homey.settings.set(key, '');
    }
  }

  /**
   * Action cards that return tokens are hidden from standard Flows, so the
   * last result is also published as global tokens. Any Flow can read those
   * after the card ran, without needing an Advanced Flow.
   */
  async _registerGlobalTokens() {
    try {
      this._tokens = {
        answer: await this.homey.flow.createToken('ai_answer', {
          type: 'string',
          title: { en: 'Last AI answer', nl: 'Laatste AI-antwoord' },
        }),
        model: await this.homey.flow.createToken('ai_answer_model', {
          type: 'string',
          title: { en: 'Last AI model', nl: 'Laatste AI-model' },
        }),
        image: await this.homey.flow.createToken('ai_image', {
          type: 'image',
          title: { en: 'Last generated image', nl: 'Laatst gegenereerde afbeelding' },
        }),
        imageUrl: await this.homey.flow.createToken('ai_image_url', {
          type: 'string',
          title: { en: 'Last generated image URL', nl: 'URL van laatst gegenereerde afbeelding' },
        }),
        number: await this.homey.flow.createToken('ai_number', {
          type: 'number',
          title: { en: 'Last AI number', nl: 'Laatste AI-getal' },
        }),
        choice: await this.homey.flow.createToken('ai_choice', {
          type: 'string',
          title: { en: 'Last AI choice', nl: 'Laatste AI-keuze' },
        }),
        json: await this.homey.flow.createToken('ai_json', {
          type: 'string',
          title: { en: 'Last AI JSON', nl: 'Laatste AI-JSON' },
        }),
        yes_no: await this.homey.flow.createToken('ai_yes_no', {
          type: 'boolean',
          title: { en: 'Last AI yes/no', nl: 'Laatste AI ja/nee' },
        }),
        thread_turns: await this.homey.flow.createToken('ai_thread_turns', {
          type: 'number',
          title: { en: 'Conversation turns', nl: 'Aantal beurten in gesprek' },
        }),
        audio_url: await this.homey.flow.createToken('ai_audio_url', {
          type: 'string',
          title: { en: 'Last AI speech URL', nl: 'URL van laatste AI-spraak' },
        }),
        transcript: await this.homey.flow.createToken('ai_transcript', {
          type: 'string',
          title: { en: 'Last transcript', nl: 'Laatste transcriptie' },
        }),
        image_text: await this.homey.flow.createToken('ai_image_text', {
          type: 'string',
          title: { en: 'Last text read from an image', nl: 'Laatste tekst uit een afbeelding' },
        }),
        video_url: await this.homey.flow.createToken('ai_video_url', {
          type: 'string',
          title: { en: 'Last generated video URL', nl: 'URL van laatst gegenereerde video' },
        }),
        similarity: await this.homey.flow.createToken('ai_similarity', {
          type: 'number',
          title: { en: 'Last text similarity', nl: 'Laatste tekstgelijkenis' },
        }),
        spend: await this.homey.flow.createToken('ai_spend_today', {
          type: 'number',
          title: { en: 'AIMLAPI spend today (USD)', nl: 'AIMLAPI-kost vandaag (USD)' },
        }),
        calls: await this.homey.flow.createToken('ai_calls_today', {
          type: 'number',
          title: { en: 'AIMLAPI calls today', nl: 'AIMLAPI-oproepen vandaag' },
        }),
      };
    } catch (err) {
      this.error(`Could not create global tokens: ${err.message}`);
      this._tokens = null;
      return;
    }

    await this._restoreTokens();
  }

  /** After a restart the tokens are empty again; seed them from settings. */
  async _restoreTokens() {
    const answer = this.homey.settings.get('last_answer');
    if (answer && answer.answer) {
      await this._setToken('answer', answer.answer);
      await this._setToken('model', answer.model || '');
    }

    const image = this.homey.settings.get('last_image');
    if (image && image.url) {
      await this._setToken('imageUrl', image.url);
      if (/^https:\/\//i.test(image.url)) {
        try {
          const tokenImage = await this.homey.images.createImage();
          tokenImage.setUrl(image.url);
          await this._setToken('image', tokenImage);
          this._images.push(tokenImage);
        } catch (err) {
          this.error(`Could not restore image token: ${err.message}`);
        }
      }
    }

    // Money and counters survive a restart so a daily limit cannot be dodged
    // by rebooting Homey.
    const spend = this._spend();
    await this._setToken('spend', Number(spend.usd.toFixed(6)));
    await this._setToken('calls', spend.calls);

    const audio = this.homey.settings.get('last_audio');
    if (audio && audio.url) await this._setToken('audio_url', audio.url);

    const video = this.homey.settings.get('last_video');
    if (video && video.url) await this._setToken('video_url', video.url);
  }

  async _setToken(name, value) {
    if (!this._tokens || !this._tokens[name]) return;
    try {
      await this._tokens[name].setValue(value);
    } catch (err) {
      this.error(`Could not update token ${name}: ${err.message}`);
    }

    // The status tile mirrors the money and the last answer, so refreshed here
    // instead of in every card that happens to touch a token.
    if (name === 'answer' || name === 'spend' || name === 'calls') this._publishStatus();
  }

  get client() {
    return this._client;
  }

  get tokensReady() {
    return Boolean(this._tokens);
  }

  /**
   * Autocomplete returns plain ids, but a user may have typed free text or
   * Homey may hand back an object, so accept all three shapes.
   */
  _modelId(value) {
    if (!value) return null;
    if (typeof value === 'string') return value.trim() || null;
    if (typeof value === 'object') return String(value.id || value.name || '').trim() || null;
    return null;
  }

  _registerFlowCards() {
    this._registerAskCard();
    this._registerImageCard();
    this._registerVisionCard();
    this._registerSummarizeCard();
    this._registerTranslateCard();
    this._registerNumberCard();
    this._registerChoiceCard();
    this._registerThreadCard();
    this._registerSpeakCard();
    this._registerTranscribeCard();
    this._registerOcrCard();
    this._registerVideoCard();
    this._registerEmbedCard();
    this._registerJsonCard();
    this._registerReadyCondition();
    this._registerAnswerContainsCondition();
    this._registerYesNoCondition();
    this._registerSpendCondition();
  }

  // ------------------------------------------------------------------ money

  /**
   * Read-only snapshot for the status device: one object instead of five
   * settings reads, so a tile refresh is a single consistent picture.
   */
  statusSnapshot() {
    const spend = this._spend();
    const stored = this.homey.settings.get('last_answer');
    const lastAnswer = stored && typeof stored === 'object'
      ? String(stored.answer || '')
      : String(stored || '');

    return {
      ready: this._client.isConfigured,
      usd: spend.usd,
      calls: spend.calls,
      limit: Number(this.homey.settings.get('spend_limit')) || 0,
      lastAnswer: lastAnswer,
    };
  }

  /** Push the snapshot to every paired status device, coalesced per tick. */
  _publishStatus() {
    if (this._publishQueued) return;
    this._publishQueued = true;
    Promise.resolve().then(() => {
      this._publishQueued = false;
      try {
        this.homey.drivers.getDriver('aimlapi-status').pushStatus();
      } catch {
        // No status tile paired: the Flow tokens still carry the same values.
      }
    });
  }

  /** Local YYYY-MM-DD key in Homey's timezone, falling back to UTC. */
  _todayKey() {
    try {
      const timeZone = this.homey && this.homey.clock && typeof this.homey.clock.getTimezone === 'function'
        ? this.homey.clock.getTimezone()
        : null;
      if (timeZone) {
        return new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
      }
    } catch {
      // Fall through to UTC.
    }
    return new Date().toISOString().slice(0, 10);
  }

  /** The reset button on the status tile. */
  async resetSpendToday() {
    const today = this._todayKey();
    await this._remember('spend_today', { date: today, usd: 0, calls: 0, byKind: {}, warnedFor: null });

    await this._setToken('spend', 0);
    await this._setToken('calls', 0);
  }

  /**
   * AIMLAPI reports the price of every call. Keeping a small per-day total
   * turns "unlimited AI in a Flow" into something a user can actually budget:
   * one number in settings, readable as a token and a condition.
   */
  _spend() {
    const today = this._todayKey();
    const stored = this.homey.settings.get('spend_today');

    if (!stored || stored.date !== today) {
      return { date: today, usd: 0, calls: 0, byKind: {} };
    }

    return {
      date: today,
      usd: Number(stored.usd) || 0,
      calls: Number(stored.calls) || 0,
      byKind: stored.byKind && typeof stored.byKind === 'object' ? { ...stored.byKind } : {},
      warnedFor: stored.warnedFor || null,
    };
  }

  /**
   * Record what a call cost. A call without a price still counts as a call:
   * "how often did this run" is useful on its own.
   */
  async _recordSpend(usd, kind) {
    const spend = this._spend();
    const value = typeof usd === 'number' && Number.isFinite(usd) ? usd : 0;

    spend.usd += value;
    spend.calls += 1;
    spend.byKind[kind] = (Number(spend.byKind[kind]) || 0) + value;

    await this._remember('spend_today', spend);
    await this._setToken('spend', Number(spend.usd.toFixed(6)));
    await this._setToken('calls', spend.calls);

    return spend;
  }

  // ---------------------------------------------------------------- memory

  /**
   * Named conversations, so a Flow can ask a follow-up question instead of
   * starting from zero every time. Stored in settings, capped, and pruned by
   * least-recently-used so it can never grow without bound.
   */
  _threads() {
    const stored = this.homey.settings.get('threads');
    return stored && typeof stored === 'object' ? { ...stored } : {};
  }

  _thread(name) {
    const key = String(name || 'default').trim() || 'default';
    const threads = this._threads();
    const thread = threads[key];
    return {
      key,
      turns: thread && Array.isArray(thread.turns) ? thread.turns : [],
    };
  }

  _saveThread(key, turns) {
    const threads = this._threads();
    threads[key] = {
      turns: turns.slice(-MAX_MEMORY_TURNS),
      at: new Date().toISOString(),
    };

    // Least recently used goes first when there are too many conversations.
    const keys = Object.keys(threads);
    if (keys.length > MAX_MEMORY_THREADS) {
      keys
        .sort((a, b) => String(threads[a].at || '').localeCompare(String(threads[b].at || '')))
        .slice(0, keys.length - MAX_MEMORY_THREADS)
        .forEach((old) => { delete threads[old]; });
    }

    this._remember('threads', threads);
  }

  _clearThread(name) {
    const threads = this._threads();
    delete threads[String(name || 'default').trim() || 'default'];
    this._remember('threads', threads);
  }

  /**
   * One place for a chat call that has to behave the same everywhere: pick the
   * model, ask, remember the result, publish it as global tokens, fire the
   * trigger and — when it fails — fire "AI call failed" before rethrowing so
   * the Flow itself still shows an error.
   */
  async _runChat({ card, prompt, model, system, kind = 'chat', thread = null, temperature = null }) {
    const wanted = this._modelId(model)
      || this._client.pickModel(kind, kind === 'vision' ? this.homey.settings.get('vision_model') : this.homey.settings.get('default_model')).model;

    // A named thread replays its earlier turns, so "and tomorrow?" means
    // something instead of being a brand new question.
    const history = thread ? this._thread(thread) : null;
    const messages = [];
    const instruction = String(system || '').trim();
    if (instruction) messages.push({ role: 'system', content: instruction });
    if (history) messages.push(...history.turns);
    messages.push({ role: 'user', content: prompt });

    let result;
    try {
      result = await this._client.chat({
        model: wanted,
        kind,
        messages,
        temperature: typeof temperature === 'number' ? temperature : undefined,
      });
    } catch (err) {
      this._reportFailure(card, prompt, wanted, err);
      throw err;
    }

    const answer = (result.text || '').trim();
    if (!answer) {
      this._reportFailure(card, prompt, result.model || wanted, new Error(`${result.model} gaf een leeg antwoord.`));
      throw new Error(`${result.model} gaf een leeg antwoord.`);
    }

    await this._recordSpend(result.usd, kind);

    if (thread) {
      this._saveThread(history.key, [
        ...history.turns,
        { role: 'user', content: prompt },
        { role: 'assistant', content: answer },
      ]);
    }

    await this._remember('last_answer', {
      prompt,
      answer,
      model: result.model,
      at: new Date().toISOString(),
    });

    const tokens = {
      answer,
      model: result.model,
      total_tokens: (result.usage && result.usage.total_tokens) || 0,
    };

    this._fire('ai_answered', {
      prompt,
      answer,
      model: result.model,
      total_tokens: tokens.total_tokens,
      usd: typeof result.usd === 'number' ? result.usd : 0,
      source: kind,
    });

    await this._setToken('answer', answer);
    await this._setToken('model', result.model);

    return { ...tokens, result };
  }

  /**
   * The answer style is a small dropdown instead of a free-text system prompt:
   * it is one tap in a Flow and it cannot be left half-filled. "json" is the
   * one people actually need, to feed a value into another card.
   */
  _toneInstruction(tone) {
    switch (String(tone || 'normal')) {
      case 'short':
        return 'Answer in one short sentence, in the language of the question. No preamble.';
      case 'detailed':
        return 'Answer thoroughly but stay on topic, in the language of the question.';
      case 'json':
        return 'Answer with a single valid JSON object and nothing else: no markdown, no explanation.';
      default:
        return 'Answer clearly and concisely, in the language of the question.';
    }
  }

  /** Tell a Flow that a call failed, so it can warn instead of staying silent. */
  _reportFailure(card, prompt, model, err) {
    const reason = (err && (err.message || err.code)) || 'onbekende fout';
    this.log(`Flow card ${card} failed: ${reason}`);
    this._fire('ai_failed', {
      prompt: String(prompt || ''),
      reason: String(reason).slice(0, 200),
      model: String(model || ''),
      card,
    });
  }

  _registerAskCard() {
    const card = this.homey.flow.getActionCard('ask_ai');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const outcome = await this._runChat({
        card: 'ask_ai',
        prompt,
        model: args.model,
        system: this._toneInstruction(args.tone),
      });

      return {
        answer: outcome.answer,
        model: outcome.model,
        total_tokens: outcome.total_tokens,
      };
    });
  }

  _registerImageCard() {
    const card = this.homey.flow.getActionCard('generate_image');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('image', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De prompt is leeg.');

      const model = this._modelId(args.model)
        || this._client.pickModel('image', this.homey.settings.get('default_image_model')).model;

      let result;
      try {
        result = await this._client.generateImage({
          model,
          prompt,
          aspectRatio: args.aspect_ratio || '1:1',
        });
      } catch (err) {
        this._reportFailure('generate_image', prompt, model, err);
        throw err;
      }

      const image = await this._registerImage(result);
      const url = result.url || '';
      await this._recordSpend(result.usd, 'image');

      await this._remember('last_image', {
        prompt,
        url,
        model: result.model,
        usd: result.usd,
        at: new Date().toISOString(),
      });

      this._fire('image_ready', {
        prompt,
        image,
        url,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      });

      await this._setToken('image', image);
      await this._setToken('imageUrl', url);

      return {
        image,
        url,
        usd: typeof result.usd === 'number' ? result.usd : 0,
        model: result.model,
      };
    });
  }

  _registerVisionCard() {
    const card = this.homey.flow.getActionCard('describe_image');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('vision', query));

    card.registerRunListener(async (args) => {
      const image = args.droptoken;
      if (!image) throw new Error('Geen afbeeldingstag ontvangen.');

      const question = String(args.prompt || '').trim() || 'Beschrijf deze afbeelding in detail.';
      const wanted = this._modelId(args.model)
        || this._client.pickModel('vision', this.homey.settings.get('vision_model')).model;

      let dataUrl;
      try {
        dataUrl = await imageToDataUrl(image);
      } catch (err) {
        this._reportFailure('describe_image', question, wanted, err);
        throw err;
      }

      let result;
      try {
        result = await this._client.chat({
          model: wanted,
          kind: 'vision',
          messages: [
            { role: 'user', content: [
              { type: 'text', text: question },
              { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } },
            ] },
          ],
        });
      } catch (err) {
        this._reportFailure('describe_image', question, wanted, err);
        throw err;
      }

      const answer = (result.text || '').trim();
      if (!answer) {
        this._reportFailure('describe_image', question, result.model || wanted, new Error('Leeg antwoord.'));
        throw new Error(`${result.model} gaf een leeg antwoord.`);
      }

      await this._remember('last_answer', {
        prompt: question,
        answer,
        model: result.model,
        at: new Date().toISOString(),
      });

      const totalTokens = (result.usage && result.usage.total_tokens) || 0;
      await this._recordSpend(result.usd, 'vision');

      this._fire('ai_answered', {
        prompt: question,
        answer,
        model: result.model,
        total_tokens: totalTokens,
        usd: typeof result.usd === 'number' ? result.usd : 0,
        source: 'vision',
      });

      await this._setToken('answer', answer);
      await this._setToken('model', result.model);

      return { answer, model: result.model, total_tokens: totalTokens };
    });
  }

  _registerSummarizeCard() {
    const card = this.homey.flow.getActionCard('summarize_text');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('De tekst is leeg.');

      const length = String(args.length || '3 bullets');
      const system = `You summarize text. Answer in ${length}, in the same language as the text, with no preamble.`;

      const outcome = await this._runChat({
        card: 'summarize_text',
        prompt: text,
        model: args.model,
        system,
      });

      return {
        summary: outcome.answer,
        model: outcome.model,
        total_tokens: outcome.total_tokens,
      };
    });
  }

  _registerTranslateCard() {
    const card = this.homey.flow.getActionCard('translate_text');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('De tekst is leeg.');

      const language = String(args.language || 'Dutch');
      const system = `You translate text to ${language}. Answer with the translation only, no explanation.`;

      const outcome = await this._runChat({
        card: 'translate_text',
        prompt: text,
        model: args.model,
        system,
      });

      return {
        translation: outcome.answer,
        model: outcome.model,
        total_tokens: outcome.total_tokens,
      };
    });
  }

  /**
   * Branch on the last answer without another API call: "does it say yes?" is
   * the most common thing a Flow wants to know, and paying for it twice is silly.
   */
  _registerAnswerContainsCondition() {
    const card = this.homey.flow.getConditionCard('answer_contains');

    card.registerRunListener(async (args) => {
      const stored = this.homey.settings.get('last_answer');
      const answer = String((stored && stored.answer) || '');
      const mode = String(args.mode || 'contains');
      const needle = String(args.needle || '');

      if (!answer) return false;
      if (mode === 'equals') return answer.trim().toLowerCase() === needle.trim().toLowerCase();
      if (mode === 'starts') return answer.trim().toLowerCase().startsWith(needle.trim().toLowerCase());
      if (mode === 'regex') {
        try {
          return new RegExp(needle, 'i').test(answer);
        } catch (err) {
          throw new Error(`Ongeldige regex: ${err.message}`);
        }
      }
      return answer.toLowerCase().includes(needle.toLowerCase());
    });
  }

  _registerReadyCondition() {
    const card = this.homey.flow.getConditionCard('api_ready');
    card.registerRunListener(async () => {
      if (!this._client.isConfigured) return false;
      const check = await this._client.checkKey();
      return check.ok === true;
    });
  }

  /**
   * The card people install this app for: ask a question and branch on yes or
   * no. The answer is squeezed into a boolean here, so a Flow never has to
   * guess what "probably not, unless it rains" means.
   */
  _registerYesNoCondition() {
    const card = this.homey.flow.getConditionCard('ask_ai_yes_no');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const outcome = await this._runChat({
        card: 'ask_ai_yes_no',
        prompt,
        model: args.model,
        system: 'Answer only with "yes" or "no". No other words, no explanation.',
      });

      const verdict = parseYesNo(outcome.answer);
      if (verdict === null) {
        // A condition may not throw without telling the user why; the answer
        // is in the log and the failure trigger has already fired.
        this._reportFailure('ask_ai_yes_no', prompt, outcome.model, new Error(`Geen ja/nee: "${outcome.answer.slice(0, 60)}"`));
        return false;
      }

      await this._setToken('yes_no', verdict);
      return verdict;
    });
  }

  /**
   * A brake for Flows that call AI in a loop. Checking the daily total before
   * asking is cheaper than discovering a runaway Flow at the end of the month.
   */
  _registerSpendCondition() {
    const card = this.homey.flow.getConditionCard('spend_below');

    card.registerRunListener(async (args) => {
      const limit = Number(args.usd);
      if (!Number.isFinite(limit) || limit < 0) throw new Error('Vul een bedrag in dollar in.');

      const spend = this._spend();
      const below = spend.usd < limit;

      await this._setToken('spend', Number(spend.usd.toFixed(6)));
      await this._setToken('calls', spend.calls);

      // The trigger fires once per day, when the limit is first crossed, so a
      // Flow can warn without needing to poll.
      if (!below && spend.warnedFor !== spend.date) {
        spend.warnedFor = spend.date;
        await this._remember('spend_today', spend);
        this._fire('spend_limit_reached', {
          usd: Number(spend.usd.toFixed(6)),
          limit,
          calls: spend.calls,
        });
      }

      return below;
    });
  }

  // ------------------------------------------------------- structured asks

  /**
   * A number is what a Flow can actually compare with. Asking a model for one
   * and parsing it here means the user never has to write a regex for
   * "€ 1.234,50" or "about 12 degrees".
   */
  _registerNumberCard() {
    const card = this.homey.flow.getActionCard('ask_ai_number');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const outcome = await this._runChat({
        card: 'ask_ai_number',
        prompt,
        model: args.model,
        system: 'Answer with a single number only. No words, no units, no currency symbol, no explanation. Use a dot as the decimal separator.',
      });

      const value = parseNumber(outcome.answer);
      if (value === null) {
        const err = new Error(`AI gaf geen getal: "${outcome.answer.slice(0, 60)}"`);
        this._reportFailure('ask_ai_number', prompt, outcome.model, err);
        throw err;
      }

      await this._setToken('number', value);

      return {
        value,
        raw: outcome.answer,
        model: outcome.model,
        total_tokens: outcome.total_tokens,
      };
    });
  }

  /**
   * Pick one of a fixed list. The model gets the exact options and the answer
   * is matched back to them, so a Flow gets a clean value it can branch on.
   */
  _registerChoiceCard() {
    const card = this.homey.flow.getActionCard('ai_choose');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const options = String(args.options || '')
        .split(/[\n,;]+/)
        .map((option) => option.trim())
        .filter(Boolean);

      if (options.length < 2) throw new Error('Geef minstens twee opties, gescheiden door een komma.');

      const outcome = await this._runChat({
        card: 'ai_choose',
        prompt,
        model: args.model,
        system: `Choose exactly one of these options: ${options.join(' | ')}. Answer with the chosen option text only, without punctuation or explanation.`,
      });

      const chosen = matchOption(outcome.answer, options);
      if (!chosen) {
        const err = new Error(`AI koos geen van de opties: "${outcome.answer.slice(0, 60)}"`);
        this._reportFailure('ai_choose', prompt, outcome.model, err);
        throw err;
      }

      await this._setToken('choice', chosen);

      return {
        choice: chosen,
        index: options.indexOf(chosen) + 1,
        raw: outcome.answer,
        model: outcome.model,
      };
    });
  }

  /**
   * Strict JSON, optionally one field out of it. This is the card that makes
   * an AI answer usable in a numeric or boolean Flow card without parsing.
   */
  _registerJsonCard() {
    const card = this.homey.flow.getActionCard('ask_ai_json');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const outcome = await this._runChat({
        card: 'ask_ai_json',
        prompt,
        model: args.model,
        system: 'Answer with one valid JSON object and nothing else. No markdown, no code fences, no explanation.',
      });

      const data = parseJsonLoose(outcome.answer);
      if (data === null) {
        const err = new Error('AI gaf geen geldige JSON.');
        this._reportFailure('ask_ai_json', prompt, outcome.model, err);
        throw err;
      }

      const field = String(args.field || '').trim();
      const picked = field ? readPath(data, field) : data;
      const text = typeof picked === 'string' ? picked : JSON.stringify(picked);

      await this._setToken('json', JSON.stringify(data));

      return {
        value: picked === undefined || picked === null ? '' : text,
        json: JSON.stringify(data),
        field: field || '',
        model: outcome.model,
      };
    });
  }

  // ---------------------------------------------------- conversation memory

  /**
   * Ask inside a named conversation. The thread keeps the last turns, so a
   * follow-up works the way people expect and the Flow stays one card.
   */
  _registerThreadCard() {
    const card = this.homey.flow.getActionCard('ask_ai_thread');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('chat', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const thread = String(args.thread || 'default').trim() || 'default';
      const outcome = await this._runChat({
        card: 'ask_ai_thread',
        prompt,
        model: args.model,
        system: this._toneInstruction(args.tone),
        thread,
      });

      const turns = this._thread(thread).turns.length;
      await this._setToken('thread_turns', turns);

      return {
        answer: outcome.answer,
        model: outcome.model,
        thread,
        turns,
        total_tokens: outcome.total_tokens,
      };
    });

    const clear = this.homey.flow.getActionCard('ai_forget_thread');
    clear.registerRunListener(async (args) => {
      const thread = String(args.thread || 'default').trim() || 'default';
      this._clearThread(thread);
      await this._setToken('thread_turns', 0);
      return { thread, ok: true };
    });
  }

  // ---------------------------------------------------------- speech & co

  /**
   * Say something out loud. The audio URL is published as a token so a Flow
   * can hand it to a speaker, Cast device or notification.
   */
  _registerSpeakCard() {
    const card = this.homey.flow.getActionCard('speak_text');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('tts', query));

    card.registerRunListener(async (args) => {
      const text = String(args.text || '').trim();
      if (!text) throw new Error('De tekst is leeg.');

      const model = this._modelId(args.model)
        || this._client.pickModel('tts', this.homey.settings.get('default_tts_model')).model;

      let result;
      try {
        result = await this._client.speak({
          model,
          text,
          voice: String(args.voice || '').trim() || undefined,
          speed: Number(args.speed) > 0 ? Number(args.speed) : undefined,
        });
      } catch (err) {
        this._reportFailure('speak_text', text, model, err);
        throw err;
      }

      await this._recordSpend(result.usd, 'tts');
      await this._remember('last_audio', {
        text,
        url: result.url,
        model: result.model,
        at: new Date().toISOString(),
      });

      this._fire('audio_ready', {
        text,
        url: result.url,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      });

      await this._setToken('audio_url', result.url);

      return {
        url: result.url,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      };
    });
  }

  /**
   * Transcribe an audio file. The URL has to be publicly reachable, which is
   * why the card takes text instead of an audio token: Homey has no audio
   * token type a Flow can hand over.
   */
  _registerTranscribeCard() {
    const card = this.homey.flow.getActionCard('transcribe_audio');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('stt', query));

    card.registerRunListener(async (args) => {
      const url = String(args.url || '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('Geef een publieke audio-URL (http of https).');

      const model = this._modelId(args.model)
        || this._client.pickModel('stt', this.homey.settings.get('default_stt_model')).model;

      let result;
      try {
        result = await this._client.transcribe({
          model,
          url,
          language: String(args.language || '').trim() || undefined,
          timeoutMs: STT_CARD_TIMEOUT,
        });
      } catch (err) {
        this._reportFailure('transcribe_audio', url, model, err);
        throw err;
      }

      if (!result.text) {
        const err = new Error('Geen spraak herkend in deze audio.');
        this._reportFailure('transcribe_audio', url, result.model || model, err);
        throw err;
      }

      await this._recordSpend(result.usd, 'stt');

      const answer = result.text.trim();
      this._fire('transcript_ready', {
        text: answer,
        language: result.language || '',
        model: result.model || model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      });

      await this._setToken('transcript', answer);

      return {
        text: answer,
        language: result.language || '',
        model: result.model || model,
      };
    });
  }

  /**
   * Read text out of an image. The image can come from a Flow token or a URL;
   * a token is converted to a data URL, which is what the OCR endpoint wants.
   */
  _registerOcrCard() {
    const card = this.homey.flow.getActionCard('read_image_text');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('ocr', query));

    card.registerRunListener(async (args) => {
      const model = this._modelId(args.model)
        || this._client.pickModel('ocr', this.homey.settings.get('default_ocr_model')).model;

      let imageUrl = null;
      let documentUrl = null;
      if (args.droptoken) {
        try {
          imageUrl = await imageToDataUrl(args.droptoken);
        } catch (err) {
          this._reportFailure('read_image_text', 'image', model, err);
          throw err;
        }
      } else {
        const url = String(args.url || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('Geen afbeelding: sleep een afbeeldingstag of geef een URL.');
        const isImage = /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
        if (isImage) imageUrl = url;
        else documentUrl = url;
      }

      let result;
      try {
        result = await this._client.readText({ model, imageUrl, documentUrl });
      } catch (err) {
        this._reportFailure('read_image_text', 'image', model, err);
        throw err;
      }

      await this._recordSpend(result.usd, 'ocr');

      this._fire('image_text_ready', {
        text: result.text,
        pages: result.pages || 1,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      });

      await this._setToken('image_text', result.text);

      return {
        text: result.text,
        pages: result.pages || 1,
        model: result.model,
      };
    });
  }

  /**
   * Generate a video. This is the one card that can genuinely take minutes, so
   * it has a bounded wait and raises a normal Flow error on timeout.
   */
  _registerVideoCard() {
    const card = this.homey.flow.getActionCard('generate_video');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('video', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De prompt is leeg.');

      const model = this._modelId(args.model)
        || this._client.pickModel('video', this.homey.settings.get('default_video_model')).model;

      const seconds = Number(args.seconds) > 0 ? Math.min(Number(args.seconds), 15) : undefined;

      let result;
      try {
        result = await this._client.generateVideo({
          model,
          prompt,
          imageUrl: String(args.image_url || '').trim() || undefined,
          duration: seconds,
          timeoutMs: VIDEO_CARD_TIMEOUT,
        });
      } catch (err) {
        this._reportFailure('generate_video', prompt, model, err);
        throw err;
      }

      await this._recordSpend(result.usd, 'video');
      await this._remember('last_video', {
        prompt,
        url: result.url,
        model: result.model,
        at: new Date().toISOString(),
      });

      this._fire('video_ready', {
        prompt,
        url: result.url,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      });

      await this._setToken('video_url', result.url);

      return {
        url: result.url,
        model: result.model,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      };
    });
  }

  /**
   * Similarity between two pieces of text. A Flow can use the score to decide
   * whether an incoming message is about the same thing as before, without a
   * chat model and for a fraction of a cent.
   */
  _registerEmbedCard() {
    const card = this.homey.flow.getActionCard('compare_text');
    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('embedding', query));

    card.registerRunListener(async (args) => {
      const a = String(args.text_a || '').trim();
      const b = String(args.text_b || '').trim();
      if (!a || !b) throw new Error('Vul beide teksten in.');

      const model = this._modelId(args.model)
        || this._client.pickModel('embedding', this.homey.settings.get('default_embedding_model')).model;

      let result;
      try {
        result = await this._client.embed({ model, input: [a, b] });
      } catch (err) {
        this._reportFailure('compare_text', a, model, err);
        throw err;
      }

      if (!Array.isArray(result.vectors) || result.vectors.length < 2) {
        const err = new Error('AIMLAPI gaf geen twee vectoren terug.');
        this._reportFailure('compare_text', a, result.model || model, err);
        throw err;
      }

      const score = cosineSimilarity(result.vectors[0], result.vectors[1]);
      await this._recordSpend(result.usd, 'embedding');
      await this._setToken('similarity', Number(score.toFixed(4)));

      return {
        similarity: Number(score.toFixed(4)),
        same: score >= Number(args.threshold || 0.8),
        model: result.model || model,
      };
    });
  }

  _fire(cardId, tokens) {
    const card = this.homey.flow.getTriggerCard(cardId);
    if (!card) return;
    card.trigger(tokens).catch((err) => this.error(`Trigger ${cardId} failed: ${err.message}`));
  }

  async _remember(key, value) {
    try {
      this.homey.settings.set(key, value);
    } catch (err) {
      this.error(`Could not store ${key}: ${err.message}`);
    }
  }

  /**
   * Autocomplete for the Flow cards: "Automatic" first, then a vision filter
   * for vision cards, then the live catalog filtered by the typed query.
   */
  async _autocompleteModels(kind, query = '') {
    const family = kindFamily(kind);
    const fallback = this._client.pickModel(kind).model;
    const auto = {
      name: 'Automatisch (aanbevolen)',
      id: '',
      description: 'De app kiest een model dat werkt en schakelt zelf over',
    };

    let models = [];
    try {
      models = (await this._client.listModels()).filter((model) => typeFamily(model.type) === family);
    } catch (err) {
      this.log(`Model list unavailable, using defaults: ${err.message}`);
      return [auto, { name: fallback, id: fallback, description: 'Standaard (modellenlijst niet beschikbaar)' }];
    }

    const ordered = orderModels(models, {
      query,
      family,
      visionFirst: kind === 'vision',
    });

    const results = ordered.slice(0, 60).map((model) => ({
      name: model.id,
      id: model.id,
      description: [
        looksLikeVision(model) ? 'beeld' : null,
        model.developer,
        model.name,
      ].filter(Boolean).join(' · ') || undefined,
    }));

    if (results.length === 0 && String(query || '').trim()) return [];
    return [auto, ...results];
  }

  async _registerImage(result) {
    const image = await this.homey.images.createImage();

    if (result.url && /^https:\/\//i.test(result.url)) {
      image.setUrl(result.url);
    } else if (result.b64) {
      const buffer = Buffer.from(result.b64, 'base64');
      image.setStream(async (stream) => {
        stream.end(buffer);
      });
    } else {
      throw new Error('AIMLAPI gaf geen URL en geen afbeeldingsdata terug.');
    }

    image.update().catch(() => {});

    this._images.push(image);
    while (this._images.length > MAX_REGISTERED_IMAGES) {
      const old = this._images.shift();
      if (old && typeof old.unregister === 'function') {
        old.unregister().catch(() => {});
      }
    }

    return image;
  }

};

/**
 * A model told "a single number" still answers "about 12" or "€ 1.234,50".
 * This pulls the number out and keeps the European decimal comma working.
 */
function parseNumber(text) {
  const raw = String(text || '').replace(/\s|\u00a0/g, '');
  const match = raw.match(/-?\d+(?:[.,]\d+)*/);
  if (!match) return null;

  let value = match[0];
  // "1.234,50" and "1,234.50" both mean one thousand two hundred something.
  if (/,\d{1,2}$/.test(value) && /\.\d{3}/.test(value)) value = value.replace(/\./g, '').replace(',', '.');
  else if (/\.\d{1,2}$/.test(value) && /,\d{3}/.test(value)) value = value.replace(/,/g, '');
  else if (/^-?\d{1,3}(?:\.\d{3}){2,}$/.test(value)) value = value.replace(/\./g, '');
  else if (/^-?\d{1,3}(?:,\d{3}){2,}$/.test(value)) value = value.replace(/,/g, '');
  else value = value.replace(',', '.');

  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/**
 * Match a free answer back onto the list the user gave. Exact match first,
 * then a case-insensitive include, so "the second one, blue" still resolves.
 */
function matchOption(answer, options) {
  const text = String(answer || '').trim().replace(/^["'`]+|["'`.,;:!?]+$/g, '');
  if (!text) return null;

  const exact = options.find((option) => option.toLowerCase() === text.toLowerCase());
  if (exact) return exact;

  const listed = options.find((option) => text.toLowerCase().includes(option.toLowerCase()));
  if (listed) return listed;

  // "2" refers to the second option when the model numbers its answer.
  const index = Number(text.replace(/[^\d]/g, ''));
  if (Number.isInteger(index) && index >= 1 && index <= options.length) return options[index - 1];

  return null;
}

/** Tolerant JSON: strips code fences and trailing prose before parsing. */
function parseJsonLoose(text) {
  let value = String(text || '').trim();
  if (!value) return null;

  value = value.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();

  try {
    return JSON.parse(value);
  } catch (err) {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(value.slice(start, end + 1));
    } catch (inner) {
      return null;
    }
  }
}

/** Read "a.b.0.c" out of a parsed object; tolerates arrays. */
function readPath(data, path) {
  return String(path || '')
    .split('.')
    .filter((part) => part !== '')
    .reduce((value, part) => (value === null || value === undefined ? undefined : value[part]), data);
}

/**
 * Yes/no in any language the common models answer in. Anything ambiguous is
 * "unknown" rather than a silent false, so the card can report it.
 */
function parseYesNo(text) {
  const value = String(text || '').toLowerCase().replace(/[^a-zà-ÿ ]/g, ' ').trim();
  if (!value) return null;

  // Negative check runs first so "zeker niet" is never swallowed by "zeker".
  if (/^(no|nee|nope|false|onwaar|neen|zeker niet)\b/.test(value)) return false;
  if (/^(yes|ja|yep|yeah|sure|true|waar|ja hoor|zeker|natuurlijk)\b/.test(value)) return true;

  // "no, because …" and "yes, it will rain" start with the verdict already;
  // anything else is too ambiguous to branch on.
  if (/\b(yes|ja)\b/.test(value) && !/\b(no|nee)\b/.test(value)) return true;
  if (/\b(no|nee)\b/.test(value) && !/\b(yes|ja)\b/.test(value)) return false;
  return null;
}

/** Cosine similarity of two equal-length vectors. */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

module.exports._parsers = {
  parseNumber,
  parseYesNo,
  matchOption,
  parseJsonLoose,
  readPath,
};
