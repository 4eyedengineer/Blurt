# Blurt

Blurt is an offline dictation app for Windows. Hold a key or press record, speak, and get back
clean text with filler words removed and punctuation and capitalization fixed, ready to paste
anywhere. Speech recognition (NVIDIA Parakeet) and text cleanup (a local Gemma model) both run on
your own machine, so nothing you say leaves your computer.

<p align="center">
  <img src="docs/images/push-to-talk.gif" width="760" alt="The push-to-talk pill: a grey dot reading Opening mic, then a red pulsing dot as the spoken words stream in, then Cleaning up, a brief view of the filler words removed, and the cleaned sentence marked Pasted">
</p>

<p align="center">
  <a href="docs/images/dictate.png"><img src="docs/images/dictate.png" width="49%" alt="The Dictate screen after a dictation, showing the filler words and repeats cleanup removed and the numbers it wrote as digits"></a>
  <a href="docs/images/history.png"><img src="docs/images/history.png" width="49%" alt="The History screen listing past dictations with their time, word count and words per minute"></a>
</p>

macOS support (Apple Silicon) is written and in the repository, but nothing has been run on a Mac
yet and there is no supported macOS release yet. The `macos-preview-1` entry on the Releases page
is an old 1.1.0 test build, not something to install. See [MACOS.md](MACOS.md) for the current
state.

## Credit

Blurt exists because of Google's [AI Edge Eloquent](https://github.com/google-ai-edge/eloquent).
Eloquent showed that a small on-device model can do dictation cleanup well enough to use every
day, and it is the direct inspiration for this project's design, from the hold-to-talk flow to the
cleanup pass that runs after transcription. Blurt is an independent reimplementation for Windows,
which Eloquent does not currently target. It is not a Google product and is not affiliated with or
endorsed by Google.

## Requirements

Check these before downloading anything. The model and speech recogniser downloads together are
several gigabytes, so it is better to find a missing prerequisite first.

- **Windows 10 or 11, 64-bit, or macOS 14.0 (Sonoma) or later on Apple Silicon.** Intel Macs are
  not supported: the engine's Python dependency (`litert-lm-api`) only ships an Apple Silicon
  build, so an Intel Mac cannot run the local model at all. macOS 14 is the floor because the
  speech recogniser's ONNX Runtime package only publishes `macosx_14_0_arm64` wheels. **macOS
  support is implemented but has not yet been run on real Apple Silicon hardware** - see
  [MACOS.md](MACOS.md) for exactly what that means and what to watch for.
