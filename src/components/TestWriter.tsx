import { useEffect, useMemo, useState } from 'react'
import { listApex, fetchApexBody, buildTestPrompt, cleanApex, type ApexItem } from '../services/salesforce/tests'
import { SessionExpiredError } from '../services/salesforce/data'
import { askAI, aiErrorText, parseFallback } from '../services/ai'
import type { SFObject } from '../services/salesforce/metadata'
import AIText from './AIText'

interface Props {
  instanceUrl: string
  accessToken: string
  apiKey: string
  objects: SFObject[]
  preset?: { name: string, type: 'ApexClass' | 'ApexTrigger' }
  onBack: () => void
  onExpired: () => void
}

const box = { background: '#161b22', border: '1px solid #21262d', borderRadius: '8px', padding: '10px 12px', marginBottom: '10px', textAlign: 'left' as const }
const btn = (bg: string, disabled = false) => ({ padding: '8px 12px', borderRadius: '6px', border: 'none', fontSize: '12px', fontWeight: 600, color: '#fff', background: disabled ? '#21262d' : bg, cursor: disabled ? 'not-allowed' : 'pointer' })

export default function TestWriter({ instanceUrl, accessToken, apiKey, objects, preset, onBack, onExpired }: Props) {
  const [items, setItems] = useState<ApexItem[] | null>(null)
  const [search, setSearch] = useState('')
  const [picked, setPicked] = useState<{ name: string, type: 'ApexClass' | 'ApexTrigger' } | null>(preset || null)
  const [loading, setLoading] = useState(false)
  const [step, setStep] = useState('')
  const [result, setResult] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [isTestAlready, setIsTestAlready] = useState(false)

  const fail = (e: unknown) => { if (e instanceof SessionExpiredError) onExpired(); else setError((e as Error).message) }

  useEffect(() => {
    listApex(instanceUrl, accessToken).then(setItems).catch(fail)
  }, [instanceUrl, accessToken])

  useEffect(() => { if (preset) generate(preset) }, [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (items || []).filter(i => !q || i.name.toLowerCase().includes(q)).slice(0, 60)
  }, [items, search])

  const generate = async (item: { name: string, type: 'ApexClass' | 'ApexTrigger' }) => {
    setPicked(item); setResult(''); setError(''); setCopied(false); setIsTestAlready(false); setLoading(true)
    try {
      setStep('Reading the code...')
      const { body, table } = await fetchApexBody(instanceUrl, accessToken, item)
      if (/@isTest/i.test(body.slice(0, 400))) setIsTestAlready(true)
      setStep('Checking required fields on the objects it uses...')
      const prompt = await buildTestPrompt(instanceUrl, accessToken, item, body, objects, table)
      setStep('Writing the test class (this can take 20–60 seconds)...')
      try { setResult(cleanApex(await askAI(prompt, apiKey))) }
      catch (e) { setResult(aiErrorText(e)) }
    } catch (e) { fail(e) }
    setStep(''); setLoading(false)
  }

  const isCode = result && !parseFallback(result) && !result.startsWith('Failed:')
  const testName = picked ? (picked.name.length > 36 ? picked.name.slice(0, 36) : picked.name) + 'Test' : 'MyTest'

  const copy = async () => {
    try { await navigator.clipboard.writeText(result); setCopied(true); setTimeout(() => setCopied(false), 2000) } catch { setCopied(false) }
  }
  const download = () => {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([result], { type: 'text/plain' }))
    a.download = `${testName}.cls`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }

  return (
    <div style={{ width: '100%', height: '100vh', minWidth: '320px', display: 'flex', flexDirection: 'column', background: '#0f1117', color: '#fff', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif', boxSizing: 'border-box' }}>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
        <button onClick={() => (picked && !preset ? (setPicked(null), setResult(''), setError('')) : onBack())} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: 0 }}>←</button>
        <div style={{ flex: 1, textAlign: 'left' }}>
          <div style={{ fontSize: '14px', fontWeight: 700 }}>🧪 Apex Test Writer</div>
          <div style={{ fontSize: '11px', color: '#8b949e' }}>{picked ? `${picked.type === 'ApexTrigger' ? 'Trigger' : 'Class'}: ${picked.name}` : 'Draft a test class for any class or trigger'}</div>
        </div>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
        {!picked && (
          <>
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search Apex classes and triggers..."
              style={{ width: '100%', boxSizing: 'border-box', padding: '8px 12px', background: '#1a2332', border: '1px solid #30363d', borderRadius: '8px', color: '#fff', fontSize: '13px', outline: 'none', marginBottom: '8px' }} />
            {!items && !error && <div style={{ ...box, fontSize: '12px', color: '#8b949e' }}>Loading classes...</div>}
            {items && filtered.length === 0 && <div style={{ ...box, fontSize: '12px', color: '#8b949e' }}>No classes or triggers match.</div>}
            {filtered.map(i => (
              <div key={i.id} onClick={() => generate(i)} style={{ ...box, cursor: 'pointer', padding: '8px 10px', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '10px', padding: '1px 6px', borderRadius: '4px', background: i.type === 'ApexTrigger' ? '#e3b34122' : '#8957e522', color: i.type === 'ApexTrigger' ? '#e3b341' : '#a371f7' }}>{i.type === 'ApexTrigger' ? 'Trigger' : 'Class'}</span>
                <span style={{ fontSize: '12px', flex: 1 }}>{i.name}</span>
                <span style={{ fontSize: '10px', color: '#8b949e' }}>🧪 draft test</span>
              </div>
            ))}
            {items && (items.length > filtered.length) && <div style={{ fontSize: '10px', color: '#484f58', textAlign: 'center' }}>Showing {filtered.length} of {items.length}. Type to search.</div>}
          </>
        )}

        {picked && loading && (
          <div style={{ ...box, textAlign: 'center', padding: '30px 12px' }}>
            <div style={{ fontSize: '22px', marginBottom: '8px' }}>🧪</div>
            <div style={{ fontSize: '12px', color: '#8b949e' }}>{step}</div>
          </div>
        )}

        {isTestAlready && <div style={{ ...box, fontSize: '11px', color: '#e3b341' }}>This looks like a test class already. The draft below may not be needed.</div>}

        {picked && !loading && result && (
          isCode ? (
            <div style={box}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
                <div style={{ flex: 1, fontSize: '11px', fontWeight: 700, color: '#3fb950' }}>✅ DRAFT: {testName}.cls</div>
                <button onClick={copy} style={{ ...btn('#21262d'), color: '#e6edf3', padding: '4px 8px' }}>{copied ? 'Copied' : '📋 Copy'}</button>
                <button onClick={download} style={{ ...btn('#21262d'), color: '#e6edf3', padding: '4px 8px' }}>⬇ .cls</button>
              </div>
              <pre style={{ background: '#0d1117', border: '1px solid #21262d', borderRadius: '6px', padding: '8px', margin: 0, maxHeight: '420px', overflow: 'auto', fontSize: '11px', lineHeight: 1.5, color: '#e6edf3', fontFamily: 'ui-monospace, Menlo, monospace', whiteSpace: 'pre' }}>{result}</pre>
              <div style={{ fontSize: '10px', color: '#8b949e', marginTop: '8px', lineHeight: 1.5 }}>
                This is a starting draft: review it, deploy it to a sandbox (Developer Console, VS Code or your pipeline), run it, and adjust anything that fails. Salesforce requires 75% coverage to deploy to production.
              </div>
              <button onClick={() => generate(picked)} style={{ ...btn('#21262d'), color: '#8b949e', width: '100%', marginTop: '8px' }}>↻ Write another version</button>
            </div>
          ) : (
            <div style={box}><AIText text={result} purpose="code" /></div>
          )
        )}

        {error && <div style={{ ...box, borderColor: '#cf222e66', color: '#ff7b72', fontSize: '12px', wordBreak: 'break-word' }}>⚠️ {error}</div>}
      </div>
    </div>
  )
}
