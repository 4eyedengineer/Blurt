#!/usr/bin/env python
"""Runs `litert-lm serve` (0.20) as Blurt's sidecar: GPU engine, MTP drafter, speech route (drop-in for `serve`).

What it changes in stock `serve`, and why:

* Backend and speculative decoding. The Gemma `.litertlm` metadata says `cpu` and `serve` has no
  `--backend` flag, so before the engine loads this sets the model's entry in litert-lm's own
  per-model config (the in-memory twin of `$LITERT_LM_DIR/config.json`): backend `gpu` and
  `speculative_decoding: on`, which turns on the model's MTP drafter for about 2x faster decode.
  LITERT_LM_SERVE_BACKEND=cpu asks for CPU instead.
* Constrained decoding. 0.20 builds a `ConstrainedDecodingConfig(enable=True)` for every chat
  request, even without a `response_format`, and that costs about 1.9 s for each new conversation,
  which is every dictation. It is swapped for one that yields None when no provider is requested.
* Speech route: POST /blurt/transcribe (see asr.py) shares this server's port, watchdog and
  lifecycle. BLURT_ASR_MODEL_DIR holds the recogniser files; unset or missing, the route answers 503.

Engine load happens at startup, inside `LiteRTLMServer.__init__`, when BLURT_EAGER_MODEL_ID=<alias>
is set (Blurt always sets it; without it this is stock `serve` plus the constrained-decoding and
speech changes, with no backend forcing). The socket is already listening, so readiness polls wait
instead of failing. The load walks a fallback ladder, each step tried once, one stderr line per step:
  1. GPU with the MTP drafter   2. GPU without it   3. CPU (never with the drafter)
A drafter problem therefore costs only the drafter, not the GPU. If CPU fails too, or the model file
is missing, the process exits 1 right away, so the parent sees the death at once.

Engine caches. The engine writes its compiled-model caches (`model.litertlm_<mtime>_<size>...`) next
to `model.litertlm`, and a new litert-lm may name or fill them differently. So the model folder
carries a marker, `.blurt-cache-runtime`, holding the litert-lm version that wrote the caches
(`litert-lm 0.20.1`). If it is missing or differs at startup, every file in the folder except
`model.litertlm` is deleted before the engine loads (it rebuilds them once), and the marker is
written once the engine is up. `model.litertlm` itself is never touched.

Patch guards. The patches reach into litert-lm internals, so at startup this logs the installed
version and prints a loud stderr warning (and carries on) if it is not the one they were written
for, or if a patch target is missing or no longer behaves as assumed. A missing target skips that
patch; it never turns into a silent no-op.

The parent (sidecar.ts) parses two stdout markers:
  BLURT_PORT=<n>                    once bound, before the engine loads; the app passes `--port 0`,
                                    so this is the only way it learns the port.
  BLURT_EFFECTIVE_BACKEND=gpu|cpu   once, when the engine exists: what is really running after any
                                    fallback, not the requested accelerator.

Parent watchdog: if BLURT_PARENT_PID is set, a daemon thread waits for that process to exit, then
`os._exit(0)`, so a crashed Electron leaves no orphan holding VRAM. Disabled when unset.
"""

from __future__ import annotations

import gc
import importlib.metadata
import inspect
import os
import sys
import threading

import litert_lm
from litert_lm_cli import config as _config
from litert_lm_cli import model as _model
from litert_lm_cli.commands.serve import openai_chat_completions as _chat_completions
from litert_lm_cli.commands.serve import openai_handler as _openai_handler
from litert_lm_cli.commands.serve import util as _serve_util


def _log(message: str) -> None:
  sys.stderr.write(f"[serve_gpu] {message}\n")
  sys.stderr.flush()


def _warn(message: str) -> None:
  _log(f"!!! WARNING !!! {message}")


def _print_marker(name: str, value: object) -> None:
  sys.stdout.write(f"{name}={value}\n")
  sys.stdout.flush()


def _one_line(err: BaseException, limit: int = 400) -> str:
  text = " ".join(repr(err).split())
  return text if len(text) <= limit else text[:limit] + "..."


