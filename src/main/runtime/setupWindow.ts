import { BrowserWindow } from 'electron'
import type { SetupStepDef } from './firstRunSetup'
import { lockWebContents } from '../windowGuards'

// First-run setup screen: a step list plus a log tail, shown when no healthy venv is found.
// Self-contained on purpose (static HTML via a `data:` URL, no preload or IPC; main pushes
// updates through `executeJavaScript`).

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderHtml(steps: SetupStepDef[]): string {
  const stepItems = steps
    .map(
      (step) =>
        `<li id="step-${step.id}" data-state="pending"><span class="mark"></span><span class="label">${escapeHtml(step.label)}</span></li>`
    )
    .join('')

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>Blurt - First-run setup</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 20px;
    background: #111318; color: #e6e8ec;
    font-family: -apple-system, "Segoe UI", sans-serif;
    font-size: 13px;
    /* The window is sized for the collapsed view (see SetupWindow's
       constructor). Expanding "Show details" adds the log's full height, so
       the body has to be able to scroll rather than clip it. */
    overflow-y: auto;
  }
  h1 { font-size: 15px; margin: 0 0 4px; font-weight: 600; }
  p.sub { margin: 0 0 16px; color: #9aa1ac; }
  ul#steps { list-style: none; margin: 0 0 16px; padding: 0; }
  ul#steps li {
    display: flex; align-items: center; gap: 8px;
    padding: 6px 0; color: #9aa1ac;
  }
  ul#steps li .mark {
    width: 14px; height: 14px; border-radius: 50%;
    border: 1.5px solid #4a5160; flex: 0 0 auto;
  }
  ul#steps li[data-state="active"] { color: #e6e8ec; }
  ul#steps li[data-state="active"] .mark { border-color: #5b9dff; background: #5b9dff44; }
  ul#steps li[data-state="done"] { color: #e6e8ec; }
  ul#steps li[data-state="done"] .mark { border-color: #3ecf6a; background: #3ecf6a; }
  ul#steps li[data-state="error"] { color: #ffb4b0; }
  ul#steps li[data-state="error"] .mark { border-color: #ef5350; background: #ef5350; }
  #log-details summary {
    cursor: pointer; color: #9aa1ac; font-size: 12px;
    margin-bottom: 8px; user-select: none;
  }
  #log {
    background: #0a0b0e; border: 1px solid #23262e; border-radius: 6px;
    padding: 10px; height: 220px; overflow-y: auto;
    font-family: "Cascadia Mono", Consolas, monospace; font-size: 11.5px;
    line-height: 1.5; color: #9aa1ac; white-space: pre-wrap;
  }
  #error {
    display: none; margin-top: 16px; padding: 12px;
    border: 1px solid #ef5350; border-radius: 6px;
    background: #ef535022; color: #ffb4b0;
  }
  #error.visible { display: block; }
  #error .actions { display: flex; gap: 8px; margin-top: 12px; }
  #error button {
    font: inherit; padding: 6px 14px; border-radius: 6px; cursor: pointer;
    border: 1px solid #ef5350; background: #ef5350; color: #111318;
  }
  #error button.secondary { background: transparent; color: #ffb4b0; }
  #error button:disabled { opacity: 0.5; cursor: default; }
  #error button:focus-visible { outline: 2px solid #e6e8ec; outline-offset: 2px; }
