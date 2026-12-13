
#include <WiFi.h>
#include <WebSocketsClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <ESP_I2S.h>
#include <math.h>
#include <esp_system.h>

// ==========================================
// CONFIGURACOES
// ==========================================

const char* WIFI_SSID = "Ulysses_2.4";
const char* WIFI_PASSWORD = "ocalahoma200";

const char* SERVER_IP = "192.168.100.18";
const uint16_t SERVER_PORT = 3000;

const char* ROBOT_TOKEN = "171b7080b7b1178df6172f4b1f97999de18ab581d5502ed8eb6a1326b0335a46";

// ==========================================
// PINOS
// ==========================================

#define OLED_SDA 10
#define OLED_SCL 9
#define TOUCH_PIN 7

#define MIC_SCK 4
#define MIC_WS 5
#define MIC_SD 6

#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_ADDRESS 0x3C

#define SAMPLE_RATE 16000
#define AUDIO_SAMPLES 320

// O INMP441 entrega 24 bits alinhados a esquerda em 32 bits.
// >> 16 (antigo) jogava fora ~2 bits uteis: a voz chegava com RMS ~500.
// >> 14 deixa a voz 4x mais alta. Se o log mostrar "Saturacao" alta
// falando normal, use 15; se a voz continuar baixa, use 13.
#define MIC_SHIFT 14
#define MIC_GAIN 1.0f

// Envio em lotes: varios frames de 20 ms por mensagem WebSocket.
// Um envio por frame (50/s) travava a rede e so 7-8 frames/s chegavam
// ao servidor: a fala chegava picotada e o Whisper ouvia "E ai".
#define AUDIO_QUEUE_FRAMES 50   // 1 s de folga se a rede engasgar
#define MAX_FRAMES_PER_SEND 10  // ate 200 ms por mensagem (6400 bytes)

#define FIRMWARE_VERSION "ivone-3"
#define STATUS_INTERVAL_MS 5000

// ==========================================
// OBJETOS E ESTADOS
// ==========================================

Adafruit_SSD1306 display(
    SCREEN_WIDTH,
    SCREEN_HEIGHT,
    &Wire,
    -1
);

WebSocketsClient webSocket;
I2SClass microphone;

String authorization;
String serialBuffer;
String currentEmotion = "IDLE";

bool backendConnected = false;
bool wifiConnected = false;
bool lastTouch = false;
bool blinking = false;
bool microphoneReady = false;

unsigned long lastFrame = 0;
unsigned long lastWiFiAttempt = 0;
unsigned long nextBlink = 0;
unsigned long blinkStarted = 0;
unsigned long lastAudioLog = 0;
unsigned long lastStatus = 0;
unsigned long lastMicRestart = 0;
unsigned long lastFrameDone = 0;
unsigned long lastLoopAt = 0;

// Diagnostico do microfone (zerado a cada status). Escritos pela
// tarefa de audio e lidos pelo loop: valores aproximados bastam.
volatile uint32_t diagFrames = 0;       // frames lidos do I2S
volatile uint32_t diagSentFrames = 0;   // frames enviados ao servidor
volatile uint32_t diagSends = 0;        // mensagens enviadas
volatile uint32_t diagDropped = 0;      // frames perdidos (fila cheia)
volatile uint32_t diagQueueMax = 0;     // maior fila vista
volatile uint32_t diagRawZeroFrames = 0;
volatile uint32_t diagRawStuckFrames = 0;
volatile uint32_t diagLateFrames = 0;
volatile uint32_t diagSendFail = 0;
volatile uint32_t diagClipped = 0;
volatile uint32_t diagLoopMaxMs = 0;
volatile int64_t diagRawDcSum = 0;
volatile uint64_t diagSumSquares = 0;
volatile int32_t diagPeak = 0;
volatile uint32_t zeroStreakFrames = 0;

struct AudioFrame {
    int16_t samples[AUDIO_SAMPLES];
};

QueueHandle_t audioQueue = nullptr;
TaskHandle_t audioTaskHandle = nullptr;

uint8_t sendBuffer[AUDIO_SAMPLES * 2 * MAX_FRAMES_PER_SEND];

// ==========================================
// EXPRESSOES FACIAIS
// ==========================================