# --- Patch guards: version and targets ----------------------------------------------------------

# The litert-lm release these patches were written and verified against.
_PATCHED_FOR_VERSION = "0.20.1"


def _installed_litert_lm_version() -> str | None:
  try:
    return importlib.metadata.version("litert-lm")
  except importlib.metadata.PackageNotFoundError:
    return None


def _blocking_problems() -> dict[str, list[str]]:
  """Per patch, the litert-lm targets it needs that are missing; a patch with any is skipped."""
  problems: dict[str, list[str]] = {"constrained-decoding": [], "engine": [], "speech-route": []}

  if not hasattr(_chat_completions, "litert_lm"):
    problems["constrained-decoding"].append(
        "openai_chat_completions has no `litert_lm` module global")

  server_class = getattr(_serve_util, "LiteRTLMServer", None)
  if not inspect.isclass(server_class):
    problems["engine"].append("serve.util.LiteRTLMServer is missing")
  get_engine = getattr(_serve_util, "get_or_initialize_server_engine", None)
  if not callable(get_engine):
    problems["engine"].append("serve.util.get_or_initialize_server_engine is missing")
  else:
    try:
      parameters = inspect.signature(get_engine).parameters
      if "model_id" not in parameters:
        problems["engine"].append(
            "serve.util.get_or_initialize_server_engine no longer takes `model_id`")
    except (TypeError, ValueError):
      pass  # No introspectable signature: the call itself will say if it is wrong.
  config_fields = getattr(getattr(_config, "ModelConfig", None), "__dataclass_fields__", {})
  for name in ("load_config", "get_model_config"):
    if not callable(getattr(_config, name, None)):
      problems["engine"].append(f"litert_lm_cli.config.{name} is missing")
  for field in ("backend", "speculative_decoding"):
    if field not in config_fields:
      problems["engine"].append(f"litert_lm_cli.config.ModelConfig has no `{field}` field")
  if not callable(getattr(getattr(_model, "Model", None), "from_model_id", None)):
    problems["engine"].append("litert_lm_cli.model.Model.from_model_id is missing")

  handler_class = getattr(_openai_handler, "OpenAIHandler", None)
  if not callable(getattr(handler_class, "do_POST", None)):
    problems["speech-route"].append("openai_handler.OpenAIHandler.do_POST is missing")
  return problems


def _advisory_problems() -> list[str]:
  """Things that leave a patch installed but possibly pointless, found by cheap inspection."""
  found: list[str] = []
  if getattr(_chat_completions, "litert_lm", litert_lm) is not litert_lm:
    found.append("openai_chat_completions.litert_lm is not the `litert_lm` module this patch expects")
  try:
    if "litert_lm.ConstrainedDecodingConfig(" not in inspect.getsource(_chat_completions):
      found.append(
          "openai_chat_completions no longer calls `litert_lm.ConstrainedDecodingConfig(...)`, "
          "so the constrained-decoding patch may do nothing (about +1.9 s per dictation)")
  except (OSError, TypeError):
    pass
  try:
    # The backend patch edits the object `load_config()` returns, which only works while it is
    # cached (otherwise litert-lm re-reads config.json and never sees the edit).
    if _config.load_config() is not _config.load_config():
      found.append(
          "litert_lm_cli.config.load_config() no longer returns a cached object, so setting the "
          "model's backend in memory will not reach the engine")
  except Exception as err:  # pylint: disable=broad-exception-caught
    found.append(f"litert_lm_cli.config.load_config() failed at startup: {_one_line(err)}")
  return found


def _check_patch_targets() -> dict[str, list[str]]:
  version = _installed_litert_lm_version()
  _log(f"litert-lm {version or 'NOT FOUND'} (these patches were written for {_PATCHED_FOR_VERSION})")
  if version != _PATCHED_FOR_VERSION:
    found = f"installed litert-lm is {version}" if version else "the installed litert-lm version cannot be read"
    _warn(
        f"{found}, but serve_gpu.py's patches were written for {_PATCHED_FOR_VERSION}; "
        "they may be broken or ineffective. Re-verify them.")
  blocking = _blocking_problems()
  for patch, problems in blocking.items():
    for problem in problems:
      _warn(f"{problem}; the {patch} patch is skipped.")
  for problem in _advisory_problems():
    _warn(problem)
  return blocking


