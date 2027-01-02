interface ElectronAPI {
  getAudioDevices: () => Promise<any>
  setupVirtualAudio: () => Promise<any>
  getControllers: () => Promise<any>

  // Navigation for static export
  navigate: (route: string) => Promise<void>

  // File dialog
  selectAudioFile: () => Promise<{
    filePath: string
    fileName: string
  } | null>
  readAudioFile: (filePath: string) => Promise<{ buffer: Buffer; mimeType: string; fileName: string } | { error: string }>

  // Directory browsing for the in-app file picker (components/AudioFilePicker.tsx).
  // All three are enforced against the allowlist in main/audio-file-guard.js —
  // an out-of-allowlist dirPath/filePath returns `error` instead of throwing.
  openDirectory: () => Promise<string | null>
  listDirectory: (dirPath: string) => Promise<{
    entries: { name: string; path: string; isDir: boolean }[]
    error: string | null
    truncated: boolean
    totalCount: number
  }>
  getDefaultAudioDir: () => Promise<string>
  // Parent directory of `p`, computed via Node's path.dirname in the main
  // process — backs AudioFilePicker's goUp() so it doesn't string-split
  // paths or guess at drive roots client-side. Pure path math, not
  // allowlist-checked (see main/index.js's path:dirname handler); the
  // result still passes through listDirectory's own allowlist guard.
  pathDirname: (p: string) => Promise<string>

  // Drag-and-drop (components/Haute42Layout.tsx, components/AudioFilePicker.tsx).
  // getPathForFile is synchronous — it wraps Electron's webUtils.getPathForFile,
  // not an IPC round-trip. prepareDroppedAudioFile runs the dropped path through
  // the same allowlist/extension guard as read-audio-file and grants its folder
  // (main/index.js's fs:prepareDroppedAudioFile), so it must be awaited before
  // the file is treated as assignable.
  getPathForFile: (file: File) => string
  prepareDroppedAudioFile: (filePath: string) => Promise<
    | { filePath: string; fileName: string }
    | { error: 'folder' | 'unsupported' | 'not-found'; message: string }
  >

  // Store management for persistent data
  storeGet: (key: string) => Promise<any>
  storeSet: (key: string, value: any) => Promise<boolean>
  storeDelete: (key: string) => Promise<boolean>
  storeClear: () => Promise<boolean>

  // Global hotkey management
  registerHotkey: (key: string, buttonIndex: number) => Promise<any>
  unregisterHotkey: (key: string) => Promise<any>
  toggleGlobalHotkeys: (enabled: boolean) => Promise<any>
  getRegisteredHotkeys: () => Promise<any>

  // HID stop button — raw-byte pattern captured from main's HID poller
  armHidStopCapture: () => Promise<{ success: boolean }>
  clearHidStopPattern: () => Promise<{ success: boolean }>
  hasHidStopPattern: () => Promise<{ success: boolean; present: boolean }>
  onHidStopCaptured: (callback: (snapshot: number[]) => void) => (() => void)
  // Legacy, no-op kept for backwards compatibility during rollout
  setHidStopButton: (buttonId: number | null) => Promise<{ success: boolean }>

  // HID controller input — primary gamepad path, decoded in the main process
  hidGetState: () => Promise<{ success: boolean; connected: boolean; buttonIds: number[] }>
  onHidButtons: (callback: (buttonIds: number[]) => void) => (() => void)
  onHidConnectionChanged: (callback: (connected: boolean) => void) => (() => void)

  // HID calibration (used by the /calibrate page)
  hidGetCalibration: () => Promise<{ success: boolean; defaults: Record<string, number>; overrides: Record<string, number> }>
  hidSetCalibration: (overrides: Record<string, number>) => Promise<{ success: boolean; overrides?: Record<string, number>; error?: string }>
  hidClearCalibration: () => Promise<{ success: boolean }>
  onHidRawReport: (callback: (payload: { report: number[]; sources: string[] }) => void) => (() => void)

  // Event listeners (return cleanup functions to remove the specific listener)
  onHotkeyTriggered: (callback: (buttonIndex: number) => void) => (() => void)
  onGlobalStopAudio: (callback: () => void) => (() => void)

  // Audio diagnostics
  writeAudioDiag: (data: string) => Promise<string>

  // ASIO Audio Engine
  asioGetDevices: () => Promise<{ success: boolean; devices: any[] }>
  asioInitialize: (deviceId?: string) => Promise<{ success: boolean; device?: string; mode?: string; sampleRate?: number; error?: string }>
  asioShutdown: () => Promise<{ success: boolean; error?: string }>
  asioStatus: () => Promise<any>
  asioLoadSound: (filePath: string) => Promise<{ success: boolean; error?: string }>
  asioCachePcm: (filePath: string, pcmData: any) => Promise<{ success: boolean; samples?: number; error?: string }>
  asioUnloadSound: (filePath: string) => Promise<{ success: boolean; error?: string }>
  asioPlaySound: (filePath: string, options?: { volume?: number; loop?: boolean; restart?: boolean }) => Promise<{ success: boolean; error?: string }>
  asioStopSound: (filePath: string) => Promise<{ success: boolean; error?: string }>
  asioStopAll: () => Promise<{ success: boolean; error?: string }>
  asioSetVolume: (filePath: string, volume: number) => Promise<{ success: boolean; error?: string }>
  asioSetMasterVolume: (volume: number) => Promise<{ success: boolean; error?: string }>
  asioTestTone: () => Promise<{ success: boolean; error?: string }>
  asioReconnect: () => Promise<{ success: boolean; device?: string; reconnected?: boolean; error?: string }>
  asioDiag: () => Promise<any>

  // ASIO stream health events
  onAsioStreamLost: (callback: (reason: string) => void) => (() => void)
  onAsioStreamRecovered: (callback: (device: string) => void) => (() => void)

  // GP2040-CE Controller Config
  gp2040CheckConnection: () => Promise<{ connected: boolean; version?: any; error?: string }>
  gp2040GetPinMappings: () => Promise<{ success: boolean; mappings?: Record<string, { pin: number; gamepadIndex: number | null }>; error?: string }>
  gp2040SetPinMappings: (mappings: Record<string, any>) => Promise<{ success: boolean; error?: string }>
  gp2040GetGamepadOptions: () => Promise<{ success: boolean; options?: any; error?: string }>
  gp2040SetGamepadOptions: (options: any) => Promise<{ success: boolean; error?: string }>
  gp2040GetAddonsOptions: () => Promise<{ success: boolean; options?: any; error?: string }>
  gp2040AnalyzeMappings: (mappings: Record<string, any>) => Promise<any>

  // Discord RPC (connection + OAuth handshake)
  discordConnect: () => Promise<DiscordStatus>
  discordDisconnect: () => Promise<DiscordStatus>
  discordStatus: () => Promise<DiscordStatus>
  discordGetConfig: () => Promise<DiscordPublicConfig>
  discordSetVoiceSettings: (settings: DiscordVoiceSettingsInput) => Promise<DiscordVoiceSettings>
  discordGetVoiceSettings: () => Promise<DiscordVoiceSettings>
  discordSetActivity: (activity: DiscordActivityInput | null) => Promise<unknown>
  discordRefreshActivity: (enabled?: boolean) => Promise<{ success: boolean }>
  onDiscordStatusChanged: (callback: (status: DiscordStatus) => void) => (() => void)
  onDiscordVoiceStateChanged: (callback: (state: DiscordVoiceState) => void) => (() => void)

  // Prelive API-key pairing (games:read history → highest-priority game tier)
  preliveSetApiKey: (apiKey: string) => Promise<PreliveStatus>
  preliveGetStatus: () => Promise<PreliveStatus>
  preliveDisconnect: () => Promise<PreliveStatus>
  preliveMarkMoment: () => Promise<{ ok: boolean; message: string }>
  preliveOpenApiKeysPage: () => Promise<{ success: boolean }>
  onPreliveStatusChanged: (callback: (status: PreliveStatus) => void) => (() => void)

  // Camera recording for Prelive's clips
  cameraRecordingGetStatus: () => Promise<import('../utils/cameraRecording').CameraRecordingStatus>
  cameraRecordingSetSettings: (
    patch: Partial<import('../utils/cameraRecording').CameraSettings>,
  ) => Promise<import('../utils/cameraRecording').CameraRecordingStatus>
  cameraRecordingFindEncoder: () => Promise<{ listed: boolean; encoder: string | null }>
  cameraRecordingOpenPluginPage: () => Promise<void>
  cameraRecordingDeleteAll: () => Promise<{ refused: boolean; kept: number }>
  cameraRecordingReportObs: (
    activity: import('../utils/cameraRecording').ObsActivity,
    report: import('../utils/cameraRecording').CameraReport,
  ) => void
  onCameraRecordingStatusChanged: (
    callback: (status: import('../utils/cameraRecording').CameraRecordingStatus) => void,
  ) => (() => void)

  // OBS Setup tool (bundled standalone binary — PRE-392)
  obsSetupRun: () => Promise<{ success: boolean; error?: string }>
  obsSetupGetVersionInfo: () => Promise<ObsSetupVersionInfo | null>

  // Auto-updater (silent background download, user-gated install)
  getUpdateStatus: () => Promise<UpdateStatus>
  quitAndInstall: () => Promise<{ success: boolean }>
  onAppUpdateStatusChanged: (callback: (status: UpdateStatus) => void) => (() => void)

  // Cleanup
  removeAllListeners: () => void

  // Logging
  logError: (error: { message: string; stack?: string; details?: any; componentStack?: string }) => void
}