void drawNormalEyes() {
    display.fillRoundRect(
        20, 21, 32, 25, 8, SSD1306_WHITE
    );

    display.fillRoundRect(
        76, 21, 32, 25, 8, SSD1306_WHITE
    );
}

void drawClosedEyes() {
    display.fillRoundRect(
        20, 34, 32, 4, 2, SSD1306_WHITE
    );

    display.fillRoundRect(
        76, 34, 32, 4, 2, SSD1306_WHITE
    );
}

void drawSmile() {
    for (int r = 7; r <= 9; r++) {
        display.drawCircleHelper(
            64, 49, r, 12, SSD1306_WHITE
        );
    }
}

void drawSadMouth() {
    for (int r = 7; r <= 9; r++) {
        display.drawCircleHelper(
            64, 61, r, 3, SSD1306_WHITE
        );
    }
}

void drawNeutralMouth() {
    display.fillRoundRect(
        59, 53, 10, 3, 1, SSD1306_WHITE
    );
}

void drawHappyEyes() {
    for (int r = 11; r <= 14; r++) {

        display.drawCircleHelper(
            36, 39, r, 3, SSD1306_WHITE
        );

        display.drawCircleHelper(
            92, 39, r, 3, SSD1306_WHITE
        );
    }
}

void drawHeart(int x, int y) {

    display.fillCircle(
        x - 7, y, 8, SSD1306_WHITE
    );

    display.fillCircle(
        x + 7, y, 8, SSD1306_WHITE
    );

    display.fillTriangle(
        x - 15, y + 2,
        x + 15, y + 2,
        x, y + 20,
        SSD1306_WHITE
    );
}

// ==========================================
// RENDERIZACAO DO ROSTO
// ==========================================

void renderFace() {

    display.clearDisplay();

    if (currentEmotion == "HAPPY") {

        drawHappyEyes();
        drawSmile();

    } else if (currentEmotion == "SAD") {

        drawNormalEyes();

        display.fillTriangle(
            20, 21,
            52, 21,
            20, 33,
            SSD1306_BLACK
        );

        display.fillTriangle(
            76, 21,
            108, 21,
            108, 33,
            SSD1306_BLACK
        );

        drawSadMouth();

    } else if (currentEmotion == "ANGRY") {

        drawNormalEyes();

        display.fillTriangle(
            20, 21,
            52, 21,
            52, 35,
            SSD1306_BLACK
        );

        display.fillTriangle(
            76, 21,
            108, 21,
            76, 35,
            SSD1306_BLACK
        );

        drawSadMouth();

    } else if (currentEmotion == "LOVE") {

        drawHeart(36, 27);
        drawHeart(92, 27);
        drawSmile();

    } else if (currentEmotion == "SHY") {

        drawHappyEyes();

        display.fillRoundRect(
            10, 43, 12, 4, 2, SSD1306_WHITE
        );

        display.fillRoundRect(
            106, 43, 12, 4, 2, SSD1306_WHITE
        );

        drawSmile();

    } else if (currentEmotion == "SURPRISED") {

        display.fillRoundRect(
            23, 17, 26, 32, 10, SSD1306_WHITE
        );

        display.fillRoundRect(
            79, 17, 26, 32, 10, SSD1306_WHITE
        );

        display.drawCircle(
            64, 56, 5, SSD1306_WHITE
        );

    } else if (currentEmotion == "CURIOUS") {

        display.fillRoundRect(
            20, 20, 32, 29, 8, SSD1306_WHITE
        );

        display.fillRoundRect(
            76, 27, 32, 19, 8, SSD1306_WHITE
        );

        drawNeutralMouth();

    } else if (currentEmotion == "SLEEPY") {

        drawClosedEyes();
        drawNeutralMouth();

    } else if (currentEmotion == "LISTENING") {

        drawNormalEyes();

        display.drawCircle(
            64, 55, 4, SSD1306_WHITE
        );

    } else if (currentEmotion == "THINKING") {

        drawNormalEyes();

        int activeDot = (millis() / 250) % 3;

        for (int i = 0; i < 3; i++) {

            int radius = (i == activeDot) ? 3 : 1;

            display.fillCircle(
                54 + i * 10,
                55,
                radius,
                SSD1306_WHITE
            );
        }

    } else if (currentEmotion == "ERROR") {

        display.drawLine(
            23, 23, 49, 45, SSD1306_WHITE
        );

        display.drawLine(
            49, 23, 23, 45, SSD1306_WHITE
        );

        display.drawLine(
            79, 23, 105, 45, SSD1306_WHITE
        );

        display.drawLine(
            105, 23, 79, 45, SSD1306_WHITE
        );

        drawSadMouth();

    } else {

        if (blinking) {
            drawClosedEyes();
        } else {
            drawNormalEyes();
        }

        drawNeutralMouth();
    }

    // Desativa a faixa amarela do OLED.

    display.fillRect(
        0, 0, 128, 16, SSD1306_BLACK
    );

    display.display();
}

