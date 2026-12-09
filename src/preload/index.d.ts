import type { Api, ElectronInfo } from './index'

declare global {
  interface Window {
    electron: ElectronInfo
    api: Api
  }
}