_PATCH_PROBLEMS = _check_patch_targets()


# --- No constrained decoding unless a request asks for it ---------------------------------------


def _requested_provider(args: tuple, kwargs: dict):
  """The `provider` a `ConstrainedDecodingConfig(...)` call asks for, however it was passed."""
  try:
    bound = inspect.signature(litert_lm.ConstrainedDecodingConfig).bind(*args, **kwargs)
  except (TypeError, ValueError):
    return kwargs.get("provider")
  return bound.arguments.get("provider")


def _skip_idle_constrained_decoding() -> None:
  """Makes `ConstrainedDecodingConfig(...)` return None unless a provider is requested, for chat completions only.

  The handler reads `litert_lm` as a module global, so pointing that one name at a stand-in that
  forwards everything but this constructor is enough, and nothing else in the process sees the
  change. A request with a `response_format` (a provider) gets the real config, built from the
  caller's exact arguments.
  """
  if _PATCH_PROBLEMS["constrained-decoding"]:
    return

  class LiteRtLmWithoutIdleConstraints:

    @staticmethod
    def ConstrainedDecodingConfig(*args, **kwargs):  # pylint: disable=invalid-name
      if _requested_provider(args, kwargs) is None:
        return None
      return litert_lm.ConstrainedDecodingConfig(*args, **kwargs)

    def __getattr__(self, name):
      return getattr(litert_lm, name)

  _chat_completions.litert_lm = LiteRtLmWithoutIdleConstraints()


_skip_idle_constrained_decoding()


# --- Eager engine load: GPU + MTP drafter, GPU alone, CPU ---------------------------------------

_EAGER_MODEL_ID_ENV = "BLURT_EAGER_MODEL_ID"
_BACKEND_ENV = "LITERT_LM_SERVE_BACKEND"
_PORT_MARKER = "BLURT_PORT"
_BACKEND_MARKER = "BLURT_EFFECTIVE_BACKEND"

# The fallback ladder: (backend, speculative decoding). The drafter only ever runs on the GPU.
_GPU_WITH_DRAFTER = ("gpu", "on")
_GPU_ALONE = ("gpu", "off")
_CPU = ("cpu", "off")


def _describe_step(step: tuple[str, str]) -> str:
  backend, speculative = step
  if backend == "cpu":
    return "the CPU"
  return "the GPU with speculative decoding" if speculative == "on" else "the GPU without speculative decoding"


def _check_config_took_effect(model_id: str, backend: str, speculative: str) -> None:
  """Warns if litert-lm would not read back what was just set (a changed config layer)."""
  seen = _config.get_model_config(model_id)
  if (seen.backend, seen.speculative_decoding) != (backend, speculative):
    _warn(
        f"litert-lm reads backend={seen.backend!r}, speculative_decoding={seen.speculative_decoding!r} "
        f"for '{model_id}', not the {backend!r}/{speculative!r} just set: the in-memory config "
        "approach no longer works, and the engine will not run as requested.")


def _create_engine(server, model_id: str, step: tuple[str, str]) -> str:
  """Loads the engine as `step` says and returns the backend it really got ("gpu" or "cpu")."""
  backend, speculative = step
  model_config = _config.load_config().models.setdefault(model_id, _config.ModelConfig())
  model_config.backend = backend
  model_config.speculative_decoding = speculative
  _check_config_took_effect(model_id, backend, speculative)
  # Same cache key as the handlers' requests (no backend or token override), so they reuse it.
  _serve_util.get_or_initialize_server_engine(server, model_id=model_id)
  # litert-lm's backend objects are `GPU(...)` / `CPU(...)`; what the engine got is what is running.
  actual = type(server.backend).__name__.lower()
  if actual in ("gpu", "cpu"):
    if actual != backend:
      _warn(f"asked for {backend} but the engine reports {server.backend!r}; reporting {actual}.")
    return actual
  _warn(f"the engine reports an unexpected backend {server.backend!r}; reporting {backend}.")
  return backend