// ==========================================
// PISCADAS AUTOMATICAS
// ==========================================

void updateBlink() {

    unsigned long now = millis();

    if (currentEmotion != "IDLE") {
        blinking = false;
        return;
    }

    if (!blinking && now >= nextBlink) {

        blinking = true;
        blinkStarted = now;
    }

    if (blinking && now - blinkStarted >= 150) {

        blinking = false;
        nextBlink = now + random(2500, 5500);
    }
}

// ==========================================
// INICIALIZACAO DO MICROFONE
// ==========================================

void setupMicrophone() {

    Serial0.println("Iniciando microfone INMP441...");

    microphone.setPins(
        MIC_SCK,
        MIC_WS,
        -1,
        MIC_SD
    );

    microphoneReady = microphone.begin(
        I2S_MODE_STD,
        SAMPLE_RATE,
        I2S_DATA_BIT_WIDTH_32BIT,
        I2S_SLOT_MODE_MONO,
        I2S_STD_SLOT_LEFT
    );

    if (!microphoneReady) {

        Serial0.println(
            "Erro ao iniciar microfone!"
        );

        return;
    }

    // A tarefa de audio espera ate 100 ms por dados do I2S.
    microphone.setTimeout(100);

    Serial0.println(
        "Microfone INMP441 iniciado!"
    );
}

// ==========================================
// CAPTURA E TRANSMISSAO DE AUDIO
// ==========================================


const char* resetReasonText() {
    switch (esp_reset_reason()) {
        case ESP_RST_POWERON: return "poweron";
        case ESP_RST_BROWNOUT: return "brownout";
        case ESP_RST_PANIC: return "panic";
        case ESP_RST_INT_WDT:
        case ESP_RST_TASK_WDT:
        case ESP_RST_WDT: return "watchdog";
        case ESP_RST_SW: return "software";
        case ESP_RST_DEEPSLEEP: return "deepsleep";
        case ESP_RST_EXT: return "external";
        default: return "other";
    }
}

// Reinicia o I2S quando so chegam zeros (falha de energia momentanea,
// mau contato). No maximo uma vez a cada 30 s.
void restartMicrophoneIfDead() {
    if (zeroStreakFrames < 150) return; // 3 s so com zeros
    if (millis() - lastMicRestart < 30000) return;

    lastMicRestart = millis();
    zeroStreakFrames = 0;

    Serial0.println(
        "MICROFONE SEM SINAL (so zeros): verifique VDD 3.3V, GND, SD e L/R. Reiniciando I2S..."
    );

    microphone.end();
    delay(10);
    setupMicrophone();
}

