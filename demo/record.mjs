// Record the Sightline demo footage against the sandboxed :8001 server.
// Scenes are paced to the narration durations in audio/timings.json.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const HERE = dirname(fileURLToPath(import.meta.url))
const BASE = 'http://localhost:8001'
const VIDEO_ID = '56fc7aaf'
const OUT = join(HERE, 'out')
const LEAD_IN = 1.2
const GAP = 0.9
const TAIL = 1.5

const timings = JSON.parse(readFileSync(join(HERE, 'audio', 'timings.json'), 'utf8')).scenes
const offsets = []
{
  let t = LEAD_IN
  for (const s of timings) {
    offsets.push(t)
    t += s.duration + GAP
  }
}
const TOTAL = offsets[7] + timings[7].duration + TAIL

const CURSOR_SCRIPT = `
(() => {
  function ensure() {
    if (document.getElementById('__demo_cursor') || !document.documentElement) return null
    const c = document.createElement('div')
    c.id = '__demo_cursor'
    c.style.cssText = 'position:fixed;left:0;top:0;width:20px;height:20px;border-radius:50%;' +
      'background:rgba(20,22,28,0.72);border:2px solid #fff;box-shadow:0 1px 6px rgba(0,0,0,0.45);' +
      'pointer-events:none;z-index:2147483647;transform:translate(-100px,-100px);margin:-10px 0 0 -10px'
    document.documentElement.appendChild(c)
    return c
  }
  document.addEventListener('mousemove', (e) => {
    const c = document.getElementById('__demo_cursor') || ensure()
    if (c) c.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'
  }, true)
  document.addEventListener('mousedown', (e) => {
    if (!document.documentElement) return
    const r = document.createElement('div')
    r.style.cssText = 'position:fixed;left:' + e.clientX + 'px;top:' + e.clientY + 'px;width:14px;height:14px;' +
      'border-radius:50%;border:3px solid rgba(90,150,255,0.9);pointer-events:none;z-index:2147483646;' +
      'margin:-7px 0 0 -7px;transition:transform .45s ease-out,opacity .45s ease-out;transform:scale(1);opacity:1'
    document.documentElement.appendChild(r)
    requestAnimationFrame(() => { r.style.transform = 'scale(3.2)'; r.style.opacity = '0' })
    setTimeout(() => r.remove(), 600)
  }, true)
  ensure()
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', ensure)
})()
`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function glide(page, locator, opts = {}) {
  const box = await locator.boundingBox()
  if (!box) throw new Error('no bounding box for ' + String(locator))
  const x = box.x + box.width * (opts.ax ?? 0.5)
  const y = box.y + box.height * (opts.ay ?? 0.5)
  await page.mouse.move(x, y, { steps: opts.steps ?? 40 })
  await sleep(opts.settle ?? 350)
  return { x, y }
}

async function smoothWheel(page, total, stepPx = 60, delay = 90) {
  const steps = Math.round(Math.abs(total) / stepPx)
  const d = Math.sign(total) * stepPx
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, d)
    await sleep(delay)
  }
}

const browser = await chromium.launch({ channel: 'chrome', headless: true })
const context = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  recordVideo: { dir: OUT, size: { width: 1920, height: 1080 } },
})
await context.addInitScript(CURSOR_SCRIPT)
const page = await context.newPage()
const recStart = Date.now()
const now = () => (Date.now() - recStart) / 1000
const actual = []

async function scene(n, fn) {
  const target = offsets[n - 1]
  const wait = target - now()
  if (wait > 0) await sleep(wait * 1000)
  else console.warn(`scene ${n} started ${(-wait).toFixed(2)}s late`)
  actual.push({ scene: n, offset: now() })
  console.log(`scene ${n} @ ${now().toFixed(2)}s (target ${target.toFixed(2)})`)
  await fn(timings[n - 1].duration)
}

await page.goto(BASE + '/')
await page.getByText('All inspections').waitFor()
await page.mouse.move(960, 700, { steps: 5 })

