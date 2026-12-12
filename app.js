'use strict';

const Homey = require('homey');
const {
  AimlApiClient,
  imageToDataUrl,
  typeFamily,
  looksLikeVision,
  orderModels,
} = require('./lib/aimlapi');

// Homey images stay registered until unregistered, so keep a small ring buffer.
const MAX_REGISTERED_IMAGES = 12;

// Settings keys that hold "which model" — cleared when the model is retired.
const MODEL_SETTINGS = {
  default_model: 'chat',
  default_image_model: 'image',
  vision_model: 'vision',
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
      const family = kind === 'image' ? 'image' : 'chat';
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

  async _setToken(name, value) {
    if (!this._tokens || !this._tokens[name]) return;
    try {
      await this._tokens[name].setValue(value);
    } catch (err) {
      this.error(`Could not update token ${name}: ${err.message}`);
    }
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
    this._registerReadyCondition();
    this._registerAnswerContainsCondition();
  }

  /**
   * One place for a chat call that has to behave the same everywhere: pick the
   * model, ask, remember the result, publish it as global tokens, fire the
   * trigger and — when it fails — fire "AI call failed" before rethrowing so
   * the Flow itself still shows an error.
   */
  async _runChat({ card, prompt, model, system, kind = 'chat' }) {
    const wanted = this._modelId(model)
      || this._client.pickModel(kind, kind === 'vision' ? this.homey.settings.get('vision_model') : this.homey.settings.get('default_model')).model;

    let result;
    try {
      result = await this._client.chat({
        model: wanted,
        kind,
        messages: this._messages(prompt, system),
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

  /** An optional instruction becomes a system message; empty means none. */
  _messages(prompt, system) {
    const messages = [];
    const instruction = String(system || '').trim();
    if (instruction) messages.push({ role: 'system', content: instruction });
    messages.push({ role: 'user', content: prompt });
    return messages;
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

      this._fire('ai_answered', {
        prompt: question,
        answer,
        model: result.model,
        total_tokens: totalTokens,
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
    const family = kind === 'image' ? 'image' : 'chat';
    const fallback = this._client.pickModel(kind).model;
    const auto = {
      name: 'Automatisch (aanbevolen)',
      id: '',
      description: 'De app kiest een model dat werkt en schakelt zelf over',
    };

    let models = [];
    try {
      models = await this._client.listModelsByType(
        family === 'image' ? 'openai/image-generations' : 'openai/chat-completions',
      );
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
