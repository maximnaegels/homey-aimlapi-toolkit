# Alle Flow-kaarten

Referentie voor elke kaart in deze app: wat hij doet, welke velden je invult, welke tags je terugkrijgt, een voorbeeldflow en waar het mis kan gaan.

Kaartnamen staan hieronder precies zoals ze in Homey staan, zodat je ze kunt zoeken.

**Altijd geldig, voor elke kaart:**

- Een leeg modelveld betekent *Automatisch*: de app kiest dan zelf een werkend model en schakelt over wanneer een provider een model intrekt. Je hoeft dus nooit een modelnaam te kennen.
- Elke kaart geeft zijn eigen tags terug. Twee Flows die tegelijk lopen lezen elkaars antwoord niet.
- Elke betaalde kaart geeft een `usd`-tag met wat de oproep kostte, en telt mee in "Vandaag" in de instellingen.
- Mislukt een oproep, dan faalt de kaart met een gewone Flow-fout en vuurt de trigger **"AI-oproep mislukt"**.
- Dezelfde oproep blijft nooit hangen: elke kaart heeft een eigen time-out en geeft dan een fout in plaats van eindeloos te wachten.

---

## Triggers

### AI gaf antwoord op een vraag
Vuurt na **"Stel AI een vraag"** en **"Laat AI naar een afbeelding kijken"**.

| Tag | Inhoud |
|---|---|
| `Vraag` | de vraag die je stelde |
| `Antwoord` | het antwoord |
| `Model` | welk model antwoordde |
| `Tokens` | hoeveel tokens er omgingen |
| `Bron` | waar het antwoord vandaan kwam |
| `Kost` | prijs in USD |

Voorbeeld: trigger → **"Stuur een bericht"** naar je telefoon met `[Antwoord]`. Zo lees je mee zonder in de Flow te kijken.

### AI genereerde een afbeelding
Vuurt na **"Genereer een afbeelding"** met `Vraag`, `Afbeelding`, `URL`, `Model`, `Kost`. De `Afbeelding`-tag is een afbeeldingstag die je op een andere kaart kunt slepen; `URL` is de publieke link.

### AI-oproep mislukt
Vuurt wanneer een AI-kaart geen antwoord kreeg. Tags: `Vraag`, `Reden`, `Model`, `Kaart`. Zet hier een melding op, anders faalt een Flow stil.

Voorbeeld: trigger → **"Stuur een bericht"** met "AI faalde op [Kaart]: [Reden]".

### AI sprak een tekst uit
Vuurt na **"Laat AI iets uitspreken"** met `Tekst`, `URL`, `Model`, `Kost`.

### AI transcriberde audio
Vuurt na **"Transcribeer audio"** met `Tekst`, `Taal`, `Model`, `Kost`.

### AI las tekst uit een afbeelding
Vuurt na **"Lees tekst uit een afbeelding"** met `Tekst`, `Pagina's`, `Model`, `Kost`.

### AI genereerde een video
Vuurt na **"Genereer een video"** met `Vraag`, `URL`, `Model`, `Kost`. Video's duren minuten; geef de Flow ruimte.

### AI-budgetlimiet bereikt
Vuurt één keer per dag, de eerste keer dat de conditie **"AI-kost vandaag blijft onder de limiet"** ziet dat je erboven zit. Tags: `Verbruik`, `Limiet`, `Oproepen`.

### Budgetstatus gewijzigd
Apparaattrigger op de statustegel **AIMLAPI-status**. Vuurt wanneer het verbruik van vandaag in of uit een budgetzone gaat (`Geen limiet ingesteld`, `Binnen budget`, `Bijna aan de limiet`, `Over de limiet`). Stel de daglimiet in bij de app-instellingen.

---

## Condities

### AIMLAPI is klaar / niet klaar
Waar wanneer er een sleutel staat én AIMLAPI die aanvaardt. Zet dit als eerste kaart in een Flow die geld kost, dan weet je zeker dat de rest zin heeft.

### Laatste AI-antwoord komt overeen met / komt niet overeen met
Vergelijkt het antwoord van de laatste vraagkaart met een stuk tekst. `Bevat` zoekt een deel, `Exact` eist gelijkheid (hoofdletters en spaties maken niet uit).

Voorbeeld: **"Stel AI een vraag"** met "Antwoord alleen JA of NEE: is dit een klacht?" → conditie `Bevat JA` → ja: doorsturen naar jezelf, nee: gewoon archiveren.

### AI antwoordt op een ja/nee-vraag
Stelt de vraag en geeft waar of onwaar, zodat één kaart een vertakking stuurt. Vraag en antwoord komen ook in de tags.

Voorbeeld: conditie met "Is het warmer dan 18 graden volgens de weersverwachting?" → ja: verwarming lager.

### AI-kost vandaag blijft onder de limiet
Telt elke oproep van vandaag, ook afbeeldingen, video en spraak.

Voorbeeld: eerste kaart van een lus → conditie `0.50` → ja: ga door, nee: stop. Zo loopt een verkeerd gebouwde lus nooit de hele maand door.

---

## Acties

### Stel AI een vraag
Vraag, optioneel model, optionele toon (zakelijk, vriendelijk, kort, uitgebreid).

Tags: `Antwoord`, `Model`, `Tokens`. Ook in de globale tags `Laatste AI-antwoord` en `Laatste AI-model`.

Voorbeeld: knop → vraag "Vat deze klantenmail samen in één zin: [Bericht]" → melding met `[Antwoord]`.

### Genereer een afbeelding
Vraag, optioneel model, optionele beeldverhouding (vierkant, staand, liggend).

