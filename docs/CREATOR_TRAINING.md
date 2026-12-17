# Creator: lokales Sprachtraining

Unter **Creator → Profilwerkstatt → Sprachtraining** lernt Creator aus Videos, wie sich der Mund zum
Ton bewegt. Das Sprachprofil steuert bis zu vier Bewegungen am Porträt. Stimme und Aussehen bleiben
gleich.

## Eigenes Porträt verwenden

1. Über **Porträt auswählen** ein scharfes, frontales Foto mit vollständig sichtbarem Gesicht laden.
   JPEG, PNG oder WebP bis 20 MiB verwenden, 128 bis 8192 Pixel pro Seite und höchstens 32 Millionen
   Pixel insgesamt. Creator verwendet das erste geeignete Foto. Zum Wechseln ein anderes
   analysiertes Bild wählen und **Als Porträt verwenden** drücken.
2. Vorschau mit WebGL 2 prüfen. Unter **Korrekturen → Profil in Master anwenden** speicherst du
   Porträt und Korrekturen für die Master-Persona in diesem Browser. Dafür brauchst du kein
   Sprachtraining. **Master** öffnet das Gespräch. Das Entfernen der Quelle aus dem Entwurf lässt
   den aktivierten Avatar bestehen.
3. Ein Sprachprofil aktivierst du separat unter **Sprachtraining**. Für ein Mundmodell aus eigenen
   Bildern oder ein Bewegungsmodell siehe [Avatar-Training](CREATOR_AVATAR_DATASET.md).
   **3D-Avatar** führt zum separaten GLB-Modell im Master-Studio.

## Aufnahme und Kontrolle

1. Zwei verschiedene Sätze derselben Person aufnehmen, möglichst je 10 bis 30 Sekunden, mit gut
   sichtbarem Mund und klarer, einzelner Stimme. Mit M, B und P lässt sich der Lippenschluss prüfen.
   Die Kamera zuerst ruhig halten.
2. Unter **Sprachtraining → Aufnahmen** die Rollen kontrollieren. Beim Import in eine leere Liste
   erhält das erste Video **Lernen** (`train`), das zweite **Prüfen** (`test`), weitere **Lernen**.
   **Aus** (`off`) nimmt Videos aus der Auswertung. Mindestens ein Video je aktiver Rolle ist nötig.
   Bei nur einem Lernvideo über **Prüfvideo hinzufügen** eine separate Aufnahme mit einem anderen
   Satz auswählen. Das Projekt kannst du schon vor der Prüfung speichern. Nur Lernclips lassen sich
   auf einen Bereich eingrenzen. **Erste Messung** und **Letzte Messung** zählen ab 1 und gehören
   beide zum Ausschnitt. Bei Bedarf auf der Zeitleiste **Ab hier**, **Bis hier** oder **Alles**
   wählen.
3. Pro Gruppe sind mindestens 48 verwertbare Messungen mit Ton nötig. Das sind Messungen, keine
   unabhängigen Lautereignisse. Fehlerhafte oder doppelte Aufnahmen ausschließen oder ersetzen. Ein
   ausgeschlossener Clip zählt nicht.
4. **Lokal trainieren** wählen und Standard und Profil auf demselben Prüfclip vergleichen. Auf
   geschlossene Lippen, runde Vokale und die Übergänge achten. Einen neuen Satz im Sprechtest
   anhören, bevor das Profil in Master aktiviert wird.

## Welche Messungen zählen?

Der Import akzeptiert MP4, MOV und WebM bis 150 MB je Clip. Die Audioanalyse braucht localhost oder
HTTPS und verarbeitet bis zu 120 Sekunden. Der Browser liest für `decodeAudioData` den ganzen Clip
in den Speicher. Audio- und Videodauer dürfen höchstens 250 ms voneinander abweichen. Ein
SHA-256-Abgleich der dekodierten Mono-Tonspur (24 kHz, PCM16) erkennt identische Audiodaten, auch
wenn die Dateinamen verschieden sind. Er erkennt neu kodierte oder zugeschnittene Kopien nicht
zuverlässig. Die Synchronität und die Identität der sprechenden Person müssen deshalb zusätzlich
geprüft werden.

Die Audioanalyse nutzt bestätigte Zeitstempel der tatsächlich dargestellten Videobilder.
Fehlt bei einem Bild dieser Zeitstempel, verwendet sie die angeforderte Position.
**Erkennung** zeigt, wie viele Zeitstempel gemessen wurden.

