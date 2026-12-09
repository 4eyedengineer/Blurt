import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Build targets for the Node (main, preload) and Chromium (renderer) that
// Electron 45 ships: Node 24.22 and Chromium 156.
//
// Pinned by hand because electron-vite derives these from the installed
// Electron's major version using a lookup table that ends at Electron 39
// (electron-vite 5) or 44 (electron-vite 6.0.0). For any Electron newer than
// its table it silently falls back to the *oldest* row - Electron 22's
// node16.17 / chrome108 - and down-levels the whole bundle to that. Revisit
// whenever Electron's major version changes, and drop this once electron-vite
// learns the new one.
const NODE_TARGET = 'node24.22'
const CHROME_TARGET = 'chrome156'

export default defineConfig({
  main: {
    build: { target: NODE_TARGET },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  preload: {
    build: { target: NODE_TARGET },
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    }
  },
  renderer: {
    build: { target: CHROME_TARGET },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [react()]
  }
})
