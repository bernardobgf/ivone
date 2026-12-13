# KYSONA Backend v2
Node 22+, Express, TypeScript, WebSocket, Groq REST. Sem banco de dados. Windows PowerShell:

```powershell
npm install
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Substitua ROBOT_TOKEN pelo resultado. Opcional: GROQ_API_KEY em https://console.groq.com/keys. Execute `npm run dev`; em outro terminal `npm run simulate`. Digite `Você está bonito hoje` ou `/touch`. Sem chave, o simulador usa regras locais; áudio real exige Groq. `npm test`, `npm run typecheck`, `npm run build`.

## Protocolo firmware
Conectar a ws://IP_DO_PC:3000/robot com cabeçalho Authorization: Bearer TOKEN. Uma conexão por vez. Enviar continuamente frames binários de exatamente 640 bytes: PCM signed 16-bit little endian, mono 16 kHz, 320 amostras/20ms. INMP441 fornece 24 bits em slots de 32; converter no firmware. Não enviar WAV nem JSON base64. Touch independente: {"type":"touch","pressed":true}. Recebe {"type":"face","emotion":"SHY","durationMs":3500}, reaction (emotion/action/reply) e error. Firmware desenha olhos e boca. O texto reply não é áudio. Responder ping/pong e reconectar com backoff.

## Escuta
VAD por RMS no servidor, não é detector de fala semântico. 60ms acima do limiar, pré-roll de até 300ms, 700ms de silêncio final, limite 10s. Ajustar VAD_THRESHOLD com microfone validado. Durante processamento descarta áudio novo; não depende do touch. Áudio contínuo circula na LAN; trechos detectados são enviados à Groq se configurada. Sem persistência local de áudio/transcrições. Ruído e TV podem disparar VAD. Informe pessoas próximas e desligue o microfone quando necessário. Não exponha porta 3000 à internet; WS sem TLS apenas para rede privada confiável. Token não protege contra escuta da rede.

## Fire TV
Opcional: instalar Android platform-tools, habilitar depuração ADB na Fire TV, autorizar computador, executar `adb connect IP:5555`, verificar `adb devices`, configurar FIRE_TV_ADDRESS=IP:5555. Apps/pacotes variam por aparelho. Ações limitadas a lista fixa, nome obrigatório; reconhecimento de nome não é autenticação de voz. Não usar para ações sensíveis. Desabilitar ADB quando não utilizado.

## Limitações
Firmware ainda não incluído; sem TTS, memória persistente, wake word local ou VAD neural. Modelos Groq configuráveis e sujeitos a disponibilidade. Não há garantia de reconhecimento de destinatário da fala. Testar com hardware real antes de uso contínuo.
