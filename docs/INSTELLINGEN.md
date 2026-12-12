# Instellingen, budget en statustegel

Alles wat je in de app-instellingen kunt zetten, plus de API waarmee de instellingenpagina werkt.

## Sleutel

**AIMLAPI-sleutel** — aanmaken op <https://aimlapi.com/app/keys>. Na opslaan toont de app alleen de eerste en laatste tekens; een leeg veld laten betekent: huidige sleutel houden.

De sleutel staat in de Homey-opslag van de app en gaat nooit naar de browser. De instellingenpagina vraagt hem op via de app zelf.

**API-basis-URL** — alleen wijzigen als je via een proxy of eigen gateway gaat. Een basis met of zonder `/v1` werkt allebei, en het video-pad blijft `/v2`.

## Modellen

Per soort werk is er één lijst: chat, beeld, vision, spraak maken, spraak herkennen, OCR, video, embeddings. Elke lijst heeft een zoekveld en een rij **Automatisch**.

Automatisch is de aanbevolen stand. De app houdt een eigen catalogus bij, werkt die één keer per dag bij, onthoudt welk model echt antwoordde en schuift op naar een werkend model wanneer een provider er een intrekt. Een Flow die vandaag werkt, werkt volgend jaar nog.

Kies je een vast model, dan blijft dat staan tot je het wijzigt. Verdwijnt dat model, dan valt de app terug op de automaat in plaats van te blijven falen.

## Budget

**Daglimiet in dollar** — 0 of leeg betekent: geen limiet.

- bij 80% van de limiet gaat de budgetstatus naar *bijna aan de limiet*
- bij 100% naar *over de limiet*

Het is een waarschuwing, geen harde stop. Wat wél blokkeert, is de conditie **"AI-kost vandaag blijft onder de limiet"**: zet die vóór een AI-kaart in elke Flow die kan blijven lopen. De trigger **"AI-budgetlimiet bereikt"** vuurt één keer per dag bij het overschrijden, zodat je een melding kunt sturen.

**Teller vandaag wissen** zet het verbruik en het aantal oproepen van vandaag op nul. De limiet blijft staan.

## Statustegel

Een **virtueel apparaat**: geen toestel, geen extra account. Het bestaat zodat je Flows iets hebben om aan te hangen en de cijfers op een dashboard kunnen staan.

Koppelen: Apparaten → **AIMLAPI-status** → toevoegen. Eén tegel is genoeg; een tweede mag ook en krijgt een eigen naam.

De tegel toont of er een werkende sleutel staat, wat vandaag kostte, hoeveel oproepen er liepen, het laatste antwoord en de budgetstatus. De tellers lopen mee in Insights. De wisknop zet de teller van vandaag op nul.

Elke capability is ook een Flow-input: `Verbruik vandaag`, `Oproepen vandaag` en `Laatste antwoord` zijn als tag te lezen, en **"Budgetstatus gewijzigd"** start een Flow bij een zonewissel.

De globale Flow-tags heten `AIMLAPI-kost vandaag (USD)` en `AIMLAPI-oproepen vandaag`.

Waarden worden alleen geschreven als ze echt veranderen, dus Insights blijft een leesbare grafiek. De tegel ververst zichzelf elke minuut en meteen na elke oproep.

## Testen

Onder aan de instellingen staan testknoppen per soort werk: vraag, afbeelding, spraak, transcriptie, OCR, embeddings, video. Elk toont het resultaat en de kost. Dit is de snelste manier om te zien of je sleutel en je modelkeuze werken, zonder eerst een Flow te bouwen.

## API

De instellingenpagina praat met de app via deze routes. Alles behalve `models` vraagt een POST.

| Route | Wat het doet |
|---|---|
| `GET /status` | sleutelstatus, catalogus, verbruik, budget, aantal tegels, effectieve modellen |
| `POST /test` | sleutel testen |
| `GET /models?kind=` | modellen van één soort, met zoekterm |
| `POST /chat` | testvraag |
| `POST /image` | testafbeelding |
| `POST /tts` | testspraak |
| `POST /stt` | testtranscriptie |
| `POST /ocr` | testtekst uit afbeelding |
| `POST /embed` | testembeddings, met gelijkenis tussen twee teksten |
| `POST /video` | testvideo |
| `POST /limit` | daglimiet zetten (`{"usd": 5}`) |
| `POST /reset` | teller van vandaag wissen |
| `POST /reload` | catalogus verversen |

Voorbeeld:

```sh
curl -X POST http://<homey>/api/app/com.aimlapi.toolkit/limit \
  -H 'Content-Type: application/json' -d '{"usd":5}'
```

## Opslagsleutels

Alles wat de app bewaart, staat in de Homey-opslag: `api_key`, `base_url`, de modelkeuzes, `spend_limit`, `spend_today`, `threads`, `model_catalog`, `proven_models`, `last_answer`, `last_image`, `last_audio`, `last_video`.

Een gesprek wordt na 20 beurten afgekapt en er blijven maximaal 20 gesprekken staan; het langst ongebruikte gaat eerst weg. De catalogus ververst zichzelf en groeit niet onbeperkt.
