import { useEffect, useMemo, useState } from 'react'
import { listApex, fetchApexBody, buildTestPrompt, cleanApex, compileHint, usesRecords, failureHint, orgAutomationProblem, testClassName, renameClass, freeClassName, saveClass, deleteClass, runTests, buildFixPrompt, type ApexItem, type TestRun } from '../services/salesforce/tests'
import { SessionExpiredError, getOrgInfo, describeFull, type OrgInfo } from '../services/salesforce/data'
import { askAI, aiErrorText, parseFallback } from '../services/ai'
import type { SFObject } from '../services/salesforce/metadata'
import AIText from './AIText'
import { generateCoverageTest, localSyntaxProblem, buildSetup, queryInfo, limitWarnings, type SchemaObject, type LimitWarning } from '../services/salesforce/testgen'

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
  const [prompt, setPrompt] = useState('')
  const [org, setOrg] = useState<OrgInfo | null>(null)
  const [runLog, setRunLog] = useState<{ text: string, tone: 'info' | 'ok' | 'err' }[]>([])
  const [runningInOrg, setRunningInOrg] = useState(false)
  const [savedId, setSavedId] = useState<string | undefined>(undefined)
  const [final, setFinal] = useState<{ passed: boolean, run: TestRun, name: string } | null>(null)
  const [fixFallback, setFixFallback] = useState('')
  const [pasteOpen, setPasteOpen] = useState(false)
  const [needsRecords, setNeedsRecords] = useState(true)
  const [sourceBody, setSourceBody] = useState('')
  const [builtWithoutAI, setBuiltWithoutAI] = useState(false)
  const [warnings, setWarnings] = useState<LimitWarning[] | null>(null)
  const [pasteText, setPasteText] = useState('')

  const fail = (e: unknown) => { if (e instanceof SessionExpiredError) onExpired(); else setError((e as Error).message) }

  useEffect(() => {
    listApex(instanceUrl, accessToken).then(setItems).catch(fail)
    getOrgInfo(instanceUrl, accessToken).then(setOrg).catch(() => setOrg(null))
  }, [instanceUrl, accessToken])

  useEffect(() => { if (preset) generate(preset) }, [])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (items || []).filter(i => !q || i.name.toLowerCase().includes(q)).slice(0, 60)
  }, [items, search])

  const generate = async (item: { name: string, type: 'ApexClass' | 'ApexTrigger' }) => {
    setPicked(item); setResult(''); setError(''); setCopied(false); setIsTestAlready(false); setLoading(true)
    setRunLog([]); setFinal(null); setFixFallback(''); setSavedId(undefined); setWarnings(null)
    try {
      setStep('Reading the code...')
      const { body, table } = await fetchApexBody(instanceUrl, accessToken, item)
      setSourceBody(body); setBuiltWithoutAI(false); setWarnings(limitWarnings(body))
      const recs = item.type === 'ApexTrigger' || usesRecords(body)
      setNeedsRecords(recs)
      if (/@isTest/i.test(body.slice(0, 400))) setIsTestAlready(true)
      setStep('Checking required fields on the objects it uses...')
      const prompt = await buildTestPrompt(instanceUrl, accessToken, item, body, objects, table)
      setPrompt(prompt)
      setStep('Writing the test class (this can take 20–60 seconds)...')
      try { setResult(cleanApex(await askAI(prompt, apiKey), item.name, recs)) }
      catch (e) { setResult(aiErrorText(e)) }
    } catch (e) { fail(e) }
    setStep(''); setLoading(false)
  }

  const isCode = result && !parseFallback(result) && !result.startsWith('Failed:')
  const baseName = picked ? (picked.name.length > 36 ? picked.name.slice(0, 36) : picked.name) + 'Test' : 'MyTest'
  const testName = (result && testClassName(result)) || baseName

  const isProduction = org ? org.isProduction : true

  const canBuildWithoutAI = picked?.type === 'ApexClass' && !!sourceBody && !!generateCoverageTest(sourceBody, [], 'X')

  // Builds a coverage test from the code itself, no AI involved. If the class queries records,
  // it also creates test data for those objects (describing them to fill required fields).
  const buildQuick = async (className?: string): Promise<string | null> => {
    const names = objects.map(o => o.name)
    let setup = ''
    try {
      const known = new Map(names.map(n => [n.toLowerCase(), n]))
      const queried = queryInfo(sourceBody).objects.map(o => known.get(o.toLowerCase())).filter((o): o is string => !!o).slice(0, 2)
      const schema: Record<string, SchemaObject> = {}
      for (const o of queried) {
        const d = await describeFull(instanceUrl, accessToken, o)
        schema[o] = { name: o, fields: d.fields, childRelationships: d.childRelationships }
        const rels = queryInfo(sourceBody).objects.map(x => x.toLowerCase())
        for (const c of d.childRelationships) {
          if (c.relationshipName && rels.includes(c.relationshipName.toLowerCase()) && !schema[c.childSObject]) {
            const cd = await describeFull(instanceUrl, accessToken, c.childSObject)
            schema[c.childSObject] = { name: c.childSObject, fields: cd.fields, childRelationships: cd.childRelationships }
          }
        }
      }
      setup = buildSetup(sourceBody, schema, names)
    } catch (e) { if (e instanceof SessionExpiredError) throw e }
    return generateCoverageTest(sourceBody, names, className || baseName, setup)
  }

  const quickCoverage = async () => {
    setError('')
    let code: string | null = null
    try { code = await buildQuick() } catch (e) { fail(e); return }
    if (!code) { setError('A quick coverage test can only be built for classes with public methods.'); return }
    setResult(code); setBuiltWithoutAI(true); setRunLog([]); setFinal(null); setFixFallback(''); setSavedId(undefined)
  }

  // Save the draft to the org, run it, and let the AI fix compile errors or failing tests (up to 3 tries).
  // If the AI can't get it working, fall back to a coverage test built without AI.
  const runInOrg = async () => {
    if (!result || isProduction) return
    setRunningInOrg(true); setRunLog([]); setFinal(null); setFixFallback(''); setError('')
    const log = (text: string, tone: 'info' | 'ok' | 'err' = 'info') => setRunLog(l => [...l, { text, tone }])
    let code = builtWithoutAI ? result : cleanApex(result, picked?.name, needsRecords)
    if (code !== result) setResult(code)
    let id = savedId
    let name = testClassName(code) || testName

    const explainBlocked = (msg: string) => {
      const broken = [...msg.matchAll(/Class (\w+) : ([^\n]+)/g)].pop()
      const reason = broken ? broken[2].replace(/Dependent class is invalid and needs recompilation:?/i, '').replace(/\s*If you are attempting to use a custom field[\s\S]*$/, '').trim().replace(/\.$/, '') : ''
      log(`Stopped: this isn't a problem with the test. ${broken ? `The class ${broken[1]} doesn't compile in this org${reason ? ` (${reason})` : ''}.` : 'A class it depends on does not compile in this org.'} Salesforce refuses to save any test for code that depends on a broken class, even one written by hand. Open ${broken ? broken[1] : 'that class'} in the Developer Console, fix the error and save it, then run this again.`, 'info')
    }

    // One save-and-run; returns null on success, or the problem text.
    const attemptOnce = async (label: string): Promise<{ problem: string, run?: TestRun, blocking?: boolean }> => {
      log(`${label}: saving ${name} to the org...`)
      const local = localSyntaxProblem(code)
      if (local) {
        log('Not saved, the code is invalid: ' + local, 'err')
        return { problem: 'Compile error: ' + local }
      }
      try {
        id = await saveClass(instanceUrl, accessToken, name, code, id)
        setSavedId(id)
      } catch (e) {
        if (e instanceof SessionExpiredError) throw e
        id = undefined; setSavedId(undefined)
        const msg = (e as Error).message
        log('Compile error: ' + msg, 'err')
        if (/Dependent class is invalid/i.test(msg)) {
          // The class under test (or something it calls) doesn't compile in this org. No test can fix that.
          explainBlocked(msg)
          return { problem: msg, blocking: true }
        }
        return { problem: 'Compile error: ' + msg + compileHint(msg) }
      }
      log('Running the tests...')
      const run = await runTests(instanceUrl, accessToken, name)
      if (!run.failures.length) {
        log(`✅ All ${run.run} tests passed.`, 'ok')
        return { problem: '', run }
      }
      let problem = `${run.failures.length} of ${run.run} test methods failed:\n` + run.failures.map(f => `- ${f.method}: ${f.message}\n  ${f.stack}`).join('\n')
      const groups = new Map<string, string[]>()
      for (const f of run.failures) groups.set(f.message.trim(), [...(groups.get(f.message.trim()) || []), f.method])
      log(`${run.failures.length} of ${run.run} test methods failed:\n` + [...groups].map(([msg, methods]) => `- ${methods.join(', ')}:\n  ${msg.replace(/\n\s*\n/g, '\n')}`).join('\n'), 'err')
      const limitHit = run.failures.find(f => /System\.LimitException/.test(f.message))
      if (limitHit) {
        const inClass = picked && new RegExp(`Class\\.${picked.name}\\.`).test(limitHit.stack + limitHit.message)
        log(`Note: a governor limit was hit (${limitHit.message.replace(/^System\.LimitException:\s*/, '')}). ${inClass ? `The stack trace points to ${picked!.name} itself: it does too much work per transaction (for example a query or DML inside a loop). Fixing the class is the real fix.` : 'It happened in the test or in other automation, not in the class under test.'}`, 'info')
      }
      const orgIssue = orgAutomationProblem(run.failures)
      if (orgIssue) log(`Note: these failures come from automation in your org, not from the test itself. ${orgIssue.trigger} fails when test records are saved${orgIssue.cause ? ': ' + orgIssue.cause : ''}${orgIssue.where ? ' (' + orgIssue.where + ')' : ''}. ${needsRecords ? 'Fix that trigger, or the tests that need these records will keep failing.' : 'The code under test needs no records, so the AI will remove the test data.'}`, 'info')
      problem += failureHint(problem, needsRecords)
      return { problem, run }
    }

    try {
      // Preflight: make sure the class under test (and everything it calls) compiles in this org.
      // If it doesn't, no test can be saved, so stop before spending AI attempts.
      if (picked) {
        log(`Checking that ${picked.name} compiles in this org...`)
        const checkName = await freeClassName(instanceUrl, accessToken, 'SFDocStudio_CompileCheck')
        try {
          const checkId = await saveClass(instanceUrl, accessToken, checkName, `@isTest\nprivate class ${checkName} {\n    static Type t = ${picked.name}.class;\n}`)
          await deleteClass(instanceUrl, accessToken, checkId).catch(() => {})
        } catch (e) {
          if (e instanceof SessionExpiredError) throw e
          const msg = (e as Error).message
          if (/Dependent class is invalid|needs recompilation/i.test(msg)) {
            log('Compile error: ' + msg, 'err')
            explainBlocked(msg)
            setRunningInOrg(false)
            return
          }
        }
      }
      if (!id) {
        const free = await freeClassName(instanceUrl, accessToken, name)
        if (free !== name) { log(`A class named ${name} already exists, so this one is saved as ${free}.`); code = renameClass(code, name, free); name = free; setResult(code) }
      }
      let lastRun: TestRun | undefined
      let passed = false
      let blocked = false
      let lastProblem = ''
      const maxAttempts = builtWithoutAI ? 1 : 3
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const r = await attemptOnce(`Attempt ${attempt}`)
        lastRun = r.run || lastRun
        if (!r.problem) { passed = true; setFinal({ passed: true, run: r.run!, name }); break }
        if (r.blocking) { blocked = true; break }
        if (attempt === maxAttempts || builtWithoutAI) break
        if (r.problem === lastProblem) { log('The AI repeated the same mistake, so SF Doc Studio stops asking it.'); break }
        lastProblem = r.problem
        log('Asking the AI to fix it...')
        try {
          let fixed = cleanApex(await askAI(buildFixPrompt(prompt, code, r.problem), apiKey), picked?.name, needsRecords)
          const n = testClassName(fixed)
          if (n && n !== name) fixed = renameClass(fixed, n, name)
          code = fixed; setResult(code)
        } catch (e) {
          setFixFallback(aiErrorText(e))
          log("The AI couldn't make the fix on this device.", 'err')
          break
        }
      }

      if (!passed && !blocked && !builtWithoutAI && canBuildWithoutAI) {
        const quick = await buildQuick(name)
        if (quick) {
          log('The AI could not produce a working test, so SF Doc Studio is building a coverage test from your code without AI...')
          code = quick; setResult(code); setBuiltWithoutAI(true); setFixFallback('')
          const r = await attemptOnce('Coverage test')
          lastRun = r.run || lastRun
          if (!r.problem) { passed = true; setFinal({ passed: true, run: r.run!, name }) }
        }
      }
      if (!passed && !blocked) {
        if (lastRun) setFinal({ passed: false, run: lastRun, name })
        log('Stopped. Try "New AI version" or "Quick coverage test", or fix the class yourself and use "Paste a version".', 'err')
      }
    } catch (e) { fail(e) }
    setRunningInOrg(false)
  }

  const removeFromOrg = async () => {
    if (!savedId) return
    try { await deleteClass(instanceUrl, accessToken, savedId); setSavedId(undefined); setFinal(null); setRunLog(l => [...l, { text: 'Deleted the test class from the org.', tone: 'info' }]) }
    catch (e) { fail(e) }
  }

  const usePasted = () => {
    const code = cleanApex(pasteText, picked?.name, needsRecords)
    if (!code) return
    setResult(code); setPasteText(''); setPasteOpen(false); setRunLog([]); setFinal(null); setFixFallback(''); setBuiltWithoutAI(false)
  }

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

        {picked && warnings && !loading && (
          <div style={{ ...box, borderColor: warnings.length ? '#e3b34166' : '#23863644' }}>
            <div style={{ fontSize: '11px', fontWeight: 700, color: warnings.length ? '#e3b341' : '#3fb950', marginBottom: warnings.length ? '6px' : 0 }}>
              {warnings.length ? `⚠️ GOVERNOR LIMIT CHECK: ${warnings.length} risk${warnings.length === 1 ? '' : 's'} in ${picked.name}` : `✅ Governor limit check: no SOQL, DML or callouts inside loops in ${picked.name}`}
            </div>
            {warnings.map((w, i) => <div key={i} style={{ fontSize: '11px', color: '#e6edf3', marginTop: '2px' }}>Line {w.line}: {w.text}</div>)}
            {warnings.length > 0 && <div style={{ fontSize: '10px', color: '#8b949e', marginTop: '6px' }}>With 200 records, these can fail with System.LimitException. Move the query or DML outside the loop and work with collections (Maps, Lists).</div>}
          </div>
        )}

        {isTestAlready && <div style={{ ...box, fontSize: '11px', color: '#e3b341' }}>This looks like a test class already. The draft below may not be needed.</div>}

        {picked && !loading && result && (
          isCode ? (
            <div style={box}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '8px' }}>
                <div style={{ flex: 1, fontSize: '11px', fontWeight: 700, color: '#3fb950' }}>✅ {builtWithoutAI ? 'COVERAGE TEST (NO AI)' : 'DRAFT'}: {testName}.cls</div>
                <button onClick={copy} style={{ ...btn('#21262d'), color: '#e6edf3', padding: '4px 8px' }}>{copied ? 'Copied' : '📋 Copy'}</button>
                <button onClick={download} style={{ ...btn('#21262d'), color: '#e6edf3', padding: '4px 8px' }}>⬇ .cls</button>
              </div>
              <pre style={{ background: '#0d1117', border: '1px solid #21262d', borderRadius: '6px', padding: '8px', margin: 0, maxHeight: '420px', overflow: 'auto', fontSize: '11px', lineHeight: 1.5, color: '#e6edf3', fontFamily: 'ui-monospace, Menlo, monospace', whiteSpace: 'pre' }}>{result}</pre>
              <div style={{ fontSize: '10px', color: '#8b949e', marginTop: '8px', lineHeight: 1.5 }}>
                {builtWithoutAI
                  ? 'Built from your code without AI: it calls each public method with values from the code so its branches run. It gives coverage but only checks that the code runs; add assertions on the results for real tests.'
                  : 'This is a starting draft: review it, deploy it to a sandbox (Developer Console, VS Code or your pipeline), run it, and adjust anything that fails. Salesforce requires 75% coverage to deploy to production.'}
              </div>
              <button onClick={runInOrg} disabled={runningInOrg || isProduction} style={{ ...btn('linear-gradient(135deg, #238636, #1a7f37)', runningInOrg || isProduction), width: '100%', marginTop: '10px' }}>
                {runningInOrg ? 'Working...' : '▶ Save & run in this org'}
              </button>
              <div style={{ fontSize: '10px', color: isProduction ? '#e3b341' : '#484f58', marginTop: '4px', lineHeight: 1.5 }}>
                {isProduction
                  ? (org ? 'Saving and running tests is only available in sandboxes and developer orgs. Copy the class into a sandbox instead.' : 'Checking org type...')
                  : 'Saves the class to this org, runs it, and lets the AI fix compile errors or failing tests (up to 3 tries).'}
              </div>
              <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
                <button onClick={() => generate(picked)} disabled={runningInOrg} style={{ ...btn('#21262d', runningInOrg), color: '#8b949e', flex: 1 }}>↻ New AI version</button>
                {canBuildWithoutAI && <button onClick={quickCoverage} disabled={runningInOrg} style={{ ...btn('#21262d', runningInOrg), color: '#e3b341', flex: 1 }}>⚡ Quick coverage test (no AI)</button>}
              </div>
              <button onClick={() => setPasteOpen(o => !o)} style={{ background: 'none', border: 'none', color: '#58a6ff', cursor: 'pointer', fontSize: '11px', marginTop: '8px', padding: 0 }}>{pasteOpen ? '▾' : '▸'} Paste a version</button>
              {pasteOpen && (
                <div style={{ marginTop: '6px' }}>
                  <textarea value={pasteText} onChange={e => setPasteText(e.target.value)} rows={6} spellCheck={false} placeholder="Paste the full test class here"
                    style={{ width: '100%', boxSizing: 'border-box', background: '#0d1117', border: '1px solid #30363d', borderRadius: '6px', color: '#79c0ff', fontSize: '11px', padding: '8px', outline: 'none', fontFamily: 'ui-monospace, Menlo, monospace' }} />
                  <button onClick={usePasted} disabled={!pasteText.trim()} style={{ ...btn('#1f6feb', !pasteText.trim()), width: '100%', marginTop: '4px' }}>Use this version</button>
                </div>
              )}
            </div>
          ) : (
            <div style={box}>
              <AIText text={result} purpose="code" />
              {canBuildWithoutAI && <button onClick={quickCoverage} style={{ ...btn('#21262d'), color: '#e3b341', width: '100%', marginTop: '10px' }}>⚡ Quick coverage test instead (no AI)</button>}
            </div>
          )
        )}

        {runLog.length > 0 && (
          <div style={box}>
            <div style={{ fontSize: '11px', fontWeight: 700, color: '#8b949e', marginBottom: '6px' }}>SAVE & RUN</div>
            {runLog.map((l, i) => (
              <div key={i} style={{ fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', marginBottom: '4px', color: l.tone === 'ok' ? '#3fb950' : l.tone === 'err' ? '#ff7b72' : '#e6edf3', fontFamily: l.tone === 'err' ? 'ui-monospace, Menlo, monospace' : 'inherit' }}>{l.text}</div>
            ))}
            {final && (
              <div style={{ marginTop: '8px', paddingTop: '8px', borderTop: '1px solid #21262d' }}>
                <div style={{ fontSize: '12px', fontWeight: 700, color: final.passed ? '#3fb950' : '#e3b341' }}>
                  {final.passed ? `✅ ${final.name} is saved and all tests pass` : `⚠️ ${final.name} is saved, but some tests still fail`}
                </div>
                {final.run.coverage.filter(c => c.name !== final.name).map(c => (
                  <div key={c.name} style={{ fontSize: '11px', color: c.percent >= 75 ? '#3fb950' : '#e3b341', marginTop: '2px' }}>Coverage of {c.name}: {c.percent}%{c.percent < 75 ? ' (75% is needed to deploy to production)' : ''}</div>
                ))}
                <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
                  {savedId && <button onClick={() => chrome.tabs.create({ url: `${instanceUrl}/${savedId}` })} style={{ ...btn('#21262d'), color: '#58a6ff', flex: 1 }}>Open in Salesforce</button>}
                  {savedId && <button onClick={removeFromOrg} style={{ ...btn('#21262d'), color: '#ff7b72', flex: 1 }}>Delete from org</button>}
                </div>
              </div>
            )}
            {fixFallback && <div style={{ marginTop: '8px' }}><AIText text={fixFallback} purpose="code" /></div>}
          </div>
        )}

        {error && <div style={{ ...box, borderColor: '#cf222e66', color: '#ff7b72', fontSize: '12px', wordBreak: 'break-word' }}>⚠️ {error}</div>}
      </div>
    </div>
  )
}
