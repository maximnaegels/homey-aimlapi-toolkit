'use strict';

const Homey = require('homey');
const {
  AimlApiClient,
  imageToDataUrl,
  typeFamily,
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
    this._registerReadyCondition();
  }

  _registerAskCard() {
    const card = this.homey.flow.getActionCard('ask_ai');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('openai/chat-completions', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De vraag is leeg.');

      const model = this._modelId(args.model) || this._client.pickModel('chat', this.homey.settings.get('default_model')).model;
      const result = await this._client.chat({
        model,
        kind: 'chat',
        messages: [{ role: 'user', content: prompt }],
      });

      const answer = (result.text || '').trim();
      if (!answer) throw new Error(`${result.model} gaf een leeg antwoord.`);

      await this._remember('last_answer', {
        prompt,
        answer,
        model: result.model,
        at: new Date().toISOString(),
      });

      this._fire('ai_answered', {
        prompt,
        answer,
        model: result.model,
        total_tokens: (result.usage && result.usage.total_tokens) || 0,
      });

      await this._setToken('answer', answer);
      await this._setToken('model', result.model);

      return {
        answer,
        model: result.model,
        total_tokens: (result.usage && result.usage.total_tokens) || 0,
      };
    });
  }

  _registerImageCard() {
    const card = this.homey.flow.getActionCard('generate_image');

    card.registerArgumentAutocompleteListener('model', async (query) =>
      this._autocompleteModels('openai/image-generations', query));

    card.registerRunListener(async (args) => {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('De prompt is leeg.');

      const model = this._modelId(args.model) || this._client.pickModel('image', this.homey.settings.get('default_image_model')).model;
      const result = await this._client.generateImage({
        model,
        prompt,
        aspectRatio: args.aspect_ratio || '1:1',
      });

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
      });

      await this._setToken('image', image);
      await this._setToken('imageUrl', url);

      return {
        image,
        url,
        usd: typeof result.usd === 'number' ? result.usd : 0,
      };
    });
  }

  _registerVisionCard() {
    const card = this.homey.flow.getActionCard('describe_image');

    card.registerRunListener(async (args) => {
      const image = args.droptoken;
      if (!image) throw new Error('Geen afbeeldingstag ontvangen.');

      const question = String(args.prompt || '').trim() || 'Beschrijf deze afbeelding in detail.';
      // An empty setting means "pick automatically", so the preference order
      // and the live catalog decide — the same rule as chat and image.
      const model = this._client.pickModel('vision', this.homey.settings.get('vision_model')).model;

      const dataUrl = await imageToDataUrl(image);
      const result = await this._client.chat({
        model,
        kind: 'vision',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: question },
            { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } },
          ],
        }],
      });

      const answer = (result.text || '').trim();
      if (!answer) throw new Error(`${result.model} gaf een leeg antwoord.`);

      await this._remember('last_answer', {
        prompt: question,
        answer,
        model: result.model,
        at: new Date().toISOString(),
      });

      this._fire('ai_answered', {
        prompt: question,
        answer,
        model: result.model,
        total_tokens: (result.usage && result.usage.total_tokens) || 0,
      });

      await this._setToken('answer', answer);
      await this._setToken('model', result.model);

      return { answer };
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

  async _autocompleteModels(type, query = '') {
    const kind = typeFamily(type) === 'image' ? 'image' : 'chat';
    const fallback = this._client.pickModel(kind).model;

    let models = [];
    try {
      models = await this._client.listModelsByType(type);
    } catch (err) {
      this.log(`Model list unavailable, using defaults: ${err.message}`);
      return [{ name: fallback, id: fallback, description: 'Standaard (modellenlijst niet beschikbaar)' }];
    }

    const needle = String(query || '').toLowerCase();
    const seen = new Set();
    const results = [];

    for (const model of models) {
      if (!model || !model.id || seen.has(model.id)) continue;
      const haystack = `${model.id} ${model.name || ''} ${model.developer || ''}`.toLowerCase();
      if (needle && !haystack.includes(needle)) continue;
      seen.add(model.id);
      results.push({
        name: model.id,
        id: model.id,
        description: [model.developer, model.name].filter(Boolean).join(' · ') || undefined,
      });
    }

    results.sort((a, b) => a.name.localeCompare(b.name));

    if (results.length === 0 && !needle) {
      return [{ name: fallback, id: fallback, description: 'Standaard' }];
    }

    return results.slice(0, 60);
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