def _try_step(server, model_id: str, step: tuple[str, str]):
  """Runs one ladder step: (effective_backend, None) on success, (None, (error text, fatal)) on failure."""
  try:
    return _create_engine(server, model_id, step), None
  except Exception as err:  # pylint: disable=broad-exception-caught
    return None, (_one_line(err), isinstance(err, FileNotFoundError))


def _load_engine(server, model_id: str) -> None:
  """Walks the fallback ladder, each step once; exits 1 if nothing loads or the model file is missing."""
  cache_folder = _purge_stale_engine_caches(model_id)
  if os.environ.get(_BACKEND_ENV, "").strip().lower() == "cpu":
    ladder = [_CPU]
  else:
    ladder = [_GPU_WITH_DRAFTER, _GPU_ALONE, _CPU]

  for index, step in enumerate(ladder):
    effective, failure = _try_step(server, model_id, step)
    if failure is None:
      speculative = "on" if step[1] == "on" and effective == "gpu" else "off"
      _log(f"engine ready on {effective}, speculative decoding {speculative}")
      break
    detail, fatal = failure
    if fatal:
      _exit_failed(model_id, detail)
    if index == len(ladder) - 1:
      _exit_failed(model_id, detail, _describe_step(step))
    _log(f"engine load on {_describe_step(step)} failed ({detail}); trying {_describe_step(ladder[index + 1])}.")
    gc.collect()  # Let the failed attempt's native engine release its memory before the next one.

  _write_cache_marker(cache_folder)
  _print_marker(_BACKEND_MARKER, effective)


def _exit_failed(model_id: str, detail: str, where: str | None = None) -> None:
  _log(f"engine load for model '{model_id}' failed{f' on {where}' if where else ''}: {detail}")
  # Immediate exit: a partly built native engine must not get a chance to hang interpreter teardown.
  os._exit(1)  # pylint: disable=protected-access


# --- Engine caches: purge when the runtime changes ----------------------------------------------

_MODEL_FILE_NAME = "model.litertlm"
_CACHE_MARKER_NAME = ".blurt-cache-runtime"


def _cache_runtime_stamp() -> str:
  return f"litert-lm {_installed_litert_lm_version() or 'unknown'}"


def _purge_stale_engine_caches(model_id: str) -> str | None:
  """Deletes the model folder's engine caches if another litert-lm wrote them; returns the folder.

  Everything in the folder except `model.litertlm` goes (cache files, the old marker, strays):
  litert-lm rebuilds what it needs. Returns None when there is nothing to record a marker for: the
  model file is missing (the load fails by itself, and a half-downloaded model's `.part` file must
  survive) or a file could not be deleted (so the next start tries again).
  """
  try:
    model_path = _model.Model.from_model_id(model_id).model_path
  except Exception as err:  # pylint: disable=broad-exception-caught
    _warn(f"cannot locate the model folder for '{model_id}' ({_one_line(err)}); engine caches are left alone.")
    return None
  folder = os.path.dirname(model_path)
  if (
      os.path.basename(model_path).lower() != _MODEL_FILE_NAME
      or os.path.basename(folder) != model_id.replace("/", "--")  # Never sweep a folder that is not the model's own.
      or not os.path.isfile(model_path)
  ):
    return None

  stamp = _cache_runtime_stamp()
  try:
    with open(os.path.join(folder, _CACHE_MARKER_NAME), encoding="utf-8") as marker_file:
      recorded = marker_file.read().strip()
  except OSError:
    recorded = None
  if recorded == stamp:
    _log(f"engine caches were written by {stamp}: kept")
    return folder

  removed = freed = 0
  complete = True
  with os.scandir(folder) as entries:
    for entry in list(entries):
      if entry.name.lower() == _MODEL_FILE_NAME or entry.is_dir(follow_symlinks=False):
        continue
      try:
        size = entry.stat(follow_symlinks=False).st_size
        os.remove(entry.path)
        removed += 1
        freed += size
      except OSError as err:
        complete = False
        _warn(f"could not delete stale engine cache {entry.name}: {_one_line(err)}")
  _log(
      f"engine caches were written by {recorded or 'an unknown runtime (no marker)'}, this is {stamp}: "
      f"removed {removed} file(s), {freed / 1e6:.0f} MB; the engine rebuilds them once")
  return folder if complete else None


