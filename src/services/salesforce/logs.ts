// Debug logs: list and fetch ApexLog records, summarize them locally, and
// build a compact (optionally masked) excerpt for the AI.

import { SessionExpiredError } from './data'

const API = '/services/data/v62.0'

async function sfFetch(instanceUrl: string, token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const r = await fetch(instanceUrl + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  })
  if (r.status === 401) throw new SessionExpiredError()
  return r
}

async function sfJson(instanceUrl: string, token: string, path: string, init: RequestInit = {}): Promise<any> {
  const r = await sfFetch(instanceUrl, token, path, init)
  const text = await r.text()
  const data = text ? JSON.parse(text) : null
  if (!r.ok) {
    const err = Array.isArray(data) ? data[0] : data
    throw new Error(err?.message || `Salesforce error ${r.status}`)
  }
  return data
}

export interface LogInfo {
  Id: string
  StartTime: string
  Operation: string
  Request: string
  Status: string
  LogLength: number
  DurationMilliseconds: number
  LogUser?: { Name: string }
}

export async function listLogs(instanceUrl: string, token: string, errorsOnly: boolean): Promise<LogInfo[]> {
  const where = errorsOnly ? " WHERE Status != 'Success'" : ''
  const soql = `SELECT Id, StartTime, Operation, Request, Status, LogLength, DurationMilliseconds, LogUser.Name FROM ApexLog${where} ORDER BY StartTime DESC LIMIT 50`
  const d = await sfJson(instanceUrl, token, `${API}/query?q=${encodeURIComponent(soql)}`)
  return d.records || []
}

export async function fetchLogBody(instanceUrl: string, token: string, id: string): Promise<string> {
  if (!/^[a-zA-Z0-9]{15,18}$/.test(id)) throw new Error('Invalid log Id')
  const r = await sfFetch(instanceUrl, token, `${API}/sobjects/ApexLog/${id}/Body`, { headers: { Accept: 'text/plain' } })
  if (!r.ok) throw new Error(`Couldn't download the log (${r.status}).`)
  return r.text()
}

// ---------- Start a debug log for the current user ----------

export async function getMyUserId(instanceUrl: string, token: string): Promise<string> {
  try {
    const u = await sfJson(instanceUrl, token, '/services/oauth2/userinfo')
    if (u?.user_id) return u.user_id
  } catch (e) { if (e instanceof SessionExpiredError) throw e }
  const me = await sfJson(instanceUrl, token, `${API}/chatter/users/me`)
  return me.id
}

const LEVEL_NAME = 'SF_Doc_Studio'

// Creates (or extends) a 30-minute USER_DEBUG trace flag for the current user.
export async function startDebugLogging(instanceUrl: string, token: string, minutes = 30): Promise<Date> {
  const userId = await getMyUserId(instanceUrl, token)
  const q = (soql: string) => sfJson(instanceUrl, token, `${API}/tooling/query?q=${encodeURIComponent(soql)}`)

  let levelId: string
  const levels = await q(`SELECT Id FROM DebugLevel WHERE DeveloperName = '${LEVEL_NAME}' LIMIT 1`)
  if (levels.records?.length) levelId = levels.records[0].Id
  else {
    const created = await sfJson(instanceUrl, token, `${API}/tooling/sobjects/DebugLevel`, {
      method: 'POST',
      body: JSON.stringify({
        DeveloperName: LEVEL_NAME, MasterLabel: 'SF Doc Studio',
        ApexCode: 'FINE', ApexProfiling: 'INFO', Callout: 'INFO', Database: 'INFO',
        System: 'DEBUG', Validation: 'INFO', Visualforce: 'INFO', Workflow: 'INFO',
      }),
    })
    levelId = created.id
  }

  const start = new Date(Date.now() - 60_000)
  const end = new Date(Date.now() + minutes * 60_000)
  const flags = await q(`SELECT Id FROM TraceFlag WHERE TracedEntityId = '${userId}' AND LogType = 'USER_DEBUG' LIMIT 1`)
  if (flags.records?.length) {
    await sfJson(instanceUrl, token, `${API}/tooling/sobjects/TraceFlag/${flags.records[0].Id}`, {
      method: 'PATCH',
      body: JSON.stringify({ StartDate: start.toISOString(), ExpirationDate: end.toISOString(), DebugLevelId: levelId }),
    })
  } else {
    await sfJson(instanceUrl, token, `${API}/tooling/sobjects/TraceFlag`, {
      method: 'POST',
      body: JSON.stringify({ TracedEntityId: userId, LogType: 'USER_DEBUG', DebugLevelId: levelId, StartDate: start.toISOString(), ExpirationDate: end.toISOString() }),
    })
  }
  return end
}

