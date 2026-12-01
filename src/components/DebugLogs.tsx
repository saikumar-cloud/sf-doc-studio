import { useEffect, useState } from 'react'
import { listLogs, fetchLogBody, analyzeLog, buildExcerpt, buildLogPrompt, startDebugLogging, type LogInfo, type LogAnalysis } from '../services/salesforce/logs'
import { SessionExpiredError } from '../services/salesforce/data'
import { askAI, aiErrorText } from '../services/ai'
import AIText from './AIText'

interface Props { instanceUrl: string, accessToken: string, apiKey: string, onBack: () => void, onExpired: () => void }

const box = { background: '#161b22', border: '1px solid #21262d', borderRadius: '8px', padding: '10px 12px', marginBottom: '10px', textAlign: 'left' as const }
const label = { fontSize: '11px', fontWeight: 700, color: '#8b949e', marginBottom: '6px' } as const
const pill = (on: boolean) => ({ flex: 1, padding: '6px', borderRadius: '6px', border: 'none', fontSize: '11px', cursor: 'pointer', background: on ? '#1f6feb' : '#21262d', color: on ? '#fff' : '#8b949e', fontWeight: on ? 600 : 400 })
const btn = (bg: string, disabled = false) => ({ padding: '8px 12px', borderRadius: '6px', border: 'none', fontSize: '12px', fontWeight: 600, color: '#fff', background: disabled ? '#21262d' : bg, cursor: disabled ? 'not-allowed' : 'pointer' })

function when(iso: string) {
  const d = new Date(iso)
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}
function size(n: number) { return n > 1_000_000 ? (n / 1_000_000).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1000)) + ' KB' }

function Summary({ a }: { a: LogAnalysis }) {
  const hot = a.limits.filter(l => l.used / l.max >= 0.7)
  return (
    <div style={box}>
      <div style={{ fontSize: '13px', fontWeight: 700, marginBottom: '6px', color: a.problems.length ? '#ff7b72' : '#3fb950' }}>
        {a.problems.length ? `⚠️ ${a.problems.length} problem${a.problems.length === 1 ? '' : 's'} found` : '✅ No errors in this log'}
      </div>
      <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '8px' }}>
        {a.counts.soql} SOQL · {a.counts.dml} DML · {a.counts.callouts} callouts · {a.counts.flows} flows · {a.counts.debug} debug lines
      </div>
      {a.problems.slice(0, 6).map((p, i) => (
        <div key={i} style={{ marginBottom: '8px' }}>
          <div style={{ fontSize: '10px', color: '#e3b341', fontWeight: 700 }}>{p.kind.replace(/_/g, ' ')}</div>
          <div style={{ fontSize: '11px', color: '#e6edf3', wordBreak: 'break-word' }}>{p.message}</div>
          {p.detail.length > 0 && (
            <pre style={{ fontSize: '10px', color: '#8b949e', margin: '4px 0 0', whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, Menlo, monospace' }}>{p.detail.slice(0, 5).join('\n')}</pre>
          )}
        </div>
      ))}
      {hot.length > 0 && (
        <div style={{ marginTop: '6px' }}>
          <div style={{ fontSize: '10px', color: '#ff7b72', fontWeight: 700 }}>GOVERNOR LIMITS NEAR MAXIMUM</div>
          {hot.map(l => <div key={l.name} style={{ fontSize: '11px', color: '#e6edf3' }}>{l.name}: {l.used} of {l.max} ({Math.round(l.used / l.max * 100)}%)</div>)}
        </div>
      )}
      {a.codeUnits.length > 0 && (
        <div style={{ marginTop: '6px', fontSize: '10px', color: '#8b949e', wordBreak: 'break-word' }}>Ran: {a.codeUnits.slice(0, 6).join(' → ')}{a.codeUnits.length > 6 ? ' …' : ''}</div>
      )}
    </div>
  )
}

