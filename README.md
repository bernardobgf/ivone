# KYSONA Backend v2
Node 22+, Express, TypeScript, WebSocket, Groq REST. Sem banco de dados. Windows PowerShell:

```powershell
npm install
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Substitua ROBOT_TOKEN pelo resultado. Opcional: GROQ_API_KEY em https://console.groq.com/keys. Execute `npm run dev`; em outro terminal `npm run simulate`. Digite `Ivone, você está bonita hoje` ou `/touch`. Sem chave, o simulador usa regras locais; áudio real exige Groq. `npm test`, `npm run typecheck`, `npm run build`.

## Protocolo firmware
Conectar a ws://IP_DO_PC:3000/robot com cabeçalho Authorization: Bearer TOKEN. Uma conexão por vez. Enviar continuamente frames binários de exatamente 640 bytes: PCM signed 16-bit little endian, mono 16 kHz, 320 amostras/20ms. INMP441 fornece 24 bits em slots de 32; converter no firmware. Não enviar WAV nem JSON base64. Touch independente: {"type":"touch","pressed":true}. Recebe {"type":"face","emotion":"SHY","durationMs":3500}, reaction (emotion/action/reply) e error. Firmware desenha olhos e boca. O texto reply não é áudio. Responder ping/pong e reconectar com backoff.

## Escuta
Palavra de ativação: **Ivone** (no início, "Ivone, abre o YouTube", ou no fim, "Abre o YouTube, Ivone"). Dizer só "Ivone" deixa o robô ouvindo por 8 s.

Pipeline do áudio no servidor:
1. Filtro passa-alta (90 Hz) em cada frame: remove offset DC do INMP441 e zumbido grave.
2. VAD por energia (não é detector de fala semântico): ruído estimado continuamente (desce rápido, sobe devagar), início quando 5 de 10 frames (100 de 200 ms) ficam 3x acima do ruído, fim após `VAD_SILENCE_MS` (padrão 700 ms) abaixo de 2,5x o ruído. Usa a mediana de 3 frames, então estalos isolados de 20 ms não iniciam nem prolongam frases. Pré-roll de 400 ms, limite de 12 s.
3. Ganho automático (até +24 dB) e limitador suave antes do Whisper; 200 ms de silêncio nas bordas.
4. Filtro de alucinações do Whisper ("Legendas pela comunidade Amara.org", "Obrigado por assistir"...) e de trechos com confiança muito baixa.

O servidor escuta o tempo todo, inclusive enquanto processa: frases ditas durante o processamento entram numa fila (máx. 3, descartadas após 15 s). `VAD_THRESHOLD` é o nível mínimo (RMS após o filtro); o limiar real se adapta ao ruído. Com `DEBUG_AUDIO=true`, o servidor grava em `debug-audio.wav` exatamente o que foi enviado ao Whisper e mostra a confiança de cada trecho.

**Nível do microfone (firmware):** a fala deve chegar ao servidor com RMS entre ~1000 e 8000. Se o log `[VAD] Fala detectada | nivel:` mostrar valores abaixo de ~800 falando a 1 m, aumente o ganho na conversão 24→16 bits do INMP441 (ex.: `amostra32 >> 14` em vez de `>> 16`, saturando em ±32767). Ganho digital no servidor não recupera detalhe que se perdeu no firmware.

Áudio contínuo circula na LAN; trechos detectados são enviados à Groq se configurada. Sem persistência local de áudio/transcrições (exceto `DEBUG_AUDIO`). Ruído e TV podem disparar VAD. Informe pessoas próximas e desligue o microfone quando necessário. Não exponha porta 3000 à internet; WS sem TLS apenas para rede privada confiável. Token não protege contra escuta da rede.

## Fire TV
Opcional: instalar Android platform-tools, habilitar depuração ADB na Fire TV, autorizar computador, executar `adb connect IP:5555`, verificar `adb devices`, configurar FIRE_TV_ADDRESS=IP:5555. Apps/pacotes variam por aparelho. Ações limitadas a lista fixa, nome obrigatório; reconhecimento de nome não é autenticação de voz. Não usar para ações sensíveis. Desabilitar ADB quando não utilizado.

## Limitações
Firmware ainda não incluído; sem TTS, memória persistente, wake word local ou VAD neural. Modelos Groq configuráveis e sujeitos a disponibilidade. Não há garantia de reconhecimento de destinatário da fala. Testar com hardware real antes de uso contínuo.