Für eine verwertbare Tonmessung muss `0.1 < gate <= 1` gelten und die Tonspur noch mehr als 12 ms
weiterlaufen. Ein Messpunkt entfällt auch, wenn die Gesichtsmessung fehlt, der Kopf seitlich um
mindestens 35° gedreht ist, relevante Augen- oder Lippenpunkte am Bildrand oder
außerhalb liegen oder die Mundwinkel im Analysebild horizontal weniger als 38 Pixel
auseinanderliegen. Pro Punkt zählt der erste Ausschlussgrund. Die Zeitleiste behält ihre
ursprünglichen Positionen. Für die Berechnung werden zudem ungültige Zahlenwerte und unvollständige
Merkmalsvektoren ausgesondert.

Der [Scan](../src/modules/creator/scan.ts) schätzt die Ruhelage je zusammenhängendem Abschnitt aus
bis zu zwölf ruhigen, neutralen Messungen. Fehlen geeignete Ruhephasen, schätzt er nur die Geometrie
und behält die absoluten Ausdruckswerte. Die Lippenwerte gehen ohne zeitliche Glättung der
Live-Vorschau ins Training. Das Raster bestimmt auch, wie weit zwei aufeinanderfolgende Messungen
beim Tracking auseinanderliegen dürfen.

### Lücken und Ausreißer finden

**Bewegungen prüfen** zeigt die Streuung der verwertbaren Mundbewegungen in beiden Gruppen vor dem
Training, ohne Gewichtung. Der Lernbereich zählt mit. Fehlt zum Beispiel Variation bei der Rundung,
einen Satz mit O, U und Ü ergänzen. **Bewegungen im Material** zählt dagegen auch Blinzeln, Kopf-
und Schulterbewegungen über ganze aktive Videos. Das Sprachprofil lernt diese Bewegungen nicht.

**Kurven** zeigt Messung und Standard bereits vor dem Training. Beim Vergleich eines freigegebenen
Profils lässt sich auch seine Kurve einblenden. Die Skala reicht hier von 0 bis 1. **Max.** springt
zum größten absoluten Einzelfehler des gewählten Kanals im Bereich. **Größte Abweichung** betrachtet
dagegen alle freigegebenen Bewegungen gemeinsam. Beide Sprünge helfen bei der Sichtprüfung, nicht
beim Schätzen des mittleren Fehlers. Bei Lücken zum nächsten markierten Abschnitt springen und
Ausschlussgrund, Kopfdrehung und Mundbreite im Analysebild prüfen.

### Tracking im Clip prüfen

In **Sprachtraining → Aufnahmen** zeigt **Bewegungserkennung** je analysiertem Video, an wie vielen
der indizierten Messpositionen eine gültige Kopfpose bzw. beide Schultern vorlagen. Positionen
zählen ab 1 und beziehen sich auf den ganzen Clip, nicht auf den Lernbereich. Das Raster umfasst
höchstens 720 Positionen, nicht jedes Videobild. Die Zahlen sind keine Konfidenzwerte und messen
keinen Zeitanteil. Die längste Lücke hilft bei der gezielten Kontrolle auf der Zeitleiste. Als
Wiedererfassung zählt erst die nächste Messung nach einer Lücke, wenn in diesem Clip vorher bereits
gemessen wurde. Ein Tracker-Neustart nach einem auffälligen Bildwechsel ist ein Hinweis, kein
Nachweis eines Schnitts.

Im **Bewegungsverlauf** nennt **Clipmessung** die derzeit ausgewählte Messposition, sofern
Tonmessungen vorliegen. Sie kann beim Pausieren zwischen zwei Positionen vom Videobild abweichen.
Das Videobild bleibt an der exakten Pausenposition stehen. **Zur gespeicherten Messung** springt bei
eingeblendetem Netz zur zeitlich nächstgelegenen gespeicherten Position. Das **Live-Tracking**
während der Wiedergabe zählt bei der Clipanalyse nicht mit. Die Clipdaten messen weder die Bildrate
noch die Qualität des Sprachprofils. Für Sprachtraining gelten zusätzliche Kriterien für Ton und
Mundbewegung.

### Vorschau messen

Bei einem Video **Vorschau messen** unter der Zeitleiste öffnen, 5, 10 oder 15 Sekunden wählen und
**Messung starten** drücken. Die Messung läuft erst bei der Wiedergabe. **Pause**, Spulen und
Nachladen beenden sie vorzeitig. Ein Wechsel in den Hintergrund oder eine WebGL-Unterbrechung
verwirft sie.