// ---------- Local analysis ----------

export interface LogProblem { kind: string, message: string, detail: string[] }
export interface LimitLine { name: string, used: number, max: number }

export interface LogAnalysis {
  apiVersion: string
  lines: number
  problems: LogProblem[]
  limits: LimitLine[]
  codeUnits: string[]
  counts: { soql: number, dml: number, callouts: number, debug: number, flows: number }
  succeeded: boolean
}

const EVENT = /^\d{2}:\d{2}:\d{2}\.\d+ \(\d+\)\|([A-Z_]+)\|?(.*)$/

export function analyzeLog(text: string): LogAnalysis {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const res: LogAnalysis = {
    apiVersion: (/^(\d+\.\d+) /.exec(lines[0] || '')?.[1]) || '',
    lines: lines.length, problems: [], limits: [], codeUnits: [],
    counts: { soql: 0, dml: 0, callouts: 0, debug: 0, flows: 0 },
    succeeded: true,
  }
  const seen = new Set<string>()
  const limitMap = new Map<string, LimitLine>()

  for (let i = 0; i < lines.length; i++) {
    const m = EVENT.exec(lines[i])
    if (!m) continue
    const [, ev, rest] = m
    switch (ev) {
      case 'SOQL_EXECUTE_BEGIN': res.counts.soql++; break
      case 'DML_BEGIN': res.counts.dml++; break
      case 'CALLOUT_REQUEST': res.counts.callouts++; break
      case 'USER_DEBUG': res.counts.debug++; break
      case 'FLOW_START_INTERVIEW_BEGIN': res.counts.flows++; break
      case 'CODE_UNIT_STARTED': {
        const name = rest.split('|').pop()?.trim() || ''
        if (name && !res.codeUnits.includes(name) && res.codeUnits.length < 40) res.codeUnits.push(name)
        break
      }
      case 'EXCEPTION_THROWN': case 'FATAL_ERROR': case 'FLOW_ELEMENT_ERROR': case 'VALIDATION_FAIL':
      case 'VALIDATION_ERROR': case 'FLOW_ELEMENT_FAULT': case 'DML_ERROR': {
        // Multi-line messages continue on lines without a timestamp.
        const detail: string[] = []
        for (let j = i + 1; j < lines.length && j < i + 12 && !EVENT.test(lines[j]); j++) if (lines[j].trim()) detail.push(lines[j].trim())
        const message = rest.replace(/^\[\d+\]\|/, '').replace(/\|/g, ' | ').trim()
        const key = ev + message
        if (!seen.has(key) && res.problems.length < 15) {
          seen.add(key)
          res.problems.push({ kind: ev, message: message || ev, detail })
        }
        if (ev === 'FATAL_ERROR' || ev === 'VALIDATION_FAIL' || ev === 'FLOW_ELEMENT_ERROR') res.succeeded = false
        break
      }
    }
    // Cumulative limit lines: "  Number of SOQL queries: 12 out of 100"
  }
  for (const l of lines) {
    const lm = /^\s+(.+?):\s+(\d+)\s+out of\s+(\d+)/.exec(l)
    if (lm) {
      const name = lm[1].trim(), used = Number(lm[2]), max = Number(lm[3])
      const prev = limitMap.get(name)
      if (!prev || used > prev.used) limitMap.set(name, { name, used, max })
    }
  }
  res.limits = [...limitMap.values()].filter(l => l.used > 0).sort((a, b) => b.used / b.max - a.used / a.max)
  return res
}

