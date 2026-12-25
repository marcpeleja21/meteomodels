// One-off repair for daily rows that were gap-filled from Open-Meteo (they have no humidity) on days
// when the station actually has data. Replaces temp_high, temp_low, temp_avg, humidity and wind_high
// (strongest gust) with the station's WU history/daily values. Never touches precip (its correction
// factor depends on the date), never creates rows, never touches observations_hourly.
//
// Dry run (default, writes nothing): GET /api/repair-model-days?from=2026-07-01&to=2026-12-18
// Apply:                             GET /api/repair-model-days?from=2026-07-01&to=2026-12-18&apply=1
export const config = { runtime: 'edge' }

const WU_KEY  = process.env.WU_KEY ?? '3b28991981854cdba8991981851cdbb8'
const STATION = 'IRFALE2'
const BASE    = 'https://api.weather.com'
const MAX_DAYS = 200

const rnd1 = v => v != null ? +(+v).toFixed(1) : null
const yesterday = () => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10) }

export default async function handler(req) {
  const supabaseUrl = process.env.SUPABASE_URL
  const supabaseKey = process.env.SUPABASE_KEY
  if (!supabaseUrl || !supabaseKey) return new Response('missing env', { status: 503 })

  const url   = new URL(req.url)
  const from  = url.searchParams.get('from') ?? '2026-07-01'
  const to    = url.searchParams.get('to')   ?? yesterday()
  const apply = url.searchParams.has('apply')
  const cors  = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to)
    return new Response(JSON.stringify({ error: 'use ?from=YYYY-MM-DD&to=YYYY-MM-DD' }), { status: 400, headers: cors })

  const sbR = { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` }
  const sbW = { ...sbR, 'Content-Type': 'application/json' }

  // Candidates: model-filled rows (no humidity) in the range
  const cand = await fetch(
    `${supabaseUrl}/rest/v1/observations?humidity=is.null&obs_date=gte.${from}&obs_date=lte.${to}` +
    `&select=obs_date,temp_high,temp_low,temp_avg,wind_high&order=obs_date&limit=${MAX_DAYS}`, { headers: sbR })
  if (!cand.ok) return new Response(JSON.stringify({ error: 'supabase ' + cand.status }), { status: 502, headers: cors })
  const rows = await cand.json()

  async function one(row) {
    const res = { date: row.obs_date, old: { temp_high: row.temp_high, temp_low: row.temp_low, temp_avg: row.temp_avg, wind_high: row.wind_high } }
    try {
      const wu = await fetch(`${BASE}/v2/pws/history/daily?stationId=${STATION}&format=json&units=m&numericPrecision=decimal&date=${row.obs_date.replace(/-/g, '')}&apiKey=${WU_KEY}`)
      if (!wu.ok) return { ...res, skipped: `WU HTTP ${wu.status}` }
      const txt = await wu.text()
      if (!txt) return { ...res, skipped: 'WU has no data for this day' }
      const o = JSON.parse(txt)?.observations?.[0]
      const m = o?.metric
      if (!o || m?.tempHigh == null || m?.tempLow == null || o.humidityAvg == null)
        return { ...res, skipped: 'WU has no complete station data for this day' }
      const patch = {
        temp_high: rnd1(m.tempHigh),
        temp_low:  rnd1(m.tempLow),
        temp_avg:  rnd1(m.tempAvg),
        humidity:  Math.round(o.humidityAvg),
        wind_high: rnd1(m.windgustHigh ?? m.windGustHigh ?? m.windspeedHigh ?? m.windSpeedHigh),
      }
      res.new = patch
      if (!apply) return { ...res, would_update: true }
      const w = await fetch(`${supabaseUrl}/rest/v1/observations?obs_date=eq.${row.obs_date}&humidity=is.null`, {
        method: 'PATCH', headers: sbW, body: JSON.stringify(patch),
      })
      return { ...res, updated: w.ok, status: w.status }
    } catch (e) {
      return { ...res, skipped: 'error: ' + e.message }
    }
  }

  const results = []
  for (let i = 0; i < rows.length; i += 4)
    results.push(...await Promise.all(rows.slice(i, i + 4).map(one)))

  return new Response(JSON.stringify({
    mode: apply ? 'apply' : 'dry run (add &apply=1 to write)',
    candidates: rows.length,
    changed: results.filter(r => r.updated || r.would_update).length,
    note: 'precip, hourly rows and rows with humidity are never touched',
    results,
  }, null, 2), { headers: cors })
}
