import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import Head from 'next/head'
import { useRouter } from 'next/router'
import { useSimpleGamepad } from '../hooks/useSimpleGamepad'
import { Haute42Layout } from '../components/Haute42Layout'
import { useAudioEngine, AudioMode } from '../hooks/useAudioEngine'
import { usePersistentStorage } from '../hooks/usePersistentStorage'
import { useOBS, OBSAction } from '../contexts/OBSContext'
import { useLiveSplit, LiveSplitAction } from '../contexts/LiveSplitContext'
import { useDiscord, DiscordAction } from '../contexts/DiscordContext'
import { OBSSettings } from '../components/OBSSettings'
import { LiveSplitSettings } from '../components/LiveSplitSettings'
import { DiscordSettings } from '../components/DiscordSettings'
import { PreliveSettings } from '../components/PreliveSettings'
import { CameraRecordingSettings } from '../components/CameraRecordingSettings'
import { usePrelive } from '../contexts/PreliveContext'
import { OBSActionAssigner } from '../components/OBSActionAssigner'
import { URLInputModal } from '../components/URLInputModal'
import { AudioFilePicker } from '../components/AudioFilePicker'
import { ProfileSelector } from '../components/ProfileSelector'
import { BoardBuilder } from '../components/BoardBuilder'
import { useProfileManager } from '../hooks/useProfileManager'
import { ButtonPosition, ButtonShape, CombinedAction } from '../types/profile'
import { APP_CONFIG, HAUTE42_LAYOUT } from '../config/constants'
import { useTheme } from '../contexts/ThemeContext'
import logger from '../utils/logger'
import { HotkeyScheme, getPadHotkeys, countRiskyPadHotkeys } from '../utils/hotkeyScheme'
import { deriveButtonFileErrors } from '../utils/soundErrors'
import { runWithConcurrencyLimit } from '../utils/concurrency'

// --- Inline SVG icons ---
const ChevronIcon = ({ open }: { open: boolean }) => (
  <svg
    className={`w-4 h-4 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}
    fill="none" stroke="currentColor" viewBox="0 0 24 24"
  >
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
  </svg>
)

const GearIcon = () => (
  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
  </svg>
)

const SunIcon = () => (
  <svg className="w-4 h-4 text-yellow-400" fill="currentColor" viewBox="0 0 20 20">
    <path fillRule="evenodd" d="M10 2a1 1 0 011 1v1a1 1 0 11-2 0V3a1 1 0 011-1zm4 8a4 4 0 11-8 0 4 4 0 018 0zm-.464 4.95l.707.707a1 1 0 001.414-1.414l-.707-.707a1 1 0 00-1.414 1.414zm2.12-10.607a1 1 0 010 1.414l-.706.707a1 1 0 11-1.414-1.414l.707-.707a1 1 0 011.414 0zM17 11a1 1 0 100-2h-1a1 1 0 100 2h1zm-7 4a1 1 0 011 1v1a1 1 0 11-2 0v-1a1 1 0 011-1zM5.05 6.464A1 1 0 106.465 5.05l-.708-.707a1 1 0 00-1.414 1.414l.707.707zm1.414 8.486l-.707.707a1 1 0 01-1.414-1.414l.707-.707a1 1 0 011.414 1.414zM4 11a1 1 0 100-2H3a1 1 0 000 2h1z" clipRule="evenodd" />
  </svg>
)

const MoonIcon = () => (
  <svg className="w-4 h-4 text-indigo-400" fill="currentColor" viewBox="0 0 20 20">
    <path d="M17.293 13.293A8 8 0 016.707 2.707a8.001 8.001 0 1010.586 10.586z" />
  </svg>
)

// --- Collapsible sidebar section ---
function SidebarSection({ title, defaultOpen = true, children, theme }: {
  title: string
  defaultOpen?: boolean
  children: React.ReactNode
  theme: string
}) {
  const [open, setOpen] = useState(defaultOpen)

  return (
    <div className={`border-b ${theme === 'light' ? 'border-gray-200' : 'border-gray-800'}`}>
      <button
        onClick={() => setOpen(!open)}
        className={`w-full flex items-center justify-between px-4 py-3 text-left text-sm font-semibold transition-colors ${
          theme === 'light'
            ? 'text-gray-700 hover:bg-gray-100'
            : 'text-gray-300 hover:bg-gray-800/50'
        }`}
      >
        {title}
        <ChevronIcon open={open} />
      </button>
      <div className="sidebar-section-content" aria-hidden={!open}>
        <div>
          <div className={`px-4 pb-4 space-y-3 ${open ? '' : 'invisible'}`}>
            {children}
          </div>
        </div>
      </div>
    </div>
  )
}

// --- Status dot ---
function StatusDot({ active, live }: { active: boolean; live?: boolean }) {
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${
        active
          ? live
            ? 'bg-red-500 status-dot-live'
            : 'bg-green-500'
          : 'bg-gray-500'
      }`}
    />
  )
}

