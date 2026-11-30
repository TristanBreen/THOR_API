// Everything the dashboard shows, computed from her real data (read-only). Nothing here is hard-coded.
import fs from 'fs'
import path from 'path'
import { parse } from 'csv-parse/sync'

const DATA_DIR = process.env.THOR_DATA_DIR || '/data/Data'
const PRED_DIR = process.env.THOR_PREDICTIONS_DIR || '/predictions'
const DAY = 86400000

type Row = Record<string, string>
export interface Seizure { t: Date; duration: number | null; period: boolean | null; eaten: boolean | null; food: string }

function readCsv(file: string): Row[] {
  const p = path.join(DATA_DIR, file)
  if (!fs.existsSync(p)) return []
  const rows = parse(fs.readFileSync(p, 'utf-8'), { columns: (h: string[]) => h.map((c) => c.trim()), skip_empty_lines: true, relax_column_count: true, bom: true }) as Row[]
  return rows
}
const bool = (v?: string) => { const s = (v || '').trim(); return s === 'True' ? true : s === 'False' ? false : null }
function localDate(d: string, t: string) {               // CSV times are local wall-clock (Arizona)
  const [y, m, dd] = d.trim().split('-').map(Number); const [h, mi, s] = (t || '0:0:0').trim().split(':').map(Number)
  const out = new Date(y, m - 1, dd, h || 0, mi || 0, s || 0); return isNaN(out.getTime()) ? null : out
}
const fmt = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleString('en-US', o)
const dayLabel = (d: Date) => fmt(d, { weekday: 'short', month: 'short', day: 'numeric' })
const timeLabel = (d: Date) => fmt(d, { hour: 'numeric', minute: '2-digit' })
export const durLabel = (s: number | null) => s == null ? '—' : s < 60 ? `${Math.round(s)}s` : `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s`
const median = (a: number[]) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2 }
const quant = (a: number[], q: number) => { const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.max(0, Math.round(q * (b.length - 1))))] }
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const pct = (a: number, b: number) => b ? Math.round((a / b) * 100) : 0


// ---------- Apple Watch (sleep, resting heart rate, activity) ----------
function seededRandom(seed: number) { let x = seed >>> 0; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296) }
function permutationP(a: number[], b: number[], iters = 2000) {          // two-sided: how often chance gives a gap this big
  const all = [...a, ...b], k = a.length, rnd = seededRandom(7), m = (v: number[]) => v.reduce((x, y) => x + y, 0) / v.length
  const obs = Math.abs(m(a) - m(b)); let hits = 0
  for (let i = 0; i < iters; i++) {
    const s = all.slice(); for (let j = s.length - 1; j > 0; j--) { const r = Math.floor(rnd() * (j + 1)); [s[j], s[r]] = [s[r], s[j]] }
    if (Math.abs(m(s.slice(0, k)) - m(s.slice(k))) >= obs) hits++
  }
  return hits / iters
}
function loadWatch() {
  const rows = readCsv('appleWatchData.csv')
  const sleep = new Map<string, number>(), hrs = new Map<string, number[]>(), dist = new Map<string, number>()
  for (const r of rows) {
    const [d, t] = (r['Date/Time'] || '').split(' '); if (!d) continue
    const num = (k: string) => { const v = parseFloat(r[k]); return isFinite(v) ? v : null }
    const sl = num('Sleep Analysis [Total] (hr)'); if ((t || '').startsWith('00:') && sl && sl > 0 && sl <= 13) sleep.set(d, sl)   // night ending that morning; >13h = double-counted sources, skipped
    const h = num('Heart Rate [Min] (count/min)'); if (h) hrs.set(d, [...(hrs.get(d) || []), h])
    const x = num('Walking + Running Distance (mi)'); if (x != null) dist.set(d, (dist.get(d) || 0) + x)
  }
  const rest = new Map<string, number>()
  hrs.forEach((v, d) => { if (v.length >= 16) { const s = [...v].sort((a, b) => a - b); rest.set(d, s[Math.floor(s.length / 10)]) } })
  return { sleep, rest, dist }
}

export function loadSeizures(): Seizure[] {
  return readCsv('seizures.csv').map((r) => {
    const t = localDate(r['Date'] || '', r['Time'] || '')
    const dur = parseFloat(r['Duration']); const food = (r['Food Eaten'] ?? r['FoodEaten'] ?? '').trim()
    return t && { t, duration: isFinite(dur) ? dur : null, period: bool(r['Peiod'] ?? r['Period']), eaten: bool(r['Eaten']), food: food === 'NULL' ? '' : food }
  }).filter(Boolean).sort((a: any, b: any) => a.t - b.t) as Seizure[]
}

