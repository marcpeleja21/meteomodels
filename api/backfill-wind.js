// One-off, wind-only backfill: sets observations.wind_high to the station's strongest gust of the day
// (WU history/daily windgustHigh) for dates that already have a row. Never creates rows, never touches
// any other column.
//
// Dry run (default, writes nothing): GET /api/backfill-wind?from=2026-07-01&to=2026-12-18
// Apply:                             GET /api/backfill-wind?from=2026-07-01&to=2026-12-18&apply=1
export const config = { runtime: 'edge' }

const WU_KEY  = process.env.WU_KEY ?? '3b28991981854cdba8991981851cdbb8'
const STATION = 'IRFALE2'
const BASE    = 'https://api.weather.com'
const MAX_DAYS = 200

function dateRange(from, to) {
  const dates = []
  const d = new Date(from + 'T12:00:00Z')
  const end = new Date(to + 'T12:00:00Z')
  while (d <= end) { dates.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1) }
  return dates
}

export default async function handler(req) {
  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_KEY
  if (!supabaseUrl || !supabaseKey) return new Response('missing env', { status: 503 })

  const url   = new URL(req.url)
  const from  = url.searchParams.get('from') ?? ''
  const to    = url.searchParams.get('to')   ?? ''
  const apply = url.searchParams.has('apply')
  const cors  = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)
    return new Response(JSON.stringify({ error: 'use ?from=YYYY-MM-DD&to=YYYY-MM-DD' }), { status: 400, headers: cors })

  const dates = dateRange(from, to)
  if (dates.length > MAX_DAYS)
    return new Response(JSON.stringify({ error: `at most ${MAX_DAYS} days per call` }), { status: 400, headers: cors })

  const sbR = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` }
  const sbW = { ...sbR, 'Content-Type': 'application/json' }

  async function one(date) {
    const res = { date }
    try {
      const cur = await fetch(`${supabaseUrl}/rest/v1/observations?obs_date=eq.${date}&select=wind_high&limit=1`, { headers: sbR })
      const rows = cur.ok ? await cur.json() : []
      if (!rows.length) return { ...res, skipped: 'no row in observations' }
      res.old = rows[0].wind_high

      const wu = await fetch(`${BASE}/v2/pws/history/daily?stationId=${STATION}&format=json&units=m&numericPrecision=decimal&date=${date.replace(/-/g, '')}&apiKey=${WU_KEY}`)
      if (!wu.ok) return { ...res, skipped: `WU HTTP ${wu.status}` }
      const m = (await wu.json())?.observations?.[0]?.metric
      const gust = m?.windgustHigh ?? m?.windGustHigh
      if (gust == null) return { ...res, skipped: 'WU has no gust for this day' }
      res.new = +(+gust).toFixed(1)
      if (res.new === res.old) return { ...res, skipped: 'already equal' }
      if (!apply) return { ...res, would_update: true }

      const w = await fetch(`${supabaseUrl}/rest/v1/observations?obs_date=eq.${date}`, {
        method: 'PATCH', headers: sbW, body: JSON.stringify({ wind_high: res.new }),
      })
      return { ...res, updated: w.ok, status: w.status }
    } catch (e) {
      return { ...res, skipped: 'error: ' + e.message }
    }
  }

  const results = []
  for (let i = 0; i < dates.length; i += 5)
    results.push(...await Promise.all(dates.slice(i, i + 5).map(one)))

  const changed = results.filter(r => r.updated || r.would_update)
  return new Response(JSON.stringify({
    mode: apply ? 'apply' : 'dry run (add &apply=1 to write)',
    days: dates.length, changed: changed.length, results,
  }, null, 2), { headers: cors })
}
