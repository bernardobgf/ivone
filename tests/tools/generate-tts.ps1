# Gera as frases de teste com a voz "Microsoft Maria" (pt-BR) do Windows.
# Uso (na pasta do projeto):
#   powershell -ExecutionPolicy Bypass -File tests/tools/generate-tts.ps1
#   python tests/tools/degrade.py tests/audio/clean tests/audio/mic tests/audio/mic/real-gravacao-robo.wav
# Para adicionar frases, edite tests/audio/phrases.tsv (nome<TAB>frase).
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$dir = Join-Path $root "tests\audio\clean"
New-Item -ItemType Directory -Force $dir | Out-Null
Add-Type -AssemblyName System.Speech
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$lines = Get-Content -Encoding UTF8 (Join-Path $root "tests\audio\phrases.tsv")
foreach ($rate in @(-2, 0, 3)) {
  foreach ($line in $lines) {
    $parts = $line -split "`t"
    if ($parts.Count -lt 2) { continue }
    $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $s.SelectVoice("Microsoft Maria Desktop"); $s.Rate = $rate
    $s.SetOutputToWaveFile((Join-Path $dir "$($parts[0].Trim())@r$rate.wav"), $fmt)
    $s.Speak($parts[1].Trim()); $s.Dispose()
  }
}
Write-Output "Gerados em $dir"