// 1 — library, drift to New Inspection and hover
await scene(1, async () => {
  await sleep(2500)
  await page.mouse.move(700, 500, { steps: 50 })
  await sleep(1200)
  await glide(page, page.locator('.new-inspection-button'), { steps: 60 })
  await sleep(2000)
  await page.mouse.move(1500, 420, { steps: 40 })
})

// 2 — open the Dubai inspection
await scene(2, async () => {
  const card = page.locator('.video-card-main').first()
  await glide(page, card, { ay: 0.4, steps: 55 })
  await sleep(600)
  await card.click()
  await page.locator('li.finding-card').first().waitFor()
})

// 3 — slow scroll of the findings sidebar
await scene(3, async (dur) => {
  await glide(page, page.locator('.findings-panel'), { ay: 0.35, steps: 45 })
  await sleep(1500)
  await smoothWheel(page, 900, 55, Math.max(70, (dur * 1000 - 5500) / (900 / 55)))
  await sleep(1200)
  await smoothWheel(page, -900, 90, 40)
})

// 4 — click the balcony-drain finding; let the player show the moment
await scene(4, async () => {
  const card = page.locator('li.finding-card', {
    hasText: 'Poor tile finishing around balcony drain',
  })
  await card.scrollIntoViewIfNeeded()
  await glide(page, card.locator('.finding-row'), { steps: 45 })
  await card.locator('.finding-row').click()
  await sleep(700)
  await page.evaluate(() => {
    const v = document.querySelector('video')
    if (v) {
      v.muted = true
      v.play().catch(() => {})
    }
  })
  await sleep(2600)
  await page.evaluate(() => document.querySelector('video')?.pause())
})

// 5 — the staged needs-check card: hover, then tick it
await scene(5, async () => {
  const flagged = page.locator('li.finding-card.low-confidence').first()
  await flagged.scrollIntoViewIfNeeded()
  await sleep(400)
  await glide(page, flagged.locator('.conf-chip'), { steps: 50 })
  await sleep(2300)
  const tick = flagged.locator('.check-toggle')
  await glide(page, tick, { steps: 35 })
  await sleep(500)
  await tick.click()
  await sleep(2500)
})

// 6 — Onboard Snag page with the taught snag visible
await scene(6, async () => {
  await glide(page, page.locator('.back-button'), { steps: 45 })
  await page.locator('.back-button').click()
  await page.locator('.snag-types-button').waitFor()
  await glide(page, page.locator('.snag-types-button'), { steps: 50 })
  await sleep(400)
  await page.locator('.snag-types-button').click()
  await page.locator('.taught-list li').first().waitFor()
  await glide(page, page.locator('.taught-list li').first(), { steps: 45 })
  const hold = offsets[6] - 2.9 - now()
  if (hold > 0) await sleep(hold * 1000)
})

// gap: back to the inspection so scene 7 opens on the video screen
{
  await page.locator('.back-button').click()
  const card = page.locator('.video-card-main').first()
  await card.waitFor()
  await glide(page, card, { ay: 0.4, steps: 30, settle: 150 })
  await card.click()
  await page.locator('li.finding-card').first().waitFor()
}

// 7 — the report
await scene(7, async () => {
  await glide(page, page.locator('.report-link'), { steps: 45 })
  await sleep(800)
  await page.goto(`${BASE}/api/videos/${VIDEO_ID}/report`)
  await page.waitForLoadState('load')
  await sleep(800)
  await page.mouse.move(960, 560, { steps: 20 })
  await smoothWheel(page, 1400, 60, 70)
})

// 8 — end on the library
await scene(8, async () => {
  await page.goto(BASE + '/')
  await page.getByText('All inspections').waitFor()
  await page.mouse.move(1100, 640, { steps: 35 })
})

const remaining = TOTAL - now()
if (remaining > 0) await sleep(remaining * 1000)

await context.close()
const path = await page.video().path()
await browser.close()
writeFileSync(
  join(OUT, 'scene_offsets.json'),
  JSON.stringify({ lead_in: LEAD_IN, gap: GAP, total: TOTAL, scenes: actual, video: path }, null, 2),
)
console.log('recorded', path, 'total', now().toFixed(2) + 's (target ' + TOTAL.toFixed(2) + ')')
