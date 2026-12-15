# Running Blurt from source on Windows

This is the practical guide for building and running Blurt from source on a Windows host, plus a
deep dive into how its GPU acceleration works. If you just want to _use_ Blurt, you don't need any
of this. See the main [README.md](README.md) for the installer download.

This assumes you've read [CONTRIBUTING.md](CONTRIBUTING.md)'s "The real backend: LiteRT-LM"
section for the wire-protocol/architecture background; this doc is the Windows-specific how-to.

The runtime is pinned at `litert-lm` 0.20.1, on which the sidecar was re-verified (GPU engine, MTP
drafter, speech route, fallback ladder, engine-cache purge). Findings 1 and 2 and the first
tokens/s table below are from 0.14.0; the dictation replay numbers are from 0.20.1. GPU execution
specifically was verified against a real discrete NVIDIA GPU. See "GPU acceleration" below for the
exact commands/log lines and measurements.

## 1. Install Python 3.11+

Blurt's runtime requires Python **3.11 or newer**. The pinned `onnxruntime-directml` that runs the
speech recogniser requires 3.11 (`litert-lm` on its own would accept 3.10), and first-run setup
rejects an older interpreter up front. Install it with `winget`:

```powershell
winget install -e --id Python.Python.3.12
```

Open a **new** terminal afterwards so `PATH` picks up the install. Confirm with:

```powershell
python --version
```

## 2. Install Node.js

Blurt needs **Node.js >= 22.12.0**. That's the `engines` requirement of the `electron` package
(`node_modules/electron/package.json` once installed). Vite's own floor is looser (20.19.0 or
newer on the 20 line, or 22.12.0 and up), and it's a hard requirement too, not a soft
recommendation: Vite's config loader calls the Node built-in `crypto.hash()`, which was added in
Node 21.7.0 and backported to 20.12.0. Anything in the 20.12-20.18 or 21.0-21.6 ranges either lacks
`crypto.hash()` entirely or fails Vite's own engines check, and `npm run dev` dies immediately with:

```
TypeError: crypto.hash is not a function
    at getHash (.../node_modules/vite/dist/node/chunks/config.js:...)
```

```powershell
winget install -e --id OpenJS.NodeJS.LTS
node --version
```

## 3. Install the `litert-lm` CLI

```powershell
pip install litert-lm
```

This pulls `litert-lm` + `litert-lm-api` (the compiled native engine and its Python bindings) +
`litert-lm-builder`. No compiler, no Bazel, no Visual Studio needed. This is a prebuilt binary
wheel, unlike the from-source Bazel recipe in "Building `litert-lm` from source" below, which you
only need if you want to hand-modify the native engine itself.

Confirm the CLI is on `PATH`:

```powershell
litert-lm --version
```

## 4. Import a model

`litert-lm serve` only serves models that have been **registered** via `litert-lm import`. A
plain download or `.litertlm` file sitting on disk isn't enough on its own. Import gives the model
a short **alias**, and that alias (not the HuggingFace repo name) is what goes in the `"model"`
field of every request. Import is only a copy to `$LITERT_LM_DIR/models/<alias>/model.litertlm`,
so Blurt's `ModelManager` (`src/main/backend/modelManager.ts`) skips it and downloads straight to
that path. Blurt uses one model, Gemma 4 E2B (~2.4 GiB), under the alias `e2b`. If you're setting
things up by hand or debugging, here's the equivalent manually:

```powershell
litert-lm import --from-huggingface-repo litert-community/gemma-4-E2B-it-litert-lm gemma-4-E2B-it.litertlm e2b
```

The repo is ungated (Apache-2.0, no HuggingFace account/token needed). Downloads land in
`%USERPROFILE%\.litert-lm\models\<alias>\model.litertlm` by default (overridable via the
`LITERT_LM_DIR` environment variable; the app sets this itself to a sandboxed folder under its own
`userData` directory so it never touches your real `~/.litert-lm`; see
`ModelManager.getLitertLmDir()`).

Verify with:

```powershell
litert-lm list
```

which should show your imported alias with its size and import timestamp.

## 5. Run in dev (`npm run dev`)

```powershell
git clone <repo-url> C:\src\blurt
cd C:\src\blurt
npm install
npm run dev
```

**Run this on the Windows host itself**, not inside WSL2, for two independent reasons:

1. **Microphone access.** The renderer's audio capture (`useAudioCapture.ts`, real
   `getUserMedia`/`AudioWorklet`) needs a real audio input device with OS permission, which WSL2
   doesn't expose the way a native Windows Electron process does.
2. **GPU access for the model.** See "GPU acceleration" below. It needs a native Windows process
   with a direct path to your GPU's driver stack. A WSL2 process sits behind virtualized GPU
   passthrough with no real Vulkan ICD in the common case, so the sidecar falls back to CPU via its
   own fallback logic instead of actually using the GPU. The app knows and shows this truthfully
   (the status pill reads "Ready · CPU") rather than displaying
   anything it hasn't observed.

Both the Electron app and the `litert-lm serve` sidecar run as native Windows processes on the same
machine. There's no need to split them across hosts.

Once the window opens, Blurt downloads the model itself if it isn't there yet (the status pill
reads "Language model…" with a percentage). It fetches the same HuggingFace file as step
4, straight into the app's own `userData/litert-lm-home/models/e2b/model.litertlm`; a model you
imported by hand is not used, since the app doesn't read models imported outside its own folder.

Blurt runs `resources/serve_gpu.py` through the venv Python that `npm run dev` bootstraps for a
packaged build (see "GPU acceleration" below), on a free port the operating system picks at each
start, so there is no port to configure or to collide with. There's nothing to configure for GPU
vs. CPU either; it's decided automatically per machine.

## 6. GPU acceleration: how it works and what was measured

**Short version: GPU acceleration is automatic. It was verified end-to-end against a real discrete
NVIDIA GPU with 6 GB of VRAM, and decode throughput is ~3.4x faster than CPU once warm.** Getting
there needed a small wrapper script, because the pip `serve` CLI itself has no way to select a
backend. The two findings below explain why. Finding 1 was re-checked on `litert-lm` 0.20.1 (where
`serve` also reads a per-model entry from `config.json`, which `serve_gpu.py` now sets in memory);
Finding 2 was measured on 0.14.0.

### Supported hardware (this is not NVIDIA/RTX-specific)

GPU acceleration goes through **Dawn (WebGPU)**, whose Windows backend is **Direct3D 12**. Any
DX12-capable GPU is a supported adapter (NVIDIA, AMD, or Intel; discrete or integrated). Nothing in
Blurt or `resources/serve_gpu.py` filters, checks, or branches on a vendor/adapter name. The
GPU numbers throughout this doc (from a 6 GB discrete NVIDIA card) are one _measured example_,
not a requirement. Dawn logs
whichever adapter it actually picked: `Selected adapter: <name>, vendor=<vendor>, backend=Direct3D
12, adapterType=<Discrete|Integrated> GPU`. `<name>`/`<vendor>` come from your driver, never from
this codebase.

**Multi-GPU (hybrid graphics) laptops**: adapter selection is entirely delegated to Dawn/D3D12:
neither `litert-lm`'s Python API nor `serve_gpu.py` expose a way to force a specific physical GPU.
Confirmed on a machine with both an NVIDIA dGPU and an Intel iGPU: Dawn's default picked the
discrete GPU with zero configuration. If a different machine's default enumeration ever prefers the
integrated GPU instead, there is currently no supported knob to override that.

**Minimum VRAM**: budget **at least 4 GB of VRAM for E2B on GPU**, derived from this model's
measured GPU-resident footprint (~3.9 GB warm). A 6 GB card (the example used throughout this doc)
has comfortable headroom. Blurt does not check VRAM up front: a GPU that cannot hold the model
fails engine creation and the wrapper steps down its fallback ladder (to CPU if it has to), as
described below.

