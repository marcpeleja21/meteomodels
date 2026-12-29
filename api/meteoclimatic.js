/**
 * Vercel Edge Function — Meteoclimatic data file for Ràfels (IRFALE2)
 * Meteoclimatic downloads this URL periodically (set it in the station's profile there).
 * Format: https://www.meteoclimatic.net/index/wp/plantilla_es.html
 * Env: METEOCLIMATIC_COD (overrides the station code), METEOCLIMATIC_SIG (only if the station profile gives one),
 *      SUPABASE_URL, SUPABASE_KEY, WU_KEY
 * Units: °C, km/h, degrees, hPa, %, W/m², mm
 */
export const config = { runtime: 'edge' }

const WU_KEY      = process.env.WU_KEY ?? '3b28991981854cdba8991981851cdbb8'
const STATION     = 'IRFALE2'
const BASE        = 'https://api.weather.com/v2/pws/observations'
const MAX_AGE_MIN = 60   // don't publish old readings as current

const text = (body, status, headers = {}) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } })

const num  = v => (v == null || !Number.isFinite(+v)) ? '' : (+v).toFixed(1)
const pick = (fn, values) => {
  const v = values.filter(x => x != null)
  return v.length ? fn(...v) : null
}

// Stored station days from 1 January up to yesterday. Model-filled rows have no humidity.
// null = history unavailable, so month and year are left blank rather than understated.
async function storedDays(date) {
  const url = process.env.SUPABASE_URL
  const key = process.env.SUPABASE_KEY
  if (!url || !key) return null
  const r = await fetch(
    `${url}/rest/v1/observations?obs_date=gte.${date.slice(0, 4)}-01-01&obs_date=lt.${date}` +
    `&humidity=not.is.null&select=obs_date,temp_high,temp_low,precip,wind_high`,
    { headers: { apikey: key, Authorization: `Bearer ${key}` } }
  ).catch(() => null)
  return r?.ok ? r.json().catch(() => null) : null
}

export default async function handler() {
  const cod = process.env.METEOCLIMATIC_COD ?? 'TE558'
  const sig = process.env.METEOCLIMATIC_SIG
  if (!cod) return text('Meteoclimatic station code not configured', 503)

  const q = `?stationId=${STATION}&format=json&units=m&numericPrecision=decimal&apiKey=${WU_KEY}`
  const get = path => fetch(`${BASE}/${path}${q}`)
    .then(r => r.ok ? r.json() : null)
    .then(j => j?.observations ?? [])
    .catch(() => [])

  const [[now], readings] = await Promise.all([get('current'), get('all/1day')])

  const ageMin = now ? (Date.now() - Date.parse(now.obsTimeUtc)) / 60000 : Infinity
  if (!(ageMin <= MAX_AGE_MIN)) return text('No recent data from station', 503)

  // Daily extremes: today's station-local readings, current one included
  const date  = now.obsTimeLocal.slice(0, 10)
  const today = readings.filter(o => o.obsTimeLocal?.slice(0, 10) === date)
  const max   = (...fields) => pick(Math.max, [...today.flatMap(o => fields.map(f => f(o))), fields[0](now)])
  const min   = (...fields) => pick(Math.min, [...today.flatMap(o => fields.map(f => f(o))), fields[0](now)])

  const temp  = o => o.metric?.temp     ?? o.metric?.tempAvg
  const hum   = o => o.humidity         ?? o.humidityAvg
  const bar   = o => o.metric?.pressure ?? o.metric?.pressureMax
  const gust  = o => o.metric?.windGust ?? o.metric?.windgustHigh

  // obsTimeLocal 'YYYY-MM-DD HH:MM:SS' → DD/MM/YYYY HH:MM (station time)
  const upd = `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)} ${now.obsTimeLocal.slice(11, 16)}`

  const day = {
    HTM: max(temp, o => o.metric?.tempHigh),
    LTM: min(temp, o => o.metric?.tempLow),
    HHM: max(hum, o => o.humidityHigh),
    LHM: min(hum, o => o.humidityLow),
    HBR: max(bar, o => o.metric?.pressureMax),
    LBR: min(bar, o => o.metric?.pressureMin),
    GST: max(gust, o => o.metric?.windgustHigh),
    PCP: now.metric?.precipTotal ?? null,
  }

  // Month and year: stored days plus today. Daily humidity and pressure extremes
  // are not stored, so those four fields stay blank.
  const history = await storedDays(date)
  const period = prefix => {
    const rows = history?.filter(r => r.obs_date.startsWith(prefix))
    if (!rows) return {}
    const all = (fn, column, today) => pick(fn, [...rows.map(r => r[column] == null ? null : +r[column]), today])
    return {
      HTM: all(Math.max, 'temp_high', day.HTM),
      LTM: all(Math.min, 'temp_low',  day.LTM),
      GST: all(Math.max, 'wind_high', day.GST),
      PCP: rows.reduce((sum, r) => sum + +(r.precip ?? 0), day.PCP ?? 0),
    }
  }
  const block = (letter, values) => Object.fromEntries(
    Object.keys(day).map(k => [letter + k, num(values[k])]))

  const fields = {
    VER: 'DATA2',
    COD: cod,
    ...(sig && { SIG: sig }),
    UPD: upd,
    TMP: num(temp(now)),
    WND: num(now.metric?.windSpeed),
    AZI: num(now.winddir),
    BAR: num(bar(now)),
    HUM: num(hum(now)),
    SUN: num(now.solarRadiation),
    ...block('D', day),
    ...block('M', period(date.slice(0, 7))),
    ...block('Y', period(date.slice(0, 4))),
  }

  const body = Object.entries(fields).map(([k, v]) => `*${k}=${v}`).join('\n') + '\n*EOT*\n'
  return text(body, 200, { 'Cache-Control': 'public, s-maxage=60' })
}