- **Python 3.11 or newer, already installed and on `PATH`.** Blurt does not bundle Python.
  - On Windows, first launch looks for `py -3.12`, `py -3`, and then `python`. Get Python from
    [python.org](https://www.python.org/) and check "Add python.exe to PATH" during install.
  - On macOS, first launch looks for a Homebrew or python.org install, then a bare `python3`.
    Install one with `brew install python@3.12` or a python.org installer. macOS's built-in
    `/usr/bin/python3` does not count - see [MACOS.md](MACOS.md) for why.
  - If no Python 3.11+ is found, Blurt shows an error instead of guessing.
- **About 3.4 GB of free disk space** for the Gemma 4 E2B model: its 2.4 GB download plus a
  gigabyte to spare (the engine also builds about a gigabyte of compiled shader cache beside it).
  The speech recogniser (roughly 660 MB, with its own gigabyte to spare) and the Python runtime are
  on top. Blurt checks the free space before it starts each download; if there is not enough it
  says "Not enough disk space." and tries again every few minutes, so freeing room is all it takes.
- **A microphone.**

A GPU is optional. On Windows, if your machine has a usable one, Blurt uses it automatically and
dictation is noticeably faster; if not, Blurt falls back to your CPU on its own - this is verified
behavior. On Apple Silicon, the same automatic GPU/CPU selection is implemented via Metal, and
unified memory means there is no separate VRAM requirement - but this has not been run on real
hardware yet, so treat it as expected behavior, not a confirmed one; see [MACOS.md](MACOS.md).

## Install

Download `blurt-<version>-setup.exe` from the
[Releases page](https://github.com/4eyedengineer/Blurt/releases) and run it. It is a per-user
installer, so it needs no administrator rights. It creates Start Menu and desktop shortcuts and an
entry in "Installed apps" with an uninstaller.

The installer is not code-signed, so Windows SmartScreen will probably show a blue "Windows
protected your PC" warning the first time you run it. This is normal for a small independently
published app. Click **More info**, then **Run anyway**.

From 1.4.2 onward the Windows build keeps itself up to date. It checks this repository's Releases
at startup and every six hours, downloads anything newer in the background, and installs it the
next time you quit. Settings shows what it is doing, and offers a **Restart now** if you would
rather not wait. Because each release ships a block map, a typical update transfers a few MB rather
than the whole installer. The check is a plain read of this repo's public release feed on GitHub,
so GitHub sees an ordinary request, and Blurt sends it nothing about you or your dictation. The
download is verified against the SHA-512 published alongside it. Your models and history live
outside the install directory and are untouched by an update.

**macOS** (Apple Silicon, macOS 14.0 or later) is implemented but there is no supported macOS
release yet, and none of it has run on real hardware - see [MACOS.md](MACOS.md) for the honest
current state, and for building and running Blurt from source on a Mac in the meantime. Once a
build is published, install is the usual drag-to-Applications `.dmg`; without a paid Apple
Developer ID signing it, Gatekeeper will block the first launch rather than offering a
Windows-SmartScreen-style click-through, so MACOS.md also covers the workaround.

First launch does some one-time setup, the same on both platforms.

1. If Blurt cannot find a healthy Python virtual environment, it shows a short setup screen with a
   step list and a live log while it creates one and installs the pinned runtime packages into it
   from PyPI: `litert-lm` (the language model engine), `onnxruntime-directml` on Windows or
   `onnxruntime` on macOS, `onnx-asr`, and `numpy`, plus whatever pip pulls in as their
   dependencies. The exact pins are `runtimePipSpecs` in `src/main/runtime/venvResolver.ts`. If it
   fails (no Python found, no network for pip), the step that failed turns red and the screen
   offers **Try again**; closing it quits Blurt.
2. The first time the engine starts, Blurt downloads the speech recogniser, NVIDIA Parakeet TDT
   0.6B (int8 ONNX), from Hugging Face. That is roughly 660 MB, a one-time download, and the
   status shows "Speech model…" with a percentage while it runs. Without it there is no
   transcription, so dictation does not work until it has finished.
3. Blurt then downloads the language model that cleans up the text, Gemma 4 E2B, from Hugging
   Face. There is only one, and nothing to choose or start: it is roughly 2.4 GB, a one-time
   download of a fixed, checked version of the file, and the status shows "Language model…" with a
   percentage while it runs. An interrupted download resumes where it stopped.

If a download fails (the network drops, Hugging Face is down, the drive is full, or the connection
goes quiet for a minute), the status says "Model download failed. Retrying…" and Blurt tries again
by itself, after 15 seconds, 30 seconds and a minute, then every five minutes. You do not need to
restart it, and closing the window to the tray does not interrupt that.

Blurt is ready after that. Open **Dictate** and press record, or use push-to-talk from anywhere.

## Privacy

- Speech recognition and text cleanup both run locally, against the recogniser and the model you
  downloaded. Audio and transcripts are never sent anywhere for inference.
- Blurt contacts three places, and none of them is sent your audio, text, or history:
  - **PyPI** (through `pip`), at first run, to install the runtime packages described above.
  - **Hugging Face**, to download the Gemma model you choose and the speech recogniser.
  - **GitHub Releases**, in the Windows build only, to check for updates at startup and every six
    hours and to download one when it finds it.
- If you run from source, npm is also contacted when you install dependencies.
- Dictation history is stored locally on disk and is never uploaded.
- There is no telemetry, no analytics, no crash reporting, and no account or sign-in.

## Using Blurt

- **Dictate tab.** Press the record button and speak. A live transcript streams in as you talk.
  When you stop, a cleanup pass runs automatically and briefly shows what changed before settling
  on the cleaned text. The Key Points, Formal, Short, and Long buttons rewrite the result in that
  style. There is also a copy button and a voice edit box, where you can type an instruction such
  as "replace foo with bar".
- **Push-to-talk.** Hold a configurable key, Right Ctrl by default, from anywhere in Windows. A
  small pill appears with a grey dot. Opening the audio device takes a second or two; once the
  microphone is actually live, a short tone plays and the dot turns red and pulses. That is your
  cue that Blurt is really listening, rather than just that you pressed the key. Speak, then release the key. The text is cleaned up,
  copied to the clipboard, and pasted into whatever had focus if auto-paste is on. Push-to-talk
  dictations are saved to History like any other. You can change the key or turn off auto-paste in
  Settings. Right Alt is available there but not recommended, because Windows moves focus to the
  menu bar whenever Alt is pressed and released on its own, which takes focus away from the field
  you were typing in.
- **If you do not say anything**, nothing happens and the pill disappears. Blurt does not paste,
  does not touch your clipboard, and does not save a row to History.
- **Closing the window** leaves Blurt running in the system tray so push-to-talk keeps working
  with nothing on screen. Click the tray icon to bring the window back, or right-click it to quit.
  You can turn this off in Settings if you would rather the close button quit outright.
- **History** keeps every completed dictation from both the Dictate tab and push-to-talk. It is
  searchable by text, and clicking an entry reopens it.
- **Settings** is where you pick a microphone, manage custom vocabulary, set the global hotkey, and
  configure push-to-talk. The status pill in the sidebar reports whether the engine ended up on
  GPU or CPU, which is what actually happened rather than a choice.
- **Microphone** defaults to whatever Windows calls the default input. Picking a specific one is
  worth doing if you have several, because when a microphone disconnects Windows promotes another
  without asking, and some virtual devices record silence.

## Troubleshooting

- **"No Python 3.11+ installation was found."** On Windows, install Python 3.11 or newer from
  [python.org](https://www.python.org/) with "Add python.exe to PATH" checked, then relaunch
  Blurt. On macOS, install one with Homebrew (`brew install python@3.12`) or a python.org
  installer, then relaunch; macOS's built-in `/usr/bin/python3` is an Xcode Command Line Tools
  stub, not a full interpreter, so it does not count and Blurt does not look for it.
- **SmartScreen blocks the app.** Click **More info**, then **Run anyway**. See
  [Install](#install) above.
- **Push-to-talk or auto-paste does nothing on macOS.** Grant Blurt Accessibility access: System
  Settings > Privacy & Security > Accessibility. Without it, push-to-talk refuses to arm at all
  (attempting the key hook without permission is a known way to crash the whole app, so Blurt
  declines instead), and auto-paste's synthesized Cmd+V fails outright - the text still lands on
  your clipboard either way. Settings has an "Open System Settings" button next to push to talk
  that raises the permission prompt directly and re-arms push-to-talk as soon as it is granted.
  Rebuilding an unsigned copy of Blurt loses this permission every time, since macOS ties it to the
  app's code signature; see [MACOS.md](MACOS.md).
- **Uninstalling.** Uninstall Blurt like any other Windows app through Settings > Apps or the
  Start Menu shortcut. It asks separately whether to also remove your saved data, which includes
  settings, history, and the downloaded model, and whether to remove the shared Python runtime it
  set up. Keeping the runtime is safe if you plan to reinstall later. On macOS, quit Blurt and drag
  it from Applications to the Trash; there is no separate uninstall step for its data or runtime,
  since settings, history, the downloaded model, and the Python virtual environment all live
  together under `~/Library/Application Support/Blurt`, which you can delete by hand if you want
  everything gone.

## Contributing

Building from source, running the dev server, running the tests, and understanding how the pieces
fit together are all covered in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Blurt is licensed under the [GNU General Public License v3.0](LICENSE). You are free to run,
study, modify, and redistribute it. Any derivative work you distribute must also be licensed under
GPL-3.0 with its source made available.
