#!/usr/bin/env python
"""Runs `litert-lm serve` with the main LLM engine forced onto the GPU (drop-in for `serve`).

`serve` has no `--backend` flag and the Gemma `.litertlm` metadata says `cpu`, so this patches
`model.parse_backend` to ask for "gpu" for the main model only (the audio/vision adapters are
CPU-only) and falls back to CPU if GPU engine creation fails. LITERT_LM_SERVE_BACKEND=cpu turns
the forcing off. Benchmark numbers are in WINDOWS.md.

The parent (sidecar.ts) parses two stdout markers:
  BLURT_PORT=<n>                    once bound, before the engine loads; the app passes `--port 0`,
                                    so this is the only way it learns the port.
  BLURT_EFFECTIVE_BACKEND=gpu|cpu   once, when the engine exists: what is really running after any
                                    fallback, not the requested accelerator.

Eager engine creation: with BLURT_EAGER_MODEL_ID=<alias> the engine is built inside
`LiteRTLMServer.__init__`, before `serve_forever`. The socket already listens, so readiness polls
wait instead of failing and "ready" never precedes the backend report. Unset, it is lazy.

Parent watchdog: if BLURT_PARENT_PID is set, a daemon thread waits for that process to exit, then
`os._exit(0)`, so a crashed Electron leaves no orphan holding VRAM. Disabled when unset.

Speech route: POST /blurt/transcribe (see asr.py) shares this server's port, watchdog and
lifecycle. BLURT_ASR_MODEL_DIR holds the recogniser files; unset or missing, the route answers 503.
"""

from __future__ import annotations

import os
import sys
import threading

from litert_lm_cli import model as _model

_DEFAULT_TARGET_MODEL_TYPES = _model._DEFAULT_TARGET_MODEL_TYPES  # pylint: disable=protected-access
_orig_parse_backend = _model.parse_backend

# Mutable so the CPU fallback can flip the backend after a failed GPU engine creation.
_state = {
    "backend": os.environ.get("LITERT_LM_SERVE_BACKEND", "gpu").strip().lower() or "gpu",
    # Whether the BLURT_EFFECTIVE_BACKEND marker has been printed.
    "reported": False,
}


def _forced_backend_parse_backend(
    backend=None,
    *,
    model_obj=None,
    cpu_thread_count=None,
    target_model_types=_DEFAULT_TARGET_MODEL_TYPES,
    label=None,
):
  """Forces the main-model backend; vision/audio (labeled) and explicit-backend calls pass through."""
  if backend is None and label is None and _state["backend"] != "cpu":
    backend = _state["backend"]
  return _orig_parse_backend(
      backend,
      model_obj=model_obj,
      cpu_thread_count=cpu_thread_count,
      target_model_types=target_model_types,
      label=label,
  )


_model.parse_backend = _forced_backend_parse_backend

# serve_util calls `model.parse_backend` at call time, so patching the name above is enough.
from litert_lm_cli.commands import serve_util  # noqa: E402  pylint: disable=wrong-import-position

_orig_get_or_initialize_server_engine = serve_util.get_or_initialize_server_engine


def _report_effective_backend() -> None:
  """Prints the BLURT_EFFECTIVE_BACKEND marker, at most once per process.

  The fallback flips `_state["backend"]` to "cpu" before this runs, so it reports the truth. Once
  only: this is also called on the engine-reuse path, which flooded the parent's log per request.
  """
  if _state["reported"]:
    return
  _state["reported"] = True
  sys.stdout.write(f"BLURT_EFFECTIVE_BACKEND={_state['backend']}\n")
  sys.stdout.flush()


def _get_or_initialize_server_engine_with_fallback(server, *, model_id):
  # serve_util caches the engine per (model, backend), so a failed GPU attempt is retried on CPU.
  try:
    engine = _orig_get_or_initialize_server_engine(server, model_id=model_id)
  except RuntimeError as err:
    if _state["backend"] == "cpu":
      raise  # Already on CPU - nothing left to fall back to.
    sys.stderr.write(
        "[serve_gpu] GPU engine initialization failed "
        f"({err}); falling back to CPU backend for the rest of this "
        "process's lifetime.\n"
    )
    sys.stderr.flush()
    _state["backend"] = "cpu"
    engine = _orig_get_or_initialize_server_engine(server, model_id=model_id)
  _report_effective_backend()
  return engine


serve_util.get_or_initialize_server_engine = _get_or_initialize_server_engine_with_fallback

_EAGER_MODEL_ID_ENV = "BLURT_EAGER_MODEL_ID"
_PORT_MARKER = "BLURT_PORT"
_orig_server_init = serve_util.LiteRTLMServer.__init__


def _server_init_with_eager_engine(self, *args, **kwargs):
  """Wraps `LiteRTLMServer.__init__` to create the engine eagerly (see module docstring).

  Best-effort: with no `BLURT_EAGER_MODEL_ID`, or on any failure, logs and leaves creation to
  the lazy first-request path.
  """
  _orig_server_init(self, *args, **kwargs)
  # Bound by now, so with `--port 0` this is the real port; said before the slow engine load.
  sys.stdout.write(f"{_PORT_MARKER}={self.server_address[1]}\n")
  sys.stdout.flush()
  model_id = os.environ.get(_EAGER_MODEL_ID_ENV, "").strip()
  if not model_id:
    return
  try:
    _get_or_initialize_server_engine_with_fallback(self, model_id=model_id)
  except Exception as err:  # pylint: disable=broad-exception-caught
    sys.stderr.write(
        f"[serve_gpu] Eager engine init for model '{model_id}' failed "
        f"({err}); will retry lazily on the first real request.\n"
    )
    sys.stderr.flush()


