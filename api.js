'use strict';

// The settings page talks to the app through these endpoints so the key is
// only ever read on the Homey side, never trusted from the browser.
const {
  typeFamily,
  looksLikeVision,
  orderModels,
  kindFamily,
  budgetState,
  FAMILIES,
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
        videoCount: family('video'),
        ttsCount: family('tts'),
        sttCount: family('stt'),
        ocrCount: family('ocr'),
        embeddingCount: family('embedding'),
        updatedAt: client.catalogAge === null ? null : new Date(Date.now() - client.catalogAge).toISOString(),
        stale: client.catalogStale,
      },
      spend: typeof homey.app._spend === 'function' ? homey.app._spend() : null,
      budget: (() => {
        const limit = Number(homey.settings.get('spend_limit')) || 0;
        const spent = (typeof homey.app._spend === 'function' ? homey.app._spend() : {}).usd;
        return { limit, state: budgetState(spent, limit) };
      })(),
      devices: (() => {
        try {
          return homey.drivers.getDriver('aimlapi-status').getDevices().length;
        } catch {
          return 0;
        }
      })(),
      // What the app would use right now, without any network call.
      // Read the raw settings on purpose: config.defaultChatModel already falls
      // back to a builtin default, so it can never tell "pinned" from "auto".
      effective: {
        chat: client.pickModel('chat', homey.settings.get('default_model')).model,
        image: client.pickModel('image', homey.settings.get('default_image_model')).model,
        vision: client.pickModel('vision', homey.settings.get('vision_model')).model,
        tts: client.pickModel('tts', homey.settings.get('default_tts_model')).model,
        stt: client.pickModel('stt', homey.settings.get('default_stt_model')).model,
        ocr: client.pickModel('ocr', homey.settings.get('default_ocr_model')).model,
        video: client.pickModel('video', homey.settings.get('default_video_model')).model,
        embedding: client.pickModel('embedding', homey.settings.get('default_embedding_model')).model,
      },
      // "requested" means the user pinned a model; "proven"/"preferred" /
      // "catalog"/"builtin" all mean the app chose one itself and may switch.
      sources: {
        chat: client.pickModel('chat', homey.settings.get('default_model')).source,
        image: client.pickModel('image', homey.settings.get('default_image_model')).source,
        vision: client.pickModel('vision', homey.settings.get('vision_model')).source,
        tts: client.pickModel('tts', homey.settings.get('default_tts_model')).source,
        stt: client.pickModel('stt', homey.settings.get('default_stt_model')).source,
        ocr: client.pickModel('ocr', homey.settings.get('default_ocr_model')).source,
        video: client.pickModel('video', homey.settings.get('default_video_model')).source,
        embedding: client.pickModel('embedding', homey.settings.get('default_embedding_model')).source,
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
   * `kind` is what the caller needs (chat|vision|image|video|tts|stt|ocr|
   * embedding); `type` is still accepted so an older Flow keeps working.
   */
  async models({ homey, query }) {
    const { client } = homey.app;
    const raw = String(query.type || query.kind || '');
    const kind = FAMILIES.includes(raw) || raw === 'vision' ? raw : 'chat';

    // "vision" is a use case, not an API family: it lives in the chat list.
    const family = kindFamily(kind);

    let models = [];
    if (kind === 'image' || kind === 'vision' || kind === 'chat') {
      try {
        models = await client.listModelsByType(
          family === 'image' ? 'openai/image-generations' : 'openai/chat-completions',
          { refresh: query.refresh === '1' },
        );
      } catch (err) {
        // The picker must still render during an API hiccup.
        models = client.catalog();
      }
    } else {
      try {
        if (query.refresh === '1') await client.refreshCatalog();
      } catch (err) {
        // Same: a stale catalog still lists this family.
      }
      models = client.catalog().filter((model) => typeFamily(model.type) === family);
    }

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
      model: (body && body.model) || (homey.settings && homey.settings.get('default_model')) || undefined,
      kind: 'chat',
      messages: [{ role: 'user', content: prompt }],
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'chat');
    }
    if (result.text) {
      const answer = result.text.trim();
      if (homey.settings && typeof homey.settings.set === 'function') {
        homey.settings.set('last_answer', {
          prompt,
          answer,
          model: result.model,
          at: new Date().toISOString(),
        });
      }
      if (typeof homey.app._setToken === 'function') {
        await homey.app._setToken('answer', answer);
        await homey.app._setToken('model', result.model);
      }
    }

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
      model: (body && body.model) || (homey.settings && homey.settings.get('default_image_model')) || undefined,
      prompt,
      aspectRatio: (body && body.aspect_ratio) || '1:1',
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'image');
    }
    if (result.url && homey.settings && typeof homey.settings.set === 'function') {
      homey.settings.set('last_image', {
        prompt,
        url: result.url,
        model: result.model,
        usd: result.usd,
        at: new Date().toISOString(),
      });
    }
    if (typeof homey.app._setToken === 'function') {
      if (result.url) await homey.app._setToken('imageUrl', result.url);
      if ((result.url || result.b64) && typeof homey.app._registerImage === 'function') {
        try {
          const img = await homey.app._registerImage(result);
          await homey.app._setToken('image', img);
        } catch {
          // Keep returning the URL to the settings page even if image token registration fails.
        }
      }
    }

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

  // --- 2.0.0 test buttons. Every one of these costs credit, so each is only
  // reached from a button the user pressed on purpose.

  async tts({ homey, body }) {
    const text = String((body && body.text) || '').trim();
    if (!text) throw new Error('Text is empty.');

    const result = await homey.app.client.speak({
      model: (body && body.model) || (homey.settings && homey.settings.get('default_tts_model')) || undefined,
      text,
      voice: (body && body.voice) || undefined,
      speed: body && typeof body.speed === 'number' ? body.speed : undefined,
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'tts');
    }
    if (result.url) {
      if (homey.settings && typeof homey.settings.set === 'function') {
        homey.settings.set('last_audio', {
          text,
          url: result.url,
          model: result.model,
          at: new Date().toISOString(),
        });
      }
      if (typeof homey.app._setToken === 'function') {
        await homey.app._setToken('audio_url', result.url);
      }
    }

    return {
      url: result.url,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usd: result.usd,
      durationMs: result.durationMs,
    };
  },

  async stt({ homey, body }) {
    const url = String((body && body.url) || '').trim();
    if (!url) throw new Error('Audio URL is empty.');

    const result = await homey.app.client.transcribe({
      model: (body && body.model) || (homey.settings && homey.settings.get('default_stt_model')) || undefined,
      url,
      language: (body && body.language) || undefined,
      timeoutMs: 180000,
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'stt');
    }
    if (result.text && typeof homey.app._setToken === 'function') {
      await homey.app._setToken('transcript', result.text.trim());
    }

    return {
      text: result.text,
      language: result.language,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usd: result.usd,
      elapsedMs: result.elapsedMs,
    };
  },

  async ocr({ homey, body }) {
    const url = String((body && body.url) || '').trim();
    if (!url) throw new Error('Image URL is empty.');

    const isImage = /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
    const result = await homey.app.client.readText({
      model: (body && body.model) || (homey.settings && homey.settings.get('default_ocr_model')) || undefined,
      imageUrl: isImage ? url : undefined,
      documentUrl: isImage ? undefined : url,
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'ocr');
    }
    if (result.text && typeof homey.app._setToken === 'function') {
      await homey.app._setToken('image_text', result.text);
    }

    return {
      text: result.text,
      pages: result.pages,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usd: result.usd,
    };
  },

  async embed({ homey, body }) {
    const a = String((body && body.a) || '').trim();
    const b = String((body && body.b) || '').trim();
    if (!a || !b) throw new Error('Two texts are needed.');

    const result = await homey.app.client.embed({
      model: (body && body.model) || (homey.settings && homey.settings.get('default_embedding_model')) || undefined,
      input: [a, b],
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'embedding');
    }

    const similarity = result.vectors.length >= 2
      ? cosineSimilarity(result.vectors[0], result.vectors[1])
      : null;

    if (similarity !== null && typeof homey.app._setToken === 'function') {
      await homey.app._setToken('similarity', Number(similarity.toFixed(4)));
    }

    return {
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      dimensions: result.dimensions,
      similarity: similarity === null ? null : Number(similarity.toFixed(4)),
      usd: result.usd,
    };
  },

  async video({ homey, body }) {
    const prompt = String((body && body.prompt) || '').trim();
    if (!prompt) throw new Error('Prompt is empty.');

    const result = await homey.app.client.generateVideo({
      model: (body && body.model) || (homey.settings && homey.settings.get('default_video_model')) || undefined,
      prompt,
      duration: body && body.duration ? Number(body.duration) : undefined,
      aspectRatio: (body && body.aspect_ratio) || undefined,
      timeoutMs: 9 * 60 * 1000,
    });

    if (typeof homey.app._recordSpend === 'function') {
      await homey.app._recordSpend(result.usd, 'video');
    }
    if (result.url) {
      if (homey.settings && typeof homey.settings.set === 'function') {
        homey.settings.set('last_video', {
          prompt,
          url: result.url,
          model: result.model,
          at: new Date().toISOString(),
        });
      }
      if (typeof homey.app._setToken === 'function') {
        await homey.app._setToken('video_url', result.url);
      }
    }

    return {
      url: result.url,
      model: result.model,
      substitutedFrom: result.substitutedFrom || null,
      usd: result.usd,
      elapsedMs: result.elapsedMs,
    };
  },

  /**
   * The daily limit, from the settings page. 0 turns the brake off.
   */
  async limit({ homey, body }) {
    const raw = body && body.usd !== undefined ? body.usd : 0;
    const usd = Number(raw);

    if (!Number.isFinite(usd) || usd < 0) {
      throw new Error('Vul een bedrag in dollar in, of 0 voor geen limiet.');
    }

    await homey.settings.set('spend_limit', usd);

    const spend = typeof homey.app._spend === 'function' ? homey.app._spend() : { usd: 0 };
    return { limit: usd, state: budgetState(spend.usd, usd) };
  },

  /** Clear today's counter and its warning, without touching the limit. */
  async reset({ homey }) {
    if (typeof homey.app.resetSpendToday === 'function') {
      await homey.app.resetSpendToday();
    }

    return { usd: 0, calls: 0 };
  },

};

/** Cosine similarity of two equal-length vectors; 0 when unusable. */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let lenA = 0;
  let lenB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    lenA += a[i] * a[i];
    lenB += b[i] * b[i];
  }
  if (!lenA || !lenB) return 0;
  return dot / (Math.sqrt(lenA) * Math.sqrt(lenB));
}