export default function DebugLogs({ instanceUrl, accessToken, apiKey, onBack, onExpired }: Props) {
  const [mode, setMode] = useState<'pick' | 'paste'>('pick')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [logs, setLogs] = useState<LogInfo[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<LogInfo | null>(null)
  const [text, setText] = useState('')
  const [pasted, setPasted] = useState('')
  const [analysis, setAnalysis] = useState<LogAnalysis | null>(null)
  const [mask, setMask] = useState(true)
  const [explaining, setExplaining] = useState(false)
  const [explanation, setExplanation] = useState('')
  const [traceNote, setTraceNote] = useState('')
  const [confirmTrace, setConfirmTrace] = useState(false)

  const fail = (e: unknown) => { if (e instanceof SessionExpiredError) onExpired(); else setError((e as Error).message) }

  const load = async () => {
    setLoading(true); setError('')
    try { setLogs(await listLogs(instanceUrl, accessToken, errorsOnly)) } catch (e) { fail(e) }
    setLoading(false)
  }
  useEffect(() => { if (mode === 'pick') load() }, [mode, errorsOnly])

  const openLog = async (l: LogInfo) => {
    setSelected(l); setExplanation(''); setError(''); setLoading(true)
    try {
      const body = await fetchLogBody(instanceUrl, accessToken, l.Id)
      setText(body); setAnalysis(analyzeLog(body))
    } catch (e) { fail(e) }
    setLoading(false)
  }

  const usePasted = () => {
    if (!pasted.trim()) return
    setSelected(null); setExplanation(''); setText(pasted); setAnalysis(analyzeLog(pasted))
  }

  const explain = async () => {
    if (!analysis) return
    setExplaining(true); setExplanation('')
    // Smaller excerpt for the on-device model; more context when using the Anthropic API.
    const excerpt = buildExcerpt(text, apiKey ? 40000 : 9000, mask)
    try { setExplanation(await askAI(buildLogPrompt(excerpt, analysis, selected || undefined), apiKey)) }
    catch (e) { setExplanation(aiErrorText(e)) }
    setExplaining(false)
  }

  const startLogging = async () => {
    setConfirmTrace(false); setTraceNote('Starting...')
    try {
      const end = await startDebugLogging(instanceUrl, accessToken)
      setTraceNote(`✅ Debug logging is on for you until ${end.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}. Reproduce the problem in Salesforce, then click Refresh.`)
    } catch (e) {
      if (e instanceof SessionExpiredError) onExpired()
      else setTraceNote("Couldn't start logging: " + (e as Error).message + ' You can also turn it on in Setup → Debug Logs.')
    }
  }

  const back = () => { if (analysis) { setAnalysis(null); setText(''); setSelected(null); setExplanation('') } else onBack() }

  return (
    <div style={{ width: '100%', height: '100vh', minWidth: '320px', display: 'flex', flexDirection: 'column', background: '#0f1117', color: '#fff', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', boxSizing: 'border-box' }}>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
        <button onClick={back} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: 0 }}>←</button>
        <div style={{ flex: 1, textAlign: 'left' }}>
          <div style={{ fontSize: '14px', fontWeight: 700 }}>🐞 Debug Log Explainer</div>
          <div style={{ fontSize: '11px', color: '#8b949e' }}>{selected ? `${selected.Operation} · ${when(selected.StartTime)}` : analysis ? 'Pasted log' : 'Find out what failed and why'}</div>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
        {!analysis && (
          <>
            <div style={{ display: 'flex', gap: '4px', marginBottom: '10px' }}>
              <button onClick={() => setMode('pick')} style={pill(mode === 'pick')}>Recent logs</button>
              <button onClick={() => setMode('paste')} style={pill(mode === 'paste')}>Paste a log</button>
            </div>

            {mode === 'pick' && (
              <>
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '8px' }}>
                  <label style={{ flex: 1, fontSize: '11px', color: '#8b949e', display: 'flex', gap: '6px', alignItems: 'center', cursor: 'pointer' }}>
                    <input type="checkbox" checked={errorsOnly} onChange={e => setErrorsOnly(e.target.checked)} /> Errors only
                  </label>
                  <button onClick={load} disabled={loading} style={{ ...btn('#21262d', loading), color: '#e6edf3', padding: '5px 10px' }}>{loading ? '...' : '↻ Refresh'}</button>
                </div>
                {logs && logs.length === 0 && !loading && (
                  <div style={box}>
                    <div style={{ fontSize: '12px', marginBottom: '8px' }}>No debug logs found{errorsOnly ? ' with errors' : ''}.</div>
                    <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '8px' }}>Salesforce only records logs while debug logging is on. Turn it on, reproduce the problem, then refresh.</div>
                    {!confirmTrace
                      ? <button onClick={() => setConfirmTrace(true)} style={{ ...btn('linear-gradient(135deg, #238636, #1a7f37)'), width: '100%' }}>Start a 30-minute debug log for me</button>
                      : (
                        <div>
                          <div style={{ fontSize: '11px', color: '#e3b341', marginBottom: '6px' }}>This adds a debug level named "SF Doc Studio" and a 30-minute trace flag for your user in this org (the same as Setup → Debug Logs).</div>
                          <div style={{ display: 'flex', gap: '6px' }}>
                            <button onClick={startLogging} style={{ ...btn('#238636'), flex: 1 }}>Confirm</button>
                            <button onClick={() => setConfirmTrace(false)} style={{ ...btn('#21262d'), color: '#8b949e' }}>Cancel</button>
                          </div>
                        </div>
                      )}
                  </div>
                )}
                {traceNote && <div style={{ ...box, fontSize: '11px', color: traceNote.startsWith('✅') ? '#3fb950' : '#e6edf3' }}>{traceNote}</div>}
                {logs?.map(l => (
                  <div key={l.Id} onClick={() => openLog(l)} style={{ ...box, cursor: 'pointer', padding: '8px 10px', marginBottom: '4px' }}>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <span style={{ fontSize: '10px', padding: '1px 6px', borderRadius: '4px', background: l.Status === 'Success' ? '#23863633' : '#cf222e33', color: l.Status === 'Success' ? '#3fb950' : '#ff7b72', flexShrink: 0 }}>{l.Status === 'Success' ? 'OK' : 'ERROR'}</span>
                      <span style={{ fontSize: '12px', fontWeight: 600, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{l.Operation}</span>
                      <span style={{ fontSize: '10px', color: '#8b949e', flexShrink: 0 }}>{when(l.StartTime)}</span>
                    </div>
                    <div style={{ fontSize: '10px', color: '#8b949e', marginTop: '3px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {l.LogUser?.Name || ''} · {size(l.LogLength)} · {l.DurationMilliseconds} ms{l.Status !== 'Success' ? ' · ' + l.Status : ''}
                    </div>
                  </div>
                ))}
              </>
            )}

            {mode === 'paste' && (
              <div style={box}>
                <div style={label}>PASTE A DEBUG LOG</div>
                <textarea value={pasted} onChange={e => setPasted(e.target.value)} rows={10} spellCheck={false} placeholder="Paste the full log from the Developer Console, Setup → Debug Logs, or VS Code"
                  style={{ width: '100%', boxSizing: 'border-box', background: '#0d1117', border: '1px solid #30363d', borderRadius: '6px', color: '#79c0ff', fontSize: '11px', padding: '8px', outline: 'none', fontFamily: 'ui-monospace, Menlo, monospace', resize: 'vertical' }} />
                <button onClick={usePasted} disabled={!pasted.trim()} style={{ ...btn('linear-gradient(135deg, #00a1e0, #032d60)', !pasted.trim()), width: '100%', marginTop: '6px' }}>Analyze log</button>
              </div>
            )}
          </>
        )}

        {loading && analysis === null && selected && <div style={{ ...box, fontSize: '12px', color: '#8b949e' }}>Downloading log...</div>}

        {analysis && (
          <>
            <Summary a={analysis} />
            <div style={box}>
              <label style={{ fontSize: '11px', color: '#8b949e', display: 'flex', gap: '6px', alignItems: 'center', marginBottom: '8px', cursor: 'pointer' }}>
                <input type="checkbox" checked={mask} onChange={e => setMask(e.target.checked)} /> Hide emails and phone numbers before sending to AI
              </label>
              {!explanation && (
                <button onClick={explain} disabled={explaining} style={{ ...btn('linear-gradient(135deg, #6e40c9, #1f6feb)', explaining), width: '100%' }}>
                  {explaining ? '✨ Reading the log...' : '✨ Explain with AI'}
                </button>
              )}
              <div style={{ fontSize: '10px', color: '#484f58', marginTop: '6px' }}>Logs can contain record data. With on-device AI it stays on your computer; "Open in Claude" or your own API key sends the excerpt to Anthropic.</div>
            </div>
            {explanation && (
              <div style={{ ...box, borderColor: '#6e40c944' }}>
                <div style={{ fontSize: '11px', color: '#a371f7', fontWeight: 700, marginBottom: '8px' }}>✨ AI DIAGNOSIS</div>
                <AIText text={explanation} />
              </div>
            )}
          </>
        )}

        {error && <div style={{ ...box, borderColor: '#cf222e66', color: '#ff7b72', fontSize: '12px', wordBreak: 'break-word' }}>⚠️ {error}</div>}
      </div>
    </div>
  )
}
