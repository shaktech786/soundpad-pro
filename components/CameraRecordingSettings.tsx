import React, { useEffect, useState } from 'react'
import { useOBS } from '../contexts/OBSContext'
import { useTheme } from '../contexts/ThemeContext'
import { CameraRecordingStatus, CameraSettings, statusLine } from '../utils/cameraRecording'

interface CameraRecordingSettingsProps {
  onClose?: () => void
}

const DOT = { off: 'bg-gray-500', ok: 'bg-green-500', busy: 'bg-yellow-500 animate-pulse', fix: 'bg-amber-500' }

export const CameraRecordingSettings: React.FC<CameraRecordingSettingsProps> = ({ onClose }) => {
  const { cameraFilter, syncCameraFilter } = useOBS()
  const { theme } = useTheme()
  const [status, setStatus] = useState<CameraRecordingStatus | null>(null)
  const [deleteNote, setDeleteNote] = useState<string | null>(null)

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.cameraRecordingGetStatus) return
    const unsubscribe = api.onCameraRecordingStatusChanged(setStatus)
    void api.cameraRecordingGetStatus().then(setStatus)
    return unsubscribe
  }, [])

  const save = async (patch: Partial<CameraSettings>) => {
    setStatus(await window.electronAPI!.cameraRecordingSetSettings(patch))
    await syncCameraFilter()
  }

  const handleDelete = async () => {
    if (!confirm('Delete all camera recordings?')) return
    const { refused, kept } = await window.electronAPI!.cameraRecordingDeleteAll()
    if (refused) setDeleteNote('Not deleted. OBS or an upload is using them.')
    else if (kept === 0) setDeleteNote(null)
    else setDeleteNote(`Kept ${kept} file${kept === 1 ? ' that is' : 's that are'} still needed.`)
  }

  const cardClass = theme === 'light' ? 'bg-gray-100' : 'bg-gray-800'
  const headingClass = theme === 'light' ? 'text-gray-900' : 'text-white'
  const labelClass = theme === 'light' ? 'text-gray-600' : 'text-gray-400'
  const inputClass = theme === 'light'
    ? 'bg-gray-50 text-gray-900 border-gray-300'
    : 'bg-gray-900 text-white border-gray-700'

  const line = status && statusLine(status, cameraFilter)

  return (
    <div className={`rounded-xl p-6 shadow-2xl ${theme === 'light' ? 'bg-white' : 'bg-gray-900'}`}>
      <div className="flex justify-between items-center mb-6">
        <h2 className={`text-2xl font-bold ${headingClass}`}>Camera recording</h2>
        {onClose && (
          <button
            onClick={onClose}
            className={`px-4 py-2 rounded-lg transition-colors ${
              theme === 'light'
                ? 'bg-gray-200 hover:bg-gray-300 text-gray-700'
                : 'bg-gray-700 hover:bg-gray-600 text-white'
            }`}
          >
            Close
          </button>
        )}
      </div>

      {status && line && (
        <div className="space-y-4">
          <label className={`flex items-start gap-3 p-4 rounded-lg cursor-pointer ${cardClass}`}>
            <input
              type="checkbox"
              checked={status.enabled}
              onChange={(e) => void save({ enabled: e.target.checked })}
              aria-labelledby="camera-recording-label"
              aria-describedby="camera-recording-note"
              className="mt-1 h-4 w-4 accent-purple-600"
            />
            <span>
              <span id="camera-recording-label" className={`block font-bold ${headingClass}`}>
                Record my camera for clips
              </span>
              <span id="camera-recording-note" className={`block text-sm ${labelClass}`}>
                OBS records your camera and stream sound on every stream. After the stream, Deck sends Prelive
                only the parts your clips need. Filters on your camera in OBS show in the recording.
              </span>
            </span>
          </label>

          {cameraFilter.cameras.length > 0 && (
            <div className={`p-4 rounded-lg ${cardClass}`}>
              <label htmlFor="camera-recording-camera" className={`block text-sm font-medium mb-2 ${labelClass}`}>
                Camera
              </label>
              <select
                id="camera-recording-camera"
                value={cameraFilter.camera?.name ?? ''}
                onChange={(e) => {
                  const camera = cameraFilter.cameras.find((c) => c.name === e.target.value)
                  if (camera) void save({ camera })
                }}
                className={`w-full px-4 py-2 rounded-lg border focus:border-purple-500 focus:outline-none ${inputClass}`}
              >
                {!cameraFilter.camera && <option value="">Pick your camera</option>}
                {cameraFilter.cameras.map((c) => (
                  <option key={c.uuid ?? c.name} value={c.name}>{c.name}</option>
                ))}
              </select>
            </div>
          )}

          <div className={`flex items-center gap-4 p-4 rounded-lg ${cardClass}`}>
            <div className={`w-4 h-4 rounded-full shrink-0 ${DOT[line.tone]}`} />
            <div className="flex-1">
              <div role="status" className={`font-bold ${headingClass}`}>{line.text}</div>
              <div className={`text-sm ${labelClass}`}>
                {(status.usedBytes / 1024 ** 3).toFixed(1)} GB used in Videos, Prelive Camera
              </div>
            </div>
            {status.enabled && cameraFilter.problem === 'no-plugin' && (
              <button
                onClick={() => void window.electronAPI!.cameraRecordingOpenPluginPage()}
                className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white font-bold rounded-lg transition-colors whitespace-nowrap"
              >
                Get the plugin
              </button>
            )}
          </div>

          <button
            onClick={() => void handleDelete()}
            disabled={!status.canDelete}
            className={`w-full px-6 py-3 bg-red-600 hover:bg-red-700 disabled:cursor-not-allowed text-white font-bold rounded-lg transition-colors ${
              theme === 'light' ? 'disabled:bg-gray-300' : 'disabled:bg-gray-700'
            }`}
          >
            Delete camera recordings
          </button>
          {deleteNote && <div className={`text-sm ${labelClass}`}>{deleteNote}</div>}
        </div>
      )}
    </div>
  )
}
