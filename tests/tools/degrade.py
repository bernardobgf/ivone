"""Simula o microfone do robo: volume baixo, som abafado e o ruido real
gravado do INMP441 (com estalos). Uso:
  python tests/tools/degrade.py tests/audio/clean tests/audio/mic ruido.wav
"""
import sys, os, wave
import numpy as np

src, dst, noise_path = sys.argv[1:4]
rng = np.random.default_rng(7)

def read(p):
    w = wave.open(p)
    assert w.getframerate() == 16000 and w.getnchannels() == 1
    return np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(float)

def write(p, x):
    w = wave.open(p, "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
    w.writeframes(np.clip(x, -32768, 32767).astype("<i2").tobytes()); w.close()

def lowpass(x, fc):
    a = np.exp(-2 * np.pi * fc / 16000); y = np.empty_like(x); s = 0.0
    for i, v in enumerate(x):
        s = (1 - a) * v + a * s; y[i] = s
    return y

real = read(noise_path)
noise = np.concatenate([real[int(3.3*16000):int(4.0*16000)], real[int(4.6*16000):int(7.0*16000)]])

def noise_of(n):
    reps = int(np.ceil(n / len(noise))) + 1
    start = rng.integers(0, len(noise))
    return np.tile(noise, reps)[start:start + n]

os.makedirs(dst, exist_ok=True)
for name in sorted(os.listdir(src)):
    if not name.endswith(".wav"): continue
    x = read(os.path.join(src, name))
    x = lowpass(lowpass(x, 1800), 1800)          # abafado
    active = x[np.abs(x) > np.abs(x).max() * 0.05]
    x = x * (550 / np.sqrt(np.mean(active ** 2)))  # fala com RMS ~550, como no robo
    pad1, pad2 = np.zeros(16000), np.zeros(int(1.5 * 16000))
    y = np.concatenate([pad1, x, pad2])
    y = y + noise_of(len(y))
    write(os.path.join(dst, name), y)

# ruido puro, para checar alucinacoes
write(os.path.join(dst, "neg-ruido-puro.wav"), noise_of(16000 * 6))
print("ok", len(os.listdir(dst)))