**Unsupported hardware**: no compatible DX12 adapter (or a GPU below Dawn's required feature level)
means the wrapper's own fallback (see "Fallback if GPU init fails" below) catches the failed engine
creation and walks down to CPU for the rest of that process's lifetime. This is reported truthfully as
"CPU (GPU unavailable)", never a silent/wrong "GPU" claim.

**Verify what's actually running, vendor-neutral**:

- NVIDIA: `nvidia-smi` (see "Verifying GPU" below)
- AMD/Intel: Task Manager -> Performance -> GPU (or the GPU column on the Processes tab)

Same idea either way, no NVIDIA-specific tool required.

**Finding 1: `litert-lm serve --help` exposes no backend-selection flag at all.**

```
Usage: litert-lm serve [OPTIONS]
Options:
  --config FILE       Path to a custom config.json file...
  --host TEXT         Host to listen on  [default: 127.0.0.1]
  --port INTEGER      Port to listen on  [default: 9379]
  --cors-origin TEXT  Allowed CORS origins...
  --verbose           Enable verbose logging
```

No `--backend` (the listing above is 0.20.1's; 0.14.0's had no `--config` and listened on `0.0.0.0`
by default). Reading the installed `litert_lm_cli/commands/serve/util.py` (0.14.0: `serve_util.py`),
the server calls `model.parse_backend(None, model_obj=m)` for the main model. With no backend
argument that takes the model's `backend` from litert-lm's per-model config
(`$LITERT_LM_DIR/config.json`, loaded once and cached in memory) if it has one, and otherwise
auto-detects from the model file's own metadata (0.14.0 had no config and always auto-detected). So
`serve`'s CLI never lets you force the backend, but that per-model config entry is the supported
lever, and it is what `serve_gpu.py` sets. (`litert-lm benchmark` and `litert-lm run` _do_ expose an
explicit `--backend [cpu|gpu|npu]` flag, just not `serve`.)

**Finding 2: the Gemma-4 `.litertlm` exports declare a hardcoded `cpu` backend constraint in their
own metadata for every section** (including the optional audio/vision adapters), which is what
`serve`'s auto-detect reads:

```
I0000 ... litert_lm_loader.cc:244] section_backend_constraint: cpu   (repeated per section)
```

**But that constraint does not actually block GPU execution of the main model.** It turns out to
matter only for the audio/vision adapters, which genuinely are CPU-only. Forcing `--backend gpu` on
`litert-lm benchmark` against the _same_ `cpu`-constrained E2B file, on a real discrete NVIDIA GPU,
the engine happily initializes GPU and runs real inference:

```
I0000 ... environment.cc:522] Selected adapter: <name>,
arch=<arch>, vendor=<vendor>, backend=Direct3D 12, adapterType=Discrete GPU
I0000 ... engine_settings.cc:101] The Main backend constraint is not set.
I0000 ... engine_settings.cc:98] The Audio backend constraint is matched: CPU
  MainExecutorSettings: backend: GPU
```

(`<name>`/`<arch>`/`<vendor>` come from your driver, same as elsewhere in this doc; on the machine
this was measured on, `vendor` read `nvidia`.)

**Measured tokens/s on `litert-lm` 0.14.0, no drafter** (`litert-lm benchmark`, Gemma 4 E2B, a 6 GB
discrete NVIDIA GPU, 128 prefill / 64 decode tokens, `--cache disk` default):

| Backend                         | Prefill tok/s | Decode tok/s | Init time                         |
| ------------------------------- | ------------- | ------------ | --------------------------------- |
| CPU                             | ~327          | ~16          | ~8s                               |
| GPU (cold, first run)           | ~49           | ~46          | ~15.5s (compiling WebGPU shaders) |
| GPU (warm, disk-cached shaders) | ~85           | ~54          | ~7.8s                             |

Decode throughput, which dominates perceived latency for anything longer than a couple words, is
**~3.4x faster on GPU once warm** (~54 vs ~16 tok/s). Prefill is actually _slower_ on GPU in this
configuration; that's fine for a dictation/chat workload where prefill is already fast in absolute
terms and decode length is what you feel. The first run after enabling GPU pays a one-time ~15s
shader-compile cost (`--cache disk`, the default, persists the compiled shaders next to the model
file so every run after the first is warm).

**What Blurt measures on `litert-lm` 0.20.1 with the MTP drafter.** The benchmark above is the raw
engine on 0.14.0. The number that matters is a dictation: 33 real cleanup requests (27 short, 2
medium, 4 over 1,000 characters) replayed one after another through the sidecar over HTTP, as the
app sends them, on an RTX 3060 Laptop GPU with 6 GB:

| Sidecar                              | All 33 requests | Short request, median | Long request, mean | First token, median |
| ------------------------------------ | --------------- | --------------------- | ------------------ | ------------------- |
| 0.14.0, GPU, no drafter              | 103 s           | 0.41 s                | 22 s               | 0.22 s              |
| 0.20.1, GPU, MTP drafter (this repo) | 48 s            | 0.25 s                | 10 s               | 0.16 s              |

That is about 2.1x less total time, and the long chunks, where decode dominates, take less than half
as long (output rate ~320 -> ~530 characters/s). On 0.20.1 the engine is ready about 2.6 s after the
process starts when its caches are warm, and about 8 s on the first start after they were purged
(see "Engine caches" below). The numbers come from replaying the requests once each, so expect a few
percent of run-to-run noise.

**How Blurt gets GPU without a `litert-lm serve --backend` flag:** `resources/serve_gpu.py` is a
thin wrapper (see its own doc comment for the full mechanism) that sets the model's entry in
litert-lm's own per-model config (`backend: gpu`, plus `speculative_decoding: on` for the MTP
drafter) before the engine loads, so the _main_ model is forced onto GPU while the audio/vision
adapters are left on their own (correctly CPU-constrained) default. This
was verified end-to-end against a real `litert-lm serve` process spawned this way, hitting
`/v1/chat/completions` and getting back a real completion with `MainExecutorSettings: backend: GPU`
and the `Selected adapter: ... Direct3D 12` line in the log. The sidecar always runs
this wrapper; there is no separate CPU-only command to opt into.