Tags: `Afbeelding`, `URL`, `Kost`, `Model`. Wordt ook de globale tag `Laatst gegenereerde afbeelding`.

Voorbeeld: knop → "Een pas geschilderde woonkamer in warm gebroken wit" → afbeeldingstag naar een dashboard of bericht.

### Laat AI naar een afbeelding kijken
Vraag plus een afbeeldingstag. De app kiest zelf een vision-model en wisselt als dat verdwijnt.

Voorbeeld: camera-snapshot → "Hoeveel auto's staan er op de oprit?" → conditie op `Bevat 0`.

### Vat een tekst samen
Tekst, lengte (één zin, drie zinnen, kernpunten), optioneel model. Tag `Samenvatting`.

### Vertaal een tekst
Tekst, doeltaal, optioneel model. Tag `Vertaling`. Talen: Nederlands, Engels, Frans, Duits, Spaans, Italiaans, Portugees, Pools, Turks, Arabisch.

Voorbeeld: binnenkomend bericht in het Frans → "Vertaal een tekst" naar Nederlands → melding.

### Vraag AI om een getal
Vraag, optioneel model. Tag `Waarde` is een **echt getal**, dus het past direct in een numerieke kaart. Tag `Ruw` is het onbewerkte antwoord.

Voorbeeld: "Hoeveel graden is het volgens de weersverwachting?" → `Waarde` in een rekenkaart.

Geeft een fout wanneer er geen getal in het antwoord zit. Gebruik dit niet voor bedragen met duizendtekens als je ze exact nodig hebt.

### Laat AI kiezen uit een lijst
Vraag plus opties gescheiden door komma's. Tag `Keuze` is altijd exact één van jouw opties, tag `Index` het volgnummer (vanaf 1), `Ruw` wat het model zei.

Voorbeeld: "Kies de juiste doos: klein, middel, groot" → `Keuze` in een logica-conditie.

### Vraag AI om JSON
Vraag plus optioneel veld. Zonder veld krijg je het hele object in tag `JSON`. Met een veld krijg je alleen die waarde in tag `Waarde`; puntnotatie mag, bijvoorbeeld `klant.naam` of `items.0.prijs`.

Voorbeeld: "Geef naam en plaats als JSON" + veld `plaats` → `Waarde` in een melding.

Geeft een fout als het antwoord geen geldige JSON is.

### Vraag AI in een gesprek
Gespreksnaam, vraag, optioneel model en toon. De app bewaart de laatste 20 beurten per gesprek, dus een vervolgvraag klopt. Tag `Antwoord`, `Gesprek`, `Beurten`.

Gebruik per klant of per onderwerp een eigen gespreksnaam. Na 20 gesprekken valt het langst ongebruikte weg.

### Vergeet een gesprek
Wist de bewaarde beurten van één gesprek. Tag `Gelukt`.

### Laat AI iets uitspreken
Tekst, optionele stem, optionele snelheid, optioneel model.

Tag `URL` is een publieke link naar het audiobestand en blijft bewaard als de globale tag `URL van laatste AI-spraak`. De app levert het bestand; laat een speaker-kaart (cast, Sonos, Chromecast) die URL afspelen.

Voorbeeld: deurbel → "Laat AI iets uitspreken" met "Er staat iemand aan de deur" → cast naar de keukenspeaker.

De URL is tijdelijk: cast hem in dezelfde Flow of kopieer hem meteen weg.

### Transcribeer audio
Audio-URL, optionele taal (leeg = zelf detecteren), optioneel model. Tag `Tekst`, `Taal`.

De URL moet **publiek bereikbaar** zijn: AIMLAPI haalt het bestand zelf op, dus een lokaal `192.168.x.x`-adres werkt niet. Een deurbel-, camera- of cloudopname werkt wel.

### Lees tekst uit een afbeelding
Afbeeldings-URL of afbeeldingstag, optioneel model. Tag `Tekst`, `Pagina's`.

Voorbeeld: foto van een verfblik → tekst uitlezen → `Tekst` in een notitie of bericht. Voor meerdere pagina's plak je de pagina's aan elkaar in `Tekst`.

### Genereer een video
Vraag, optionele startafbeelding, optionele duur in seconden, optioneel model. Tag `URL`, `Kost`.

Duurt minuten. De kaart wacht tot 8 minuten en geeft dan een gewone Flow-fout met `job_timeout`. Reken vanaf ongeveer $0,20 per video.

### Vergelijk twee teksten
Tekst A, tekst B, drempel (0 tot 1), optioneel model.

Tag `Gelijkenis` (0 tot 1, vier decimalen) en `Gelijk` (waar boven de drempel). Dit gebruikt een embedding-model en kost een fractie van een cent, zonder chatmodel.

Voorbeeld: twee productbeschrijvingen met drempel `0.90` → conditie `Gelijk` → samenvoegen.

---

## Globale tags

Deze zijn er altijd, ook buiten de kaart die ze zette:

`Laatste AI-antwoord`, `Laatste AI-model`, `Laatst gegenereerde afbeelding`, `URL van laatst gegenereerde afbeelding`, `Laatste AI-getal`, `Laatste AI-keuze`, `Laatste AI-JSON`, `Laatste AI ja/nee`, `Aantal beurten in gesprek`, `URL van laatste AI-spraak`, `Laatste transcriptie`, `Laatste tekst uit een afbeelding`, `URL van laatst gegenereerde video`, `Laatste tekstgelijkenis`, `AIMLAPI-kost vandaag (USD)`, `AIMLAPI-oproepen vandaag`.

Gebruik een eigen tag als twee Flows tegelijk lopen en je zeker wilt weten dat je het juiste antwoord leest.
