# Synthetic, isolated Hindsight 1.3.2 only. The optional seed step calls the configured LLM.
# -Distractors adds near-miss documents: same vocabulary and places, other invented names,
# so the measurement shows how ranking degrades as a bank grows. Each corpus size has its
# own bank, so a seed never mixes sizes.
[CmdletBinding()]
param([switch]$Seed, [ValidateRange(0, 2000)][int]$Distractors = 300)
$ErrorActionPreference = 'Stop'
$bank = if ($Distractors -eq 0) { 'bc-synthetic-benchmark-v1' } else { "bc-synthetic-benchmark-v2-d$Distractors" }
$base = "http://127.0.0.1:58889/v1/default/banks/$bank/memories"
$headers = @{ Authorization = 'Bearer synthetic-test-only' }
$examples = @(
  @('Das Labor Moosfink entwickelt in Kiel einen Sensor für salziges Wasser.', 'Wo liegt das Labor Moosfink?', 'Wer entwickelt Meerestechnik?', 'Welches Labor baut Sensoren?', 'Wer forscht in Kiel?', 'Wo wird der Salzgehalt gemessen?'),
  @('Im Projekt Lerchenrot betreut Milena die monatliche Buchhaltung.', 'Wer macht die Buchhaltung?', 'Wer prüft monatlich die Finanzen?', 'Was macht Milena?', 'Wer ist für Lerchenrot zuständig?', 'Welches Projekt hat eine Buchhalterin?'),
  @('Im Hotel Strandkiefer dürfen Gäste ihre Fahrräder im Innenhof abstellen.', 'Wo parke ich mein Rad?', 'Was bietet das Hotel Strandkiefer?', 'Wo ist der Fahrradstellplatz?', 'Was ist im Innenhof erlaubt?', 'Welche Unterkunft hat Platz für Zweiräder?'),
  @('Das Team Nebelhorn bespricht jeden Mittwoch um neun Uhr den Wochenplan.', 'Wann trifft sich Nebelhorn?', 'Wann ist die Wochenplanung?', 'Was passiert mittwochs?', 'Wann findet die Teambesprechung statt?', 'Wer plant um neun Uhr?'),
  @('Tarek bevorzugt zum Frühstück ungesüßten schwarzen Tee.', 'Was trinkt Tarek?', 'Welches Getränk mag er morgens?', 'Wer mag Tee ohne Zucker?', 'Was gibt es zum Frühstück?', 'Welche Vorlieben hat Tarek?'),
  @('Die Bibliothek Blütenpfad ist dienstags wegen Renovierung geschlossen.', 'Wann ist die Bibliothek zu?', 'Warum ist Blütenpfad geschlossen?', 'Wo werden Räume renoviert?', 'Was ist dienstags geschlossen?', 'Wann kann ich keine Bücher ausleihen?'),
  @('Im Waldpark Himmelsbogen gibt es einen Kletterturm für Kinder.', 'Wo können Kinder klettern?', 'Was gibt es im Waldpark?', 'Wo steht der Kletterturm?', 'Was bietet Himmelsbogen?', 'Wo ist der Spielplatz im Wald?'),
  @('Die Gärtnerei Sonnenglas liefert violette Tulpen nach Leipzig.', 'Wer liefert Blumen?', 'Welche Farbe haben die Tulpen?', 'Was liefert Sonnenglas?', 'Wohin gehen die Pflanzen?', 'Was bekommt Leipzig?'),
  @('Die Werkstatt Kupfermond repariert alte mechanische Uhren.', 'Wer repariert Zeitmesser?', 'Was macht die Werkstatt?', 'Was repariert Kupfermond?', 'Wo werden alte Uhren repariert?', 'Wer kennt sich mit Uhrwerken aus?'),
  @('Der Chor Windharfe singt im Dezember im Stadttheater.', 'Wer singt im Theater?', 'Wann tritt Windharfe auf?', 'Welche Veranstaltung ist im Dezember?', 'Wo singt der Chor?', 'Wo findet das Konzert statt?')
)
# One near-miss template per example. {0} is an invented name, {1} a varied detail.
$templates = @(
  @('Das Labor {0} entwickelt in Kiel einen Sensor für {1}.', @('Süßwasser', 'Regenwasser', 'Bodenfeuchte', 'Luftdruck', 'Lichtstärke')),
  @('Im Projekt {0} betreut Milena die {1}.', @('Personalplanung', 'Lagerverwaltung', 'Kundenbetreuung', 'Reiseplanung', 'Gerätewartung')),
  @('Im Hotel {0} dürfen Gäste ihre {1} im Innenhof abstellen.', @('Kinderwagen', 'Koffer', 'Surfbretter', 'Skier', 'Motorräder')),
  @('Das Team {0} bespricht jeden {1} um neun Uhr den Wochenplan.', @('Montag', 'Dienstag', 'Donnerstag', 'Freitag', 'Samstag')),
  @('{0} bevorzugt zum Frühstück {1}.', @('starken Kaffee', 'Orangensaft', 'grünen Tee mit Honig', 'heiße Schokolade', 'Mineralwasser')),
  @('Die Bibliothek {0} ist {1} wegen Renovierung geschlossen.', @('montags', 'mittwochs', 'donnerstags', 'freitags', 'samstags')),
  @('Im Waldpark {0} gibt es {1} für Kinder.', @('eine Rutsche', 'ein Baumhaus', 'einen Barfußpfad', 'eine Seilbahn', 'einen Wasserspielplatz')),
  @('Die Gärtnerei {0} liefert {1} nach Leipzig.', @('gelbe Rosen', 'weiße Lilien', 'rote Nelken', 'blaue Hortensien', 'Kräutertöpfe')),
  @('Die Werkstatt {0} repariert {1}.', @('alte Fahrräder', 'Nähmaschinen', 'Plattenspieler', 'Schreibmaschinen', 'Kaffeemühlen')),
  @('Der Chor {0} singt im {1} im Stadttheater.', @('Januar', 'März', 'Mai', 'Juli', 'Oktober'))
)
$syllables = @('Wald', 'Stein', 'Fels', 'Wind', 'Moor', 'Glut', 'Eis', 'Tau', 'Nord', 'Gold', 'Lind', 'Rabe', 'Sturm', 'Fluss', 'Mohn', 'Erle')
$endings = @('fink', 'horn', 'licht', 'blatt', 'grund', 'feder', 'quell', 'stern', 'bach', 'rose', 'kamm', 'tal', 'see', 'hof', 'mut', 'ruh')
function Get-Distractors([int]$Count) {
  for ($i = 0; $i -lt $Count; $i++) {
    $template = $templates[$i % $templates.Count]
    $slot = [math]::Floor($i / $templates.Count)
    $name = $syllables[$slot % $syllables.Count] + $endings[[math]::Floor($slot / $syllables.Count) % $endings.Count]
    $detail = $template[1][$slot % $template[1].Count]
    @{document_id = "distractor-$i"; content = ($template[0] -f $name, $detail); metadata = @{revision = '1'}}
  }
}
function Invoke-FixturePost([string]$Uri, [hashtable]$Payload) {
  Invoke-RestMethod -Uri $Uri -Method Post -Headers $headers -MaximumRedirection 0 -TimeoutSec 180 -ContentType 'application/json; charset=utf-8' -Body (ConvertTo-Json $Payload -Depth 6)
}
if ($Seed) {
  $items = for ($i=0; $i -lt $examples.Count; $i++) {
    @{document_id="example-$i"; content=$examples[$i][0]; metadata=@{revision='1'}}
  }
  $items = @($items) + @(Get-Distractors $Distractors)
  # Small batches keep each synchronous retain within the request timeout.
  for ($start = 0; $start -lt $items.Count; $start += 25) {
    $batch = @($items[$start..([math]::Min($start + 24, $items.Count - 1))])
    $ack = Invoke-FixturePost $base @{items=$batch; async=$false}
    if (!$ack.success -or $ack.items_count -ne $batch.Count) { throw "Fixture seed failed at item $start" }
  }
}
$unknown = @('Was kostet der Flug nach Kanada?', 'Wann ist mein Zahnarzttermin?', 'Welche Automarke fahre ich?', 'Wo lagert das Ersatzrad?', 'Wann wird der Paketbote kommen?', 'Wo ist der Flughafen?', 'Wie heißt der Pilot?', 'Was steht in meinem Mietvertrag?', 'Welcher Vulkan ist ausgebrochen?', 'Wer hat die Rakete gebaut?')
$measurements = foreach ($prefix in @('', 'Kannst du dich erinnern? ')) {
  for ($i=0; $i -lt $examples.Count; $i++) {
    foreach ($question in $examples[$i][1..5]) {
      $clock = [Diagnostics.Stopwatch]::StartNew()
      $response = Invoke-FixturePost "$base/recall" @{query="$prefix$question"; types=@('world','experience'); budget='mid'; max_tokens=2500}
      $clock.Stop()
      [pscustomobject]@{Expected="example-$i"; Results=$response.results; Ms=$clock.ElapsedMilliseconds}
    }
  }
}
$elapsed = @($measurements.Ms | Sort-Object)
$negative = foreach ($q in $unknown) {
  $response = Invoke-FixturePost "$base/recall" @{query=$q; types=@('world','experience'); budget='mid'; max_tokens=2500}
  ($response.results.scores.reranker | Measure-Object -Maximum).Maximum
}
foreach ($floor in @(0,0.001,0.005,0.01,0.02,0.05,0.1,0.15)) {
  $scores = foreach ($sample in $measurements) {
    $docs = @($sample.Results | Where-Object {$_.scores.reranker -ge $floor} | ForEach-Object document_id | Select-Object -Unique)
    [pscustomobject]@{First=$docs[0] -eq $sample.Expected; Top5=($docs | Select-Object -First 5) -contains $sample.Expected}
  }
  [pscustomobject]@{
    Documents=$examples.Count + $Distractors
    Floor=$floor.ToString('0.000',[cultureinfo]::InvariantCulture)
    Queries=$measurements.Count
    Top1=$scores.Where({$_.First}).Count
    Top5=$scores.Where({$_.Top5}).Count
    Abstained=$negative.Where({$_ -lt $floor}).Count
    P95Ms=$elapsed[[math]::Ceiling(0.95*$elapsed.Count)-1]
  }
}
