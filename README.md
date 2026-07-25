# Narra

Drop in a talking-head video, edit it like a document, and export it with subtitles, smart overlays, and reusable on-screen components.

## Run it

```sh
cd ~/coding/zimu
npm install   # first time only
npm start     # then open http://localhost:4310
```

Drop a video → wait for transcription + translation → fix any line you want → pick a style → **Export**. The first run downloads the Whisper speech model (~80MB), one time only.

Subtitles are automatically divided into cards of at most **six English words**. In the editor, choose **English only**, **Chinese only**, or **English + Chinese** before exporting.

**Remove pauses** is enabled by default. During export, Narra cuts leading/trailing dead air and silent gaps longer than roughly 0.65 seconds, while keeping a small natural buffer around speech. Subtitle and smart-image timestamps are automatically synchronized to the shorter video.

The right side shows the complete English transcript as one editable paragraph. Delete individual English words to remove their estimated spoken time. Export automatically maps the words left in the paragraph back to their original segments and rebuilds the video, audio, subtitle, and image timeline.

## Video components

Open **Components** at the bottom of the editor to add reusable overlays. Narra includes opening titles, lower thirds, callouts, and full-screen end cards. Each component has editable title and supporting text, start/end times, top/center/bottom positioning, text/accent/background colors, and fade or soft-pop entrances.

Components preview directly over the uploaded video. They use the same timing data during export, including when transcript cuts or pause removal shorten the video. Full-screen end cards automatically hide subtitles while they are active.

## Auto visuals

Narra uses a strict image router so it does not insert a random Wikipedia result. Exact people use Wikipedia portraits, reviewed brands use verified domains, and ordinary topics use openly licensed photos from Openverse. For example, **Jack Dorsey** adds his portrait, **Anthropic** adds its verified brand image, and **film photography** searches for a film camera photo. Open **Auto visuals** and click **Find visuals** to rescan after editing the transcript.

Choose **No subtitles** in the Subtitles language menu to export without captions. Titles, components, emojis, and automatic visuals still render normally.

In the editor you can preview every match, turn off an incorrect image, or type a person/brand name and click **Add here** to place it at the current playhead. Enabled images are burned into the exported video with the subtitles.

No image API key is required. Narra caches each chosen Openverse image in the local job folder and reuses it when you rescan the transcript instead of requesting it again. The source page and license attribution are retained with each match. An optional `ANTHROPIC_API_KEY` improves named-entity detection; the built-in topic dictionary does not require an AI model.

Everything runs on your Mac. Only the transcript text is sent out for translation — your video never leaves your machine.

## Better translations (recommended)

Out of the box, translation uses a free service (decent). For much better, slang-aware translations, add a Claude API key:

1. Get a key at https://platform.claude.com
2. Create a file called `.env` in this folder containing:
   ```
   ANTHROPIC_API_KEY=sk-ant-...
   ```
3. Restart the app. The header will show "翻译引擎: Claude ✨". Costs about a penny per video.
