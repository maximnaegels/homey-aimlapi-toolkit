# AIMLAPI Toolkit for Homey

One AI key, every model. This Homey app puts chat, image generation and image understanding straight into your Flows, using your own [AI/ML API](https://aimlapi.com) account.

Built by Maxim Naegels for [ASM Schilderwerken](https://asm-schilderwerken.be) and shared with the Homey community.

## What it does

Flow cards, all of them backed by the same API key.

**Actions — chat**

| Card | What it does |
| --- | --- |
| Ask AI a question | Free-form question with a tone (short, normal, detailed, strict JSON). |
| Ask AI for a number | Returns a bare number, e.g. a quantity or a price. |
| Ask AI for JSON | Returns a parsed JSON object as a tag. |
| Ask AI in a conversation | Keeps up to 20 thread turns, so follow-up questions have context. |
| Forget a conversation | Clears one thread. |
| Let AI choose from a list | Pass a list of options; AI returns one of them. |
| Let AI look at an image | Vision question about an image token. |
| Summarize a text | One sentence, three bullets, or one paragraph. |
| Translate a text | NL / FR / EN / DE. |
| Compare two texts | Cosine similarity of two embeddings, 0 to 1. |

**Actions — media**

| Card | What it does |
| --- | --- |
| Generate an image | Text to image, with aspect ratio. |
| Say something with AI | Text to speech; returns a public audio URL. |
| Transcribe audio | Speech to text from a public audio URL. |
| Read text from an image | OCR on an image or a document URL. |
| Generate a video | Text or image to video. Slow: minutes, not seconds. |

**Conditions**

| Card | What it does |
| --- | --- |
| AIMLAPI is ready / not ready | True when a key is set and accepted. |
| Last AI answer matches | `contains`, `equals`, `starts with`, `regex` — no extra API call. |
| AI answers a yes/no question | Branches on a yes/no answer. |
| AI spend today is below the limit | Reads the daily spend counter. |

**Triggers**

| Card | What it does |
| --- | --- |
| AI answered a question | Fires with `prompt`, `answer`, `model`, `total_tokens`, `source`. |
| AI generated an image | Fires with `prompt`, `image`, `url`, `model`, `usd`. |
| AI spoke a text / transcribed audio / read text from an image / generated a video | One trigger per media kind, each with its own URL token. |
| AI budget limit reached | Fires once the daily spend limit is crossed. |
| AI call failed | Fires with `prompt`, `reason`, `model`, `card`, so a Flow can warn instead of failing silently. |

Global tokens (`Last AI answer`, `Last AI model`, `Last generated image`, `Last audio URL`, `Last transcript`, `Last video URL`, `Last text similarity`, `Spend today`, `Calls today`, and the thread counters) are kept in sync, so any Flow can pick up the last result.

Every action card also returns its result as its own tag, so two Flows running at once never read each other's answers.

## Documentation

- [`docs/KAARTEN.md`](docs/KAARTEN.md) — every Flow card: fields, tags, examples, and where they bite
- [`docs/INSTELLINGEN.md`](docs/INSTELLINGEN.md) — settings, budget, the status tile and the settings API
- [`docs/PROBLEMEN.md`](docs/PROBLEMEN.md) — what to check when a card fails

## Cost control

Image, video and speech generation are billed per call. Every card reports what it cost in an `usd` tag, the settings page shows a running total for today, and the `AI spend today is below the limit` condition fires `AI budget limit reached` the moment a limit you pass to it is crossed. Put that condition first in any Flow that can call AI in a loop.

## Status tile

This is a **virtual device**: no hardware, no extra account. It exists so a Flow has something to hook into and so the numbers can live on a dashboard.

Pairing the **AIMLAPI status** driver puts the app on a dashboard: whether a working key is set, what today already cost, how many calls ran, the last answer, and a budget state (no limit / within budget / almost at the limit / over the limit). Spending and call count are logged to Insights, so the history is chartable without extra Flow. The tile has a reset button for today's counter.

Every capability doubles as a Flow input. The numbers `Spent today` and `Calls today` and the text `Last answer` can be read as tags in any Flow, and `Budget state changed` fires when the app enters or leaves a zone — so an alert Flow can hang off the same numbers the tile shows.

Set the daily limit in the settings page. At 80% the tile turns to `almost at the limit`, at 100% to `over`. It is a warning, not a hard stop: the Flow condition above still decides whether a Flow is allowed to proceed. Leaving the limit empty or at 0 turns the whole thing off.

The tile is read-only on purpose — the app does the work, the tile mirrors it. Every value is written only when it changes, so Insights stays a readable chart instead of a wall of identical samples.

## Model selection that survives the years

Model names come and go. A Flow that hard-codes one name breaks the day that model is retired. So the app:

- keeps a catalogue of available models up to date in the background (settings page, searchable, one list per kind: chat / vision / image / speech out / speech in / OCR / video / embeddings);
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
lib/aimlapi.js         API client, model catalogue, model ordering/picking, polling, budget thresholds
drivers/aimlapi-status virtual status device: driver, device, pair view, capability definitions
settings/index.html    settings page: key, model pickers, budget, diagnostics
assets/                icon (svg/png) and App Store images (250x175, 500x350, 1000x700)
locales/               app-level strings (en, nl)
tools/make-images.js   regenerates the App Store images from the brand mark
test/client.test.js    node:test suite for the client, the picker and the manifest
test/device.test.js    node:test suite for the status tile, with a stubbed Homey runtime
```

## Tests

```bash
npm test                             # node --test, offline
npm run validate                     # homey app validate --level publish
```

The test suite covers model ordering, family detection, vision heuristics, JSON handling, the speech/video/OCR/embedding paths, the cost header and the image-to-data-URL path. It never calls the network.

## Notes

- The app ships with no key and no bundled model list; both come from your own account.
- Image generation is billed by AI/ML API per image. The `usd` token tells you what a card cost.
- Flow cards return their result as a tag, so nothing depends on reading the settings store.

## License

MIT — see [LICENSE](LICENSE).