export default function Home() {
  const router = useRouter()
  const { theme, toggleTheme } = useTheme()
  // Direct button-down handler ref — called synchronously from the gamepad poll loop,
  // bypassing the React rendering cycle for zero-latency drum pad audio.
  const buttonDownHandlerRef = useRef<(gamepadId: number) => void>(() => {})
  // Stop button refs — synchronous path, same as drum pads, works when unfocused.
  const stopButtonIdRef = useRef<number | null>(null)
  const onStopDownRef = useRef<() => void>(() => {})
  const { buttonStates, connected } = useSimpleGamepad(buttonDownHandlerRef, stopButtonIdRef, onStopDownRef)
  const [audioMode, setAudioMode] = usePersistentStorage<AudioMode>('audio-output-mode', 'wdm')
  const { playSound, stopAll, loadSound, unloadSound, setMasterVolume, asioReady, loadErrors } = useAudioEngine(audioMode)
  const [masterVolume, setMasterVolumeState, masterVolumeLoading] = usePersistentStorage<number>('master-volume', 100)
  const { connected: obsConnected, executeAction: executeOBSAction, obsState, cameraFilter } = useOBS()
  const { connected: liveSplitConnected, executeAction: executeLiveSplitAction } = useLiveSplit()
  const { connected: discordConnected, voiceState: discordVoiceState, executeAction: executeDiscordAction, setPushToTalk: setDiscordPushToTalk } = useDiscord()
  const { connected: preliveConnected, gameCount: preliveGameCount } = usePrelive()
  const [markNotice, setMarkNotice] = useState<string | null>(null)
  const markInFlight = useRef(false)
  const markNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const markMoment = useCallback(async () => {
    if (markInFlight.current) return
    markInFlight.current = true
    try {
      const api = (window as any).electronAPI
      const result = api?.preliveMarkMoment
        ? await api.preliveMarkMoment()
        : { ok: false, message: 'Could not reach Prelive.' }
      setMarkNotice(result.message)
    } catch {
      setMarkNotice('Could not reach Prelive.')
    } finally {
      markInFlight.current = false
    }
    if (markNoticeTimer.current) clearTimeout(markNoticeTimer.current)
    markNoticeTimer.current = setTimeout(() => setMarkNotice(null), 4000)
  }, [])
  useEffect(() => () => {
    if (markNoticeTimer.current) clearTimeout(markNoticeTimer.current)
  }, [])
  const discordDeafened = discordConnected && !!discordVoiceState?.deafened
  const discordMuted = discordConnected && !!discordVoiceState?.muted
  // Deafen implies mute in Discord, so it takes visual precedence.
  const discordStateLabel = discordDeafened ? 'Deafened' : discordMuted ? 'Muted' : discordConnected ? 'Connected' : 'Not connected'
  const [soundMappings, setSoundMappings, soundMappingsLoading] = usePersistentStorage<Map<number, string>>(
    'soundpad-mappings',
    new Map()
  )
  const [combinedActions, setCombinedActions] = usePersistentStorage<Map<number, CombinedAction>>(
    'combined-action-mappings',
    new Map()
  )
  const [buttonVolumes, setButtonVolumes] = usePersistentStorage<Map<number, number>>(
    'button-volumes',
    new Map()
  )
  const [drumPadButtons, setDrumPadButtons] = usePersistentStorage<Set<number>>(
    'drum-pad-buttons',
    new Set()
  )
  const [autoLoadComplete, setAutoLoadComplete] = useState(false)
  const [buttonMapping, setButtonMapping, buttonMappingLoading] = usePersistentStorage<Map<number, number>>(
    'haute42-button-mapping',
    new Map()
  )
  const [stopButton, setStopButton, stopButtonLoading] = usePersistentStorage<number | null>(
    'haute42-stop-button',
    null
  )
  const [linkedButtons, setLinkedButtons] = usePersistentStorage<Map<number, number>>(
    'haute42-linked-buttons',
    new Map()
  )
  const [boardLayout, setBoardLayout, boardLayoutLoading] = usePersistentStorage<ButtonPosition[]>(
    APP_CONFIG.PROFILES.STORAGE_KEYS.BOARD_LAYOUT,
    HAUTE42_LAYOUT
  )
  const [buttonShape, setButtonShape, buttonShapeLoading] = usePersistentStorage<ButtonShape>(
    APP_CONFIG.PROFILES.STORAGE_KEYS.BUTTON_SHAPE,
    'circle'
  )

  const {
    profiles,
    activeProfileId,
    isLoading: profilesLoading,
    switchProfile,
    renameProfile,
    deleteProfile,
    duplicateProfile,
  } = useProfileManager()

  const [showBoardEditor, setShowBoardEditor] = useState(false)
  const [assigningStopButton, setAssigningStopButton] = useState(false)
  const [configuringLinkedButtons, setConfiguringLinkedButtons] = useState(false)
  const [detectedGroup, setDetectedGroup] = useState<number[] | null>(null)
  const [globalHotkeysEnabled, setGlobalHotkeysEnabled] = useState(false)
  const [hotkeyScheme, setHotkeyScheme] = useState<HotkeyScheme>('numpad')
  const [showOBSSettings, setShowOBSSettings] = useState(false)
  const [showLiveSplitSettings, setShowLiveSplitSettings] = useState(false)
  const [showDiscordSettings, setShowDiscordSettings] = useState(false)
  const [showPreliveSettings, setShowPreliveSettings] = useState(false)
  const [showCameraSettings, setShowCameraSettings] = useState(false)
  const [assigningAction, setAssigningAction] = useState<number | null>(null)
  const [assigningUrlSound, setAssigningUrlSound] = useState<number | null>(null)
  const [assigningPickerPad, setAssigningPickerPad] = useState<number | null>(null)
  const [pickerInitialDir, setPickerInitialDir] = useState<string | undefined>(undefined)
  const [sidebarOpen, setSidebarOpen] = useState(true)
  // Auto-update: only surfaced once an update is fully downloaded and ready to
  // install (checking/downloading stay silent by design — the app is used live).
  const [updateReady, setUpdateReady] = useState<{ version: string | null } | null>(null)

  // Helper to navigate properly in Electron and browser
  const navigateTo = async (route: string) => {
    if (typeof window !== 'undefined' && (window as any).electronAPI?.navigate) {
      await (window as any).electronAPI.navigate(route)
    } else {
      router.push(route)
    }
  }

  // Check if onboarding needed (wait for button mapping to load first)
  useEffect(() => {
    if (buttonMappingLoading || boardLayoutLoading) return

    if (buttonMapping.size === 0) {
      const hasSeenOnboarding = localStorage.getItem('onboarding-complete')
      if (!hasSeenOnboarding) {
        navigateTo('/onboarding')
      } else {
        const buttonCount = boardLayout.length || 16
        const defaultMap = new Map<number, number>()
        for (let i = 0; i < buttonCount; i++) {
          defaultMap.set(i, i)
        }
        setButtonMapping(defaultMap)
      }
    }
  }, [buttonMappingLoading, buttonMapping.size, boardLayoutLoading, boardLayout.length])

  // Apply master volume on mount and mode changes
  useEffect(() => {
    if (masterVolumeLoading) return
    setMasterVolume(masterVolume / 100)
  }, [masterVolume, masterVolumeLoading, audioMode, asioReady, setMasterVolume])

  // Load global hotkeys setting from localStorage
  useEffect(() => {
    const savedGlobalHotkeys = localStorage.getItem('global-hotkeys-enabled')
    if (savedGlobalHotkeys) {
      setGlobalHotkeysEnabled(savedGlobalHotkeys === 'true')
    }
    const savedScheme = localStorage.getItem('global-hotkey-scheme')
    if (savedScheme === 'numpad' || savedScheme === 'function-keys') {
      setHotkeyScheme(savedScheme)
    }
  }, [])

  // Auto-load sounds from SoundBoard directory on first run
  useEffect(() => {
    const autoLoadSounds = async () => {
      if (soundMappingsLoading) return

      if (soundMappings.size === 0 && !autoLoadComplete) {
        setAutoLoadComplete(true)
      } else if (soundMappings.size > 0) {
        setAutoLoadComplete(true)

        await runWithConcurrencyLimit(
          Array.from(soundMappings.values()),
          async (filepath) => {
            try {
              await loadSound(filepath)
            } catch (err) {
              logger.error('Failed to preload:', filepath, err)
            }
          },
          APP_CONFIG.PERFORMANCE.MAX_CONCURRENT_LOADS
        )
      }
    }

    autoLoadSounds()
  }, [soundMappings.size, soundMappingsLoading, autoLoadComplete, loadSound])

  // Reload all sounds when audio mode changes or ASIO becomes ready
  const prevAudioMode = useRef(audioMode)
  const hasReloadedForAsio = useRef(false)
  useEffect(() => {
    const modeChanged = prevAudioMode.current !== audioMode
    if (modeChanged) {
      prevAudioMode.current = audioMode
      hasReloadedForAsio.current = false
    }

    if (audioMode === 'asio' && !asioReady) return
    if (audioMode === 'asio' && hasReloadedForAsio.current && !modeChanged) return
    if (!modeChanged && audioMode === 'wdm') return

    hasReloadedForAsio.current = true

    const reloadSounds = async () => {
      logger.log(`[AudioMode] Reloading ${soundMappings.size} sounds for ${audioMode} mode`)
      for (const [_, filepath] of soundMappings) {
        try {
          await loadSound(filepath, true)
        } catch (err) {
          logger.error('Failed to reload on mode switch:', filepath, err)
        }
      }
      logger.log(`[AudioMode] Reload complete`)
    }

    reloadSounds()
  }, [audioMode, asioReady, soundMappings, loadSound])

  // Keep stop button refs in sync — direct callback path for unfocused stop (no React scheduler)
  useEffect(() => { stopButtonIdRef.current = stopButton }, [stopButton])
  useEffect(() => { onStopDownRef.current = stopAll }, [stopAll])

  // When user enters "assign stop button" mode, also tell main to capture the
  // next non-neutral HID report as the raw-byte stop pattern. That's the path
  // that fires stopAll when the window is unfocused (Web Gamepad API frozen).
  useEffect(() => {
    if (typeof window === 'undefined') return
    const api = (window as any).electronAPI
    if (!api) return
    if (assigningStopButton && api.armHidStopCapture) {
      api.armHidStopCapture().catch(() => {})
    }
  }, [assigningStopButton])

  // If the user clears their stop button, clear the HID pattern too
  useEffect(() => {
    if (typeof window === 'undefined') return
    const api = (window as any).electronAPI
    if (!api?.clearHidStopPattern) return
    if (stopButton === null) {
      api.clearHidStopPattern().catch(() => {})
    }
  }, [stopButton])

  // Register/unregister global hotkeys
  useEffect(() => {
    if (typeof window === 'undefined' || !(window as any).electronAPI?.registerHotkey) return

    const registerHotkeys = async () => {
      if (globalHotkeysEnabled) {
        const padHotkeys = getPadHotkeys(hotkeyScheme)

        for (let i = 0; i < padHotkeys.length; i++) {
          const key = padHotkeys[i]
          try {
            // Re-registering for the same button index unregisters whatever
            // key was previously bound to it first (see main/index.js
            // register-hotkey), so switching schemes fully clears the old set.
            await (window as any).electronAPI.registerHotkey(key, i)
            logger.log(`Registered global hotkey ${key} for pad ${i}`)
          } catch (err) {
            logger.error(`Failed to register hotkey ${key}:`, err)
          }
        }

        if (stopButton !== null) {
          try {
            await (window as any).electronAPI.registerHotkey('CommandOrControl+Escape', 999)
            logger.log('Registered global stop hotkey')
          } catch (err) {
            logger.error('Failed to register stop hotkey:', err)
          }
        }
      }
    }

    registerHotkeys()

    if ((window as any).electronAPI?.toggleGlobalHotkeys) {
      (window as any).electronAPI.toggleGlobalHotkeys(globalHotkeysEnabled)
    }
  }, [globalHotkeysEnabled, hotkeyScheme, stopButton])

  // Listen for global hotkey events
  useEffect(() => {
    if (typeof window === 'undefined' || !(window as any).electronAPI?.onHotkeyTriggered) return

    const handleHotkey = (buttonIndex: number) => {
      if (buttonIndex === 999) {
        stopAll()
        return
      }

      const soundFile = soundMappings.get(buttonIndex)
      if (soundFile) {
        const cleanUrl = soundFile.split('#')[0]
        const volume = (buttonVolumes.get(buttonIndex) ?? 100) / 100
        const isDrumPad = drumPadButtons.has(buttonIndex)
        if (isDrumPad) {
          playSound(cleanUrl, { volume, drumPad: true })
        } else {
          playSound(cleanUrl, { restart: true, volume })
        }
      }
    }

    const cleanupHotkey = (window as any).electronAPI.onHotkeyTriggered(handleHotkey)

    let cleanupStop: (() => void) | undefined
    if ((window as any).electronAPI?.onGlobalStopAudio) {
      cleanupStop = (window as any).electronAPI.onGlobalStopAudio(() => stopAll())
    }

    return () => {
      if (typeof cleanupHotkey === 'function') cleanupHotkey()
      if (typeof cleanupStop === 'function') cleanupStop()
    }
  }, [soundMappings, buttonVolumes, drumPadButtons, playSound, stopAll])

  // Auto-update status: show the "Restart to install" badge once an update has
  // finished downloading. Reads the current status on mount (covers the case
  // where the download completed before this component subscribed) and then
  // listens for pushes from the main process.
  useEffect(() => {
    const api = (window as any).electronAPI
    if (!api?.onAppUpdateStatusChanged) return

    const applyStatus = (status: { state?: string; version?: string | null } | null | undefined) => {
      if (status?.state === 'downloaded') {
        setUpdateReady({ version: status.version ?? null })
      }
    }

    api.getUpdateStatus?.().then(applyStatus).catch(() => {})
    const cleanup = api.onAppUpdateStatusChanged(applyStatus)
    return () => {
      if (typeof cleanup === 'function') cleanup()
    }
  }, [])

  // Poll for triggers from OBS dock (only in dev mode where API routes exist)
  useEffect(() => {
    // Skip trigger polling in production Electron (no Next.js API server)
    if (typeof window !== 'undefined' && (window as any).electronAPI && !window.location.href.includes('localhost')) {
      return
    }
    logger.log('[Trigger] Starting trigger polling...')
    const pollTriggers = async () => {
      try {
        const response = await fetch('/api/trigger')
        if (!response.ok) {
          return
        }
        const data = await response.json()
        if (data.triggers && data.triggers.length > 0) {
          logger.log('[Trigger] Received triggers:', data.triggers)
          const now = Date.now()
          for (const trigger of data.triggers) {
            if (trigger.type === 'play' && typeof trigger.index === 'number') {
              const lastPlay = lastPlayTime.current.get(trigger.index) || 0
              if (now - lastPlay < 150) {
                logger.log('[Trigger] Debounced button', trigger.index)
                continue
              }
              lastPlayTime.current.set(trigger.index, now)

              const soundFile = trigger.filePath || soundMappings.get(trigger.index)
              const volume = trigger.volume !== undefined ? trigger.volume / 100 : (buttonVolumes.get(trigger.index) ?? 100) / 100
              logger.log('[Trigger] Button', trigger.index, 'soundFile:', soundFile, 'volume:', volume)
              if (soundFile) {
                const cleanUrl = soundFile.split('#')[0]
                logger.log('[Trigger] Playing:', cleanUrl)
                playSound(cleanUrl, { restart: true, volume })
              }
            } else if (trigger.type === 'action' && typeof trigger.index === 'number') {
              const action = combinedActions.get(trigger.index)
              logger.log('[Trigger] Action for button', trigger.index, 'action:', action)
              if (action) {
                if (action.service === 'obs' && obsConnected) {
                  executeOBSAction(action as OBSAction)
                } else if (action.service === 'livesplit' && liveSplitConnected) {
                  executeLiveSplitAction(action as LiveSplitAction, false)
                } else if (action.service === 'discord' && discordConnected) {
                  executeDiscordAction(action as DiscordAction)
                } else if (action.service === 'prelive') {
                  void markMoment()
                }
              }
            } else if (trigger.type === 'stop') {
              stopAll()
            }
          }
        }
      } catch (err) {
        // Ignore - API not available in production
      }
    }
    const interval = setInterval(pollTriggers, 100)
    return () => clearInterval(interval)
  }, [soundMappings, buttonVolumes, playSound, stopAll])

  // Reverse mapping: gamepadId → visualId (O(1) lookup instead of O(n) scan on every button press)
  const reverseButtonMapping = useMemo(() => {
    const reverse = new Map<number, number>()
    buttonMapping.forEach((gamepadId, visualId) => {
      reverse.set(gamepadId, visualId)
    })
    return reverse
  }, [buttonMapping])

  // Map button IDs to their load errors (file missing, corrupt, etc.)
  const buttonFileErrors = useMemo(
    () => deriveButtonFileErrors(soundMappings, loadErrors),
    [soundMappings, loadErrors]
  )

  // Track previous button states for edge detection
  const prevButtonStates = useRef<Map<number, boolean>>(new Map())
  const buttonPressStart = useRef<Map<number, number>>(new Map())
  const lastPlayTime = useRef<Map<number, number>>(new Map())

  // Handle assigning stop button
  useEffect(() => {
    if (!assigningStopButton) return

    buttonStates.forEach((isPressed, gamepadButtonIndex) => {
      const wasPressed = prevButtonStates.current.get(gamepadButtonIndex) || false

      if (isPressed && !wasPressed) {
        setStopButton(gamepadButtonIndex)
        setAssigningStopButton(false)
        logger.log('Stop button assigned to:', gamepadButtonIndex)
      }
    })

    prevButtonStates.current = new Map(buttonStates)
  }, [buttonStates, assigningStopButton])

  // Handle configuring linked buttons: collect presses over a 200ms window
  const linkDetectBuffer = useRef<Set<number>>(new Set())
  const linkDetectTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!configuringLinkedButtons || detectedGroup) return

    for (const [id, pressed] of buttonStates) {
      if (pressed && !prevButtonStates.current.get(id)) {
        linkDetectBuffer.current.add(id)

        // Reset the timer on each new press — wait 200ms after the LAST press
        if (linkDetectTimer.current) clearTimeout(linkDetectTimer.current)
        linkDetectTimer.current = setTimeout(() => {
          const collected = Array.from(linkDetectBuffer.current)
          linkDetectBuffer.current = new Set()
          if (collected.length >= 2) {
            setDetectedGroup(collected)
          }
          // If only 1, ignore — user pressed a non-linked button
        }, 200)
      }
    }

    prevButtonStates.current = new Map(buttonStates)
  }, [buttonStates, configuringLinkedButtons, detectedGroup])

  // Cleanup timer on unmount or mode change
  useEffect(() => {
    if (!configuringLinkedButtons) {
      linkDetectBuffer.current = new Set()
      if (linkDetectTimer.current) clearTimeout(linkDetectTimer.current)
    }
  }, [configuringLinkedButtons])

  // Keep the direct callback ref up to date with latest state — drum pads fire through
  // this ref synchronously from the gamepad poll loop, before any React re-render.
  useEffect(() => {
    buttonDownHandlerRef.current = (gamepadId: number) => {
      if (assigningStopButton || configuringLinkedButtons) return
      if (buttonMappingLoading || soundMappingsLoading) return
      if (linkedButtons.has(gamepadId)) return
      if (stopButton !== null && gamepadId === stopButton) return

      const visualButtonId = reverseButtonMapping.get(gamepadId) ?? gamepadId
      const soundFile = soundMappings.get(visualButtonId)
      if (!soundFile) return

      if (!drumPadButtons.has(visualButtonId)) return

      const cleanUrl = soundFile.split('#')[0]
      const volume = (buttonVolumes.get(visualButtonId) ?? 100) / 100
      lastPlayTime.current.set(visualButtonId, Date.now())
      playSound(cleanUrl, { volume, drumPad: true })
    }
  }, [assigningStopButton, configuringLinkedButtons, buttonMappingLoading, soundMappingsLoading,
      linkedButtons, stopButton, reverseButtonMapping, soundMappings, drumPadButtons, buttonVolumes, playSound])

  // Play sound when controller buttons are pressed (non-drum-pad path + button release handling)
  useEffect(() => {
    if (assigningStopButton || configuringLinkedButtons) return
    if (buttonMappingLoading || soundMappingsLoading) return

    buttonStates.forEach((isPressed, gamepadButtonIndex) => {
      const wasPressed = prevButtonStates.current.get(gamepadButtonIndex) || false

      if (isPressed && !wasPressed) {
        if (linkedButtons.has(gamepadButtonIndex)) {
          return
        }

        buttonPressStart.current.set(gamepadButtonIndex, Date.now())

        if (stopButton !== null && gamepadButtonIndex === stopButton) {
          stopAll()
          return
        }

        const visualButtonId = reverseButtonMapping.get(gamepadButtonIndex) ?? gamepadButtonIndex
        const soundFile = soundMappings.get(visualButtonId)
        if (soundFile) {
          const isDrumPad = drumPadButtons.has(visualButtonId)
          // Drum pads already fired via direct callback ref — skip to avoid double playback
          if (!isDrumPad) {
            const now = Date.now()
            const lastPlay = lastPlayTime.current.get(visualButtonId) || 0
            if (now - lastPlay >= 150) {
              lastPlayTime.current.set(visualButtonId, now)
              const cleanUrl = soundFile.split('#')[0]
              const volume = (buttonVolumes.get(visualButtonId) ?? 100) / 100
              playSound(cleanUrl, { restart: true, volume })
            }
          }
        }

        const combinedAction = combinedActions.get(visualButtonId)
        if (combinedAction) {
          if (combinedAction.service === 'obs' && obsConnected) {
            executeOBSAction(combinedAction as OBSAction)
          } else if (combinedAction.service === 'discord' && discordConnected) {
            // Push-to-talk unmutes on press (remutes on release below); every
            // other Discord action fires immediately on press like OBS.
            if (combinedAction.type === 'push_to_talk') {
              setDiscordPushToTalk(true)
            } else {
              executeDiscordAction(combinedAction as DiscordAction)
            }
          } else if (combinedAction.service === 'prelive') {
            void markMoment()
          }
        }
      }

      if (!isPressed && wasPressed) {
        const visualButtonId = reverseButtonMapping.get(gamepadButtonIndex) ?? gamepadButtonIndex
        const combinedAction = combinedActions.get(visualButtonId)

        if (combinedAction?.service === 'livesplit' && liveSplitConnected) {
          const pressStartTime = buttonPressStart.current.get(gamepadButtonIndex)
          if (pressStartTime) {
            const pressDuration = Date.now() - pressStartTime
            const isLongPress = pressDuration >= 2000
            executeLiveSplitAction(combinedAction as LiveSplitAction, isLongPress)
            buttonPressStart.current.delete(gamepadButtonIndex)
          }
        } else if (
          combinedAction?.service === 'discord' &&
          combinedAction.type === 'push_to_talk' &&
          discordConnected
        ) {
          // Release the hold: remute.
          setDiscordPushToTalk(false)
        }
      }
    })

    prevButtonStates.current = new Map(buttonStates)
  }, [buttonStates, soundMappings, buttonVolumes, drumPadButtons, playSound, reverseButtonMapping, stopButton, stopAll, assigningStopButton, configuringLinkedButtons, linkedButtons, combinedActions, obsConnected, liveSplitConnected, discordConnected, executeOBSAction, executeLiveSplitAction, executeDiscordAction, setDiscordPushToTalk, markMoment, buttonMappingLoading, soundMappingsLoading])

  const handlePlaySound = useCallback((url: string, buttonIndex?: number) => {
    const cleanUrl = url.split('#')[0]
    const volume = buttonIndex !== undefined ? (buttonVolumes.get(buttonIndex) ?? 100) / 100 : 1.0
    const isDrumPad = buttonIndex !== undefined && drumPadButtons.has(buttonIndex)
    if (isDrumPad) {
      playSound(cleanUrl, { volume, drumPad: true })
    } else {
      playSound(cleanUrl, { restart: true, volume })
    }
  }, [buttonVolumes, drumPadButtons, playSound])

  const handleMapSoundFromUrl = useCallback((index: number) => {
    setAssigningUrlSound(index)
  }, [])

  const handleMapSound = useCallback(async (index: number) => {
    // The picker needs listDirectory to browse local folders; without it (web/dev,
    // no Electron preload) fall straight through to the URL modal.
    const api = typeof window !== 'undefined' ? (window as any).electronAPI : undefined
    if (!api?.listDirectory) {
      handleMapSoundFromUrl(index)
      return
    }
    // When the pad already points at a local file — the relink case — open the
    // picker in that file's folder so the replacement is one click away. Remote
    // URLs have no directory, and a failed dirname just falls back to the pin.
    const existing = soundMappings.get(index)
    let startDir: string | undefined
    if (existing && !/^(https?:|blob:|data:)/i.test(existing) && api.pathDirname) {
      try {
        startDir = await api.pathDirname(existing)
      } catch {
        startDir = undefined
      }
    }
    setPickerInitialDir(startDir)
    setAssigningPickerPad(index)
  }, [handleMapSoundFromUrl, soundMappings])

  const handlePickerSelectFile = useCallback((filePath: string, _fileName: string) => {
    if (assigningPickerPad === null) return
    const index = assigningPickerPad
    setSoundMappings(prev => {
      const newMap = new Map(prev)
      newMap.set(index, filePath)
      return newMap
    })
    setCombinedActions(prev => {
      const newMap = new Map(prev)
      newMap.delete(index)
      return newMap
    })
    setAssigningPickerPad(null)
    setPickerInitialDir(undefined)
  }, [assigningPickerPad, setSoundMappings, setCombinedActions])

  // PRE-470: a file dropped from Explorer directly onto a pad. Haute42Layout
  // has already run it through the main-process guard (extension check +
  // folder rejection + granting its folder as an allowed root, mirroring
  // dialog:openFile) before calling this — same assignment as
  // handlePickerSelectFile, just skipping the picker UI entirely.
  const handleDropSound = useCallback((index: number, filePath: string, _fileName: string) => {
    setSoundMappings(prev => {
      const newMap = new Map(prev)
      newMap.set(index, filePath)
      return newMap
    })
    setCombinedActions(prev => {
      const newMap = new Map(prev)
      newMap.delete(index)
      return newMap
    })
  }, [setSoundMappings, setCombinedActions])

  const handlePickerSelectUrl = useCallback((url: string, _name?: string) => {
    if (assigningPickerPad === null) return
    const index = assigningPickerPad
    setSoundMappings(prev => {
      const newMap = new Map(prev)
      newMap.set(index, url)
      return newMap
    })
    setCombinedActions(prev => {
      const newMap = new Map(prev)
      newMap.delete(index)
      return newMap
    })
    setAssigningPickerPad(null)
    setPickerInitialDir(undefined)
  }, [assigningPickerPad, setSoundMappings, setCombinedActions])

  const handleConfirmUrlSound = useCallback((url: string, _name?: string) => {
    if (assigningUrlSound !== null) {
      setSoundMappings(prev => {
        const newMap = new Map(prev)
        newMap.set(assigningUrlSound, url)
        return newMap
      })
      setCombinedActions(prev => {
        const newMap = new Map(prev)
        newMap.delete(assigningUrlSound)
        return newMap
      })
      setAssigningUrlSound(null)
    }
  }, [assigningUrlSound, setSoundMappings, setCombinedActions])

  const handleAssignOBSAction = useCallback((index: number) => {
    setAssigningAction(index)
  }, [])

  const handleTriggerAction = useCallback((action: CombinedAction) => {
    if (action.service === 'obs' && obsConnected) {
      executeOBSAction(action as OBSAction)
    } else if (action.service === 'livesplit' && liveSplitConnected) {
      executeLiveSplitAction(action as LiveSplitAction, false)
    } else if (action.service === 'discord' && discordConnected) {
      // A click is a momentary press+release; executeAction models push_to_talk
      // as a brief unmute→remute, so click-to-test works for every Discord action.
      executeDiscordAction(action as DiscordAction)
    } else if (action.service === 'prelive') {
      void markMoment()
    }
  }, [obsConnected, liveSplitConnected, discordConnected, executeOBSAction, executeLiveSplitAction, executeDiscordAction, markMoment])

  // --- Format stop button label ---
  const stopButtonLabel = stopButton !== null
    ? stopButton < 100
      ? `Button ${stopButton}`
      : `Axis ${Math.floor((stopButton - 100) / 2)}${(stopButton - 100) % 2 === 0 ? '+' : '-'}`
    : null

  // Filter out ghost buttons from visual display
  const filteredButtonStates = useMemo(() => {
    if (linkedButtons.size === 0) return buttonStates
    const filtered = new Map(buttonStates)
    for (const ghostId of linkedButtons.keys()) {
      filtered.delete(ghostId)
    }
    return filtered
  }, [buttonStates, linkedButtons])

  return (
    <>
      <Head>
        <title>Prelive Deck - Haute42</title>
      </Head>

      <div className={`min-h-screen flex flex-col transition-colors duration-200 ${theme === 'light' ? 'bg-gray-100' : 'bg-gray-950'}`}>
        {/* ===== Header ===== */}
        <header className={`flex items-center justify-between px-4 py-2 border-b ${
          theme === 'light' ? 'bg-white border-gray-200' : 'bg-gray-900 border-gray-800'
        }`}>
          <div className="flex items-center gap-3">
            <h1 className={`text-lg font-bold ${theme === 'light' ? 'text-gray-900' : 'text-white'}`}>
              Prelive Deck
              <span className={`ml-2 text-xs font-normal ${theme === 'light' ? 'text-gray-400' : 'text-gray-600'}`}>
                v{process.env.APP_VERSION}
              </span>
            </h1>
            {profiles.length > 0 && (
              <ProfileSelector
                profiles={profiles}
                activeProfileId={activeProfileId}
                onSwitch={switchProfile}
                onRename={renameProfile}
                onDelete={deleteProfile}
                onDuplicate={duplicateProfile}
                onNewProfile={() => navigateTo('/onboarding')}
              />
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Update-ready badge — only shown once an update has fully downloaded.
                Clicking it quits and relaunches into the installer (user-gated). */}
            {updateReady && (
              <button
                onClick={() => (window as any).electronAPI?.quitAndInstall?.()}
                title={updateReady.version ? `Update to v${updateReady.version} is ready to install` : 'An update is ready to install'}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-colors bg-emerald-900/30 text-emerald-400 hover:bg-emerald-900/50"
              >
                <span className="inline-block w-2 h-2 rounded-full bg-emerald-500 status-dot-live" />
                Update ready — Restart to install
              </button>
            )}

            {/* Controller badge */}
            <div className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${
              connected
                ? theme === 'light' ? 'bg-green-100 text-green-700' : 'bg-green-900/30 text-green-400'
                : theme === 'light' ? 'bg-gray-200 text-gray-500' : 'bg-gray-800 text-gray-500'
            }`}>
              <StatusDot active={connected} />
              {connected ? 'Controller' : 'No Controller'}
            </div>

            {/* OBS badge */}
            <button
              onClick={() => setShowOBSSettings(true)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                obsConnected
                  ? 'bg-purple-900/30 text-purple-400 hover:bg-purple-900/50'
                  : theme === 'light' ? 'bg-gray-200 text-gray-500 hover:bg-gray-300' : 'bg-gray-800 text-gray-500 hover:bg-gray-700'
              }`}
            >
              <StatusDot active={obsConnected} live={obsState.streaming} />
              OBS{obsConnected && obsState.streaming ? ': LIVE' : ''}
            </button>

            {/* LiveSplit badge */}
            <button
              onClick={() => setShowLiveSplitSettings(true)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                liveSplitConnected
                  ? 'bg-blue-900/30 text-blue-400 hover:bg-blue-900/50'
                  : theme === 'light' ? 'bg-gray-200 text-gray-500 hover:bg-gray-300' : 'bg-gray-800 text-gray-500 hover:bg-gray-700'
              }`}
            >
              <StatusDot active={liveSplitConnected} />
              LiveSplit
            </button>

            {/* Discord badge — reflects live mute/deafen state, not just connected */}
            <button
              onClick={() => setShowDiscordSettings(true)}
              title={discordConnected ? `Discord — ${discordStateLabel}` : 'Discord — Not connected'}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                discordDeafened
                  ? 'bg-red-900/30 text-red-400 hover:bg-red-900/50'
                  : discordMuted
                    ? 'bg-amber-900/30 text-amber-400 hover:bg-amber-900/50'
                    : discordConnected
                      ? 'bg-indigo-900/30 text-indigo-400 hover:bg-indigo-900/50'
                      : theme === 'light' ? 'bg-gray-200 text-gray-500 hover:bg-gray-300' : 'bg-gray-800 text-gray-500 hover:bg-gray-700'
              }`}
            >
              <StatusDot active={discordConnected} />
              {discordDeafened ? '🔇 Deafened' : discordMuted ? '🎙️ Muted' : 'Discord'}
            </button>

            {/* Settings gear */}
            <button
              onClick={() => setSidebarOpen(!sidebarOpen)}
              className={`p-1.5 rounded-lg transition-colors ${
                sidebarOpen
                  ? theme === 'light' ? 'bg-gray-200 text-gray-700' : 'bg-gray-700 text-white'
                  : theme === 'light' ? 'text-gray-500 hover:bg-gray-200' : 'text-gray-400 hover:bg-gray-800'
              }`}
              title="Toggle settings"
            >
              <GearIcon />
            </button>
          </div>
        </header>

        {/* ===== Main content ===== */}
        <div className="flex flex-1 overflow-hidden">
          {/* Left: Board area */}
          <div className="flex-1 flex flex-col items-center justify-center px-4 py-4 overflow-auto">
            <Haute42Layout
              buttonStates={filteredButtonStates}
              soundMappings={soundMappings}
              obsActions={combinedActions}
              drumPadButtons={drumPadButtons}
              fileErrors={buttonFileErrors}
              onPlaySound={handlePlaySound}
              onMapSound={handleMapSound}
              onMapSoundFromUrl={handleMapSoundFromUrl}
              onAssignOBSAction={handleAssignOBSAction}
              onTriggerAction={handleTriggerAction}
              onDropSound={handleDropSound}
              buttonMapping={buttonMapping}
              stopButton={stopButton}
              boardLayout={boardLayout}
              buttonShape={buttonShape}
            />

            {/* Action bar below board */}
            <div className="w-full max-w-3xl mt-4 flex items-center justify-between px-2">
              <button
                onClick={stopAll}
                className="flex items-center gap-2 px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-sm font-bold rounded-lg transition-colors"
              >
                <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                  <rect x="4" y="4" width="12" height="12" rx="1" />
                </svg>
                STOP ALL
              </button>

              <div className="flex items-center gap-3">
                <span className={`text-xs ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                  {soundMappings.size} sounds loaded
                </span>
                <button
                  onClick={() => {
                    if (confirm('Clear all pad mappings?')) {
                      setSoundMappings(new Map())
                      setDrumPadButtons(new Set())
                      setAutoLoadComplete(false)
                    }
                  }}
                  className={`text-xs px-2 py-1 rounded transition-colors ${
                    theme === 'light' ? 'text-gray-500 hover:text-gray-700 hover:bg-gray-200' : 'text-gray-600 hover:text-gray-400 hover:bg-gray-800'
                  }`}
                >
                  Clear Sounds
                </button>
              </div>
            </div>
          </div>

          {/* Right: Settings sidebar */}
          <aside className={`sidebar flex-shrink-0 ${sidebarOpen ? 'sidebar-expanded' : 'sidebar-collapsed'} border-l ${
            theme === 'light' ? 'bg-white border-gray-200' : 'bg-gray-900 border-gray-800'
          } overflow-y-auto`}>
            <div className="w-[320px]">
              {/* Section 1: Audio */}
              <SidebarSection title="Audio" theme={theme}>
                <div className="space-y-2">
                  <label className={`text-xs font-medium ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                    Output Mode
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => setAudioMode('wdm')}
                      className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                        audioMode === 'wdm'
                          ? 'bg-blue-600 text-white'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                      }`}
                    >
                      <div>WDM</div>
                      <div className={`text-[10px] font-normal mt-0.5 ${
                        audioMode === 'wdm' ? 'text-blue-200' : theme === 'light' ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                        Windows Mixer
                      </div>
                    </button>
                    <button
                      onClick={() => setAudioMode('asio')}
                      className={`px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                        audioMode === 'asio'
                          ? asioReady ? 'bg-green-600 text-white' : 'bg-yellow-600 text-white'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                      }`}
                    >
                      <div>Direct</div>
                      <div className={`text-[10px] font-normal mt-0.5 ${
                        audioMode === 'asio'
                          ? asioReady ? 'text-green-200' : 'text-yellow-200'
                          : theme === 'light' ? 'text-gray-400' : 'text-gray-500'
                      }`}>
                        {audioMode === 'asio' && !asioReady ? 'Connecting...' : 'VoiceMeeter ASIO'}
                      </div>
                    </button>
                  </div>
                  {/* Master Volume */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between">
                      <label className={`text-xs font-medium ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                        Master Volume
                      </label>
                      <span className={`text-xs tabular-nums ${theme === 'light' ? 'text-gray-500' : 'text-gray-400'}`}>
                        {masterVolume}% {masterVolume > 0 ? `(${(20 * Math.log10((masterVolume / 100) ** 2 * 0.7)).toFixed(0)}dB)` : '(-∞)'}
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      value={masterVolume}
                      onChange={(e) => {
                        const val = Number(e.target.value)
                        setMasterVolumeState(val)
                        setMasterVolume(val / 100)
                      }}
                      className="w-full h-1.5 rounded-full appearance-none cursor-pointer accent-blue-500"
                      style={{
                        background: `linear-gradient(to right, ${
                          theme === 'light' ? '#3b82f6' : '#3b82f6'
                        } ${masterVolume}%, ${
                          theme === 'light' ? '#e5e7eb' : '#374151'
                        } ${masterVolume}%)`
                      }}
                    />
                  </div>

                  {audioMode === 'asio' && asioReady && (
                    <button
                      onClick={() => {
                        const api = (window as any).electronAPI
                        if (api?.asioTestTone) {
                          api.asioTestTone().then((r: any) => {
                            if (!r.success) logger.error('[TestTone]', r.error)
                          })
                        }
                      }}
                      className="w-full px-3 py-1.5 text-xs rounded-lg bg-gray-700 hover:bg-gray-600 text-gray-300 transition-colors"
                    >
                      Test Tone
                    </button>
                  )}
                  {audioMode === 'asio' && loadErrors.get('__asio__') && (
                    <p className="text-xs text-red-400">{loadErrors.get('__asio__')}</p>
                  )}
                </div>
              </SidebarSection>

              {/* Section 2: Controller */}
              <SidebarSection title="Controller" theme={theme}>
                {/* Stop button */}
                <div className="space-y-1.5">
                  <label className={`text-xs font-medium ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                    Stop Button
                  </label>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setAssigningStopButton(true)}
                      className={`flex-1 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                        assigningStopButton
                          ? 'bg-yellow-500 text-white animate-pulse'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                      }`}
                    >
                      {assigningStopButton ? 'Press a button...' : stopButtonLabel || 'Not assigned'}
                    </button>
                    {stopButton !== null && (
                      <button
                        onClick={() => setStopButton(null)}
                        className={`px-2 py-1.5 text-xs rounded-lg transition-colors ${
                          theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-500' : 'bg-gray-800 hover:bg-gray-700 text-gray-500'
                        }`}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                {/* Linked buttons */}
                <div className="space-y-1.5">
                  <label className={`text-xs font-medium ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                    Linked Buttons
                  </label>
                  {!configuringLinkedButtons && !detectedGroup && (
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          setConfiguringLinkedButtons(true)
                          setDetectedGroup(null)
                        }}
                        className={`flex-1 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
                          theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                        }`}
                      >
                        Detect Links
                      </button>
                      {linkedButtons.size > 0 && (
                        <button
                          onClick={() => setLinkedButtons(new Map())}
                          className={`px-2 py-1.5 text-xs rounded-lg transition-colors ${
                            theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-500' : 'bg-gray-800 hover:bg-gray-700 text-gray-500'
                          }`}
                        >
                          Clear All
                        </button>
                      )}
                    </div>
                  )}
                  {configuringLinkedButtons && !detectedGroup && (
                    <div className="space-y-1">
                      <div className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-500 text-white animate-pulse text-center">
                        Press a linked button...
                      </div>
                      <div className="text-[10px] text-gray-500 font-mono bg-gray-900 rounded p-1">
                        Active: [{Array.from(buttonStates.entries()).filter(([,v]) => v).map(([id]) => id).join(', ')}]
                      </div>
                      <button
                        onClick={() => { setConfiguringLinkedButtons(false); setDetectedGroup(null) }}
                        className={`w-full px-3 py-1 text-xs rounded-lg ${
                          theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-500' : 'bg-gray-800 hover:bg-gray-700 text-gray-500'
                        }`}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {detectedGroup && (
                    <div className="space-y-1">
                      <div className={`text-xs ${theme === 'light' ? 'text-gray-600' : 'text-gray-400'}`}>
                        {detectedGroup.length} buttons fired together. Click the one to <span className="text-red-400 font-bold">suppress</span>:
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {detectedGroup.map(id => (
                          <button
                            key={id}
                            onClick={() => {
                              const primary = detectedGroup.find(x => x !== id) ?? detectedGroup[0]
                              setLinkedButtons(prev => {
                                const newMap = new Map(prev)
                                newMap.set(id, primary)
                                return newMap
                              })
                              setDetectedGroup(null)
                              setConfiguringLinkedButtons(false)
                            }}
                            className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white transition-colors"
                          >
                            {id < 100 ? `Btn ${id}` : id >= 300 ? ['Hat Up', 'Hat Right', 'Hat Down', 'Hat Left'][id - 300] : `Axis ${Math.floor((id - 100) / 2)}${(id - 100) % 2 === 0 ? '+' : '-'}`}
                          </button>
                        ))}
                      </div>
                      <button
                        onClick={() => { setDetectedGroup(null); setConfiguringLinkedButtons(false) }}
                        className={`w-full px-3 py-1 text-xs rounded-lg ${
                          theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-500' : 'bg-gray-800 hover:bg-gray-700 text-gray-500'
                        }`}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {linkedButtons.size > 0 && (
                    <div className="flex flex-wrap gap-1.5 mt-1">
                      {Array.from(linkedButtons.entries()).map(([ghost, primary]) => (
                        <div
                          key={ghost}
                          className={`flex items-center gap-1 px-2 py-0.5 rounded text-xs ${
                            theme === 'light' ? 'bg-gray-100 text-gray-700' : 'bg-gray-800 text-gray-300'
                          }`}
                        >
                          <span className="text-red-400">{ghost}</span>
                          <span className="text-gray-500">suppressed</span>
                          <button
                            onClick={() => {
                              setLinkedButtons(prev => {
                                const newMap = new Map(prev)
                                newMap.delete(ghost)
                                return newMap
                              })
                            }}
                            className="ml-0.5 text-red-400 hover:text-red-300"
                          >
                            &times;
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Global hotkeys */}
                <div className="space-y-1.5">
                  <label className={`text-xs font-medium ${theme === 'light' ? 'text-gray-500' : 'text-gray-500'}`}>
                    Global Hotkeys
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      onClick={() => {
                        setHotkeyScheme('numpad')
                        localStorage.setItem('global-hotkey-scheme', 'numpad')
                      }}
                      className={`px-2 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                        hotkeyScheme === 'numpad'
                          ? 'bg-blue-600 text-white'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                      }`}
                    >
                      Numpad
                    </button>
                    <button
                      onClick={() => {
                        setHotkeyScheme('function-keys')
                        localStorage.setItem('global-hotkey-scheme', 'function-keys')
                      }}
                      className={`px-2 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                        hotkeyScheme === 'function-keys'
                          ? 'bg-blue-600 text-white'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                      }`}
                    >
                      F13-F24 <span className="opacity-75">(Recommended)</span>
                    </button>
                  </div>
                  <button
                    onClick={() => {
                      const newValue = !globalHotkeysEnabled
                      setGlobalHotkeysEnabled(newValue)
                      localStorage.setItem('global-hotkeys-enabled', String(newValue))
                    }}
                    className={`w-full flex items-center justify-between px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      globalHotkeysEnabled
                        ? 'bg-green-600 text-white'
                        : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                    }`}
                  >
                    <span>{globalHotkeysEnabled ? 'Enabled' : 'Disabled'}</span>
                    <span className={`text-[10px] font-normal ${globalHotkeysEnabled ? 'text-green-200' : theme === 'light' ? 'text-gray-400' : 'text-gray-500'}`}>
                      {hotkeyScheme === 'numpad' ? 'Ctrl+Num0-9' : 'F13-F24'}
                    </span>
                  </button>
                  <p className={`text-[10px] leading-snug ${theme === 'light' ? 'text-gray-400' : 'text-gray-500'}`}>
                    {(() => {
                      const riskyCount = countRiskyPadHotkeys(hotkeyScheme)
                      return riskyCount > 0
                        ? `Windows limitation: ${riskyCount} of 16 Numpad hotkeys can also fire in-game. Games that read Raw Input/DirectInput see the bare numpad key regardless of the Ctrl modifier, so the pad and the game both react. Switch to F13-F24 to avoid this — those keys have no physical key on most keyboards, so games can't bind them.`
                        : `F13-F24 have no physical key on most keyboards, so games never bind them — 0 of 16 hotkeys can leak into a game.`
                    })()}
                  </p>
                </div>
              </SidebarSection>

              {/* Section 3: Integrations */}
              <SidebarSection title="Integrations" theme={theme}>
                {/* OBS */}
                <button
                  onClick={() => setShowOBSSettings(true)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    obsConnected
                      ? 'bg-purple-600/20 text-purple-400 hover:bg-purple-600/30'
                      : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <StatusDot active={obsConnected} live={obsState.streaming} />
                  <span className="flex-1 text-left">OBS Studio</span>
                  <span className={`text-[10px] font-normal ${
                    obsConnected ? 'text-purple-400/70' : theme === 'light' ? 'text-gray-400' : 'text-gray-600'
                  }`}>
                    {obsConnected
                      ? obsState.streaming ? 'LIVE' : obsState.recording ? 'REC' : 'Connected'
                      : 'Not connected'
                    }
                  </span>
                </button>

                {/* LiveSplit */}
                <button
                  onClick={() => setShowLiveSplitSettings(true)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    liveSplitConnected
                      ? 'bg-blue-600/20 text-blue-400 hover:bg-blue-600/30'
                      : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <StatusDot active={liveSplitConnected} />
                  <span className="flex-1 text-left">LiveSplit</span>
                  <span className={`text-[10px] font-normal ${
                    liveSplitConnected ? 'text-blue-400/70' : theme === 'light' ? 'text-gray-400' : 'text-gray-600'
                  }`}>
                    {liveSplitConnected ? 'Connected' : 'Not connected'}
                  </span>
                </button>

                {/* Discord */}
                <button
                  onClick={() => setShowDiscordSettings(true)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    discordDeafened
                      ? 'bg-red-600/20 text-red-400 hover:bg-red-600/30'
                      : discordMuted
                        ? 'bg-amber-600/20 text-amber-400 hover:bg-amber-600/30'
                        : discordConnected
                          ? 'bg-indigo-600/20 text-indigo-400 hover:bg-indigo-600/30'
                          : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <StatusDot active={discordConnected} />
                  <span className="flex-1 text-left">Discord</span>
                  <span className={`text-[10px] font-normal ${
                    discordDeafened ? 'text-red-400/70' : discordMuted ? 'text-amber-400/70' : discordConnected ? 'text-indigo-400/70' : theme === 'light' ? 'text-gray-400' : 'text-gray-600'
                  }`}>
                    {discordStateLabel}
                  </span>
                </button>

                {/* Prelive */}
                <button
                  onClick={() => setShowPreliveSettings(true)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    preliveConnected
                      ? 'bg-emerald-600/20 text-emerald-400 hover:bg-emerald-600/30'
                      : theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <StatusDot active={preliveConnected} />
                  <span className="flex-1 text-left">Prelive</span>
                  <span className={`text-[10px] font-normal ${
                    preliveConnected ? 'text-emerald-400/70' : theme === 'light' ? 'text-gray-400' : 'text-gray-600'
                  }`}>
                    {preliveConnected ? `${preliveGameCount} games` : 'Not connected'}
                  </span>
                </button>

                {/* Camera recording */}
                <button
                  onClick={() => setShowCameraSettings(true)}
                  className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <StatusDot active={cameraFilter.installed} live={cameraFilter.installed && cameraFilter.streaming} />
                  <span className="flex-1 text-left">Camera recording</span>
                </button>
              </SidebarSection>

              {/* Section 4: Layout & Profile */}
              <SidebarSection title="Layout & Profile" theme={theme}>
                <button
                  onClick={() => setShowBoardEditor(true)}
                  className={`w-full px-3 py-2 text-xs font-semibold rounded-lg transition-colors ${
                    theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  Edit Layout
                </button>

                <button
                  onClick={() => navigateTo('/onboarding?remap=true')}
                  className={`w-full px-3 py-2 text-xs font-semibold rounded-lg transition-colors ${
                    theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  Remap Buttons
                </button>

                <button
                  onClick={() => navigateTo('/controller-config')}
                  className={`w-full px-3 py-2 text-xs font-semibold rounded-lg transition-colors ${
                    theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  Controller Config
                </button>

                {/* Theme toggle */}
                <button
                  onClick={toggleTheme}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                    theme === 'light' ? 'bg-gray-100 hover:bg-gray-200 text-gray-700' : 'bg-gray-800 hover:bg-gray-700 text-gray-300'
                  }`}
                >
                  <span>Theme</span>
                  <span className="flex items-center gap-1.5">
                    {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
                    <span className={`text-[10px] font-normal ${theme === 'light' ? 'text-gray-400' : 'text-gray-500'}`}>
                      {theme === 'dark' ? 'Light' : 'Dark'}
                    </span>
                  </span>
                </button>
              </SidebarSection>
            </div>
          </aside>
        </div>
      </div>

      {/* ===== Modals (unchanged) ===== */}

      {showOBSSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-4xl w-full">
            <OBSSettings onClose={() => setShowOBSSettings(false)} />
          </div>
        </div>
      )}

      {showLiveSplitSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-4xl w-full">
            <LiveSplitSettings onClose={() => setShowLiveSplitSettings(false)} />
          </div>
        </div>
      )}

      {showDiscordSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-4xl w-full">
            <DiscordSettings onClose={() => setShowDiscordSettings(false)} />
          </div>
        </div>
      )}

      {markNotice && (
        <div
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-lg bg-gray-900 text-white text-sm shadow-lg border border-gray-700"
        >
          {markNotice}
        </div>
      )}

      {showPreliveSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-4xl w-full">
            <PreliveSettings onClose={() => setShowPreliveSettings(false)} />
          </div>
        </div>
      )}

      {showCameraSettings && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-4xl w-full">
            <CameraRecordingSettings onClose={() => setShowCameraSettings(false)} />
          </div>
        </div>
      )}

      {assigningAction !== null && (
        <OBSActionAssigner
          buttonIndex={assigningAction}
          currentAction={combinedActions.get(assigningAction) || null}
          currentSound={soundMappings.get(assigningAction) || null}
          currentVolume={buttonVolumes.get(assigningAction) ?? 100}
          isDrumPad={drumPadButtons.has(assigningAction)}
          soundError={buttonFileErrors.get(assigningAction)}
          onDrumPadToggle={(enabled) => {
            setDrumPadButtons(prev => {
              const newSet = new Set(prev)
              if (enabled) {
                newSet.add(assigningAction)
              } else {
                newSet.delete(assigningAction)
              }
              return newSet
            })
          }}
          scenes={obsState.scenes}
          sources={obsState.sources}
          obsConnected={obsConnected}
          liveSplitConnected={liveSplitConnected}
          discordConnected={discordConnected}
          preliveConnected={preliveConnected}
          onAssign={(action) => {
            logger.log(`Assigning action to button ${assigningAction}:`, action)
            if (action) {
              setCombinedActions(prev => {
                const newMap = new Map(prev)
                newMap.set(assigningAction, action)
                logger.log(`Action saved to button ${assigningAction}`, {
                  service: action.service,
                  type: action.type,
                  totalActions: newMap.size
                })
                return newMap
              })
            } else {
              logger.log(`Clearing action from button ${assigningAction}`)
              setCombinedActions(prev => {
                const newMap = new Map(prev)
                newMap.delete(assigningAction)
                return newMap
              })
            }
          }}
          onAssignSound={(url, name) => {
            logger.log(`Assigning sound to button ${assigningAction}:`, url, name)
            // Unload any cached version of this file to force a fresh read from disk
            // (handles the case where the file was modified externally)
            unloadSound(url)
            setSoundMappings(prev => {
              const newMap = new Map(prev)
              newMap.set(assigningAction, url)
              return newMap
            })
            setCombinedActions(prev => {
              const newMap = new Map(prev)
              newMap.delete(assigningAction)
              return newMap
            })
          }}
          onClearSound={() => {
            logger.log(`Clearing sound from button ${assigningAction}`)
            // Unload the cached audio so re-assigning the same file reads fresh from disk
            const oldFilePath = soundMappings.get(assigningAction)
            if (oldFilePath) {
              unloadSound(oldFilePath)
            }
            setSoundMappings(prev => {
              const newMap = new Map(prev)
              newMap.delete(assigningAction)
              return newMap
            })
            setCombinedActions(prev => {
              const newMap = new Map(prev)
              newMap.delete(assigningAction)
              return newMap
            })
          }}
          onSetVolume={(volume) => {
            logger.log(`Setting volume for button ${assigningAction}:`, volume)
            setButtonVolumes(prev => {
              const newMap = new Map(prev)
              newMap.set(assigningAction, volume)
              return newMap
            })
          }}
          onClose={() => setAssigningAction(null)}
        />
      )}

      {assigningUrlSound !== null && (
        <URLInputModal
          isOpen={assigningUrlSound !== null}
          buttonIndex={assigningUrlSound}
          onConfirm={handleConfirmUrlSound}
          onClose={() => setAssigningUrlSound(null)}
        />
      )}

      {assigningPickerPad !== null && (
        <AudioFilePicker
          onSelect={handlePickerSelectFile}
          onSelectUrl={handlePickerSelectUrl}
          enableNativeBrowse
          initialDirectory={pickerInitialDir}
          onClose={() => { setAssigningPickerPad(null); setPickerInitialDir(undefined) }}
        />
      )}

      {showBoardEditor && (
        <div className="fixed inset-0 bg-black bg-opacity-75 flex items-center justify-center z-50 p-4">
          <div className="max-w-5xl w-full bg-gray-900 rounded-xl p-6">
            <h2 className="text-xl font-bold text-white mb-4">Edit Board Layout</h2>
            <BoardBuilder
              initialLayout={boardLayout}
              initialShape={buttonShape}
              onSave={(layout, shape, appliedButtonMapping) => {
                setBoardLayout(layout)
                setButtonShape(shape)
                // setButtonMapping persists to the 'haute42-button-mapping'
                // working-state key itself (see usePersistentStorage) — no
                // separate storeSet needed for it.
                if (appliedButtonMapping !== null) {
                  setButtonMapping(new Map(appliedButtonMapping))
                }
                const storeSet = (window as any).electronAPI?.storeSet
                if (storeSet) {
                  storeSet(APP_CONFIG.PROFILES.STORAGE_KEYS.BOARD_LAYOUT, layout)
                  storeSet(APP_CONFIG.PROFILES.STORAGE_KEYS.BUTTON_SHAPE, shape)
                }
                setShowBoardEditor(false)
              }}
              onCancel={() => setShowBoardEditor(false)}
              showPresets
            />
          </div>
        </div>
      )}
    </>
  )
}