// Converte um bloco do I2S em PCM 16 bits e atualiza o diagnostico.
void processFrame(const int32_t* rawAudio, AudioFrame& out) {

    static float previousInput = 0.0f;
    static float previousOutput = 0.0f;
    static unsigned int framesPerSecond = 0;

    const float HIGH_PASS = 0.97f;

    framesPerSecond++;
    diagFrames++;

    // Um frame deveria ficar pronto a cada 20 ms.
    unsigned long now = millis();
    if (lastFrameDone && now - lastFrameDone > 45) {
        diagLateFrames++;
    }
    lastFrameDone = now;

    int64_t sum = 0;
    int32_t peak = 0;
    int clipped = 0;

    // Diagnostico do sinal bruto (antes de qualquer filtro).
    int rawZeros = 0;
    bool rawStuck = true;
    int64_t rawSum = 0;

    for (int i = 0; i < AUDIO_SAMPLES; i++) {

        int32_t raw = rawAudio[i];
        if (raw == 0) rawZeros++;
        if (raw != rawAudio[0]) rawStuck = false;
        rawSum += (raw >> 8); // amostra de 24 bits

        // Converte I2S de 32 bits para PCM 16 bits.
        float input = (float)(raw >> MIC_SHIFT);

        // Remove DC e reduz frequencias graves.
        float filtered =
            input - previousInput
            + HIGH_PASS * previousOutput;

        previousInput = input;
        previousOutput = filtered;

        float amplified = filtered * MIC_GAIN;

        // Limitador suave: evita o estalo do corte seco.
        const float KNEE = 24000.0f;
        float magnitude = fabsf(amplified);
        if (magnitude > KNEE) {
            float room = 32767.0f - KNEE;
            float soft = KNEE + room * tanhf((magnitude - KNEE) / room);
            amplified = amplified < 0 ? -soft : soft;
        }

        if (magnitude >= 32767.0f) {
            clipped++;
        }

        int32_t sample = constrain(
            (int32_t)amplified,
            -32768,
            32767
        );

        out.samples[i] = (int16_t)sample;

        int32_t amplitude = abs(sample);

        sum += (int64_t)sample * sample;

        if (amplitude > peak) {
            peak = amplitude;
        }
    }

    if (rawZeros == AUDIO_SAMPLES) {
        diagRawZeroFrames++;
        zeroStreakFrames++;
    } else {
        zeroStreakFrames = 0;
        if (rawStuck) diagRawStuckFrames++;
    }

    diagRawDcSum += rawSum / AUDIO_SAMPLES;
    diagSumSquares += (uint64_t)(sum / AUDIO_SAMPLES);
    diagClipped += clipped;
    if (peak > diagPeak) diagPeak = peak;

    if (millis() - lastAudioLog >= 1000) {

        lastAudioLog = millis();

        int rms = sqrt((double)sum / AUDIO_SAMPLES);

        Serial0.print("Microfone RMS: ");
        Serial0.print(rms);

        Serial0.print(" | Pico: ");
        Serial0.print(peak);

        Serial0.print(" | Saturacao: ");
        Serial0.print(clipped);

        Serial0.print("/");
        Serial0.print(AUDIO_SAMPLES);

        Serial0.print(" | Lidos/s: ");
        Serial0.print(framesPerSecond);

        Serial0.print(" | Fila: ");
        Serial0.print(audioQueue ? uxQueueMessagesWaiting(audioQueue) : 0);

        Serial0.print(" | Bruto zero: ");
        Serial0.print(rawZeros);

        Serial0.print(" | DC24: ");
        Serial0.println((long)(rawSum / AUDIO_SAMPLES));

        if (rawZeros == AUDIO_SAMPLES) {
            Serial0.println(
                "ALERTA: microfone lendo so zeros (sem energia, SD solto ou L/R errado)."
            );
        } else if (rawStuck) {
            Serial0.println(
                "ALERTA: microfone com valor fixo (SCK/WS soltos ou SD em curto)."
            );
        }

        framesPerSecond = 0;
    }
}

// Tarefa dedicada: le o microfone sem parar, independente do OLED,
// do Wi-Fi e do envio. Os frames vao para uma fila; o loop envia.
void audioTask(void* parameter) {

    static int32_t rawAudio[AUDIO_SAMPLES];
    static AudioFrame frame;
    static AudioFrame discarded;

    for (;;) {

        if (!microphoneReady) {
            vTaskDelay(pdMS_TO_TICKS(100));
            continue;
        }

        size_t got = 0;

        while (got < sizeof(rawAudio) && microphoneReady) {
            size_t n = microphone.readBytes(
                ((char*)rawAudio) + got,
                sizeof(rawAudio) - got
            );

            if (n == 0) {
                // 100 ms sem dados: clock do I2S parado?
                diagLateFrames++;
                vTaskDelay(1);
            }

            got += n;
        }

        if (got < sizeof(rawAudio)) continue;

        processFrame(rawAudio, frame);

        // Fila cheia (rede travada): descarta o frame mais antigo.
        if (xQueueSend(audioQueue, &frame, 0) != pdTRUE) {
            xQueueReceive(audioQueue, &discarded, 0);
            xQueueSend(audioQueue, &frame, 0);
            diagDropped++;
        }

        uint32_t waiting = uxQueueMessagesWaiting(audioQueue);
        if (waiting > diagQueueMax) diagQueueMax = waiting;

        restartMicrophoneIfDead();
    }
}

