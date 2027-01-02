# Camera recording

One switch, off by default: **Camera recording** in the sidebar. While it is on, OBS records the camera
alone during every stream. After the stream, Deck uploads only the files Prelive asks for.

## What you need

- OBS on the same PC, connected to Deck.
- The [Source Record](https://obsproject.com/forum/resources/source-record.1285/) plugin.
- A hardware H.264 encoder (NVIDIA, AMD or Intel). Deck never uses software encoding.
- A Prelive API key with the `camera:write` scope.

## In OBS

Deck adds a Source Record filter named **Prelive Camera** to the camera you pick
(`utils/cameraRecording.ts`). It records while streaming, in 60 second mkv files at about 10 Mbps, with
the audio track the stream uses. That is about 4.5 GB an hour.

- Deck repairs the filter when its settings differ, and removes only a filter it created.
- Deck changes nothing while OBS streams or records. The change waits until 5 seconds after it stops.
- **Filters on the camera show in the recording**, wherever they sit in the list. The plugin records the
  finished camera source and passes its own place in the list straight through. To keep a color or chroma
  key filter out of the recording, put the camera in its own scene and add the filter to that scene.
- During a stream Deck looks once a minute whether a recording appeared or grew. After three looks without
  either, the settings say the camera is not being recorded and one notification per stream says so too.
  It clears when files arrive again. Deck changes nothing in OBS to fix it while live.
- obs-websocket cannot list encoders, so `main/obs-encoders.js` reads the list OBS writes to its log at
  startup.

## Files

They are in `Prelive Camera` in your Videos folder, named with their local start time
(`main/camera-files.js`).

- Deleted after 7 days, or oldest first above 60 GB. Never while OBS is live, and never a file an open
  request needs.
- Deck only touches files named the way its filter names them.
- Deck warns when less than 10 GB is free on the disk.
- Both limits still apply with the switch off.
- **Delete camera recordings** in the settings deletes them all now, except files an open request still
  needs or that OBS only just finished. It is off while OBS is live or a file uploads.

## Uploads

`main/camera-uploads.js` decides, `main/prelive-client.js` does the HTTP.

- Only while OBS is connected and idle, or not running. A stream that starts aborts the running upload,
  and that file starts over later.
- One file at a time, at no more than 8 Mbps.
- Prelive is asked every 3 minutes for 3 hours after a stream, every 30 minutes otherwise, and never while
  the switch is off.
- At most 10 files answer one request. For a longer range, those covering most of it win.
- When nothing local covers a range, Deck answers `deleted` (it had a recording), `not_recorded` (it has
  others, none from then) or `no_files` (it has never seen one).
