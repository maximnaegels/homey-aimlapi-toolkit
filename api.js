'use strict';

// The settings page talks to the app through these endpoints so the key is
// only ever read on the Homey side, never trusted from the browser.
const {
  typeFamily,
  looksLikeVision,
  orderModels,
} = require('./lib/aimlapi');

module.exports = {

  async status({ homey }) {
    const { client } = homey.app;
    const config = client.config;
    const key = config.apiKey;
    const catalog = client.catalog();
    const family = (name) => catalog.filter((m) => typeFamily(m.type) === name).length;

    return {
      configured: Boolean(key),
      keyPreview: key ? `${key.slice(0, 4)}…${key.slice(-4)}` : '',
      baseUrl: config.baseUrl,
      defaultModel: config.defaultChatModel,
      defaultImageModel: config.defaultImageModel,
      visionModel: homey.settings.get('vision_model') || '',
      lastCheck: homey.settings.get('last_check') || null,
      tokensReady: Boolean(homey.app.tokensReady),
      catalog: {
        count: catalog.length,
        chatCount: family('chat'),
        imageCount: family('image'),
        updatedAt: client.catalogAge === null ? null : new Date(Date.now() - client.catalogAge).toISOString(),
        stale: client.catalogStale,
      },
      // What the app would use right now, without any network call.
      // Read the raw settings on purpose: config.defaultChatModel already falls
      // back to a builtin default, so it can never tell "pinned" from "auto".
      effective: {
        chat: client.pickModel('chat', homey.settings.get('default_model')).model,
        image: client.pickModel('image', homey.settings.get('default_image_model')).model,
        vision: client.pickModel('vision', homey.settings.get('vision_model')).model,
      },
      // "requested" means the user pinned a model; "proven"/"preferred" /
      // "catalog"/"builtin" all mean the app chose one itself and may switch.
      sources: {
        chat: client.pickModel('chat', homey.settings.get('default_model')).source,
        image: client.pickModel('image', homey.settings.get('default_image_model')).source,
        vision: client.pickModel('vision', homey.settings.get('vision_model')).source,
      },
    };
  },

  async test({ homey }) {
    const check = await homey.app.client.checkKey({ refresh: true });
    const result = {
      ok: check.ok === true,
      message: check.message,
      checkedAt: new Date().toISOString(),
    };
    homey.settings.set('last_check', result);
    return result;
  },

  /**
   * The model list behind both the settings picker and the Flow autocompletes.
   * `kind` (chat|vision|image) is what the caller actually needs; `type` is
   * still accepted so an older Flow keeps working.
   */
  async models({ homey, query }) {
    const { client } = homey.app;
    const raw = query.type || query.kind || '';
    const kind = raw === 'image' ? 'image'
      : raw === 'vision' ? 'vision'
        : 'chat';
    const type = kind === 'image' ? 'openai/image-generations' : 'openai/chat-completions';

    let models = [];
    try {
      models = await client.listModelsByType(type, { refresh: query.refresh === '1' });
    } catch (err) {
      // The picker must still render during an API hiccup.
      models = client.catalog();
    }

    // "vision" is a use case, not an API family: it lives in the chat list.
    const family = kind === 'image' ? 'image' : 'chat';
    const ordered = orderModels(models, {
      query: query.q || '',
      family,
      visionFirst: kind === 'vision',
    });

    const limit = Number(query.limit) > 0 ? Number(query.limit) : 400;

    return ordered.slice(0, limit).map((model) => ({
      id: model.id,
      name: model.name || model.id,
      developer: model.developer || '',
      releasedAt: model.releasedAt || null,
      contextLength: model.contextLength || null,
      vision: looksLikeVision(model),
    }));
  },

  async chat({ homey, body }) {
    const prompt = String((body && body.prompt) || '').trim();
    if (!prompt) throw new Error('Prompt is empty.');

    const result = await homey.app.client.chat({
      model: (body && body.model) || undefined,
      kind: 'chat',
      messages: [{ role: 'user', content: prompt }],
    });

    return {
      text: result.text,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usage: result.usage,
    };
  },

  // Used by the "test image" button in the settings page. Returns the public
  // URL only, so the panel never streams megabytes through the API.
  async image({ homey, body }) {
    const prompt = String((body && body.prompt) || '').trim();
    if (!prompt) throw new Error('Prompt is empty.');

    const result = await homey.app.client.generateImage({
      model: (body && body.model) || undefined,
      prompt,
      aspectRatio: (body && body.aspect_ratio) || '1:1',
    });

    return {
      url: result.url || null,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usd: result.usd,
    };
  },

  async reload({ homey }) {
    homey.app.client.invalidateModels();
    return { ok: true };
  },

};
