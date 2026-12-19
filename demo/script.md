# Sightline demo — narration script & shot list

Voice: Deepgram Aura-2 **Thalia** (`aura-2-thalia-en`) — warm, energetic female.
Target length: ~90 seconds. One TTS request per scene; recording paces each
scene to its narration duration.

| # | Shot (1920×1080, localhost:8001) | Narration |
|---|----------------------------------|-----------|
| 1 | Library screen. Cursor drifts to **New Inspection**, hovers. | This is Sightline — AI-powered snagging for new-build properties. Instead of pacing every room with a clipboard, you simply film a walkthrough on your phone and upload it right here. Sightline watches every frame for you. |
| 2 | Cursor moves to the Dubai apartment card; click; video screen loads. | We've already got a video of an apartment uploaded — so let's see what Sightline has found! |
| 3 | Findings sidebar scrolls slowly top to bottom. | In a single pass, Sightline has inspected the whole video and logged twelve snags — paint splashes, poor tile finishing, even a stepladder the builders left behind. Every snag gets a title, a location, a severity, and the exact moment it appears on screen. |
| 4 | Click the "Poor tile finishing around balcony drain" card; player seeks; plays ~3 s. | Click any snag, and the video jumps straight to the evidence. |
| 5 | Scroll to a flagged card (violet outline, Check tag); hover; tick it — outline clears. | Here's the clever part: every finding is cross-checked by a second AI and given a confidence score. Anything it's less sure about is flagged for a quick human glance — one tick, and it's confirmed. |
| 6 | Open **Edit** on a snag card, tweak a field, save; then open the second flagged card ("Construction residue on bathroom floor tiles"), click **Delete**, confirm in the modal — card disappears. | And you're always in the loop. If a snag doesn't look quite right, edit the details. And if you decide it isn't a real issue at all? Just delete it. |
| 7 | Click **+ Add snag**; fill title, category, severity; save; the new card appears in the sidebar. | Spotted something Sightline missed? Add your own snag — give it a name and a category, and it drops straight into the list with everything else. |
| 8 | Back to library; click **Onboard Snag**; the taught-snag row ("Residual Equipment") is visible. | And Sightline learns. Teach it a snag type of your own — a photo and a short description — and every future inspection will watch for it too. |
| 9 | Return to the inspection; click **Report**; report page scrolls. | When you're happy, one click builds a clean, shareable report — every snag with its picture and location — ready to send straight to your developer. |
| 10 | Back on the library; hold; fade out. | Sightline. Film it. Upload it. Snag it. |

## Pipeline

1. `node tts.mjs` — one Deepgram request per scene → `audio/scene_N.mp3` + `audio/timings.json` (ffprobe durations).
2. `node record.mjs` — Playwright drives installed Chrome (own profile, 1920×1080) against the sandboxed :8001 server, pacing scenes to `timings.json` → `out/screen.webm` + `out/scene_offsets.json`.
3. `node assemble.mjs` — ffmpeg places each narration at its scene offset, muxes, fades, encodes `out/sightline_demo.mp4` (H.264 + AAC).

Regenerate with a different voice by changing `VOICE` in `tts.mjs` and re-running steps 1–3.