void startAudioTask() {

    audioQueue = xQueueCreate(AUDIO_QUEUE_FRAMES, sizeof(AudioFrame));

    if (!audioQueue) {
        Serial0.println("Erro: sem memoria para a fila de audio!");
        return;
    }

    // Prioridade acima do loop (1) para nunca perder amostras.
    xTaskCreate(audioTask, "audio", 6144, nullptr, 5, &audioTaskHandle);
}

// Envia, de uma vez, todos os frames que estao na fila (ate o limite).
void sendAudio() {

    if (!audioQueue) return;

    if (!backendConnected || !wifiConnected) {
        // Sem conexao: nao acumula audio velho.
        xQueueReset(audioQueue);
        return;
    }

    size_t frames = 0;

    while (frames < MAX_FRAMES_PER_SEND &&
           xQueueReceive(
               audioQueue,
               sendBuffer + frames * AUDIO_SAMPLES * 2,
               0
           ) == pdTRUE) {
        frames++;
    }

    if (frames == 0) return;

    if (webSocket.sendBIN(sendBuffer, frames * AUDIO_SAMPLES * 2)) {
        diagSentFrames += frames;
        diagSends++;
    } else {
        diagSendFail++;
    }
}

// Status periodico para o backend diagnosticar o hardware.
void sendStatus() {
    if (!backendConnected) return;
    if (millis() - lastStatus < STATUS_INTERVAL_MS) return;

    float seconds = (millis() - lastStatus) / 1000.0f;
    lastStatus = millis();

    // Copia os contadores (volateis) para variaveis normais.
    uint32_t frames = diagFrames;
    uint32_t sent = diagSentFrames;
    uint32_t sends = diagSends;
    uint32_t dropped = diagDropped;
    uint32_t queueMax = diagQueueMax;
    uint32_t rawZero = diagRawZeroFrames;
    uint32_t rawStuck = diagRawStuckFrames;
    uint32_t late = diagLateFrames;
    uint32_t sendFail = diagSendFail;
    uint32_t clipped = diagClipped;
    uint32_t loopMax = diagLoopMaxMs;
    int64_t rawDcSum = diagRawDcSum;
    uint64_t sumSquares = diagSumSquares;
    int32_t peak = diagPeak;

    diagFrames = diagSentFrames = diagSends = diagDropped = diagQueueMax = 0;
    diagRawZeroFrames = diagRawStuckFrames = diagLateFrames = 0;
    diagSendFail = diagClipped = diagLoopMaxMs = 0;
    diagRawDcSum = 0;
    diagSumSquares = 0;
    diagPeak = 0;

    uint32_t n = frames ? frames : 1;

    JsonDocument doc;
    doc["type"] = "status";
    doc["fps"] = (int)roundf(frames / seconds);
    doc["sentFps"] = (int)roundf(sent / seconds);
    doc["sendsPerSec"] = roundf(sends / seconds * 10.0f) / 10.0f;
    doc["dropped"] = dropped;
    doc["queueMax"] = queueMax;
    doc["rms"] = (int)sqrt((double)sumSquares / n);
    doc["peak"] = peak;
    doc["clipped"] = clipped;
    doc["rawZero"] = (float)rawZero / n;
    doc["rawStuck"] = (float)rawStuck / n;
    doc["rawDc"] = (long)(rawDcSum / (int64_t)n);
    doc["i2sErrors"] = late;
    doc["loopMaxMs"] = loopMax;
    doc["sendFail"] = sendFail;
    doc["rssi"] = WiFi.RSSI();
    doc["heap"] = ESP.getFreeHeap();
    doc["uptime"] = millis() / 1000;
    doc["micReady"] = microphoneReady;

    String message;
    serializeJson(doc, message);
    webSocket.sendTXT(message);

    Serial0.print("Status: lidos/s=");
    Serial0.print((int)roundf(frames / seconds));
    Serial0.print(" enviados/s=");
    Serial0.print((int)roundf(sent / seconds));
    Serial0.print(" descartados=");
    Serial0.print(dropped);
    Serial0.print(" filaMax=");
    Serial0.print(queueMax);
    Serial0.print(" loopMax=");
    Serial0.print(loopMax);
    Serial0.println("ms");
}

