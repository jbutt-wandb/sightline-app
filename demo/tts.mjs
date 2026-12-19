// Generate per-scene narration via Deepgram Aura-2 and measure durations.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const VOICE = process.env.DEMO_VOICE || 'aura-2-thalia-en'
const OUT = join(HERE, 'audio')

const SCENES = [
  'This is Sightline — AI-powered snagging for new-build properties. Instead of pacing every room with a clipboard, you simply film a walkthrough on your phone and upload it right here. Sightline watches every frame for you.',
  "We've already got a video of an apartment uploaded — so let's see what Sightline has found!",
  'In a single pass, Sightline has inspected the whole video and logged twelve snags — paint splashes, poor tile finishing, even a stepladder the builders left behind. Every snag gets a title, a location, a severity, and the exact moment it appears on screen.',
  'Click any snag, and the video jumps straight to the evidence.',
  "Here's the clever part: every finding is cross-checked by a second AI and given a confidence score. Anything it's less sure about is flagged for a quick human glance — one tick, and it's confirmed.",
  "And you're always in the loop. If a snag doesn't look quite right, edit the details. And if you decide it isn't a real issue at all? Just delete it.",
  'Spotted something Sightline missed? Add your own snag — give it a name and a category, and it drops straight into the list with everything else.',
  'And Sightline learns. Teach it a snag type of your own — a photo and a short description — and every future inspection will watch for it too.',
  "When you're happy, one click builds a clean, shareable report — every snag with its picture and location — ready to send straight to your developer.",
  'Sightline. Film it. Upload it. Snag it.',
]

const key = readFileSync(join(HERE, '..', '.env'), 'utf8')
  .split('\n').find(l => l.startsWith('DEEPGRAM_API_KEY='))?.slice('DEEPGRAM_API_KEY='.length)
if (!key) throw new Error('DEEPGRAM_API_KEY not found in ../.env')

mkdirSync(OUT, { recursive: true })
const timings = []
for (const [i, text] of SCENES.entries()) {
  const res = await fetch(`https://api.deepgram.com/v1/speak?model=${VOICE}&encoding=mp3&bit_rate=48000`, {
    method: 'POST',
    headers: { Authorization: `Token ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  })
  if (!res.ok) throw new Error(`scene ${i + 1}: HTTP ${res.status} ${await res.text()}`)
  const file = join(OUT, `scene_${i + 1}.mp3`)
  writeFileSync(file, Buffer.from(await res.arrayBuffer()))
  const dur = parseFloat(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file,
  ]).toString())
  timings.push({ scene: i + 1, duration: dur })
  console.log(`scene ${i + 1}: ${dur.toFixed(2)}s  ${file}`)
}
writeFileSync(join(OUT, 'timings.json'), JSON.stringify({ voice: VOICE, scenes: timings }, null, 2))
console.log('total narration:', timings.reduce((a, t) => a + t.duration, 0).toFixed(1), 's')