**Fallback if GPU init fails**: the wrapper loads the engine at startup down a three-step ladder,
each step tried once:

1. the GPU with the MTP drafter (speculative decoding on),
2. the GPU without the drafter,
3. the CPU (the drafter only ever runs on the GPU).

Each failed step logs one line, `[serve_gpu] engine load on the GPU with speculative decoding failed
(...); trying the GPU without speculative decoding.` and then the same for the next step; the step
that works logs `[serve_gpu] engine ready on gpu, speculative decoding off` (or `on`, or `cpu`). A
drafter problem therefore costs only the drafter, not the GPU. The sidecar stays on whatever step
worked for that process's lifetime. If the CPU load fails too, or the model file is missing (no
point trying other steps), the process exits with code 1 at once. If the sidecar process dies before
ever reporting ready at all (a harder failure, such as a native crash), the app's own `Sidecar`
retries the whole process once more with CPU forced via `LITERT_LM_SERVE_BACKEND=cpu`, so a machine
without a working GPU still ends up running rather than stuck in an error state. Crucially, none of
this fallback is silent to the user: the wrapper eagerly creates the engine at process startup
(before the sidecar looks "ready" to the Electron app) and prints an unambiguous
`BLURT_EFFECTIVE_BACKEND=gpu`/`=cpu` marker line to stdout as soon as it knows which backend it
actually got. The app parses that marker, and the status pill reflects the real backend, not just
the one it hoped for. The marker contract does not change with the ladder: it is still `gpu` or
`cpu`, and whether the drafter is on shows only in the `[serve_gpu]` log line.

**Engine caches and the runtime marker.** The engine writes its compiled-model caches (shader and
program caches, XNNPack weight caches) next to the model, as
`userData/litert-lm-home/models/e2b/model.litertlm_<mtime>_<size>...`. A new `litert-lm` may keep a
cache's file name but change what is in it, or leave old files behind. Upgrading a real 0.14 folder
to 0.20.1 turned the 12.9 MB program cache into a 26.5 MB mix of old and new entries, and 0.20 never
reads 0.14's differently named ~323 MB encoder caches (in that test the engine deleted them itself
on the first start, but nothing promises that for other versions). So the model folder carries a
small marker, `.blurt-cache-runtime`, holding the `litert-lm` version that wrote the caches
(for example `litert-lm 0.20.1`, from `importlib.metadata`). At startup, before the engine loads, if
the marker is missing or names another version, `serve_gpu.py` deletes every file in that folder
except `model.litertlm` and logs `[serve_gpu] engine caches were written by ..., this is ...:
removed N file(s), M MB; the engine rebuilds them once`. It writes the marker after the engine has
loaded, so a start that dies halfway purges again next time, and a file that cannot be deleted
withholds the marker for the same reason. When the marker matches it logs `engine caches were written
by litert-lm 0.20.1: kept`. `model.litertlm` is never touched, and neither are subfolders or a
folder with no model in it (a half-downloaded `.part` file is not swept). The cost is one cold start
after a runtime change (about 8 s instead of about 2.6 s here), after which starts are warm again.