void sendHello() {
    JsonDocument doc;
    doc["type"] = "hello";
    doc["firmware"] = FIRMWARE_VERSION;
    doc["reset"] = resetReasonText();
    doc["micReady"] = microphoneReady;
    doc["micShift"] = MIC_SHIFT;
    doc["batch"] = MAX_FRAMES_PER_SEND;
    doc["rssi"] = WiFi.RSSI();

    String message;
    serializeJson(doc, message);
    webSocket.sendTXT(message);

    lastStatus = millis();
}


// ==========================================
// RECEBIMENTO DE MENSAGENS DO BACKEND
// ==========================================

void handleBackendMessage(
    uint8_t* payload,
    size_t length
) {

    JsonDocument doc;

    DeserializationError error =
        deserializeJson(doc, payload, length);

    if (error) {

        Serial0.println(
            "Erro ao interpretar JSON."
        );

        return;
    }

    String type = doc["type"] | "";

    if (type == "face") {

        currentEmotion = doc["emotion"] | "IDLE";

        Serial0.print("Emocao: ");
        Serial0.println(currentEmotion);

    } else if (type == "reaction") {

        currentEmotion = doc["emotion"] | "IDLE";

        String reply = doc["reply"] | "";
        String action = doc["action"] | "NONE";

        Serial0.print("IVONE: ");
        Serial0.println(reply);

        Serial0.print("Emocao: ");
        Serial0.println(currentEmotion);

        Serial0.print("Acao: ");
        Serial0.println(action);

    } else if (type == "error") {

        String message = doc["message"] | "";

        Serial0.print("Erro do backend: ");
        Serial0.println(message);

        currentEmotion = "ERROR";
    }
}

// ==========================================
// EVENTOS DO WEBSOCKET
// ==========================================

void webSocketEvent(
    WStype_t type,
    uint8_t* payload,
    size_t length
) {

    switch (type) {

        case WStype_CONNECTED:

            backendConnected = true;
            currentEmotion = "IDLE";

            Serial0.println(
                "Conectado ao backend IVONE!"
            );

            sendHello();

            break;

        case WStype_DISCONNECTED:

            backendConnected = false;
            currentEmotion = "IDLE";

            Serial0.println(
                "Backend desconectado."
            );

            break;

        case WStype_TEXT:

            handleBackendMessage(
                payload,
                length
            );

            break;

        case WStype_ERROR:

            Serial0.println(
                "Erro no WebSocket."
            );

            if (payload != nullptr && length > 0) {

                Serial0.write(payload, length);
                Serial0.println();
            }

            break;

        default:
            break;
    }
}

// ==========================================
// ENVIO DE TEXTO PARA A IA
// ==========================================

void sendText(String text) {

    text.trim();

    if (text.isEmpty()) {
        return;
    }

    if (!backendConnected) {

        Serial0.println(
            "Nao foi possivel enviar: backend desconectado."
        );

        return;
    }

    JsonDocument doc;

    doc["type"] = "text";
    doc["text"] = text;

    String message;

    serializeJson(doc, message);

    if (webSocket.sendTXT(message)) {

        currentEmotion = "THINKING";

        Serial0.print("Voce: ");
        Serial0.println(text);

    } else {

        Serial0.println(
            "Falha ao enviar mensagem."
        );
    }
}

// ==========================================
// SENSOR DE TOQUE
// ==========================================

void updateTouch() {

    bool touching =
        digitalRead(TOUCH_PIN) == HIGH;

    if (touching && !lastTouch) {

        Serial0.println("TOCANDO");

        if (backendConnected) {

            JsonDocument doc;

            doc["type"] = "touch";
            doc["pressed"] = true;

            String message;

            serializeJson(doc, message);

            webSocket.sendTXT(message);
        }
    }

    if (!touching && lastTouch) {

        Serial0.println("SEM TOQUE");
    }

    lastTouch = touching;
}

// ==========================================
// MONITOR SERIAL
// ==========================================

void updateSerial() {

    while (Serial0.available()) {

        char character = Serial0.read();

        if (character == '\n') {

            sendText(serialBuffer);
            serialBuffer = "";

        } else if (character != '\r') {

            if (serialBuffer.length() < 500) {

                serialBuffer += character;
            }
        }
    }
}

// ==========================================
// CONEXAO WI-FI
// ==========================================

