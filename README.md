# KYSONA Backend v2
Node 22+, Express, TypeScript, WebSocket, Groq REST. Sem banco de dados. Windows PowerShell:

```powershell
npm install
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Substitua ROBOT_TOKEN pelo resultado. Opcional: GROQ_API_KEY em https://console.groq.com/keys. Execute `npm run dev`; em outro terminal `npm run simulate`. Digite `Ivone, você está bonita hoje` ou `/touch`. Sem chave, o simulador usa regras locais; áudio real exige Groq. `npm test`, `npm run typecheck`, `npm run build`.

## Protocolo firmware
Firmware em `esp32/esp32.ino` (`ivone-4`: ESP32-C3 SuperMini + INMP441 + TFT ST7789 1.54" 240×240 com rosto rosa + toque TTP223; pinos e modelo da tela no topo do arquivo: `DISPLAY_ST7789_240x240` (padrão), `_240x320`, `_172x320`, `_170x320`, `_135x240`, `_76x284`, `DISPLAY_ILI9341_240x320` (biblioteca "Adafruit ILI9341") ou `DISPLAY_ST7735_128x160`, mais `DISPLAY_ROTATION` e `DISPLAY_INVERT`; ao ligar, a tela pisca vermelho/verde/azul e o Serial mostra `[TELA] modelo, tamanho`; Arduino IDE: "USB CDC On Boot: Enabled", "Partition Scheme: Huge APP"; bibliotecas Adafruit ST7735 and ST7789, Adafruit GFX, WebSockets, ArduinoJson). Conectar a ws://IP_DO_PC:3000/robot com cabeçalho Authorization: Bearer TOKEN. Se o robô reconectar com uma conexão antiga ainda aberta, o servidor encerra a antiga. Enviar continuamente áudio binário PCM signed 16-bit little endian, mono 16 kHz, em mensagens de 640 bytes (1 frame de 20 ms) ou múltiplos de 640 (lotes de até 25 frames). O firmware `ivone-3` captura o microfone numa tarefa FreeRTOS própria e envia lotes de até 10 frames: com 1 mensagem por frame a rede não acompanhava e só 7–8 de 50 frames/s chegavam, deixando a fala picotada. Não enviar WAV nem JSON base64. Touch independente: {"type":"touch","pressed":true}. Recebe {"type":"face","emotion":"SHY","durationMs":3500}, reaction (emotion/action/reply) e error.

Diagnóstico (opcional, já no firmware): ao conectar envia `{"type":"hello","firmware":"ivone-2","reset":"brownout|poweron|...","micReady":true,"micShift":14,"rssi":-60}` e a cada 5 s `{"type":"status","fps":50,"sentFps":50,"dropped":0,"queueMax":3,"rms":..,"peak":..,"clipped":..,"rawZero":0,"rawStuck":0,"rawDc":..,"i2sErrors":0,"loopMaxMs":..,"sendFail":0,"rssi":..,"heap":..,"uptime":..,"micReady":true}`.

Ajustes no firmware: `MIC_SHIFT 14` (antes `>> 16`, voz 4x mais baixa), limitador suave, `WiFi.setSleep(false)` (o modo economia gera picos de corrente periódicos), reinício automático do I2S se só chegarem zeros por 3 s, e motivo do último reinício (brownout) no Serial.

## Desligar a TV (não só a Fire TV)
"Desliga a TV" manda `KEYCODE_TV_POWER` (pede à TV, pelo HDMI-CEC, que desligue) e depois `KEYCODE_SLEEP` (Fire TV dorme). Cada TV responde diferente: rode `npm run tv -- testar-desligar`, olhe a TV em cada um dos 4 testes e ponha o que funcionou em `TV_POWER_OFF` no `.env`. Precisa do HDMI-CEC ligado na Fire TV **e** na TV (Samsung Anynet+, LG SimpLink, Sony Bravia Sync, Philips EasyLink, TCL T-Link). Se nenhum funcionar, a TV não aceita desligar pelo HDMI: a saída é um LED infravermelho no ESP32.

## Toque (TTP223)
- **1 toque:** liga/desliga o robô. Desligado: tela apagada e microfone sem enviar nada (o servidor registra "Desligado pelo toque" e não reclama da falta de áudio).
- **2 toques:** uma cara diferente a cada vez (apaixonada, surpresa, tímida, feliz, curiosa, brava) por 3 s.
- **Segurar ~1 s:** carinho (cara apaixonada).
- O pino é lido por interrupção: nenhum toque se perde, mesmo com o robô desenhando a tela. O 1 toque é confirmado 300 ms depois (tempo para o 2º); 2 toques e carinho respondem na hora. Ajustes no topo do `esp32.ino`: `TOUCH_DOUBLE_MS`, `TOUCH_LONG_MS`, `TOUCH_MIN_MS`.
- Na caixa 3D: sensor colado por dentro da parede (até 2-3 mm, sem ar no meio). Pouco sensível: fita de cobre/alumínio na parede encostando no sensor. Sensível demais: capacitor de 10-30 pF no pad "C" do TTP223.
- Luz da tela apagando de verdade: ligue o BLK num pino livre (ex.: 20) e ponha `TFT_BL 20`.

## Ouvir de longe
`VAD_DISTANCE=longe` (padrão) baixa o limiar de início de fala para metade e usa 2,3× o ruído (antes 3×): a voz a 3-5 m é detectada. Se a TV disparar muitas frases, use `normal` ou `perto`. No firmware, aponte o furo do INMP441 para a sala, longe do ventilador/alto-falante, e com fios curtos.

## Entendimento
- Comando de uma palavra ("Ivone, sobe") é o que o Whisper mais erra ("sobe" virava "Flávia" ou "sua avó"). Quando o nome é ouvido e o resto (1 a 3 palavras) não vira comando, o áudio é transcrito de novo com os comandos curtos como dica: nas gravações de teste os erros desse tipo foram corrigidos.
- Confusões comuns são corrigidas antes de entender o comando ("causa o vídeo" → pausa, "sob" → sobe, "net flix" → Netflix, nome repetido).
- Limite da Groq (10 transcrições/min por modelo): o robô conta os pedidos, troca de modelo na hora quando um bate no limite (antes esperava ~6 s) e não faz a transcrição antecipada quando está perto dele.

## Resposta rápida
- Transcrição antecipada: numa pausa de 300 ms o áudio já vai ao Whisper; se a pessoa não voltar a falar, a frase termina 400 ms depois com o resultado pronto (teste: de ~600 ms para ~10 ms entre o fim da frase e a decisão).
- A conexão com a Groq é reaberta quando a fala começa (parada, ela fecha em ~4 s e reabrir custava ~350 ms por frase).
- Fim da frase com 600 ms de silêncio (antes 700) e transcrição antecipada a partir de 240 ms.
- O rosto "ouvindo" aparece assim que o nome é reconhecido, antes do fim da frase.
- Se a cota diária de um modelo do Whisper acabar (2000 pedidos/dia no plano grátis), o robô passa a usar o outro sozinho.
- A segunda tentativa (outro modelo) começa junto com a primeira quando pode ser necessária.
- A reação aparece no robô antes do comando chegar à TV; se a TV falhar, o robô corrige para triste.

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

## Pipocos
Quando frames de 20 ms se perdem, cada emenda vira um estalo. O servidor compara cada frame com a continuação prevista do anterior e desfaz degraus anormais com uma rampa de 3 ms (gravação real: salto nas emendas caiu de 219 para 40; áudio contínuo passa intacto). Mais de 2 emendas/s geram o alerta `PIPOCOS`. Isso tira o estalo, mas não recupera a fala que não chegou: a correção de verdade é o firmware `ivone-3` sem perdas.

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
1. Instale o [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools), extraia em `C:\platform-tools` (`ADB_PATH=C:/platform-tools/adb.exe`).
2. Na Fire TV: Configurações > Minha Fire TV > Opções do desenvolvedor > Depuração ADB = ligada. O IP fica em Minha Fire TV > Sobre > Rede (`FIRE_TV_ADDRESS=IP:5555`).
3. `FIRE_TV_ENABLED=true` no `.env`. Com `false` os comandos são só reconhecidos e nada vai para a TV (o servidor avisa isso ao iniciar).
4. `npm run tv -- status`: na primeira vez aceite "Permitir depuração" na tela da TV (marque "Sempre permitir").
5. `npm run tv -- netflix` (ou `todas`) testa as ações sem falar com o robô.

O servidor conecta sozinho, confere a TV a cada minuto (loga só mudanças), reconecta se ela dormir/reiniciar e tenta o comando de novo. Apps são abertos pelo pacote instalado (Netflix `com.netflix.ninja`; YouTube `com.amazon.firetv.youtube` ou `com.google.android.youtube.tv`) com a categoria `LEANBACK_LAUNCHER` da Fire TV (o antigo `-c LAUNCHER` podia não abrir nada sem dar erro); antes a TV é acordada e depois o servidor confere se o app ficou na tela. Erros viram causa + solução (ADB ausente, TV não autorizada, TV desligada/IP errado, app não instalado).

| Ação | Exemplos |
|---|---|
| Apps (NETFLIX, YOUTUBE, OPEN_APP) | "abre o Netflix", "coloca a Disney", "Globoplay", "abre o Prime Video", "abre o app do Telecine". Catálogo em `src/apps.ts` (Netflix, YouTube, YouTube Kids, Prime Video, Disney+, Max, Globoplay, Paramount+, Apple TV, Spotify, Deezer, Amazon Music, Twitch, Pluto TV, Crunchyroll, Tubi, Plex, Kodi, VLC, Mubi, Claro TV+, Telecine, navegador, loja, configurações); outros apps instalados são achados pelo nome do pacote |
| YOUTUBE_SEARCH | "procura receita de bolo no YouTube" (tela de busca); "toca o vídeo do gato caindo", "coloca a música Evidências" (toca o primeiro vídeo direto com `YOUTUBE_API_KEY`; sem chave abre a busca) |
| REWIND / FAST_FORWARD | "volta 30 segundos", "avança 2 minutos" (toques de 10 s) |
| SLEEP_TIMER / CANCEL_TIMER | "desliga a TV em 30 minutos", "daqui a uma hora e meia", "cancela o timer" |
| REPEAT | "de novo", "mais" (repete o último comando de TV) |
| TIME / DATE | "que horas são?", "que dia é hoje?" (resposta na tela do robô) |
| POWER_ON / POWER_OFF | "liga a TV", "desliga a televisão": acorda/adormece a Fire TV e liga/desliga a TV pelo HDMI-CEC (ative "Controle de dispositivos HDMI CEC" na Fire TV; `npm run tv -- status` mostra se está ligado) |
| VOLUME_UP / VOLUME_DOWN / MUTE | "aumenta o volume 3 vezes", "tá muito alto", "tira o som" |
| Mídia | "pausa", "próximo episódio", "avança", "volta um pouco", "liga a legenda" |
| Navegação | "tela inicial", "volta", "menu", "desce três vezes", "ok", "canal +" |

Frases fora das regras ("dá uma segurada no filme", "bota aquele app de anime") são interpretadas pela IA (~0,4 s) e só viram ação com certeza alta. Depois de um comando o robô continua ouvindo 10 s sem precisar do nome ("mais alto", "de novo"). Nome ouvido aproximado no começo da frase com confiança média agora executa (antes pedia para repetir).

Velocidade: um `adb shell` fica aberto e recebe as teclas direto (sem abrir um processo por comando), a conexão é mantida a cada 20 s, a activity de cada app é resolvida uma vez e aberta com `am start -n`, e repetições vão numa única chamada (`input keyevent 24 24 24`).

Ações limitadas a essa lista, nome obrigatório; reconhecimento de nome não é autenticação de voz. Não usar para ações sensíveis. Desabilitar ADB quando não utilizado.

## Limitações
Sem TTS, memória persistente, wake word local (o nome depende do Whisper) ou VAD neural. Modelos Groq configuráveis e sujeitos a disponibilidade. Não há garantia de reconhecimento de destinatário da fala. Testar com hardware real antes de uso contínuo.