**Patch guards.** `serve_gpu.py` reaches into `litert-lm` internals, so it checks them at startup
rather than failing silently after an upgrade. It logs `[serve_gpu] litert-lm 0.20.1 (these patches
were written for 0.20.1)` and, if the installed version differs, a `!!! WARNING !!!` line saying
the patches may be broken; it never exits over that. It warns the same way, and skips the affected
patch, when a target is missing (`openai_chat_completions` has no `litert_lm` global,
`LiteRTLMServer` or `get_or_initialize_server_engine` moved or changed signature,
`OpenAIHandler.do_POST` gone, `ModelConfig` lost its `backend` or `speculative_decoding` field). It
also warns when a patch would be installed but pointless: the chat handler no longer calls
`litert_lm.ConstrainedDecodingConfig(...)`, `config.load_config()` stopped returning a cached
object (the in-memory config edit relies on that), or `litert-lm` does not read back the backend and
drafter setting that was just made. After each load it reports the backend the engine really
reports, so the `BLURT_EFFECTIVE_BACKEND` marker stays truthful even then. After upgrading the pin,
grep a sidecar log for `WARNING` before trusting it.

**If you want to re-verify any of this yourself** once you've imported a model:

```powershell
litert-lm benchmark e2b --backend gpu --prefill-tokens 128 --decode-tokens 64 --verbose
litert-lm benchmark e2b --backend cpu --prefill-tokens 128 --decode-tokens 64 --verbose
```

Look for `Selected adapter: ... backend=Direct3D 12` in the GPU run's log and compare the two
`----- Results -----` blocks' decode tok/s.

**For full control** (custom accelerator flags, a patched engine, bundling a Python-free sidecar),
see "Building `litert-lm` from source" below. That's not needed for GPU acceleration itself (the
wrapper above covers that); it's only for going beyond what the pip wheel + wrapper combination
exposes.

### Verifying GPU: "is it actually on?"

The status pill tells the truth, but here's how to double-check yourself in
under a minute:

- **Status pill** (top of the app window): `Ready · GPU` once the sidecar's engine has actually
  confirmed it: not just "Ready" alone, and not `Ready · CPU` (that means it fell back).
- **main.log** (Settings > "Open logs folder"): grep for `effective-backend=gpu`: the line looks
  like `sidecar: effective-backend=gpu`. If the engine died instead, the line to look for is
  `sidecar: exited code=...`, which carries the engine's last output.
- **Task Manager** -> Performance -> GPU (or the GPU column on the Processes tab): a `python.exe`
  process should be visible with non-trivial VRAM usage (roughly 2-3 GiB for the E2B model) and its
  GPU-Util spikes while you're actively dictating/generating, not before, since the engine only
  runs inference on request.
- **One-liner from PowerShell**:

  ```powershell
  nvidia-smi
  ```

  Look for a `python.exe` row under "Processes" with nonzero GPU memory, and `GPU-Util` ticking up
  while a request is in flight. No `python.exe` row at all (only browser/desktop processes) means
  nothing is currently using the GPU: either the sidecar isn't running, or it's on CPU.

### Crash-safe cleanup

A normal app quit already kills the sidecar (`child.kill()`/Windows `TerminateProcess` terminates a
`python.exe` child spawned this way, releasing its VRAM immediately). A **hard crash or kill** of
the Electron process (Task Manager, `taskkill /f`, power loss) is also covered: `serve_gpu.py` runs
a parent-watchdog thread (`BLURT_PARENT_PID`, set automatically by `sidecar.ts`) that notices the
moment the Electron process dies and exits itself immediately, releasing the GPU/CPU engine's
memory. No orphaned model process is left running until your next launch.

## 7. Building a distributable (`npm run build:win`)

```powershell
npm run build
npm run build:win
```

`npm run build` runs `typecheck` then `electron-vite build` (main + preload + renderer);
`npm run build:win` additionally runs `electron-builder --win`, producing an NSIS installer per `electron-builder.yml`.

Must be run on a real Windows machine (or a Windows CI runner): electron-builder needs the Windows
toolchain to produce these. `electron-builder install-app-deps` will fail to rebuild `uiohook-napi`
(the push-to-talk key hook) unless Visual Studio Build Tools are installed; that failure is safe to
ignore, because the package ships a prebuilt N-API binary which loads correctly at runtime. The
installer is not code-signed, so a fresh install triggers a Windows SmartScreen warning. See the
README's Troubleshooting section for what to click through.