void connectWiFi() {

    Serial0.println(
        "Conectando ao Wi-Fi..."
    );

    WiFi.mode(WIFI_STA);

    // Sem economia de energia: no modo sleep o radio liga/desliga em
    // rajadas, gerando picos de corrente (estalos no microfone) e atraso.
    WiFi.setSleep(false);

    WiFi.setAutoReconnect(true);

    WiFi.begin(
        WIFI_SSID,
        WIFI_PASSWORD
    );

    lastWiFiAttempt = millis();
}

void updateWiFi() {

    bool connected =
        WiFi.status() == WL_CONNECTED;

    if (connected && !wifiConnected) {

        wifiConnected = true;

        Serial0.println("Wi-Fi conectado!");

        Serial0.print("IP do ESP32: ");
        Serial0.println(WiFi.localIP());

        Serial0.print("Sinal Wi-Fi: ");
        Serial0.print(WiFi.RSSI());
        Serial0.println(" dBm");

        Serial0.print("Servidor: ");
        Serial0.print(SERVER_IP);
        Serial0.print(":");
        Serial0.println(SERVER_PORT);

    } else if (!connected && wifiConnected) {

        wifiConnected = false;
        backendConnected = false;

        webSocket.disconnect();

        Serial0.println(
            "Wi-Fi desconectado."
        );
    }

    if (!connected) {

        if (millis() - lastWiFiAttempt >= 15000) {

            lastWiFiAttempt = millis();

            Serial0.print("Status Wi-Fi: ");
            Serial0.println(WiFi.status());

            Serial0.println(
                "Tentando reconectar..."
            );

            WiFi.reconnect();
        }
    }
}

// ==========================================
// CONFIGURACAO DO WEBSOCKET
// ==========================================

void setupWebSocket() {

    authorization = "Bearer ";
    authorization += ROBOT_TOKEN;

    webSocket.begin(
        SERVER_IP,
        SERVER_PORT,
        "/robot"
    );

    webSocket.setAuthorization(
        authorization.c_str()
    );

    webSocket.onEvent(webSocketEvent);

    webSocket.setReconnectInterval(3000);
}

// ==========================================
// SETUP
// ==========================================

void setup() {

    Serial0.begin(115200);

    delay(1000);

    Serial0.println("======================");
    Serial0.println("IVONE " FIRMWARE_VERSION);

    Serial0.print("Motivo do ultimo reinicio: ");
    Serial0.println(resetReasonText());

    if (esp_reset_reason() == ESP_RST_BROWNOUT) {
        Serial0.println(
            "ALERTA: reiniciou por QUEDA DE TENSAO (brownout). Verifique fonte e cabo USB."
        );
    }
    Serial0.println("======================");

    pinMode(
        TOUCH_PIN,
        INPUT_PULLDOWN
    );

    // Inicializa o OLED.

    Wire.begin(
        OLED_SDA,
        OLED_SCL
    );

    if (!display.begin(
        SSD1306_SWITCHCAPVCC,
        OLED_ADDRESS,
        true,
        false
    )) {

        Serial0.println(
            "Erro ao iniciar OLED!"
        );

        while (true) {
            delay(1000);
        }
    }

    Wire.setClock(400000);

    display.clearDisplay();
    display.display();

    Serial0.println("OLED iniciado!");

    currentEmotion = "IDLE";

    nextBlink =
        millis() + random(2500, 5500);

    renderFace();

    // Inicializa o microfone.

    setupMicrophone();

    startAudioTask();

    // Inicializa a rede.

    connectWiFi();

    setupWebSocket();

    Serial0.println("IVONE iniciado!");
    Serial0.println("Aguardando conexao...");
}

// ==========================================
// LOOP PRINCIPAL
// ==========================================

void loop() {

    // Mede quanto tempo o loop fica sem enviar audio.
    unsigned long loopNow = millis();
    if (lastLoopAt) {
        uint32_t gap = loopNow - lastLoopAt;
        if (gap > diagLoopMaxMs) diagLoopMaxMs = gap;
    }
    lastLoopAt = loopNow;

    updateWiFi();

    if (wifiConnected) {

        webSocket.loop();
    }

    // Microfone: capturado pela tarefa de audio; aqui so o envio.

    sendAudio();

    sendStatus();

    updateTouch();

    updateSerial();

    updateBlink();

    if (millis() - lastFrame >= 200) {
    lastFrame = millis();
    renderFace();
}

    delay(1);
}
