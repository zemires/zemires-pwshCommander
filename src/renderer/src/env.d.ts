/// <reference types="vite/client" />
import type { PcApi } from '@shared/ipc'

declare global {
  interface Window {
    pc: PcApi
  }
}

export {}