function loadPain() {
  return readCsv('pain.csv').map((r) => ({ t: localDate(r['Date'] || '', r['Time'] || ''), v: parseFloat(r['Pain']) }))
    .filter((p) => p.t && isFinite(p.v)).sort((a: any, b: any) => a.t - b.t) as { t: Date; v: number }[]
}

function loadPrediction(now: Date) {
  try {   // new model (thor-predict-v2)
    const s = JSON.parse(fs.readFileSync(path.join(PRED_DIR, 'status.json'), 'utf-8'))
    const p = s.predictions; const typical = s.typical_24h_lately
    const ratio = typical ? p['24h'] / typical : 1
    return {
      source: 'v2', p24: p['24h'], p48: p['48h'], p72: p['72h'], typical24: typical,
      level: ratio < 0.75 ? 'lower' : ratio > 1.33 ? 'higher' : 'usual',
      updated: s.updated ? timeLabel(new Date(s.updated)) : null,
      validation: s.validation || null, live: s.live_accuracy || {},
      days: s.days ? [0, 1, 2].map((k) => ({ p: s.days[`d${k}`], date: s.days_dates?.[k] ?? null })) : null,   // today / by tomorrow / by the day after
      rhythm: s.rhythm || null, validation_days: s.validation_days || null, live_days: s.live_accuracy_days || {},
    }
  } catch { return null }   // shown as "Prediction not available right now"
}