Für **Vergleich** siehst du die Werte des Avatars, für **Vorher / Nachher** beide Ansichten
getrennt. Vergleiche denselben Abschnitt bei gleichem Tempo, Zoom und Netzmodus. **Dauer (Median)**
und **Dauer (95 %)** beschreiben, wie lange JavaScript zum Senden der Zeichenbefehle braucht.
**Abstand (95 %)** misst die Zeit zwischen abgeschlossenen Aufrufen. Die 95-%-Grenze erscheint ab 20
Werten angezeigt, die Rate erst ab 0,5 Sekunden und zwei Aufrufen. Die Rate hängt auch von der
Abtastung und den Bewegungen ab. Sie ist weder eine Messung der GPU-Rechenzeit noch der tatsächlich
angezeigten Bilder pro Sekunde.

## Einstellungen wählen

Starte mit **Automatisch**. Markiere den Lauf unter **Läufe vergleichen** als Referenz, bevor du
über **Material bearbeiten** eine Alternative testest. Wähle die Variante nach dem beobachteten
Problem.

| Voreinstellung    | Regularisierung | Gewichtung  | Wann ausprobieren?                                             |
| ----------------- | --------------- | ----------- | -------------------------------------------------------------- |
| Automatisch       | automatisch     | pro Messung | Erster Lauf oder ähnlich lange Clips                           |
| Clips ausgleichen | automatisch     | pro Clip    | Ein langer Clip dominiert kürzere Sätze                        |
| Stärker dämpfen   | 4×              | pro Clip    | Auf die Lernclips passt das Profil, auf neue Sätze weniger gut |
| Feine Details     | 0,25×           | pro Messung | Saubere, gleichmäßig aufgenommene Clips mit kleinen Bewegungen |

Unter **Einstellungen ändern** sind Dämpfung und Gewichtung unabhängig wählbar. Die Regularisierung
begrenzt, wie stark die Regression auf einzelne Tonmerkmale reagiert. 4× bremst die Anpassung
stärker, 0,25× lässt mehr Spielraum, auch für Messrauschen. 1× setzt den Standardwert fest. Das ist
keine zeitliche Glättung der Vorschau. Die festen Faktoren überspringen den automatischen Vergleich.
Die Freigabekriterien bleiben immer gleich.

Bei **Gewichtung** pro Messung erhalten zwei Lernclips mit 150 und 50 gültigen Messungen 75 % und 25
% des Lerngewichts. Pro Clip erhalten beide 50 %, auch wenn ein Lernbereich gekürzt wurde. Ein sehr
kurzer, untypischer Ausschnitt kann so zu viel Einfluss bekommen. Prüfe deshalb zuerst die Aufnahme
und den Ausschnitt. Die Gewichtung verändert weder die Prüfclips noch die Mindestzahl an Messungen.

## Automatische Feinabstimmung

[Die Kalibrierung](../src/modules/creator/speechCalibration.ts) verwendet nur verwertbare Messungen
der **Lernclips**. Eine lineare Regression mit L2-Regularisierung (Ridge) schätzt Kieferöffnung,
Lippenrundung, geschätzte Zahnsichtbarkeit und Mundbreite. Die Zahnsichtbarkeit wird aus der
Lippenform abgeleitet, nicht direkt im Bild gemessen.

- Bei **getrennten Lernclips** liegt die Gruppengrenze möglichst nah an der Hälfte der verwertbaren
  Messungen in Importreihenfolge. Kein Clip wird geteilt. Jede Gruppe muss mindestens 48 Messungen
  enthalten.
- Bei **einem Lernclip** entstehen ab 104 Messungen zwei zeitlich getrennte Abschnitte mit jeweils
  mindestens 48 Messungen. Acht Messungen in der Mitte bleiben für diesen Vergleich frei, damit sich
  die lokalen Tonfenster an der Grenze nicht überlappen. Beide Abschnitte stammen weiterhin aus
  derselben Aufnahme und teilen sich deren Lautstärkenormalisierung.
- Bei **zu wenig Material für die Aufteilung** bleibt die Standardregularisierung erhalten. Das
  Profil wird trotzdem mit allen Lernmessungen geschätzt.