</style>
</head>
<body>
  <h1>Setting up Blurt</h1>
  <p class="sub">One-time setup. This runs only on first launch.</p>
  <ul id="steps">${stepItems}</ul>
  <details id="log-details">
    <summary>Show details</summary>
    <div id="log"></div>
  </details>
  <div id="error">
    <div id="error-message"></div>
    <div class="actions">
      <button id="retry" type="button">Try again</button>
      <button id="close" type="button" class="secondary" title="Quit Blurt">Close</button>
    </div>
  </div>
  <script>
    window.__setStep = function (id, state) {
      var el = document.getElementById('step-' + id);
      if (el) el.setAttribute('data-state', state);
    };
    window.__appendLog = function (line) {
      var log = document.getElementById('log');
      var row = document.createElement('div');
      row.textContent = line;
      log.appendChild(row);
      log.scrollTop = log.scrollHeight;
    };
    window.__showFatalError = function (message) {
      document.getElementById('error-message').textContent = message;
      document.getElementById('error').classList.add('visible');
      var d = document.getElementById('log-details');
      if (d) d.open = true;
      var retry = document.getElementById('retry');
      retry.disabled = false;
      document.getElementById('close').disabled = false;
      retry.focus();
    };
    // Settles with the button the user presses; main waits on it (there is no IPC from this page).
    window.__waitForChoice = function () {
      return new Promise(function (resolve) {
        function choose(choice) {
          document.getElementById('retry').disabled = true;
          document.getElementById('close').disabled = true;
          resolve(choice);
        }
        document.getElementById('retry').onclick = function () { choose('retry'); };
        document.getElementById('close').onclick = function () { choose('close'); };
      });
    };
    // Back to setting up: every step pending, the failure hidden, the log kept.
    window.__reset = function () {
      var items = document.querySelectorAll('#steps li');
      for (var i = 0; i < items.length; i++) items[i].setAttribute('data-state', 'pending');
      document.getElementById('error').classList.remove('visible');
    };
  </script>
</body>
</html>`
}

export class SetupWindow {
  private readonly window: BrowserWindow
  private readonly ready: Promise<void>

  constructor(steps: SetupStepDef[]) {
    this.window = new BrowserWindow({
      width: 560,
      // Sized for the collapsed view (title, subtitle, three steps); the error path grows it.
      height: 300,
      resizable: true,
      autoHideMenuBar: true,
      backgroundColor: '#111318',
      title: 'Blurt - First-run setup',
      // No preload and nothing the page needs from Node: main drives it
      // through executeJavaScript.
      webPreferences: { sandbox: true }
    })
    lockWebContents(this.window.webContents, 'setup', false)
    const html = renderHtml(steps)
    this.ready = this.window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .then(() => undefined)
  }

  private async run(script: string): Promise<void> {
    await this.ready
    if (this.window.isDestroyed()) return
    try {
      await this.window.webContents.executeJavaScript(script)
    } catch {
      // Best-effort: a render glitch must not take down the setup it reports on.
    }
  }

  setStepState(id: string, state: 'active' | 'done' | 'error'): Promise<void> {
    return this.run(`window.__setStep(${JSON.stringify(id)}, ${JSON.stringify(state)})`)
  }

  appendLog(line: string): Promise<void> {
    return this.run(`window.__appendLog(${JSON.stringify(line)})`)
  }

  /** Setup failed: shows why, with Try again and Close, and grows the window to fit the log (the page force-opens it). */
  showFatalError(message: string): Promise<void> {
    if (!this.window.isDestroyed()) {
      this.window.setContentSize(560, 560)
      this.window.center()
    }
    return this.run(`window.__showFatalError(${JSON.stringify(message)})`)
  }

  /**
   * Resolves once the user presses Try again ('retry') or leaves ('close': the Close button, or
   * the window's own close box). The Close button closes the window here, so either way it is gone
   * when this says 'close'.
   */
  waitForChoice(): Promise<'retry' | 'close'> {
    return new Promise((resolve) => {
      if (this.window.isDestroyed()) return resolve('close')
      const onClosed = (): void => resolve('close')
      this.window.once('closed', onClosed)
      void this.ready
        .then(() => this.window.webContents.executeJavaScript('window.__waitForChoice()'))
        .then(
          (choice: unknown) => {
            if (choice === 'retry') {
              this.window.removeListener('closed', onClosed)
              resolve('retry')
            } else {
              resolve('close')
              this.close()
            }
          },
          // The page went away mid-wait, which is the window closing.
          () => resolve('close')
        )
    })
  }

  /** Ready for another attempt: steps back to pending, the failure hidden. */
  async reset(): Promise<void> {
    await this.appendLog('--- Trying again ---')
    await this.run('window.__reset()')
  }

  close(): void {
    if (!this.window.isDestroyed()) this.window.close()
  }
}