export function buildSummary() {
  const now = new Date()
  const S = loadSeizures(); const P = loadPain()
  const last = S[S.length - 1]
  const n = S.length

  // --- headline numbers
  const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  const byMonth = new Map<string, number>(); S.forEach((s) => byMonth.set(monthKey(s.t), (byMonth.get(monthKey(s.t)) || 0) + 1))
  const thisMonth = monthKey(now)
  const prevMonths: number[] = []
  for (let i = 1; i <= 6; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); if (S.length && d >= new Date(S[0].t.getFullYear(), S[0].t.getMonth(), 1)) prevMonths.push(byMonth.get(monthKey(d)) || 0) }
  const in30 = S.filter((s) => now.getTime() - s.t.getTime() < 30 * DAY).length
  const prev30 = S.filter((s) => { const a = now.getTime() - s.t.getTime(); return a >= 30 * DAY && a < 60 * DAY }).length
  const daysSince = last ? (now.getTime() - last.t.getTime()) / DAY : null

  // --- weekly counts (weeks start Monday), every week since the first seizure
  const weekStart = (d: Date) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x }
  const weekly: { week: string; label: string; count: number }[] = []
  if (n) { const counts = new Map<string, number>(); S.forEach((s) => { const k = ymd(weekStart(s.t)); counts.set(k, (counts.get(k) || 0) + 1) })
    for (let w = weekStart(S[0].t); w <= now; w = new Date(w.getFullYear(), w.getMonth(), w.getDate() + 7)) weekly.push({ week: ymd(w), label: fmt(w, { month: 'short', day: 'numeric' }), count: counts.get(ymd(w)) || 0 }) }
  const monthly = [...byMonth.entries()].sort().map(([k, c]) => ({ month: k, label: fmt(new Date(+k.slice(0, 4), +k.slice(5) - 1, 1), { month: 'short', year: '2-digit' }), count: c }))

  // --- honest findings (each says what it's based on)
  const findings: { title: string; text: string }[] = []
  const gaps = S.slice(1).map((s, i) => (s.t.getTime() - S[i].t.getTime()) / DAY)
  const within24 = gaps.filter((g) => g <= 1).length, within72 = gaps.filter((g) => g <= 3).length
  if (gaps.length > 10) {
    findings.push({ title: 'The days after a seizure', text: `In the 3 days after a seizure, another followed ${pct(within72, gaps.length)}% of the time (${pct(within24, gaps.length)}% within 24 hours). The typical gap is ${median(gaps) < 1 ? Math.round(median(gaps) * 24) + ' hours' : median(gaps).toFixed(1) + ' days'}.` })
  }
  const busiest = monthly.reduce((a, b) => (b.count > (a?.count ?? -1) ? b : a), monthly[0])
  if (busiest && prevMonths.length >= 3) {
    const recent3 = prevMonths.slice(0, 3); const avg = recent3.reduce((a, b) => a + b, 0) / 3
    findings.push({ title: 'Recent months vs her busiest', text: `The busiest month was ${fmt(new Date(+busiest.month.slice(0, 4), +busiest.month.slice(5) - 1, 1), { month: 'long', year: 'numeric' })} (${busiest.count}). The last 3 full months averaged ${avg.toFixed(1)} a month.` })
  }
  const afternoon = S.filter((s) => s.t.getHours() >= 12 && s.t.getHours() < 18).length
  if (n) findings.push({ title: 'Time of day', text: `${pct(afternoon, n)}% were logged between 12 and 6 PM. This shows when they were logged; seizures during sleep may go unrecorded.` })
  const durs = S.map((s) => s.duration).filter((d): d is number => d != null && d > 0)
  if (durs.length) findings.push({ title: 'How long they last', text: `Typically ${durLabel(median(durs))}; most are between ${durLabel(quant(durs, 0.25))} and ${durLabel(quant(durs, 0.75))}. Longest: ${durLabel(Math.max(...durs))}.` })
  const withDur = S.filter((s) => s.duration != null && s.duration > 0)
  const recentDur = withDur.slice(-10).map((s) => s.duration!), priorDur = withDur.slice(-40, -10).map((s) => s.duration!)
  let durTrend: any = null
  if (recentDur.length >= 8 && priorDur.length >= 15) {
    const a = median(recentDur), b = median(priorDur), change = (a - b) / b
    durTrend = { recent: durLabel(a), prior: durLabel(b), direction: change > 0.2 ? 'longer' : change < -0.2 ? 'shorter' : 'same' }
    findings.unshift({ title: durTrend.direction === 'same' ? 'Seizure length is steady' : `Recent seizures have been ${durTrend.direction}`,
      text: `The last 10 lasted ${durTrend.recent} (median) vs ${durTrend.prior} for the 30 before.${durTrend.direction === 'longer' ? ' Worth mentioning to her doctor. Part of it could be a change in how they’re timed.' : ''}` })
  }
  const dowCounts = [1, 2, 3, 4, 5, 6, 0].map((d) => S.filter((s) => s.t.getDay() === d).length)   // Mon..Sun
  if (n >= 50) {
    const exp = n / 7, chi = dowCounts.reduce((a, c) => a + (c - exp) ** 2 / exp, 0)          // > 12.6 = unlikely by chance (5%)
    const wkday = dowCounts.slice(0, 5).reduce((a, b) => a + b, 0) / 5, wkend = (dowCounts[5] + dowCounts[6]) / 2
    if (chi > 12.6 && Math.abs(wkday - wkend) / Math.max(wkday, wkend) > 0.25)
      findings.push({ title: wkend < wkday ? 'Weekends are quieter' : 'Weekends are busier', text: `Since tracking began, each weekday has had about ${Math.round(wkday)} seizures in total, vs about ${Math.round(wkend)} each for Saturday and Sunday. That's more of a difference than chance would explain. It could reflect routine, stress or where she is, not necessarily the day itself.` })
  }
  const withP = S.filter((s) => s.period !== null); const onP = withP.filter((s) => s.period).length
  if (withP.length) findings.push({ title: 'Period', text: `${onP} of ${withP.length} seizures (${pct(onP, withP.length)}%) were logged during her period. Period is only recorded when a seizure is logged, so this can't show a monthly pattern yet.` })
  const withF = S.filter((s) => s.eaten !== null && s.duration != null)
  if (withF.length > 10) {
    const a = withF.filter((s) => s.eaten).map((s) => s.duration!); const b = withF.filter((s) => !s.eaten).map((s) => s.duration!)
    const ma = median(a), mb = median(b); const same = Math.abs(ma - mb) < 0.2 * median(durs)
    findings.push({ title: 'Food', text: `${a.length} after eating, ${b.length} without. Length was ${same ? 'about the same either way' : ma > mb ? 'longer after eating' : 'longer without food'} (${durLabel(ma)} vs ${durLabel(mb)}).` })
  }

  // --- pain
  const painByDay = new Map<string, number[]>(); P.forEach((p) => { const k = ymd(p.t); painByDay.set(k, [...(painByDay.get(k) || []), p.v]) })
  const dayAvg = (k: string) => { const v = painByDay.get(k)!; return v.reduce((a, b) => a + b, 0) / v.length }
  const seizureDays = new Set(S.map((s) => ymd(s.t)))
  const sd = [...painByDay.keys()].filter((k) => seizureDays.has(k)).map(dayAvg), od = [...painByDay.keys()].filter((k) => !seizureDays.has(k)).map(dayAvg)
  const mean = (a: number[]) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN
  const daily30: { day: string; label: string; avg: number | null; seizure: boolean }[] = []
  for (let i = 29; i >= 0; i--) { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i); const k = ymd(d)
    daily30.push({ day: k, label: fmt(d, { month: 'short', day: 'numeric' }), avg: painByDay.has(k) ? Math.round(dayAvg(k) * 10) / 10 : null, seizure: seizureDays.has(k) }) }
  const last30vals = P.filter((p) => now.getTime() - p.t.getTime() < 30 * DAY).map((p) => p.v)
  const lastPain = P[P.length - 1]
  if (sd.length >= 5 && od.length >= 5) findings.push({ title: 'Pain and seizures', text: `Pain averaged ${mean(sd).toFixed(1)} on days with a seizure vs ${mean(od).toFixed(1)} on other days (${sd.length} vs ${od.length} days with pain logged). That's a link, not proof of a cause.` })


  // --- Apple Watch trends + honest comparisons (shown as findings only when unlikely to be chance)
  const watch = loadWatch()
  const shiftDay = (k: string, n: number) => { const d = new Date(k + 'T12:00:00'); d.setDate(d.getDate() + n); return ymd(d) }
  const firstDay = n ? ymd(S[0].t) : ''
  const compare = (series: Map<string, number>, shift: number) => {
    const a: number[] = [], b: number[] = []
    series.forEach((v, d) => { if (d < firstDay) return; (seizureDays.has(shiftDay(d, shift)) ? a : b).push(v) })
    if (a.length < 15 || b.length < 15) return null
    return { seizure: Math.round(mean(a) * 100) / 100, other: Math.round(mean(b) * 100) / 100, n_seizure: a.length, n_other: b.length, p: permutationP(a, b) }
  }
  const hm = (h: number) => `${Math.floor(h)}h ${String(Math.round((h % 1) * 60)).padStart(2, '0')}m`
  const sleepCmp = compare(watch.sleep, 0)          // sleep stamped on day d = the night before day d
  const restCmp = compare(watch.rest, 0), restPrev = compare(watch.rest, 1)
  const distCmp = compare(watch.dist, 0), distPrev = compare(watch.dist, 1)
  if (sleepCmp && sleepCmp.p < 0.05) findings.push({ title: sleepCmp.seizure < sleepCmp.other ? 'Less sleep before seizures' : 'More sleep before seizures',
    text: `She slept ${hm(sleepCmp.seizure)} on average the night before a seizure vs ${hm(sleepCmp.other)} on other nights (${sleepCmp.n_seizure} vs ${sleepCmp.n_other} nights, Apple Watch). That gap is unlikely to be chance, but it's a link, not proof of a cause.` })
  if (distCmp && distPrev && distCmp.p < 0.05 && distPrev.p >= 0.05) findings.push({ title: 'Less walking on seizure days',
    text: `${distCmp.seizure.toFixed(1)} mi on seizure days vs ${distCmp.other.toFixed(1)} mi otherwise, but no difference the day before, so it's likely an effect of the seizure (resting), not a warning sign.` })
  const days60: string[] = []; for (let i = 59; i >= 0; i--) days60.push(ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)))
  const lab = (k: string) => fmt(new Date(k + 'T12:00:00'), { month: 'short', day: 'numeric' })
  const round = (m: Map<string, number>, k: number) => Object.fromEntries([...m.entries()].map(([d, v]) => [d, Math.round(v * k) / k]))
  const watchDays = [...watch.sleep.keys(), ...watch.rest.keys(), ...watch.dist.keys()].sort()
  const watchOut = {
    has_data: watch.sleep.size + watch.rest.size > 0,
    all: { sleep: round(watch.sleep, 10), rest: round(watch.rest, 1), dist: round(watch.dist, 100) },   // every day, for looking back by month
    first_day: watchDays[0] || null,
    sleep: { daily: days60.map((d) => ({ day: d, label: lab(d), hours: watch.sleep.has(d) ? Math.round(watch.sleep.get(d)! * 10) / 10 : null, before_seizure: seizureDays.has(d) })),
             avg30: (() => { const v = days60.slice(-30).map((d) => watch.sleep.get(d)).filter((x): x is number => x != null); return v.length ? hm(mean(v)) : null })(),
             compare: sleepCmp ? { ...sleepCmp, seizure_label: hm(sleepCmp.seizure), other_label: hm(sleepCmp.other) } : null },
    heart: { daily: days60.map((d) => ({ day: d, label: lab(d), bpm: watch.rest.get(d) ?? null, seizure: seizureDays.has(d) })),
             avg30: (() => { const v = days60.slice(-30).map((d) => watch.rest.get(d)).filter((x): x is number => x != null); return v.length ? Math.round(mean(v)) : null })(),
             compare: restCmp, compare_day_before: restPrev },
    activity: { daily: days60.map((d) => ({ day: d, label: lab(d), miles: watch.dist.has(d) ? Math.round(watch.dist.get(d)! * 100) / 100 : null, seizure: seizureDays.has(d) })),
                avg30: (() => { const v = days60.slice(-30).map((d) => watch.dist.get(d)).filter((x): x is number => x != null); return v.length ? Math.round(mean(v) * 10) / 10 : null })(),
                compare: distCmp, compare_day_before: distPrev },
  }
  // --- details charts
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, label: fmt(new Date(2000, 0, 1, h), { hour: 'numeric' }), count: S.filter((s) => s.t.getHours() === h).length }))
  const dbins: [string, number, number][] = [['<30s', 0, 30], ['30–60s', 30, 60], ['1–1½m', 60, 90], ['1½–2m', 90, 120], ['2–3m', 120, 180], ['3m+', 180, 1e9]]
  const gbins: [string, number, number][] = [['<1 day', 0, 1], ['1–3 days', 1, 3], ['3–7 days', 3, 7], ['1–2 wks', 7, 14], ['2+ wks', 14, 1e9]]

  // --- the log, newest first; flag entries logged under 2 minutes after the previous one
  const records = S.map((s, i) => ({
    day: dayLabel(s.t), time: timeLabel(s.t), date: ymd(s.t), duration: durLabel(s.duration), duration_s: s.duration, period: s.period, eaten: s.eaten, food: s.food,
    possible_duplicate: i > 0 && s.t.getTime() - S[i - 1].t.getTime() < 120000,
  })).reverse()

  return {
    updated: timeLabel(now), updated_iso: now.toISOString(),
    total: n, first: n ? fmt(S[0].t, { month: 'short', day: 'numeric', year: 'numeric' }) : null,
    last: last ? { day: dayLabel(last.t), time: timeLabel(last.t), duration: durLabel(last.duration), days_since: daysSince } : null,
    month: { name: fmt(now, { month: 'long' }), count: byMonth.get(thisMonth) || 0, typical: prevMonths.length ? median(prevMonths) : null, day_of_month: now.getDate() },
    last30: { count: in30, prev: prev30 },
    last90: S.filter((s) => now.getTime() - s.t.getTime() < 90 * DAY).length,
    overall_duration: durs.length ? { median: durLabel(median(durs)), q1: durLabel(quant(durs, 0.25)), q3: durLabel(quant(durs, 0.75)), longest: durLabel(Math.max(...durs)), n: durs.length } : null,
    generated: fmt(now, { month: 'long', day: 'numeric', year: 'numeric' }),
    prediction: loadPrediction(now),
    weekly, monthly, findings,
    streak: daysSince == null ? null : { current_days: Math.floor(daysSince), longest_days: gaps.length ? Math.floor(Math.max(...gaps, daysSince)) : Math.floor(daysSince), longer_before: gaps.filter((g) => g > daysSince).length, total_gaps: gaps.length },
    after_seizure: last && daysSince != null && daysSince < 3 && gaps.length > 10 ? { pct72: pct(within72, gaps.length), hours_left: Math.max(1, Math.round((3 - daysSince) * 24)) } : null,
    duration_trend: durTrend,
    duration_monthly: monthly.map((m) => { const v = withDur.filter((s) => monthKey(s.t) === m.month).map((s) => s.duration!); return { month: m.month, label: m.label, median: v.length ? Math.round(median(v)) : null, max: v.length ? Math.max(...v) : null, n: v.length, count: m.count } }),
    calendar: (() => { const c: Record<string, number> = {}; S.forEach((s) => { const k = ymd(s.t); c[k] = (c[k] || 0) + 1 }); return c })(),
    today: ymd(now), first_day: n ? ymd(S[0].t) : null,
    pain: { latest: lastPain ? { value: lastPain.v, day: dayLabel(lastPain.t), time: timeLabel(lastPain.t) } : null, avg30: last30vals.length ? Math.round(mean(last30vals) * 10) / 10 : null, daily30,
            all: Object.fromEntries([...painByDay.keys()].map((k) => [k, Math.round(dayAvg(k) * 10) / 10])), first_day: P.length ? ymd(P[0].t) : null },   // every day, for looking back by month
    details: {
      hours,
      durations: dbins.map(([label, a, b]) => ({ label, count: durs.filter((d) => d >= a && d < b).length })),
      gaps: gbins.map(([label, a, b]) => ({ label, count: gaps.filter((g) => g >= a && g < b).length })),
    },
    records,
    watch: watchOut,
  }
}