def _write_cache_marker(folder: str | None) -> None:
  """Records the litert-lm version the caches in `folder` now belong to (the engine has loaded)."""
  if folder is None:
    return
  try:
    with open(os.path.join(folder, _CACHE_MARKER_NAME), "w", encoding="utf-8") as marker_file:
      marker_file.write(_cache_runtime_stamp() + "\n")
  except OSError as err:
    _warn(f"could not write {_CACHE_MARKER_NAME}: {_one_line(err)}; the caches will be purged again next start.")


def _install_eager_engine_load() -> None:
  """Wraps `LiteRTLMServer.__init__`: report the port as soon as it is bound, then load the engine."""
  if _PATCH_PROBLEMS["engine"]:
    if os.environ.get(_EAGER_MODEL_ID_ENV, "").strip():
      # Blurt learns the port and the backend only from this patch's markers, so without it the
      # app would wait for a timeout. Fail now instead.
      _warn("the engine patch cannot be installed on this litert-lm; exiting so Blurt fails fast.")
      os._exit(1)  # pylint: disable=protected-access
    return
  original_init = _serve_util.LiteRTLMServer.__init__

  def init_with_eager_engine(self, *args, **kwargs):
    original_init(self, *args, **kwargs)
    # Bound by now, so with `--port 0` this is the real port; said before the slow engine load.
    _print_marker(_PORT_MARKER, self.server_address[1])
    model_id = os.environ.get(_EAGER_MODEL_ID_ENV, "").strip()
    if model_id:
      _load_engine(self, model_id)

  _serve_util.LiteRTLMServer.__init__ = init_with_eager_engine


_install_eager_engine_load()


# --- Speech route -------------------------------------------------------------------------------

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
    _log(f"transcription failed: {err!r}")
    respond(500, {"error": f"Transcription failed: {err}"})
    return

  respond(200, {"text": text})


def _install_asr_route() -> None:
  """Adds `_ASR_PATH` to OpenAIHandler's POST routing.

  `do_POST` builds its router per request and 404s unknown paths, so there is no table to
  register into: wrap the method and hand every other path to the original.
  """
  if _PATCH_PROBLEMS["speech-route"]:
    return
  original_do_post = _openai_handler.OpenAIHandler.do_POST

  def do_post_with_asr(self):
    path_without_query, *_ = self.path.split("?", 1)
    if path_without_query == _ASR_PATH:
      _handle_transcribe(self)
      return
    original_do_post(self)

  _openai_handler.OpenAIHandler.do_POST = do_post_with_asr


_install_asr_route()


# --- Parent watchdog ----------------------------------------------------------------------------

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
  _log(f"parent {pid} gone - shutting down")
  # Immediate exit, no engine.close(): process teardown is what releases the GPU memory.
  os._exit(0)  # pylint: disable=protected-access


def _start_parent_watchdog() -> None:
  """Starts the watchdog thread. Logged no-op if `BLURT_PARENT_PID` is unset or invalid, so manual runs work."""
  raw = os.environ.get(_PARENT_PID_ENV, "").strip()
  if not raw:
    _log(f"parent watchdog: disabled ({_PARENT_PID_ENV} not set - standalone/manual run)")
    return

  try:
    parent_pid = int(raw)
  except ValueError:
    _log(f"parent watchdog: disabled ({_PARENT_PID_ENV}={raw!r} is not a valid integer pid)")
    return

  mode = "Windows WaitForSingleObject (no polling)" if sys.platform == "win32" else "POSIX poll every 2s"
  _log(f"parent watchdog: enabled, watching pid {parent_pid} ({mode})")
  threading.Thread(target=_run_parent_watchdog, args=(parent_pid,), daemon=True).start()


_start_parent_watchdog()

if __name__ == "__main__":
  from litert_lm_cli import main as _cli_main

  _cli_main.main()
