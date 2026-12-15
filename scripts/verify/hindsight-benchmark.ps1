# Synthetic, isolated Hindsight 1.3.2 only. The optional seed step calls the configured LLM.
[CmdletBinding()]
param([switch]$Seed)
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:58889/v1/default/banks/bc-synthetic-benchmark-v1/memories'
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
function Invoke-FixturePost([string]$Uri, [hashtable]$Payload) {
  Invoke-RestMethod -Uri $Uri -Method Post -Headers $headers -MaximumRedirection 0 -TimeoutSec 180 -ContentType 'application/json; charset=utf-8' -Body (ConvertTo-Json $Payload -Depth 6)
}
if ($Seed) {
  $items = for ($i=0; $i -lt $examples.Count; $i++) {
    @{document_id="example-$i"; content=$examples[$i][0]; metadata=@{revision='1'}}
  }
  $ack = Invoke-FixturePost $base @{items=$items; async=$false}
  if (!$ack.success -or $ack.items_count -ne $examples.Count) { throw 'Fixture seed failed' }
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
    Floor=$floor.ToString('0.000',[cultureinfo]::InvariantCulture)
    Queries=$measurements.Count
    Top1=$scores.Where({$_.First}).Count
    Top5=$scores.Where({$_.Top5}).Count
    Abstained=$negative.Where({$_ -lt $floor}).Count
    P95Ms=$elapsed[[math]::Ceiling(0.95*$elapsed.Count)-1]
  }
}
