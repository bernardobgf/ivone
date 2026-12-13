# KYSONA Backend v2
Node 22+, Express, TypeScript, WebSocket, Groq REST. Sem banco de dados. Windows PowerShell:

```powershell
npm install
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Substitua ROBOT_TOKEN pelo resultado. Opcional: GROQ_API_KEY em https://console.groq.com/keys. Execute `npm run dev`; em outro terminal `npm run simulate`. Digite `Ivone, você está bonita hoje` ou `/touch`. Sem chave, o simulador usa regras locais; áudio real exige Groq. `npm test`, `npm run typecheck`, `npm run build`.

## Protocolo firmware
Firmware em `esp32/esp32.ino` (ESP32 + INMP441 + OLED). Conectar a ws://IP_DO_PC:3000/robot com cabeçalho Authorization: Bearer TOKEN. Se o robô reconectar com uma conexão antiga ainda aberta, o servidor encerra a antiga. Enviar continuamente áudio binário PCM signed 16-bit little endian, mono 16 kHz, em mensagens de 640 bytes (1 frame de 20 ms) ou múltiplos de 640 (lotes de até 25 frames). O firmware `ivone-3` captura o microfone numa tarefa FreeRTOS própria e envia lotes de até 10 frames: com 1 mensagem por frame a rede não acompanhava e só 7–8 de 50 frames/s chegavam, deixando a fala picotada. Não enviar WAV nem JSON base64. Touch independente: {"type":"touch","pressed":true}. Recebe {"type":"face","emotion":"SHY","durationMs":3500}, reaction (emotion/action/reply) e error.

Diagnóstico (opcional, já no firmware): ao conectar envia `{"type":"hello","firmware":"ivone-2","reset":"brownout|poweron|...","micReady":true,"micShift":14,"rssi":-60}` e a cada 5 s `{"type":"status","fps":50,"sentFps":50,"dropped":0,"queueMax":3,"rms":..,"peak":..,"clipped":..,"rawZero":0,"rawStuck":0,"rawDc":..,"i2sErrors":0,"loopMaxMs":..,"sendFail":0,"rssi":..,"heap":..,"uptime":..,"micReady":true}`.

Ajustes no firmware: `MIC_SHIFT 14` (antes `>> 16`, voz 4x mais baixa), limitador suave, `WiFi.setSleep(false)` (o modo economia gera picos de corrente periódicos), reinício automático do I2S se só chegarem zeros por 3 s, e motivo do último reinício (brownout) no Serial.

## Escuta
Palavra de ativação: **Ivone**, no início ("Ivone, abre o YouTube", "Oi Ivone…", "E aí, Ivone…") ou no fim ("Abre o YouTube, Ivone"). Dizer só "Ivone" deixa o robô ouvindo por 8 s, e aí pode falar sem o nome.

Como o Whisper escreve o nome de vários jeitos, a detecção é aproximada: aceita as grafias que apareceram nos testes (Ivone, Ivonne, Yvonne, Iwone, Fivone, Vone, "I vone", "E vone"…) e palavras a 1 letra de "ivone"; recusa Ivonete/Ivonette, ícone, "E você", "E vou", Ivo.

Pipeline:
1. Filtro passa-alta (90 Hz) por frame.
2. VAD por energia: calibração pela mediana (um estalo na conexão não estraga), ruído que desce rápido e sobe devagar, início com 5 de 10 frames 3x acima do ruído, fim após `VAD_SILENCE_MS` abaixo de 2,5x. Mediana de 3 frames ignora estalos de 20 ms. Pré-roll 400 ms, limite 12 s.
3. Ganho automático (até +24 dB) e limitador suave; 200 ms de silêncio nas bordas.
4. Whisper com prompt só com o nome (`WHISPER_PROMPT=Ivone.`). Um prompt com lista de palavras ("Netflix, YouTube, Fire Stick") fazia o Whisper devolver a própria lista quando o áudio era ruim. Eco do prompt, "E aí", "Obrigado.", "Legendas pela comunidade Amara.org" etc. são descartados.
5. Se uma fala curta e clara vier sem o nome e o primeiro resultado for duvidoso, uma segunda tentativa com `STT_FALLBACK_MODEL` (turbo) procura só o nome. Ação vinda da segunda tentativa nunca é executada direto: o robô pede para repetir.
6. Confiança (`alta`/`media`/`baixa`, pelo avg_logprob e no_speech_prob do Whisper). Ações reais na TV exigem confiança média ou alta (alta se o nome foi aproximado); com confiança baixa o robô mostra CURIOUS, responde "Não entendi direito. Pode repetir?" e fica ouvindo 8 s.
7. Comandos aceitam vários jeitos de falar: abre/abriu/coloca/bota/liga/quero ver/vamos assistir + YouTube/Netflix (ou só o nome do app), pausa/dá play/continua/para o vídeo, volta, início/tela inicial, sobe/pra cima, desce, esquerda, direita, ok/seleciona/confirma. "Não abre o Netflix" não abre.

Cada frase registra quanto áudio se perdeu no caminho (`audioPerdido`); acima de 40% ações reais são bloqueadas e o robô pede para repetir.

Quando o áudio chega ruim, o Whisper costuma escrever "Ivone" como "E aí" ou "E vou". Com fala clara, essas grafias (`WAKE_ALIASES`) sozinhas acordam o robô; seguidas de um comando de TV ("E aí, abre o Netflix") o robô pede para repetir e fica ouvindo, sem executar nada. Nomes de apps mal escritos ("Metflix", "Iutubi") também são reconhecidos.

O servidor escuta o tempo todo: frases ditas durante o processamento entram numa fila (máx. 3, descartadas após 15 s).

## Logs e depuração
Log normal: uma linha por frase, por exemplo `20:34:34.377 INFO  [#1] ouvi "Ivone abriu Netflix." -> ACAO NETFLIX  nome=Ivone conf=alta fala=2.6s voz=baixa`. Campos extras só aparecem quando importam: `perdido=86%` (áudio que não chegou do ESP32), `voz=baixa`, `nome=~e ai` (nome aproximado). Problemas do microfone (`[MIC]`) aparecem só quando surgem, são lembrados a cada 5 min e avisam quando somem. `LOG_LEVEL=debug` mostra cada etapa (VAD, trechos do Whisper, decisão, expressões, nível do microfone a cada 5 s).

`DEBUG_AUDIO=true` grava cada frase em `debug/` (`.wav` exatamente como foi ao Whisper + `.json` com VAD, transcrição, decisão e tempos) e guarda só as últimas 10 (`DEBUG_AUDIO_KEEP`). Não muda o nível do log.

## Diagnóstico do microfone
O servidor analisa o áudio que chega e o status do firmware e avisa (só quando o problema aparece ou some; `GET /health` mostra o estado atual em `microphone`):

| Código | O que indica | Verificar |
|---|---|---|
| SEM_SINAL | só zeros | VDD 3.3V e GND do INMP441, fio SD, L/R no GND, mic queimado |
| TRAVADO | valor fixo | fios SCK/WS, SD em curto |
| MUDO | sinal quase nulo | tensão baixa no mic, mic danificado, conversão de bits |
| SATURADO | áudio no limite | MIC_SHIFT pequeno demais, bits desalinhados |
| QUEDAS | buracos de zeros | mau contato (jumpers/protoboard) |
| REPETIDO | frames iguais | firmware reenviando buffer |
| INTERFERENCIA | estalos periódicos | Wi-Fi puxando corrente: capacitor 100nF + 10µF no VDD do mic, fios curtos, boa fonte |
| RUIDO_ALTO | ruído de fundo alto | TV/ventilador ou ruído elétrico |
| FRAMES / REDE | menos de 50 frames/s chegando (fala picotada) | firmware antigo (envio 1 frame por vez), Wi-Fi fraco |
| I2S_LENTO | o próprio microfone entrega menos de 50 frames/s | SAMPLE_RATE, fios SCK/WS, tarefa de áudio |
| AUDIO_DESCARTADO | fila do ESP32 cheia | rede não acompanha |
| BROWNOUT | ESP32 reiniciou por queda de tensão | fonte/cabo USB, capacitor 100–470µF |
| LOOP_LENTO, I2S, WIFI_FRACO, ENVIO | status do firmware | ver mensagem no log |

A gravação real do robô (`tests/audio/mic/real-gravacao-robo.wav`) mostra INTERFERENCIA a cada ~60 ms e voz chegando com RMS ~500 (abafada: só ~2% da energia acima de 1,6 kHz). Com esse sinal o Whisper confunde "Ivone" com "E aí"/"E vou"; o servidor compensa parte, mas a correção definitiva é no hardware/firmware.

## Testes
- `npm test`: testes sem rede (VAD em todo o corpus de áudio, nome, comandos, confiança, decisão, diagnóstico do microfone).
- `npm run replay -- tests/audio/mic`: pipeline completo com a Groq nas gravações de teste, comparando com `tests/audio/phrases.tsv`. Também aceita `debug` (gravações do servidor), `--filtro=`, `--sem-stt`, `--verbose`.
- `npm run diagnose -- arquivo.wav`: só o diagnóstico do microfone e o VAD.
- `tests/audio/clean`: frases sintéticas (voz Maria do Windows, `tests/tools/generate-tts.ps1`). `tests/audio/mic`: as mesmas, degradadas como o microfone do robô (`tests/tools/degrade.py`). `tests/audio/abafado`: pior caso, sem agudos.
- Para transformar um erro real em teste: copie o `.wav` de `debug/` para `tests/audio/mic` e adicione a frase falada em `tests/audio/phrases.tsv`.

Privacidade: áudio contínuo circula na LAN; trechos detectados são enviados à Groq. Sem persistência local (exceto `DEBUG_AUDIO`). Não exponha a porta 3000 à internet; WS sem TLS apenas para rede privada confiável.

## Fire TV
Opcional: instalar Android platform-tools, habilitar depuração ADB na Fire TV, autorizar computador, executar `adb connect IP:5555`, verificar `adb devices`, configurar FIRE_TV_ADDRESS=IP:5555. Apps/pacotes variam por aparelho. Ações limitadas a lista fixa, nome obrigatório; reconhecimento de nome não é autenticação de voz. Não usar para ações sensíveis. Desabilitar ADB quando não utilizado.

## Limitações
Sem TTS, memória persistente, wake word local (o nome depende do Whisper) ou VAD neural. Modelos Groq configuráveis e sujeitos a disponibilidade. Não há garantia de reconhecimento de destinatário da fala. Testar com hardware real antes de uso contínuo.
