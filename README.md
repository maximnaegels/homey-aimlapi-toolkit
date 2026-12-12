# AIMLAPI Toolkit for Homey

One AI key, every model. This Homey app puts chat, image generation and image understanding straight into your Flows, using your own [AI/ML API](https://aimlapi.com) account.

Built by Maxim Naegels for [ASM Schilderwerken](https://asm-schilderwerken.be) and shared with the Homey community.

## What it does

Flow cards, all of them backed by the same API key:

| Type | Card | What it does |
| --- | --- | --- |
| Action | Ask AI a question | Free-form question with a tone (short, normal, detailed, strict JSON). Returns `answer`, `model`, `total_tokens`. |
| Action | Generate an image | Text to image, with aspect ratio. Returns an `image` token, `url`, `usd`, `model`. |
| Action | Let AI look at an image | Vision question about an image token. Returns `answer`, `model`, `total_tokens`. |
| Action | Summarize a text | One sentence, three bullets, or one paragraph. Returns `summary`, `model`, `total_tokens`. |
| Action | Translate a text | NL / FR / EN / DE. Returns `translation`, `model`, `total_tokens`. |
| Condition | AIMLAPI is ready / not ready | True when a key is set and accepted. |
| Condition | Last AI answer matches | `contains`, `equals`, `starts with`, `regex` — no extra API call. |
| Trigger | AI answered a question | Fires with `prompt`, `answer`, `model`, `total_tokens`, `source`. |
| Trigger | AI generated an image | Fires with `prompt`, `image`, `url`, `model`, `usd`. |
| Trigger | AI call failed | Fires with `prompt`, `reason`, `model`, `card`, so a Flow can warn instead of failing silently. |

Global tokens `Last AI answer`, `Last AI model`, `Last generated image` and `Last generated image URL` are kept in sync, so any Flow can pick up the last result.

## Model selection that survives the years

Model names come and go. A Flow that hard-codes one name breaks the day that model is retired. So the app:

- keeps a catalogue of available models up to date in the background (settings page, searchable, per kind: chat / vision / image);
- remembers which model actually answered (`proven_models` in the settings store);
- moves to a working model when a provider pulls the plug, without you re-picking anything.

Every autocomplete defaults to **Automatisch (aanbevolen)**, which is exactly that self-healing path. If you want control, pick a model from the searchable list.

## Install for development

```bash
git clone https://github.com/maximnaegels/homey-aimlapi-toolkit.git
cd homey-aimlapi-toolkit
export PATH="$HOME/.npm-global/bin:$PATH"
homey app run --remote     # or: homey app install
```

Requirements: Node.js 18+, the [Homey CLI](https://apps.developer.homey.app/the-basics/getting-started/homey-cli), a Homey Pro with developer mode enabled, and an API key from [aimlapi.com](https://aimlapi.com).

Set the key in the app settings (App instellingen → AIMLAPI). It is stored in the app's own settings store on your Homey and only sent to `api.aimlapi.com`.

## Layout

```
app.js                 app lifecycle, Flow card registration
api.js                 Homey API endpoints used by the settings page
lib/aimlapi.js         API client, model catalogue, model ordering/picking
settings/index.html    settings page: key, model pickers, diagnostics
assets/                icon (svg/png) and App Store images (250x175, 500x350, 1000x700)
tools/make-images.js   regenerates the App Store images from the brand mark
test/client.test.js    node:test suite for the client and picker (no network)
```

## Tests

```bash
npm test                             # node --test, offline
npm run validate                     # homey app validate --level publish
```

The test suite covers model ordering, family detection, vision heuristics, JSON handling and the image-to-data-URL path. It never calls the network.

## Notes

- The app ships with no key and no bundled model list; both come from your own account.
- Image generation is billed by AI/ML API per image. The `usd` token tells you what a card cost.
- Flow cards return their result as a tag, so nothing depends on reading the settings store.

## License

MIT — see [LICENSE](LICENSE).