You do not need a Windows machine of your own for this. `.github/workflows/build-windows.yml` runs
the same two commands on a `windows-latest` runner, after the same typecheck, lint and tests as CI, and uploads
the installer (plus `latest.yml` and the blockmap) as a build artifact. It runs on every push to
`main` (so a release commit produces its installer without anyone remembering to trigger it) and
can be started by hand from the Actions tab.

Pushing a `v*` tag turns the same workflow into a release: it first fails unless the tag equals
`v` plus the `package.json` version, then, after packaging, attaches the installer, `latest.yml` and
the blockmap to a **draft** GitHub release. Publishing that draft is what ships the update; see
[CONTRIBUTING.md](CONTRIBUTING.md)'s "Cutting a release".

That workflow also verifies the packaged output, because the ways this can go wrong are quiet rather
than loud: it checks that the `win32-x64` `uiohook-napi.node` is present (push-to-talk silently fails
to load without it), that `serve_gpu.py` sits beside `app.asar` where `gpuWrapperPath.ts` looks for it
(the sidecar can never start otherwise), and that an installer was actually produced at all. Note the
first of those specifically: `uiohook-napi` ships prebuilds for every platform, so checking that
"a `uiohook-napi.node` exists" proves nothing - an earlier version of that check passed while only
ever looking at the darwin and linux binaries.

This has been run on a real Windows host and the resulting installer was verified
end to end: boot to a ready backend on GPU, a second launch refused by the single-instance lock,
and a clean shutdown with no orphaned sidecar process.

Note that `litert-lm` itself is **not bundled** by `electron-builder`; it's a separate install the
end user's copy of Blurt sets up for itself on first launch (see
`src/main/runtime/firstRunSetup.ts`), or that you provide yourself when developing, exactly as
described in steps 1-4 above.

## Building `litert-lm` from source

Not needed for GPU acceleration itself (the pip wheel + `serve_gpu.py` wrapper above covers that).
It's only useful if you need custom accelerator flags or a patched engine. A documented from-source
Windows build recipe exists upstream (see
[google-ai-edge/LiteRT-LM](https://github.com/google-ai-edge/LiteRT-LM),
`docs/getting-started/build-and-run.md`): Visual Studio 2022 ("Desktop development with C++"),
Bazel via Bazelisk, Git for Windows (its bundled `bash.exe` is required, since some build steps
shell out to it), Python 3.13, a JDK, and enabling NTFS long paths (`LongPathsEnabled` registry key,
since Bazel's output tree nests deep). CPU builds are
`bazelisk build //runtime/engine:litert_lm_main --config=windows`; GPU (WebGPU/Dawn/D3D12) builds
additionally need `--define=litert_runtime_link_mode=dynamic
--define=resolve_symbols_in_exec=false` and require copying the prebuilt accelerator DLLs
(`prebuilt/windows_x86_64/*.dll`) plus Dawn's `dxcompiler.dll`/`dxil.dll` (fetched hermetically by
Bazel from Microsoft's DirectXShaderCompiler releases) into the same directory as the built binary.
A hand-built binary doesn't get these copied automatically the way the upstream Python-wheel build
target does.

## Summary checklist

- [ ] `winget install -e --id Python.Python.3.12` (or any 3.11+)
- [ ] `winget install -e --id OpenJS.NodeJS.LTS` and confirm `node --version` is >= 22.12.0
- [ ] `pip install litert-lm`
- [ ] `litert-lm import --from-huggingface-repo litert-community/gemma-4-E2B-it-litert-lm gemma-4-E2B-it.litertlm e2b`
- [ ] `npm install && npm run dev`; the first launch downloads the model by itself
- [ ] GPU acceleration is automatic (~3.4x faster decode, measured on a discrete NVIDIA GPU; see
      section 6); drops to CPU on its own if GPU init fails, and the status pill says so
      truthfully if it does
- [ ] Model/VRAM is cleaned up on quit _and_ on a hard crash; see "Crash-safe cleanup" above
- [ ] `npm run build && npm run build:win` on a real Windows machine to produce an installer