Bei einer Aufteilung lernt jede Seite einmal und wird an der anderen geprüft. Verglichen wird die
0,25-, 1- und 4-fache Standardregularisierung. Der Standard bei mittlerem Messgewicht 1 ist
`max(4, 0.04 × n)` für `n` Lernmessungen. Die Strafe skaliert mit dem mittleren Gewicht der
jeweiligen Teilmenge. Der konstante Term bleibt frei. Die Regression berücksichtigt die
Lautstärkegewichtung der Tonmerkmale. Die Bewertung nutzt dieselbe
[Mundsteuerung](../src/modules/master/avatar/speechModel.ts) wie Master, einschließlich der
Begrenzung der Zahnsichtbarkeit durch den Kiefer. Standardmäßig tragen die beiden Seiten gleich viel
zum mittleren quadrierten Fehler (MSE) bei. Bei Gewichtung pro Clip zählt jeder ganze Lernclip
gleich viel, auch wenn eine Seite mehr Clips enthält. Angezeigt wird die Wurzel aus diesem Fehler
(RMSE). Erst bei mehr als 1 % weniger **MSE** gegenüber 1× wird ein anderer Faktor gewählt. Ein
geringfügig kleinerer angezeigter RMSE reicht daher nicht immer. Danach werden **alle**
Lernmessungen einschließlich des Zwischenraums verwendet. Die Prüfclips bestimmen weder Stärke noch
Gewichte.

## Wann wird eine Bewegung übernommen?

[Die Auswertung](../src/modules/creator/training.ts) vergleicht die unmarkierte Videotonspur mit der
gemessenen Bewegung vor manuellen Korrekturen und der Glättung durch den Renderer. Die Tabelle zeigt
den Fehler des Standards und den des Profilversuchs. Der Fehler ist die Wurzel des mittleren
quadrierten Fehlers (RMSE) auf einer Skala von 0 bis 100. Sinkt der Fehler z. B. von 10 auf 8
Punkte, sind das 2 Punkte weniger bzw. ein Gewinn von 20 %.

Für die Freigabe müssen alle folgenden Bedingungen erfüllt sein.

- Die gemessene Bewegung streut um mehr als 2,5 Punkte (Standardabweichung).
- Die Korrelation von Schätzung und Messung ist mindestens 0,20.
- Der RMSE sinkt insgesamt um mindestens 3 %. Bei bereits fehlerfreiem Standard gibt es keinen
  messbaren Gewinn.
- Bei **keinem einzelnen Prüfclip** steigt der RMSE um mehr als 2 Punkte. So kann ein langer,
  einfacher Clip eine deutliche Verschlechterung auf einem kürzeren nicht verdecken.
- Für den Kiefer müssen mindestens drei Messungen mit geschlossenen Lippen vorliegen (gemessene
  Öffnung höchstens 5 Punkte). Deren mittlerer absoluter Fehler darf um höchstens 2 Punkte steigen.
  Das gilt insgesamt und für jeden Prüfclip mit mindestens drei solchen Messungen. Bleibt der
  Standardkiefer aktiv, wird die Zahnsichtbarkeit mit diesem Kiefer erneut geprüft.

Nur freigegebene Kanäle steuern das Profil. Wird keiner freigegeben, entsteht kein aktivierbares
Profil. Die Prüfclips dienen der Auswahl und sind daher kein unabhängiger Nachweis für neue Sätze
oder Stimmen. Die Prüfclips haben keine Lautmarken. In Master verändern lokale Lautformen und
Lippenschlüsse die Ausgangspose und den Bewegungsspielraum. Eine Lautmarke an anderer Stelle im Satz
schaltet die Vorhersage nicht um.

Das gelernte Profil braucht die Audiodaten der ausgewählten Stimme. Bei der Browserstimme
stehen nur geschätzte Mundformen aus dem Text zur Verfügung. Mit einer lokalen Audiodatei
kannst du die gelernte Bewegung unabhängig von der eingestellten Stimme prüfen.

## Zwei Läufe vergleichen

1. Im Ergebnis **Läufe vergleichen** öffnen, einen Namen vergeben und **Als Referenz festlegen**
   wählen. Die Referenz merkt sich Einstellungen, Fehler und Freigaben, nicht das vollständige
   Profil. Für eine spätere Aktivierung zuerst **Trainiertes Profil sichern** wählen.
