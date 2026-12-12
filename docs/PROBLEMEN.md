# Als er iets niet werkt

Per symptoom wat de oorzaak meestal is en wat je eraan doet. De app faalt expres met een gewone Flow-fout in plaats van stil te blijven hangen, dus de foutmelding zegt meestal al genoeg.

## "No API key set"

Er staat geen sleutel. Instellingen → sleutel plakken → opslaan. De app blijft draaien zonder sleutel; alleen de betaalde kaarten falen.

## De sleutel wordt geweigerd (401 of 403)

De sleutel is verlopen, ingetrokken of van een ander account. Maak een nieuwe aan op <https://aimlapi.com/app/keys> en plak die. Gebruik **"Sleutel testen"** in de instellingen om te bevestigen dat hij werkt vóór je een Flow bouwt.

## "Onvoldoende saldo" (402)

Het tegoed van je AIMLAPI-account is op. Dit is geen fout in de app.

## Een kaart blijft lang hangen

Elke kaart heeft een time-out: 30 seconden voor embeddings, 60 voor chat, transcriptie en de video-aanvraag, 90 voor spraak en OCR, 3 minuten voor een afbeelding en 8 minuten voor video. Daarna volgt een gewone Flow-fout. Blijft een Flow toch hangen, kijk dan of de conditie "AI-kost vandaag blijft onder de limiet" niet ontbreekt in een lus.

## Video geeft `job_timeout`

Video duurt bij de provider soms langer dan 8 minuten. Probeer een kortere duur, een ander video-model, of start hem buiten de Flow en haal het resultaat later op.

## Transcriptie faalt met een fetch-fout

AIMLAPI haalt de audio zelf op. Een lokaal adres (`192.168.x.x`, `homey.local`) is dus niet bereikbaar. Gebruik een publieke URL of een opname die al in de cloud staat.

## OCR faalt op een URL die in de browser wél opent

Zelfde oorzaak: de provider moet de afbeelding kunnen ophalen. Sommige hosts blokkeren dat (Wikimedia bijvoorbeeld). Upload de afbeelding elders of sleep een afbeeldingstag op de kaart in plaats van een URL.

## "Model gaf geen bruikbaar antwoord"

Het model antwoordde met tekst waar geen getal, JSON of keuze in zat. Kies een sterker model in het modelveld, of herformuleer de vraag strakker ("Antwoord met alleen een getal").

## Er verschijnt een leeg antwoord

Meestal een model dat alleen redekavelt. Zet het model op Automatisch, of kies een model uit de chatlijst dat in de catalogus staat.

## De statustegel ververst niet

De tegel ververst elke minuut en meteen na elke oproep. Staat hij stil, controleer dan of de app nog draait (Apparaten → AIMLAPI-status → het toestel moet niet als onbereikbaar staan) en of er een sleutel is. Een tegel zonder sleutel toont `API gereed: nee`.

## De budgetstatus blijft op "geen limiet"

Er staat geen daglimiet. Instellingen → Budget → limiet invullen en opslaan. Een limiet van 0 betekent bewust: geen limiet.

## Een gesprek onthoudt niets meer

De geschiedenis is afgekapt: 20 beurten per gesprek, 20 gesprekken totaal, en het langst ongebruikte verdwijnt eerst. Gebruik **"Vergeet een gesprek"** om bewust schoon te beginnen, of een nieuwe gespreksnaam.

## Alles faalt tegelijk

Controleer in deze volgorde: AIMLAPI-status (storing bij de provider), je tegoed, je sleutel met **"Sleutel testen"**, en pas daarna je Flow. De app zelf hoeft hiervoor niet opnieuw geïnstalleerd te worden.

## Fouten terugvinden

Zet de trigger **"AI-oproep mislukt"** in een Flow met een melding erachter. Dan zie je welke kaart faalde, met welke reden, zonder dat je in de Flow hoeft te kijken.

## Rechten en gegevens

De app bewaart alleen wat nodig is: je sleutel, je modelkeuzes, het verbruik van vandaag, je gesprekken en de laatste resultaten. Er gaat niets naar derden behalve naar AIMLAPI zelf. De sleutel wordt nooit aan de browser gegeven.