serve_util.LiteRTLMServer.__init__ = _server_init_with_eager_engine

_ASR_MODEL_DIR_ENV = "BLURT_ASR_MODEL_DIR"
_ASR_PATH = "/blurt/transcribe"


def _handle_transcribe(handler) -> None:
  """Serves POST /blurt/transcribe: {"wav": "<base64>"} -> {"text": "..."}.

  The server is single-threaded, so this runs one request at a time. Errors are returned as
  JSON with a non-2xx status, not raised: an exception would drop the connection, which reads as
  "the engine died" rather than "transcription failed".
  """
  import base64  # pylint: disable=import-outside-toplevel
  import json  # pylint: disable=import-outside-toplevel

  def respond(status: int, payload: dict) -> None:
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)

  try:
    length = int(handler.headers.get("Content-Length", 0))
    request = json.loads(handler.rfile.read(length) or b"{}")
    wav_bytes = base64.b64decode(request["wav"])
  except Exception as err:  # pylint: disable=broad-exception-caught
    respond(400, {"error": f"Malformed transcription request: {err}"})
    return

  model_dir = os.environ.get(_ASR_MODEL_DIR_ENV, "").strip()
  if not model_dir:
    respond(503, {"error": "No speech recognition model is configured."})
    return
  if not os.path.isdir(model_dir):
    respond(503, {"error": "The speech recognition model is not installed."})
    return

  try:
    # Imported by name: asr.py sits beside this script, whose directory is on sys.path.
    import asr  # pylint: disable=import-outside-toplevel

    text = asr.transcribe_wav(model_dir, wav_bytes)
  except Exception as err:  # pylint: disable=broad-exception-caught
    sys.stderr.write(f"[serve_gpu] transcription failed: {err!r}\n")
    sys.stderr.flush()
    respond(500, {"error": f"Transcription failed: {err}"})
    return

  respond(200, {"text": text})


def _install_asr_route() -> None:
  """Adds `_ASR_PATH` to OpenAIHandler's POST routing.

  `do_POST` builds its router per request and 404s unknown paths, so there is no table to
  register into: wrap the method and hand every other path to the original.
  """
  from litert_lm_cli.commands import openai_handler  # pylint: disable=import-outside-toplevel

  original_do_post = openai_handler.OpenAIHandler.do_POST

  def do_post_with_asr(self):
    path_without_query, *_ = self.path.split("?", 1)
    if path_without_query == _ASR_PATH:
      _handle_transcribe(self)
      return
    original_do_post(self)

  openai_handler.OpenAIHandler.do_POST = do_post_with_asr


_install_asr_route()

_PARENT_PID_ENV = "BLURT_PARENT_PID"


def _wait_for_parent_exit_windows(pid: int) -> None:
  """Blocks until Windows process `pid` exits (a real OS wait, not a poll)."""
  import ctypes  # pylint: disable=import-outside-toplevel

  SYNCHRONIZE = 0x00100000
  INFINITE = 0xFFFFFFFF
  kernel32 = ctypes.windll.kernel32  # pylint: disable=no-member
  handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
  if not handle:
    # The pid is already gone (or inaccessible): nothing to wait on.
    return
  try:
    kernel32.WaitForSingleObject(handle, INFINITE)
  finally:
    kernel32.CloseHandle(handle)


def _wait_for_parent_exit_posix(pid: int) -> None:
  """Polls every 2s until POSIX process `pid` no longer exists (no blocking wait exists for a non-child)."""
  import time  # pylint: disable=import-outside-toplevel

  while True:
    try:
      os.kill(pid, 0)
    except OSError:
      return  # ESRCH (no such process) - parent is gone.
    time.sleep(2)


def _run_parent_watchdog(pid: int) -> None:
  if sys.platform == "win32":
    _wait_for_parent_exit_windows(pid)
  else:
    _wait_for_parent_exit_posix(pid)
  sys.stderr.write(f"[serve_gpu] parent {pid} gone - shutting down\n")
  sys.stderr.flush()
  # Immediate exit, no engine.close(): process teardown is what releases the GPU memory.
  os._exit(0)  # pylint: disable=protected-access


def _start_parent_watchdog() -> None:
  """Starts the watchdog thread. Logged no-op if `BLURT_PARENT_PID` is unset or invalid, so manual runs work."""
  raw = os.environ.get(_PARENT_PID_ENV, "").strip()
  if not raw:
    sys.stderr.write(
        "[serve_gpu] parent watchdog: disabled "
        f"({_PARENT_PID_ENV} not set - standalone/manual run)\n"
    )
    sys.stderr.flush()
    return

  try:
    parent_pid = int(raw)
  except ValueError:
    sys.stderr.write(
        f"[serve_gpu] parent watchdog: disabled ({_PARENT_PID_ENV}={raw!r} "
        "is not a valid integer pid)\n"
    )
    sys.stderr.flush()
    return

  mode = "Windows WaitForSingleObject (no polling)" if sys.platform == "win32" else "POSIX poll every 2s"
  sys.stderr.write(f"[serve_gpu] parent watchdog: enabled, watching pid {parent_pid} ({mode})\n")
  sys.stderr.flush()
  threading.Thread(target=_run_parent_watchdog, args=(parent_pid,), daemon=True).start()


_start_parent_watchdog()

if __name__ == "__main__":
  from litert_lm_cli import main as _cli_main

  _cli_main.main()