2. **Material bearbeiten**, nur einen Parameter ändern und erneut trainieren. Im Vergleich zählt der
   Fehler des jeweiligen Kandidaten, nicht der des aktuell in Master aktiven Profils. Ein Häkchen
   steht für eine tatsächlich freigegebene Bewegung. Ein niedrigerer Gesamtfehler reicht bei
   schlechtem Lippenschluss oder einer deutlichen Verschlechterung auf einem einzelnen Prüfclip
   nicht aus.
3. Unter **Prüfclips im Detail** die einzelnen Videos auswählen. Den Unterschied an derselben Stelle
   mit **Mund aus Ton → Vorher / Nachher** ansehen. Die Vorschau zeigt den Standard und den
   aktuellen Versuch. Bei Bedarf unter **Material bearbeiten** mit **Referenzeinstellungen
   übernehmen** zurückkehren und neu trainieren.
4. Eine neue Aufnahme mit einem bisher unbenutzten Satz für die abschließende Sichtprüfung aufheben.
   Wer viele Varianten mit denselben Prüfsätzen auswählt, passt die Auswahl zunehmend an diese Sätze
   an.

**Projekt speichern** übernimmt nur Name und Einstellungen der Referenz. Nach **Projekt öffnen**
erscheint deshalb zunächst **Referenzvorgabe**. Erst **Lokal trainieren** prüft beide Einstellungen
an denselben neu analysierten Lern- und Prüfclips. Sind die Einstellungen identisch, dient derselbe
Lauf als Referenz. Ändert sich nur die Vorschau, bleibt die Berechnung gültig. Andere Videos, Rollen
oder Lernbereiche heben den Vergleich auf. Das in Master aktive Profil bleibt unverändert.

## Einen Satz oder eine Lautstelle vergleichen

1. Mit gewähltem Porträt **Sprechtest → Aufnahme wählen** öffnen. WAV oder ein anderes vom Browser
   lesbares Audioformat bis 30 Sekunden und 12 MiB auswählen und **Abspielen** drücken. Die Aufnahme
   bleibt im Browser und wird nicht gespeichert. **Import probehören** öffnet ein eingelesenes
   Sprachprofil ohne Aktivierung. Beim Test eines Mundmodells unter **Korrekturen** verwenden beide
   Seiten dieselbe Mundsteuerung.
2. Beide Ansichten verwenden dieselbe Tonspur. Ist bereits ein anderes Master-Profil aktiv, kannst
   du es anstelle des Standards als Referenz wählen. Für die optionale Windows-Vorschau muss die
   Entwicklungsversion mit `NEXT_PUBLIC_MASTER_PREVIEW=lam` über HTTP auf `betaclaw.localhost`
   laufen und der lokale Sprachdienst verfügbar sein. Über **Windows-Stimmen prüfen** erreichst du
   dann Vorlagen oder bis zu 240 Zeichen eigenen Text. **Sprechen** sendet den Text an den lokalen
   Dienst. **Wiederholen** verwendet dieselbe Tonspur.
3. Liefert die Stimme geeignete Zeitmarken, unter **Lautstelle** etwa M/B/P wählen. Für den Kontext
   sind je Seite 200, 350, 700 oder 1200 ms möglich, begrenzt durch Anfang und Ende des Satzes. Die
   Zeitmarken sind Hörhilfen, keine Messung der Lippensynchronität. Die Mundsteuerung behält den
   Zusammenhang mit dem ganzen Satz.
4. **Blindtest** ordnet die Ansichten zufällig A und B zu. Nach der vollständigen Wiedergabe
   optional eine Notiz ergänzen und **A**, **B** oder **Gleichwertig** wählen. Dann siehst du die
   Zuordnung. **Neu mischen** startet einen neuen Vergleich ohne automatische Wiedergabe. Abgegebene
   Urteile und Notizen bleiben je Master-Persona im Browser. Unter **Blindtest-Protokoll → Als JSON
   exportieren** sicherst du sie als `Blindtest-Protokoll.json` (`betaclaw.creator.blindtest` v1).
   Sie beeinflussen weder Training noch Freigabe.

## Was wird gespeichert?

- Creator speichert den **lokalen Entwurf** pro Master-Persona und Browserursprung automatisch in
  IndexedDB. Dazu gehören die Originale, verfügbare Messungen, Auswahl, Korrekturen, Rollen,
  Lernbereiche, Einstellungen und das zur Vorschau importierte Profil. Beim Wiederöffnen wird ein
  früherer Lauf aus den verfügbaren Messungen neu bewertet. Fehlende Analysen laufen erneut. Ein
  Ansichtswechsel innerhalb der App erhält die Arbeit. Beim Neuladen oder Schließen kann der Browser
  vor laufender oder ungesicherter Arbeit warnen. Warte auf **Lokal gesichert**. Ein Entwurf ist
  keine externe Sicherung.
