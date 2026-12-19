// Mux narration onto the recorded footage → out/sightline_demo.mp4
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const timings = JSON.parse(readFileSync(join(HERE, 'audio', 'timings.json'), 'utf8'))
const offsets = JSON.parse(readFileSync(join(HERE, 'out', 'scene_offsets.json'), 'utf8'))
const webm = process.argv[2]
  || join(HERE, 'out', readdirSync(join(HERE, 'out')).filter(f => f.endsWith('.webm')).sort().at(-1))

const n = timings.scenes.length
const inputs = ['-i', webm]
for (let i = 1; i <= n; i++) inputs.push('-i', join(HERE, 'audio', `scene_${i}.mp3`))

const offsetOf = s => (offsets.scenes ?? offsets).find(o => o.scene === s).offset
const delays = timings.scenes.map((t, i) => {
  const ms = Math.round(offsetOf(t.scene) * 1000)
  return `[${i + 1}:a]adelay=${ms}|${ms}[a${i + 1}]`
}).join(';')
const mixIn = timings.scenes.map((_, i) => `[a${i + 1}]`).join('')

const dur = parseFloat(execFileSync('ffprobe',
  ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', webm]).toString())
const filter = [
  `[0:v]fade=t=out:st=${(dur - 1.2).toFixed(2)}:d=1.2[vout]`,
  delays,
  `${mixIn}amix=inputs=${n}:normalize=0,loudnorm=I=-17:TP=-1.5[aout]`,
].join(';')

const out = join(HERE, 'out', 'sightline_demo.mp4')
execFileSync('ffmpeg', [
  '-y', ...inputs,
  '-filter_complex', filter,
  '-map', '[vout]', '-map', '[aout]',
  '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-pix_fmt', 'yuv420p',
  '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', out,
], { stdio: 'inherit' })
console.log('wrote', out)