type UpdateState = 'idle' | 'available' | 'downloaded' | 'error'

interface UpdateStatus {
  state: UpdateState
  version: string | null
  error: string | null
}

interface ObsSetupVersionInfo {
  version: string
  tag: string
  asset: string
  publishedAt: string | null
  fetchedAt: string
}

type DiscordConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'awaiting-authorization'
  | 'connected'
  | 'error'

interface DiscordUser {
  id: string
  username: string
  discriminator?: string
  global_name?: string | null
  avatar?: string | null
}

interface DiscordStatus {
  status: DiscordConnectionStatus
  error: string | null
  user: DiscordUser | null
}

interface DiscordPublicConfig {
  hasAuth: boolean
}

interface DiscordVoiceSettingsInput {
  mute?: boolean
  deaf?: boolean
}

interface DiscordVoiceSettings {
  mute?: boolean
  deaf?: boolean
  [key: string]: unknown
}

interface DiscordVoiceState {
  muted: boolean
  deafened: boolean
}

interface DiscordActivityInput {
  details?: string
  state?: string
  startTimestamp?: number
  largeImageKey?: string
}

// Prelive pairing status — NEVER carries the API key itself, only whether the
// last history fetch succeeded and how many games are cached.
interface PreliveStatus {
  connected: boolean
  error: string | null
  gameCount: number
  games: string[]
  lastFetchAt: number | null
}

declare global {
  interface Window {
    electronAPI?: ElectronAPI
  }
}

export {}