- **Projekt speichern** (`.bcavatar`, BCA1) enthält vollständige Quelldateien **mit Ton**, auch
  ausgeschlossene Clips, Korrekturen, Rollen, Ausschnitte, ausgewählte Position,
  Trainingseinstellungen sowie gegebenenfalls Name und Einstellungen der Referenz. Privat
  aufbewahren. Beim Öffnen wird neu analysiert. Alte Dateien ohne Einstellungen starten mit
  **Automatisch**. Sichern ist auch vor Abschluss der Analyse möglich. **Letzten Projektstand erneut
  herunterladen** lädt die bereits erzeugte Datei erneut. Für einen neueren Stand noch einmal
  **Projekt speichern** wählen. Unterstützte Browser bieten zusätzlich **Speicherort wählen**.
  Profil und Bericht bei Bedarf separat sichern.
- **Prüfbericht speichern** (`.json`, `betaclaw.creator.report` v1) enthält Einstellungen,
  automatische Versuche, Grenzwerte, Lernanteile, Auswertung und Ablehnungsgründe. Keine Medien,
  Quelldateinamen, Tonspur-Hashes oder Modellgewichte. Clips werden je Gruppe in Importreihenfolge
  ab 1 gezählt. Ausschnitte schließen beide Grenzen ein. Fehler, Streuung und Anteile stehen als
  Bruchteile im JSON, also etwa `0.02` für 2 Punkte. `gainPercent` ist bereits ein Prozentwert.
  Fehlen Lippenschlüsse, ist der zugehörige mittlere absolute Fehler (MAE) `null`, nicht null
  Punkte. Der Bericht lässt sich nicht als Profil öffnen. Er lässt sich nur für dieselben Clips,
  Lernbereiche und Messungen wie beim Training speichern.
- **Trainiertes Profil sichern** oder **Master-Profil sichern** schreibt eine `.bcvoice` (JSON,
  `betaclaw.creator.voice` v1) mit Gewichten und Kanalauswahl. Kein Originalton, keine Stimmkopie,
  keine Reglerwerte. **Profil öffnen** prüft Format, Größe (bis 32 KiB) und Parameter, nicht
  Herkunft oder Qualität. Nur vertraute Dateien aktivieren. Vor dem Ersetzen das bisherige Profil
  sichern.

Das Öffnen einer Datei oder Trainieren allein ändert Master nicht. Erst die Aktion **In Master
aktivieren** bzw. **Profil in Master ersetzen** schreibt das Sprachprofil für die Master-Persona in
`localStorage`.

**Auf Standard zurücksetzen** entfernt das aktive Sprachprofil. Nach dem Ersetzen oder Zurücksetzen
holt **Voriges Profil wiederherstellen** den unmittelbar vorherigen Stand zurück. Das funktioniert
auch nach einem Wechsel zu **Korrekturen** und zurück. Nach dem Neuladen ist die Rücknahme nicht
mehr verfügbar. Wurde das Profil zwischenzeitlich anderswo geändert, schützt Creator den neuen Stand
vor dem Überschreiben.

## Reproduzierbare Kontrolle

`pnpm run test:creator:shaders` kompiliert und verknüpft die GLSL-ES-Programme für Porträt,
Mundmodell und Netz im Docker-Container. Der Test lädt den Compiler aus dem Debian-Archiv
in den temporären Container. Er prüft die Shader-Schnittstellen, keine Bildqualität.

```powershell
pnpm exec vitest run --maxWorkers=1 creatorTraining.test creatorSpeechParity.test creatorSpeechTest.test creatorDraft.test creatorJourney.test
```

Die Tests prüfen unter anderem die automatische Abstimmung, die Steuerung mit Lautmarken, den
Sprechtest und die Wiederherstellung lokaler Entwürfe. Der integrierte Ablauf in
[`creatorJourney.test.tsx`](../tests/unit/components/creatorJourney.test.tsx) ersetzt Tracking und
WebGL, nutzt aber die tatsächliche Regression, Profilverwaltung und Projektlogik. Diese Tests
ersetzen keine Sichtprüfung an echten, freigegebenen Aufnahmen.