// ---------- Masking and excerpt for AI ----------

export function maskSensitive(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/(?<![\w.])(\+?\d{1,2}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w])/g, '[phone]')
}

// Keeps the parts that explain a failure: errors with the lines just before them,
// limits, the code units involved, debug statements and the end of the log.
export function buildExcerpt(text: string, maxChars: number, mask: boolean): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const keep = new Set<number>()
  const important = /\|(EXCEPTION_THROWN|FATAL_ERROR|FLOW_ELEMENT_ERROR|FLOW_ELEMENT_FAULT|VALIDATION_FAIL|VALIDATION_ERROR|VALIDATION_FORMULA|DML_ERROR|USER_DEBUG|CODE_UNIT_STARTED|CODE_UNIT_FINISHED|DML_BEGIN|SOQL_EXECUTE_BEGIN|CALLOUT_REQUEST|CALLOUT_RESPONSE|FLOW_START_INTERVIEW_BEGIN|FLOW_ELEMENT_BEGIN)\|/
  const errors = /\|(EXCEPTION_THROWN|FATAL_ERROR|FLOW_ELEMENT_ERROR|FLOW_ELEMENT_FAULT|VALIDATION_FAIL|DML_ERROR)\|/
  keep.add(0)
  lines.forEach((l, i) => {
    if (errors.test(l)) for (let k = Math.max(0, i - 8); k < Math.min(lines.length, i + 12); k++) keep.add(k)
    else if (important.test(l)) keep.add(i)
    else if (/out of\s+\d+/.test(l) || /LIMIT_USAGE_FOR_NS/.test(l)) keep.add(i)
  })
  for (let k = Math.max(0, lines.length - 25); k < lines.length; k++) keep.add(k)

  // Strip the "HH:MM:SS.N (nanos)|" prefix to save space.
  const out: string[] = []
  let last = -1
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (last >= 0 && i > last + 1) out.push('...')
    out.push(lines[i].replace(/^\d{2}:\d{2}:\d{2}\.\d+ \(\d+\)\|/, ''))
    last = i
  }
  let excerpt = out.join('\n')
  if (mask) excerpt = maskSensitive(excerpt)
  if (excerpt.length > maxChars) {
    // Errors matter most: keep the first part (with errors) and the end.
    const head = Math.floor(maxChars * 0.7)
    excerpt = excerpt.slice(0, head) + '\n...[trimmed]...\n' + excerpt.slice(excerpt.length - (maxChars - head - 20))
  }
  return excerpt
}

export function buildLogPrompt(excerpt: string, a: LogAnalysis, meta?: Partial<LogInfo>): string {
  const limits = a.limits.slice(0, 8).map(l => `${l.name}: ${l.used} of ${l.max}`).join('; ') || 'not recorded'
  return `You are a senior Salesforce developer debugging a transaction from its debug log.

Context:
- Operation: ${meta?.Operation || 'unknown'}${meta?.Request ? ` (${meta.Request})` : ''}
- Log status: ${meta?.Status || (a.succeeded ? 'no fatal error found' : 'failed')}
- SOQL queries: ${a.counts.soql}, DML statements: ${a.counts.dml}, callouts: ${a.counts.callouts}, flow interviews: ${a.counts.flows}
- Highest governor limit usage: ${limits}
- Code units involved: ${a.codeUnits.slice(0, 15).join(', ') || 'none recorded'}

Debug log excerpt (timestamps removed; "..." marks skipped lines):
${excerpt}

Write these sections in plain English, using the actual class, method, line, flow and field names from the log:
## What happened
2-3 sentences on what the transaction was doing.
## What failed
The exact error, and where (class.method line N, flow element, or validation rule). If nothing failed, say so.
## Root cause
The most likely reason, based on the log. Say if you're unsure.
## How to fix it
Concrete steps or code changes.
## Limits and performance
Only real concerns visible in the log (for example SOQL inside loops or limits above 70%).`
}
