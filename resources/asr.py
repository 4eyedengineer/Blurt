#!/usr/bin/env python
"""Speech recognition for Blurt: NVIDIA Parakeet via ONNX Runtime, mounted in serve_gpu.py.

A recogniser, not the multimodal LLM, does the transcribing because a language model asked to
transcribe finishes sentences it only half heard. Gemma still does all the language work
(cleanup, transforms, voice edit).

Hardware: ONNX Runtime uses the first usable provider in `_providers()`, with CPU always last, so
a machine without a usable GPU still works. The provider actually used is logged, never assumed.

Threading: `LiteRTLMServer` is a plain single-threaded `http.server.HTTPServer`, so requests are
already serialised. `_LOCK` is a cheap guard, since an ONNX Runtime session is not safe to run
concurrently, should the server ever become threaded.
"""

from __future__ import annotations

import io
import sys
import threading
import wave

import numpy as np

SAMPLE_RATE = 16000

#: The onnx-asr model type for Parakeet TDT, loaded from a local directory (Blurt downloads the files itself).
MODEL_TYPE = "nemo-conformer-tdt"
#: Which weights to load; int8 is what Blurt downloads (the repo also ships a 2.4 GB fp32 set).
QUANTIZATION = "int8"

_LOCK = threading.Lock()
_STATE: dict[str, object] = {"model": None}


def _providers() -> list[str]:
  """Accelerated provider first, CPU last, so ONNX Runtime falls back on its own.

  DirectML on Windows (any Direct3D 12 GPU, no NVIDIA-only CUDA dependency), CoreML on macOS.
  """
  if sys.platform == "win32":
    return ["DmlExecutionProvider", "CPUExecutionProvider"]
  if sys.platform == "darwin":
    return ["CoreMLExecutionProvider", "CPUExecutionProvider"]
  return ["CPUExecutionProvider"]


def decode_wav(data: bytes) -> np.ndarray:
  """PCM16 WAV bytes -> mono float32 in [-1, 1] at SAMPLE_RATE.

  Deliberately strict: Blurt always sends 16 kHz mono PCM16, so anything else is a bug worth a
  loud error rather than a silent resample.
  """
  with wave.open(io.BytesIO(data), "rb") as wav:
    if wav.getsampwidth() != 2:
      raise ValueError(f"expected 16-bit PCM, got {wav.getsampwidth() * 8}-bit")
    if wav.getframerate() != SAMPLE_RATE:
      raise ValueError(f"expected {SAMPLE_RATE} Hz, got {wav.getframerate()} Hz")
    channels = wav.getnchannels()
    raw = wav.readframes(wav.getnframes())
  samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
  if channels > 1:
    samples = samples.reshape(-1, channels).mean(axis=1)
  return samples


def load(model_dir: str):
  """Loads the recogniser from already-downloaded files, logging the provider actually selected
  (it differs from the requested one exactly when the GPU is unusable).
  """
  import onnx_asr  # pylint: disable=import-outside-toplevel

  model = onnx_asr.load_model(
      MODEL_TYPE, path=model_dir, quantization=QUANTIZATION, providers=_providers()
  )
  sys.stderr.write(f"[asr] loaded parakeet from {model_dir} (requested {_providers()[0]})\n")
  try:
    # Best effort: the adapter doesn't promise this attribute, and a missing log line must not fail transcription.
    session = getattr(model, "_encoder", None) or getattr(model, "_model", None)
    used = getattr(session, "_session", session)
    providers = used.get_providers() if hasattr(used, "get_providers") else None
    if providers:
      sys.stderr.write(f"[asr] onnxruntime providers in use: {providers}\n")
  except Exception:  # pylint: disable=broad-exception-caught
    pass
  sys.stderr.flush()
  return model


def transcribe_wav(model_dir: str, wav_bytes: bytes) -> str:
  """WAV bytes in, text out; serialised by `_LOCK`.

  Loads lazily so a missing model fails the request that needs it, not sidecar startup. The app
  warms it with a silent clip once the sidecar is ready (LitertBackend.warmup).
  """
  pcm = decode_wav(wav_bytes)
  with _LOCK:
    if _STATE["model"] is None:
      _STATE["model"] = load(model_dir)
    # The float32 waveform goes in directly: no temp file, no soundfile dependency.
    return str(_STATE["model"].recognize(pcm, sample_rate=SAMPLE_RATE)).strip()
