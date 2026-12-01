import { useState, useEffect } from 'react'
import { listSalesforceSessions, getSalesforceSession, type SFSession } from './services/auth/session'
import { 
  fetchObjects, fetchObjectDetail, fetchFieldDependenciesSummary, 
  fetchObjectSummary, explainImpact, fetchApexClassBody, fetchApexTriggerBody,
  fetchFlowDetails, explainApexClass, explainFlow,
  fetchValidationRule, fetchSaveSequence, explainValidationRule, explainSaveSequence,
  type SFObject, type SFField, type DependencySummary, type ObjectSummary
} from './services/salesforce/metadata'
import { generateHtmlReport } from './services/salesforce/reportGenerator'
import { fetchOmniStudioComponents, explainOmniComponent } from './services/salesforce/metadata'
import { aiErrorText, activeEngine, enableChromeAI, AIUnavailableError } from './services/ai'
import AIText from './components/AIText'
import QueryEditor from './components/QueryEditor'
import DebugLogs from './components/DebugLogs'
import TestWriter from './components/TestWriter'

type View = 'objects' | 'object-doc' | 'fields' | 'impact' | 'settings' | 'omni' | 'query' | 'logs' | 'tests'

function App() {
  const [connecting, setConnecting] = useState(false)
  const [connected, setConnected] = useState(false)
  const [orgChoices, setOrgChoices] = useState<SFSession[]>([])
  const [connectError, setConnectError] = useState('')
  const [model, setModel] = useState('')
  const [showPageButton, setShowPageButton] = useState(true)
  const [instanceUrl, setInstanceUrl] = useState('')
  const [accessToken, setAccessToken] = useState('')
  const [objects, setObjects] = useState<SFObject[]>([])
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [objectFilter, setObjectFilter] = useState<'all'|'custom'|'managed'|'standard'>('all')
  const [view, setView] = useState<View>('objects')
  const [selectedObject, setSelectedObject] = useState<SFObject | null>(null)
  const [fields, setFields] = useState<SFField[]>([])
  const [loadingFields, setLoadingFields] = useState(false)
  const [fieldSearch, setFieldSearch] = useState('')
  const [selectedField, setSelectedField] = useState<SFField | null>(null)
  const [depSummary, setDepSummary] = useState<DependencySummary | null>(null)
  const [loadingDeps, setLoadingDeps] = useState(false)
  const [objSummary, setObjSummary] = useState<ObjectSummary | null>(null)
  const [loadingObjSummary, setLoadingObjSummary] = useState(false)
  const [aiExplanation, setAiExplanation] = useState('')
  const [loadingAi, setLoadingAi] = useState(false)
  const [apiKey, setApiKey] = useState('')
  const [aiEngine, setAiEngine] = useState<string>('')
  const [aiSetupProgress, setAiSetupProgress] = useState<number | null>(null)
  const [testPreset, setTestPreset] = useState<{ name: string, type: 'ApexClass' | 'ApexTrigger' } | undefined>(undefined)
  const [testReturn, setTestReturn] = useState<View>('objects')
  const [activeTab, setActiveTab] = useState<'overview'|'fields'|'save-sequence'>('overview')
  const [selectedComponent, setSelectedComponent] = useState<{name:string, type:string} | null>(null)
  const [saveSequence, setSaveSequence] = useState('')
  const [loadingSaveSequence, setLoadingSaveSequence] = useState(false)
  const [exportingPdf, setExportingPdf] = useState(false)
  const [error, setError] = useState('')
  const [objSummaryCache, setObjSummaryCache] = useState<Record<string, any>>({})
  const [fieldsCache, setFieldsCache] = useState<Record<string, any[]>>({})
  const [omniComponents, setOmniComponents] = useState<any>(null)
  const [loadingOmni, setLoadingOmni] = useState(false)
  const [omniExplanation, setOmniExplanation] = useState('')
  const [selectedOmni, setSelectedOmni] = useState<{name:string, type:string, data:any} | null>(null)
  const [componentExplanation, setComponentExplanation] = useState('')
  const [loadingComponent, setLoadingComponent] = useState(false)

  const connectSession = (session: SFSession) => {
    chrome.storage.local.set({ instanceUrl: session.instanceUrl })
    chrome.storage.local.remove('accessToken') // older versions stored the token; it is no longer persisted
    setInstanceUrl(session.instanceUrl)
    setAccessToken(session.accessToken)
    setOrgChoices([])
    setConnectError('')
    setConnected(true)
  }

  useEffect(() => {
    chrome.storage.local.get(['instanceUrl', 'anthropicKey', 'anthropicModel', 'showPageButton'], (result) => {
      if (result.showPageButton === false) setShowPageButton(false)
      if (result.anthropicKey) setApiKey(result.anthropicKey as string)
      if (result.anthropicModel) setModel(result.anthropicModel as string)
      if (result.instanceUrl) {
        // Reconnect to the org used last time, if the user is still logged in to it.
        getSalesforceSession(result.instanceUrl as string)
          .then(session => { if (session) connectSession(session) })
          .catch(() => {})
      }
    })
  }, [])

  // Which AI engine will answer explanations (shown in Settings).
  useEffect(() => {
    activeEngine(apiKey).then(setAiEngine).catch(() => setAiEngine('unavailable'))
  }, [apiKey, view])

  const handleTokenExpired = () => {
    setAccessToken('')
    setConnected(false)
    setObjects([])
    setConnectError('Your Salesforce session has expired. Log in to Salesforce again, then click Connect.')
  }

  useEffect(() => {
    if (connected && instanceUrl && accessToken) {
      setLoading(true)
      fetchObjects(instanceUrl, accessToken)
        .then(setObjects)
        .catch(err => {
          if (err.message === 'TOKEN_EXPIRED') handleTokenExpired()
          else setError('Failed to load objects. Try reconnecting.')
        })
        .finally(() => setLoading(false))
    }
  }, [connected, instanceUrl, accessToken])

  const handleConnect = () => {
    setConnecting(true)
    setConnectError('')
    setOrgChoices([])
    listSalesforceSessions()
      .then(sessions => {
        if (sessions.length === 0) {
          setConnectError('No active Salesforce login found. Log in to your org in this browser, then click Connect again.')
        } else if (sessions.length === 1) {
          connectSession(sessions[0])
        } else {
          setOrgChoices(sessions)
        }
      })
      .catch(err => setConnectError(err.message || 'Could not read your Salesforce session.'))
      .finally(() => setConnecting(false))
  }

  const handleSelectObject = (obj: SFObject) => {
    setSelectedObject(obj)
    setFields([])
    setFieldSearch('')
    setObjSummary(null)
    setAiExplanation('')
    setActiveTab('overview')
    setSaveSequence('')
    setLoadingSaveSequence(false)
    setSelectedComponent(null)
    setComponentExplanation('')
    setView('object-doc')
    
    // Load fields and object summary - use cache if available
    if (fieldsCache[obj.name]) {
      setFields(fieldsCache[obj.name])
      setLoadingFields(false)
    } else {
      setLoadingFields(true)
      fetchObjectDetail(instanceUrl, accessToken, obj.name)
        .then(d => { setFields(d.fields); setFieldsCache(prev => ({ ...prev, [obj.name]: d.fields })) })
        .catch(err => { if (err.message === 'TOKEN_EXPIRED') handleTokenExpired() })
        .finally(() => setLoadingFields(false))
    }

    if (objSummaryCache[obj.name]) {
      setObjSummary(objSummaryCache[obj.name])
      setLoadingObjSummary(false)
    } else {
      setLoadingObjSummary(true)
      fetchObjectSummary(instanceUrl, accessToken, obj.name)
        .then(summary => { setObjSummary(summary); setObjSummaryCache(prev => ({ ...prev, [obj.name]: summary })) })
        .catch(err => { if (err.message === 'TOKEN_EXPIRED') handleTokenExpired() })
        .finally(() => setLoadingObjSummary(false))
    }
  }

  const handleSelectField = (field: SFField) => {
    setSelectedField(field)
    setDepSummary(null)
    setAiExplanation('')
    setView('impact')
    setLoadingDeps(true)
    fetchFieldDependenciesSummary(instanceUrl, accessToken, selectedObject!.name, field.name)
      .then(setDepSummary).catch(console.error).finally(() => setLoadingDeps(false))
  }

  const handleComponentClick = async (name: string, type: string) => {
    setSelectedComponent({ name, type })
    setComponentExplanation('')
    setLoadingComponent(true)
    try {
      if (type === 'ApexClass') {
        const body = await fetchApexClassBody(instanceUrl, accessToken, name)
        if (body) {
          const explanation = await explainApexClass(name, body, apiKey)
          setComponentExplanation(explanation)
        } else {
          setComponentExplanation('Could not fetch class body.')
        }
      } else if (type === 'ApexTrigger') {
        const body = await fetchApexTriggerBody(instanceUrl, accessToken, name)
        if (body) {
          const explanation = await explainApexClass(name, body, apiKey)
          setComponentExplanation(explanation)
        } else {
          setComponentExplanation('Could not fetch trigger body.')
        }
      } else if (type === 'Flow') {
        const details = await fetchFlowDetails(instanceUrl, accessToken, name)
        const explanation = await explainFlow(name, details || name, apiKey)
        setComponentExplanation(explanation)
      } else if (type === 'ValidationRule') {
        const ruleData = await fetchValidationRule(instanceUrl, accessToken, name, selectedObject!.name)
        const explanation = await explainValidationRule(name, ruleData || name, apiKey)
        setComponentExplanation(explanation)
      }
    } catch (e) {
      setComponentExplanation(aiErrorText(e))
    }
    setLoadingComponent(false)
  }

  const handleExport = async () => {
    if (!objSummary || !fields.length) { alert("Please wait for object data to load first"); return }
    setExportingPdf(true)
    try {
      const flowNames = (objSummary?.flows || []).slice(0,5).map((f:any) => f.name).join(", ") || "None"
      const classNames = (objSummary?.apexClasses || []).slice(0,5).map((f:any) => f.name).join(", ") || "None"
      const prompt = ["Write documentation for", selectedObject!.label, "(" + selectedObject!.name + ").", "Stats:", fields.length, "fields,", (objSummary?.flows.length||0), "Flows (" + flowNames + "),", (objSummary?.apexClasses.length||0), "Apex Classes (" + classNames + "),", (objSummary?.apexTriggers.length||0), "Triggers,", (objSummary?.validationRules.length||0), "Validation Rules.", "Write: 1. Executive Summary (3-4 sentences for business) 2. Technical Overview 3. Key Business Rules 4. Integration Points 5. Developer Recommendations"].join(" ")
      let aiSummary = ''
      try {
        aiSummary = await explainImpact("", "", "", null, apiKey, prompt)
      } catch (e) {
        // No AI available: export the report without the AI summary rather than failing.
        if (!(e instanceof AIUnavailableError)) throw e
      }
      const html = generateHtmlReport(selectedObject!, fields, objSummary!, aiSummary, instanceUrl)
      // Hand the report to the extension's own report page and open it in a new tab.
      await chrome.storage.local.set({ sfdsReport: html })
      await chrome.tabs.create({ url: chrome.runtime.getURL('report.html') })
    } catch(e) {
      alert("Export failed: " + (e as Error).message)
    }
    setExportingPdf(false)
  }

  const handleAiExplain = async (promptType?: string) => {
    setLoadingAi(true)
    setAiExplanation('')
    try {
      let explanation = ''
      if (promptType === 'object' && selectedObject) {
        const p = `You are a Salesforce expert. Write a concise 3-4 sentence documentation summary for the "${selectedObject.label}" (${selectedObject.name}) Salesforce object. Explain its business purpose, who uses it, and its role in the org. Then list key automations in bullet points. Keep it practical for a new developer joining the team.
        
Object stats:
- ${fields.length} fields
- ${objSummary?.flows.length || 0} Flows: ${objSummary?.flows.slice(0,3).map(f=>f.name).join(', ')}
- ${objSummary?.apexClasses.length || 0} Apex Classes: ${objSummary?.apexClasses.slice(0,3).map(f=>f.name).join(', ')}
- ${objSummary?.validationRules.length || 0} Validation Rules
- ${objSummary?.layouts.length || 0} Page Layouts
- ${objSummary?.reports.length || 0} Reports`
        explanation = await explainImpact('', '', '', depSummary!, apiKey, p)
      } else if (selectedField && selectedObject) {
        explanation = await explainImpact(selectedObject.name, selectedField.name, selectedField.type, depSummary!, apiKey)
      }
      setAiExplanation(explanation)
    } catch (e) {
      setAiExplanation(aiErrorText(e))
    }
    setLoadingAi(false)
  }

  const typeColor = (type: string) => {
    const c: Record<string, string> = {
      string: '#238636', textarea: '#238636', reference: '#1f6feb',
      picklist: '#9e6a03', boolean: '#8957e5', currency: '#cf222e',
      date: '#0550ae', datetime: '#0550ae', double: '#cf222e',
      int: '#cf222e', email: '#238636', phone: '#238636', id: '#484f58'
    }
    return c[type.toLowerCase()] || '#484f58'
  }

  const riskScore = (s: DependencySummary) => {
    let score = 0
    score += s.apexClasses.length * 15
    score += s.apexTriggers.length * 15
    score += s.flows.length * 10
    score += s.validationRules.length * 8
    score += s.workflowRules.length * 8
    score += s.layouts.length * 3
    score += s.reports.length * 3
    score += s.other.length * 5
    score = Math.min(100, score)
    if (score >= 60) return { score, color: '#cf222e', label: 'High Risk', emoji: '🔴' }
    if (score >= 25) return { score, color: '#e3b341', label: 'Medium Risk', emoji: '🟡' }
    return { score, color: '#238636', label: 'Low Risk', emoji: '🟢' }
  }

  const isManaged = (o: SFObject) => o.custom && o.name.includes('__') && o.name.split('__').length > 2
  const isYourCustom = (o: SFObject) => o.custom && !isManaged(o)
  
  const filteredObjects = objects.filter(o => {
    const matchesSearch = o.label.toLowerCase().includes(search.toLowerCase()) ||
      o.name.toLowerCase().includes(search.toLowerCase())
    const matchesFilter = objectFilter === 'all' || 
      (objectFilter === 'custom' && isYourCustom(o)) || 
      (objectFilter === 'managed' && isManaged(o)) ||
      (objectFilter === 'standard' && !o.custom)
    return matchesSearch && matchesFilter
  })
  const filteredFields = fields.filter(f =>
    f.label.toLowerCase().includes(fieldSearch.toLowerCase()) ||
    f.name.toLowerCase().includes(fieldSearch.toLowerCase())
  )

  const containerStyle = {
    width: '100%', height: '100vh', minWidth: '320px',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    background: '#0f1117', color: '#ffffff',
    display: 'flex', flexDirection: 'column' as const,
    boxSizing: 'border-box' as const
  }

  const SummaryRow = ({ icon, label, items, color, type }: { icon: string, label: string, items: {name:string,id:string}[], color: string, type: string }) => {
    const [expanded, setExpanded] = useState(false)
    if (items.length === 0) return null
    const isClickable = ['ApexClass', 'ApexTrigger', 'Flow', 'ValidationRule'].includes(type)
    return (
      <div style={{ marginBottom: '6px' }}>
        <div onClick={() => setExpanded(!expanded)} style={{
          display: 'flex', alignItems: 'center', gap: '8px',
          padding: '8px 12px', background: '#161b22',
          border: `1px solid ${color}33`, borderRadius: '8px',
          cursor: 'pointer'
        }}>
          <span style={{ fontSize: '14px' }}>{icon}</span>
          <span style={{ fontSize: '12px', fontWeight: '600', flex: 1 }}>{label}</span>
          <span style={{ fontSize: '11px', background: color + '22', color, padding: '2px 8px', borderRadius: '10px' }}>{items.length}</span>
          <span style={{ fontSize: '10px', color: '#8b949e' }}>{expanded ? '▲' : '▼'}</span>
        </div>
        {expanded && (
          <div style={{ padding: '4px 8px', background: '#0d1117', borderRadius: '0 0 8px 8px', border: `1px solid ${color}22`, borderTop: 'none' }}>
            {items.map(item => (
              <div key={item.id} 
                onClick={isClickable ? () => handleComponentClick(item.name, type) : undefined}
                style={{ 
                  padding: '7px 8px', fontSize: '11px', color: isClickable ? color : '#8b949e',
                  borderBottom: '1px solid #21262d', cursor: isClickable ? 'pointer' : 'default',
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between'
                }}>
                <span>{item.name}</span>
                {isClickable && <span style={{ fontSize: '10px', color: '#8b949e' }}>✨ explain</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  if (!connected) {
    return (
      <div style={{ ...containerStyle, alignItems: 'center', justifyContent: 'center', padding: '40px 32px' }}>
        <div style={{ width: '64px', height: '64px', background: 'linear-gradient(135deg, #00a1e0, #032d60)', borderRadius: '16px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '28px', marginBottom: '24px' }}>⚡</div>
        <h1 style={{ fontSize: '22px', fontWeight: '700', margin: '0 0 8px 0', textAlign: 'center' }}>SF Doc Studio</h1>
        <p style={{ fontSize: '13px', color: '#8b949e', textAlign: 'center', margin: '0 0 32px 0', lineHeight: '1.5' }}>AI-powered Impact Analyzer &<br />Documentation for Salesforce orgs</p>
        <button onClick={handleConnect} disabled={connecting} style={{ width: '100%', padding: '14px', background: connecting ? '#1a3a5c' : 'linear-gradient(135deg, #00a1e0, #032d60)', color: '#ffffff', border: 'none', borderRadius: '10px', fontSize: '15px', fontWeight: '600', cursor: connecting ? 'not-allowed' : 'pointer' }}>
          {connecting ? 'Connecting...' : '🔗 Connect to Salesforce'}
        </button>
        {orgChoices.length > 0 && (
          <div style={{ width: '100%', marginTop: '12px' }}>
            <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '6px' }}>You are logged in to {orgChoices.length} orgs. Pick one:</div>
            <div style={{ maxHeight: '130px', overflowY: 'auto' }}>
              {orgChoices.map(o => (
                <div key={o.instanceUrl} onClick={() => connectSession(o)} style={{ padding: '8px 10px', background: '#161b22', border: '1px solid #21262d', borderRadius: '6px', marginBottom: '4px', fontSize: '11px', color: '#00a1e0', cursor: 'pointer', wordBreak: 'break-all' }}>
                  {o.instanceUrl.replace('https://', '')}
                </div>
              ))}
            </div>
          </div>
        )}
        {connectError && (
          <div style={{ width: '100%', boxSizing: 'border-box', marginTop: '12px', padding: '10px 12px', background: '#cf222e22', border: '1px solid #cf222e44', borderRadius: '8px', fontSize: '11px', color: '#ff7b72', lineHeight: '1.5' }}>⚠️ {connectError}</div>
        )}
        <p style={{ fontSize: '10px', color: '#484f58', textAlign: 'center', margin: '16px 0 0 0', lineHeight: '1.5' }}>
          Uses the Salesforce login already open in this browser. Data changes only happen after you preview and confirm them. AI runs on your device by default.{' '}
          <a href="https://github.com/saikumar-cloud/sf-doc-studio/blob/main/PRIVACY.md" target="_blank" rel="noreferrer" style={{ color: '#8b949e' }}>Privacy policy</a>
        </p>
      </div>
    )
  }

  // Impact View
  if (view === 'impact' && selectedField && selectedObject) {
    const risk = depSummary ? riskScore(depSummary) : null
    const DepSection = ({ title, icon, items, color }: { title: string, icon: string, items: {name:string,id:string}[], color: string }) => {
      if (items.length === 0) return null
      return (
        <div style={{ marginBottom: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '5px' }}>
            <span>{icon}</span>
            <span style={{ fontSize: '12px', fontWeight: '600', color }}>{title}</span>
            <span style={{ fontSize: '10px', background: color + '22', color, padding: '1px 6px', borderRadius: '10px', marginLeft: 'auto' }}>{items.length}</span>
          </div>
          {items.map(item => (
            <div key={item.id} style={{ padding: '6px 10px', background: '#161b22', border: `1px solid ${color}33`, borderRadius: '6px', marginBottom: '3px', fontSize: '12px' }}>{item.name}</div>
          ))}
        </div>
      )
    }
    return (
      <div style={containerStyle}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
          <button onClick={() => { setView('object-doc'); setActiveTab('fields') }} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>←</button>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '13px', fontWeight: '700' }}>Impact Analysis</div>
            <div style={{ fontSize: '11px', color: '#8b949e' }}>{selectedObject.name}.{selectedField.name}</div>
          </div>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
          <div style={{ background: '#161b22', border: `1px solid ${risk ? risk.color + '44' : '#21262d'}`, borderRadius: '10px', padding: '14px', marginBottom: '10px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
              <span style={{ fontSize: '13px', fontWeight: '700' }}>Risk Score</span>
              {risk && <span style={{ fontSize: '13px', color: risk.color, fontWeight: '700' }}>{risk.emoji} {risk.label}</span>}
            </div>
            {risk && (
              <>
                <div style={{ background: '#21262d', borderRadius: '4px', height: '6px', overflow: 'hidden', marginBottom: '8px' }}>
                  <div style={{ width: `${risk.score}%`, height: '100%', background: risk.color, borderRadius: '4px' }} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: '#8b949e' }}>
                  <span>{depSummary!.total} total dependencies</span>
                  <span>{risk.score}/100</span>
                </div>
              </>
            )}
            {loadingDeps && <div style={{ fontSize: '12px', color: '#8b949e', textAlign: 'center', padding: '8px' }}>🔍 Scanning org...</div>}
          </div>
          {depSummary && !loadingDeps && (
            <div style={{ marginBottom: '10px' }}>
              {!aiExplanation && !loadingAi && (
                <button onClick={() => handleAiExplain()} style={{ width: '100%', padding: '10px', borderRadius: '8px', background: 'linear-gradient(135deg, #6e40c9, #1f6feb)', color: '#fff', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}>
                  ✨ Explain with AI
                </button>
              )}
              {loadingAi && <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #6e40c944', textAlign: 'center', fontSize: '12px', color: '#8b949e' }}>✨ AI is analyzing...</div>}
              {aiExplanation && (
                <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #6e40c944' }}>
                  <div style={{ fontSize: '11px', color: '#6e40c9', fontWeight: '700', marginBottom: '6px' }}>✨ AI ANALYSIS</div>
                  <AIText text={aiExplanation} />
                </div>
              )}
            </div>
          )}
          <div style={{ background: '#161b22', border: '1px solid #21262d', borderRadius: '8px', padding: '10px 12px', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontSize: '11px', color: '#8b949e' }}>Analyzing field</div>
              <div style={{ fontSize: '13px', fontWeight: '600' }}>{selectedField.label}</div>
            </div>
            <span style={{ fontSize: '10px', padding: '2px 8px', borderRadius: '4px', background: typeColor(selectedField.type) + '22', color: typeColor(selectedField.type), fontFamily: 'monospace' }}>{selectedField.type}</span>
          </div>
          {depSummary && depSummary.total === 0 ? (
            <div style={{ textAlign: 'center', padding: '24px', background: '#161b22', borderRadius: '10px', border: '1px solid #238636' }}>
              <div style={{ fontSize: '28px', marginBottom: '8px' }}>✅</div>
              <div style={{ fontSize: '14px', fontWeight: '600', color: '#238636' }}>No tracked dependencies found</div>
              <div style={{ fontSize: '11px', color: '#8b949e', marginTop: '6px', lineHeight: '1.5' }}>Salesforce's dependency data shows nothing referencing this field. It can't see dynamic Apex (field names in strings) or managed package code, so check those before deleting.</div>
            </div>
          ) : depSummary ? (
            <div>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '8px', fontWeight: '600' }}>DEPENDENCIES</div>
              <DepSection title="Flows" icon="🔀" items={depSummary.flows} color="#1f6feb" />
              <DepSection title="Apex Classes" icon="{ }" items={depSummary.apexClasses} color="#8957e5" />
              <DepSection title="Apex Triggers" icon="⚡" items={depSummary.apexTriggers} color="#e3b341" />
              <DepSection title="Validation Rules" icon="✔️" items={depSummary.validationRules} color="#238636" />
              <DepSection title="Workflow Rules" icon="⚙️" items={depSummary.workflowRules} color="#9e6a03" />
              <DepSection title="Page Layouts" icon="📄" items={depSummary.layouts} color="#0550ae" />
              <DepSection title="Reports" icon="📊" items={depSummary.reports} color="#cf222e" />
              <DepSection title="Email Templates" icon="✉️" items={depSummary.emailTemplates} color="#0550ae" />
              <DepSection title="Other" icon="📦" items={depSummary.other} color="#484f58" />
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  // Component Detail View (Apex Class / Flow deep explanation)
  if (selectedComponent && view === 'object-doc' && activeTab === 'overview') {
    const typeColor = selectedComponent.type === 'ApexClass' ? '#8957e5' 
      : selectedComponent.type === 'ApexTrigger' ? '#e3b341'
      : selectedComponent.type === 'Flow' ? '#1f6feb' : '#484f58'
    const typeIcon = selectedComponent.type === 'ApexClass' ? '{ }'
      : selectedComponent.type === 'ApexTrigger' ? '⚡'
      : selectedComponent.type === 'Flow' ? '🔀' : '📦'

    return (
      <div style={containerStyle}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
          <button onClick={() => setSelectedComponent(null)} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>←</button>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '13px', fontWeight: '700' }}>{typeIcon} {selectedComponent.name}</div>
            <div style={{ fontSize: '11px', color: typeColor }}>{selectedComponent.type}</div>
          </div>
          {(selectedComponent.type === 'ApexClass' || selectedComponent.type === 'ApexTrigger') && (
            <button onClick={() => { setTestPreset({ name: selectedComponent.name, type: selectedComponent.type as 'ApexClass' | 'ApexTrigger' }); setTestReturn('object-doc'); setView('tests') }}
              style={{ background: 'none', border: '1px solid #30363d', borderRadius: '6px', color: '#8b949e', cursor: 'pointer', fontSize: '11px', padding: '4px 8px', flexShrink: 0 }}>🧪 Draft test</button>
          )}
        </div>
        <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: '12px' }}>
          {loadingComponent ? (
            <div style={{ textAlign: 'center', padding: '40px' }}>
              <div style={{ fontSize: '24px', marginBottom: '12px' }}>✨</div>
              <div style={{ fontSize: '13px', color: '#8b949e' }}>AI is reading the code...</div>
              <div style={{ fontSize: '11px', color: '#484f58', marginTop: '4px' }}>This may take 10-15 seconds</div>
            </div>
          ) : componentExplanation ? (
            <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: `1px solid ${typeColor}44` }}>
              <div style={{ fontSize: '11px', color: typeColor, fontWeight: '700', marginBottom: '8px' }}>✨ AI CODE ANALYSIS</div>
              <AIText text={componentExplanation} />
            </div>
          ) : (
            <div style={{ textAlign: 'center', padding: '40px', color: '#8b949e', fontSize: '12px' }}>
              Loading...
            </div>
          )}
        </div>
      </div>
    )
  }

  // Object Documentation View
  if (view === 'object-doc' && selectedObject) {
    return (
      <div style={containerStyle}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
          <button onClick={() => setView('objects')} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>←</button>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '14px', fontWeight: '700' }}>{selectedObject.label}</div>
            <div style={{ fontSize: '11px', color: '#8b949e' }}>{selectedObject.name}</div>
          </div>
          {selectedObject.custom && <span style={{ fontSize: '10px', background: '#032d60', color: '#00a1e0', padding: '2px 6px', borderRadius: '4px' }}>Custom</span>}
          <button onClick={handleExport} disabled={exportingPdf} style={{ background: 'none', border: '1px solid #30363d', borderRadius: '6px', color: exportingPdf ? '#484f58' : '#8b949e', cursor: exportingPdf ? 'not-allowed' : 'pointer', fontSize: '11px', padding: '4px 8px' }}>
            {exportingPdf ? '⏳' : '📄 Export'}
          </button>
        </div>

        {/* Tabs */}
        <div style={{ display: 'flex', borderBottom: '1px solid #21262d' }}>
          {(['overview', 'fields', 'save-sequence'] as const).map(tab => (
            <button key={tab} onClick={() => { setActiveTab(tab); setSelectedComponent(null); setComponentExplanation('') }} style={{
              flex: 1, padding: '10px', background: 'none', border: 'none',
              borderBottom: activeTab === tab ? '2px solid #00a1e0' : '2px solid transparent',
              color: activeTab === tab ? '#00a1e0' : '#8b949e',
              cursor: 'pointer', fontSize: '12px', fontWeight: '600',
              textTransform: 'capitalize'
            }}>{tab === 'save-sequence' ? '⚡ Save Sequence' : tab}</button>
          ))}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
          {activeTab === 'overview' && (
            <>
              {/* Stats Row */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px', marginBottom: '12px' }}>
                {[
                  { label: 'Fields', value: loadingFields ? '...' : fields.length, color: '#00a1e0' },
                  { label: 'Automations', value: loadingObjSummary ? '...' : (objSummary ? objSummary.flows.length + objSummary.apexClasses.length + objSummary.apexTriggers.length + objSummary.validationRules.length + objSummary.workflowRules.length + objSummary.layouts.length + objSummary.reports.length + objSummary.emailTemplates.length + objSummary.other.length : 0), color: '#8957e5' },
                  { label: 'Layouts', value: loadingObjSummary ? '...' : (objSummary?.layouts.length || 0), color: '#238636' }
                ].map(stat => (
                  <div key={stat.label} style={{ background: '#161b22', borderRadius: '8px', padding: '10px', textAlign: 'center', border: `1px solid ${stat.color}33` }}>
                    <div style={{ fontSize: '20px', fontWeight: '700', color: stat.color }}>{stat.value}</div>
                    <div style={{ fontSize: '10px', color: '#8b949e' }}>{stat.label}</div>
                  </div>
                ))}
              </div>

              {/* AI Explain Object */}
              {!aiExplanation && !loadingAi && (
                <button onClick={() => handleAiExplain('object')} style={{
                  width: '100%', padding: '10px', borderRadius: '8px',
                  background: 'linear-gradient(135deg, #6e40c9, #1f6feb)',
                  color: '#fff', border: 'none', cursor: 'pointer',
                  fontSize: '13px', fontWeight: '600', marginBottom: '12px'
                }}>
                  ✨ Explain this object with AI
                </button>
              )}
              {loadingAi && (
                <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #6e40c944', textAlign: 'center', fontSize: '12px', color: '#8b949e', marginBottom: '12px' }}>
                  ✨ AI is analyzing...
                </div>
              )}
              {aiExplanation && (
                <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #6e40c944', marginBottom: '12px' }}>
                  <div style={{ fontSize: '11px', color: '#6e40c9', fontWeight: '700', marginBottom: '6px' }}>✨ AI DOCUMENTATION</div>
                  <AIText text={aiExplanation} />
                </div>
              )}

              {/* Automations */}
              {loadingObjSummary ? (
                <div style={{ textAlign: 'center', padding: '20px', color: '#8b949e', fontSize: '12px' }}>🔍 Scanning automations...</div>
              ) : objSummary ? (
                <>
                  <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '8px', fontWeight: '600' }}>AUTOMATIONS & REFERENCES</div>
                  <SummaryRow icon="🔀" label="Flows" items={objSummary.flows} color="#1f6feb" type="Flow" />
                  <SummaryRow icon="{ }" label="Apex Classes" items={objSummary.apexClasses} color="#8957e5" type="ApexClass" />
                  <SummaryRow icon="⚡" label="Apex Triggers" items={objSummary.apexTriggers} color="#e3b341" type="ApexTrigger" />
                  <SummaryRow icon="✔️" label="Validation Rules" items={objSummary.validationRules} color="#238636" type="ValidationRule" />
                  <SummaryRow icon="⚙️" label="Workflow Rules" items={objSummary.workflowRules} color="#9e6a03" type="WorkflowRule" />
                  <SummaryRow icon="📄" label="Page Layouts" items={objSummary.layouts} color="#0550ae" type="Layout" />
                  <SummaryRow icon="📊" label="Reports" items={objSummary.reports} color="#cf222e" type="Report" />
                  <SummaryRow icon="✉️" label="Email Templates" items={objSummary.emailTemplates} color="#0550ae" type="EmailTemplate" />
                  {objSummary.total === 0 && (
                    <div style={{ textAlign: 'center', padding: '20px', color: '#8b949e', fontSize: '12px' }}>No automations found</div>
                  )}
                </>
              ) : null}
            </>
          )}

          {activeTab === 'save-sequence' && (
            <div>
              {!saveSequence && !loadingSaveSequence && (
                <button onClick={async () => {
                  setLoadingSaveSequence(true)
                  try {
                    const data = await fetchSaveSequence(instanceUrl, accessToken, selectedObject!.name)
                    const explanation = await explainSaveSequence(selectedObject!.name, data, apiKey)
                    setSaveSequence(explanation)
                  } catch(e) {
                    setSaveSequence(aiErrorText(e))
                  }
                  setLoadingSaveSequence(false)
                }} style={{
                  width: '100%', padding: '12px', borderRadius: '8px',
                  background: 'linear-gradient(135deg, #e3b341, #9e6a03)',
                  color: '#fff', border: 'none', cursor: 'pointer',
                  fontSize: '13px', fontWeight: '600', marginBottom: '12px'
                }}>
                  ⚡ Generate Save Sequence
                </button>
              )}
              {loadingSaveSequence && (
                <div style={{ textAlign: 'center', padding: '40px' }}>
                  <div style={{ fontSize: '24px', marginBottom: '12px' }}>⚡</div>
                  <div style={{ fontSize: '13px', color: '#8b949e' }}>Analyzing save sequence...</div>
                </div>
              )}
              {saveSequence && (
                <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #e3b34144' }}>
                  <div style={{ fontSize: '11px', color: '#e3b341', fontWeight: '700', marginBottom: '8px' }}>⚡ SAVE SEQUENCE ANALYSIS</div>
                  <AIText text={saveSequence} />
                </div>
              )}
            </div>
          )}

          {activeTab === 'fields' && (
            <>
              <div style={{ marginBottom: '8px' }}>
                <input value={fieldSearch} onChange={e => setFieldSearch(e.target.value)} placeholder="Search fields... click any to analyze impact"
                  style={{ width: '100%', padding: '7px 10px', background: '#1a2332', border: '1px solid #30363d', borderRadius: '8px', color: '#ffffff', fontSize: '12px', boxSizing: 'border-box', outline: 'none' }} />
              </div>
              {loadingFields ? (
                <div style={{ textAlign: 'center', padding: '40px', color: '#8b949e' }}>
                  <div style={{ fontSize: '16px', marginBottom: '8px' }}>📋</div>
                  <div style={{ fontSize: '12px' }}>Loading fields...</div>
                </div>
              ) : (
                filteredFields.map(field => (
                  <div key={field.name} onClick={() => handleSelectField(field)} style={{ padding: '8px 12px', borderRadius: '6px', marginBottom: '3px', background: '#161b22', border: '1px solid #21262d', display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer' }}>
                    <div>
                      <div style={{ fontSize: '12px', fontWeight: '600' }}>{field.label}</div>
                      <div style={{ fontSize: '11px', color: '#8b949e' }}>{field.name}</div>
                    </div>
                    <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
                      {field.custom && <span style={{ fontSize: '9px', background: '#032d60', color: '#00a1e0', padding: '1px 5px', borderRadius: '3px' }}>Custom</span>}
                      <span style={{ fontSize: '10px', padding: '2px 6px', borderRadius: '4px', background: typeColor(field.type) + '22', color: typeColor(field.type), fontFamily: 'monospace' }}>{field.type}</span>
                    </div>
                  </div>
                ))
              )}
              <div style={{ padding: '8px', fontSize: '11px', color: '#484f58', textAlign: 'center' }}>
                {filteredFields.length} fields · click any to analyze impact
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  // Debug Log Explainer View
  if (view === 'logs') {
    return <DebugLogs instanceUrl={instanceUrl} accessToken={accessToken} apiKey={apiKey} onBack={() => setView('objects')} onExpired={handleTokenExpired} />
  }

  // Apex Test Writer View
  if (view === 'tests') {
    return (
      <TestWriter
        key={testPreset ? testPreset.type + testPreset.name : 'pick'}
        instanceUrl={instanceUrl} accessToken={accessToken} apiKey={apiKey} objects={objects}
        preset={testPreset}
        onBack={() => { setTestPreset(undefined); setView(testReturn) }}
        onExpired={handleTokenExpired}
      />
    )
  }

  // Query Editor View
  if (view === 'query') {
    return (
      <QueryEditor
        instanceUrl={instanceUrl}
        accessToken={accessToken}
        apiKey={apiKey}
        objects={objects}
        onBack={() => setView('objects')}
        onExpired={handleTokenExpired}
      />
    )
  }

  // OmniStudio View
  if (view === 'omni') {
    const OmniSection = ({ title, icon, items, type, color }: { title: string, icon: string, items: any[], type: string, color: string }) => {
      const [expanded, setExpanded] = useState(false)
      if (items.length === 0) return (
        <div style={{ padding: '10px 12px', background: '#161b22', borderRadius: '8px', marginBottom: '6px', border: '1px solid #21262d' }}>
          <span style={{ fontSize: '12px', color: '#484f58' }}>{icon} {title} — not found in this org</span>
        </div>
      )
      return (
        <div style={{ marginBottom: '6px' }}>
          <div onClick={() => setExpanded(!expanded)} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px', background: '#161b22', border: '1px solid ' + color + '33', borderRadius: '8px', cursor: 'pointer' }}>
            <span style={{ fontSize: '14px' }}>{icon}</span>
            <span style={{ fontSize: '12px', fontWeight: '600', flex: 1 }}>{title}</span>
            <span style={{ fontSize: '11px', background: color + '22', color, padding: '2px 8px', borderRadius: '10px' }}>{items.length}</span>
            <span style={{ fontSize: '10px', color: '#8b949e' }}>{expanded ? '▲' : '▼'}</span>
          </div>
          {expanded && (
            <div style={{ background: '#0d1117', border: '1px solid ' + color + '22', borderTop: 'none', borderRadius: '0 0 8px 8px' }}>
              {items.map((item: any) => (
                <div key={item.Id} onClick={() => {
                  setSelectedOmni({ name: item.Name, type, data: item })
                  setOmniExplanation('')
                  explainOmniComponent(type, item.Name, item, apiKey)
                    .then(setOmniExplanation).catch(e => setOmniExplanation(aiErrorText(e)))
                }} style={{ padding: '8px 12px', fontSize: '12px', color, borderBottom: '1px solid #21262d', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>{item.Name}</span>
                  <span style={{ fontSize: '10px', color: '#484f58' }}>✨ explain</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )
    }

    return (
      <div style={containerStyle}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
          <button onClick={() => setView('objects')} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>←</button>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '14px', fontWeight: '700' }}>OmniStudio</div>
            <div style={{ fontSize: '11px', color: '#8b949e' }}>Vlocity / OmniStudio components</div>
          </div>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '12px' }}>
          {selectedOmni ? (
            <div>
              <button onClick={() => setSelectedOmni(null)} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '13px', marginBottom: '12px', padding: '0' }}>← Back</button>
              <div style={{ fontSize: '13px', fontWeight: '700', marginBottom: '4px' }}>{selectedOmni.name}</div>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '12px' }}>{selectedOmni.type}</div>
              {!omniExplanation ? (
                <div style={{ textAlign: 'center', padding: '40px', color: '#8b949e', fontSize: '12px' }}>✨ AI is analyzing...</div>
              ) : (
                <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #6e40c944' }}>
                  <div style={{ fontSize: '11px', color: '#6e40c9', fontWeight: '700', marginBottom: '8px' }}>✨ AI ANALYSIS</div>
                  <AIText text={omniExplanation} />
                </div>
              )}
            </div>
          ) : loadingOmni ? (
            <div style={{ textAlign: 'center', padding: '40px', color: '#8b949e', fontSize: '12px' }}>🔍 Scanning for OmniStudio components...</div>
          ) : (
            <>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '12px' }}>Click any component to get AI explanation</div>
              <OmniSection title="OmniScripts" icon="📋" items={omniComponents?.omniScripts || []} type="OmniScript" color="#8957e5" />
              <OmniSection title="DataRaptors" icon="⚡" items={omniComponents?.dataRaptors || []} type="DataRaptor" color="#1f6feb" />
              <OmniSection title="Integration Procedures" icon="🔗" items={omniComponents?.integrationProcedures || []} type="IntegrationProcedure" color="#238636" />
              <OmniSection title="FlexCards" icon="🃏" items={omniComponents?.flexCards || []} type="FlexCard" color="#e3b341" />
            </>
          )}
        </div>
      </div>
    )
  }

  // Settings View
  if (view === 'settings') {
    return (
      <div style={containerStyle}>
        <div style={{ padding: '12px 16px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px', background: '#0d1117' }}>
          <button onClick={() => setView('objects')} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>←</button>
          <div style={{ fontSize: '14px', fontWeight: '700' }}>Settings</div>
        </div>
        <div style={{ flex: 1, padding: '16px', overflowY: 'auto' }}>
          
          {/* AI engine */}
          <div style={{ marginBottom: '24px', textAlign: 'left' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>AI EXPLANATIONS</div>
            <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #21262d', fontSize: '12px', lineHeight: '1.5', color: '#e6edf3' }}>
              {aiEngine === 'claude-key' && <>✅ Using <strong>Claude</strong> with your API key.</>}
              {aiEngine === 'available' && <>✅ Using <strong>free on-device AI</strong> (Chrome's built-in Gemini Nano). Your code stays on this computer. Items too long for it get a free "Open in Claude" button.</>}
              {(aiEngine === 'downloadable' || aiEngine === 'downloading') && (
                <>
                  <div style={{ marginBottom: '8px' }}>Free on-device AI is available for this computer and needs a one-time setup by Chrome.</div>
                  <button
                    disabled={aiSetupProgress !== null}
                    onClick={async () => {
                      setAiSetupProgress(0)
                      const ok = await enableChromeAI(f => setAiSetupProgress(f))
                      setAiSetupProgress(null)
                      setAiEngine(ok ? 'available' : 'unavailable')
                    }}
                    style={{ width: '100%', padding: '9px', borderRadius: '6px', border: 'none', cursor: aiSetupProgress !== null ? 'default' : 'pointer', fontSize: '12px', fontWeight: 600, color: '#fff', background: aiSetupProgress !== null ? '#21262d' : 'linear-gradient(135deg, #238636, #1a7f37)' }}>
                    {aiSetupProgress !== null ? `Setting up free AI... ${Math.round(aiSetupProgress * 100)}%` : '⬇️ Set up free on-device AI'}
                  </button>
                </>
              )}
              {aiEngine === 'unavailable' && <>Free on-device AI isn't available on this device. Explanations still work free: each one gives you a <strong>Copy prompt & open Claude</strong> button.</>}
              {aiEngine === '' && <>Checking...</>}
            </div>
          </div>

          {/* API Key */}
          <div style={{ marginBottom: '24px' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>ANTHROPIC API KEY (OPTIONAL)</div>
            <div style={{ fontSize: '11px', color: '#484f58', marginBottom: '8px' }}>Not needed: AI explanations are free without it. Add a key from console.anthropic.com only if you want answers from Claude shown here. Clear the box and save to remove it.</div>
            <input
              value={apiKey}
              onChange={e => setApiKey(e.target.value)}
              placeholder="sk-ant-..."
              type="password"
              style={{ width: '100%', padding: '10px 12px', background: '#1a2332', border: '1px solid #30363d', borderRadius: '8px', color: '#fff', fontSize: '13px', boxSizing: 'border-box', outline: 'none', marginBottom: '8px' }}
            />
            <button onClick={() => {
              chrome.storage.local.set({ anthropicKey: apiKey })
              alert('API key saved!')
            }} style={{ width: '100%', padding: '10px', borderRadius: '8px', background: 'linear-gradient(135deg, #6e40c9, #1f6feb)', color: '#fff', border: 'none', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}>
              💾 Save API Key
            </button>
            {apiKey && <div style={{ fontSize: '11px', color: '#238636', marginTop: '6px' }}>✅ API key is set</div>}
          </div>

          {/* Model */}
          <div style={{ marginBottom: '24px' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>CLAUDE MODEL (OPTIONAL)</div>
            <div style={{ fontSize: '11px', color: '#484f58', marginBottom: '8px' }}>Leave blank to use the default (claude-sonnet-4-6).</div>
            <input
              value={model}
              onChange={e => { setModel(e.target.value); chrome.storage.local.set({ anthropicModel: e.target.value.trim() }) }}
              placeholder="claude-sonnet-4-6"
              style={{ width: '100%', padding: '10px 12px', background: '#1a2332', border: '1px solid #30363d', borderRadius: '8px', color: '#fff', fontSize: '13px', boxSizing: 'border-box', outline: 'none' }}
            />
          </div>

          {/* Page button */}
          <div style={{ marginBottom: '24px' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>QUICK ACCESS BUTTON</div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #21262d', cursor: 'pointer', textAlign: 'left' }}>
              <input type="checkbox" checked={showPageButton} onChange={e => { setShowPageButton(e.target.checked); chrome.storage.local.set({ showPageButton: e.target.checked }) }} />
              <span style={{ fontSize: '12px', color: '#e6edf3' }}>Show the SF Doc Studio tab on the right edge of Salesforce pages</span>
            </label>
          </div>

          {/* Connection */}
          <div style={{ marginBottom: '24px' }}>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>SALESFORCE CONNECTION</div>
            <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #21262d', marginBottom: '8px' }}>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '4px' }}>Connected org</div>
              <div style={{ fontSize: '12px', color: '#00c851', wordBreak: 'break-all' }}>{instanceUrl || 'Not connected'}</div>
            </div>
            <button onClick={() => {
              chrome.storage.local.clear()
              setConnected(false)
              setAccessToken('')
              setInstanceUrl('')
              setApiKey('')
              setModel('')
              setShowPageButton(true)
              setObjects([])
              setView('objects')
            }} style={{ width: '100%', padding: '10px', borderRadius: '8px', background: '#21262d', color: '#cf222e', border: '1px solid #cf222e44', cursor: 'pointer', fontSize: '13px', fontWeight: '600' }}>
              🔌 Disconnect & Clear All Data
            </button>
          </div>

          {/* About */}
          <div>
            <div style={{ fontSize: '12px', fontWeight: '700', color: '#8b949e', marginBottom: '8px' }}>ABOUT</div>
            <div style={{ padding: '12px', background: '#161b22', borderRadius: '8px', border: '1px solid #21262d' }}>
              <div style={{ fontSize: '13px', fontWeight: '600', marginBottom: '4px' }}>⚡ SF Doc Studio</div>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '2px' }}>Version {chrome.runtime.getManifest().version}</div>
              <div style={{ fontSize: '11px', color: '#8b949e', marginBottom: '6px' }}>AI-powered Salesforce documentation & impact analysis</div>
              <div style={{ fontSize: '10px', color: '#484f58', marginBottom: '6px' }}>Not affiliated with or endorsed by Salesforce or Anthropic.</div>
              <a href="https://github.com/saikumar-cloud/sf-doc-studio/blob/main/PRIVACY.md" target="_blank" rel="noreferrer" style={{ fontSize: '11px', color: '#00a1e0' }}>Privacy policy</a>
            </div>
          </div>

        </div>
      </div>
    )
  }

  // Objects List View
  return (
    <div style={containerStyle}>
      <div style={{ padding: '16px 20px', borderBottom: '1px solid #21262d', display: 'flex', alignItems: 'center', gap: '10px' }}>
        <span style={{ fontSize: '20px' }}>⚡</span>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: '13px', fontWeight: '700' }}>SF Doc Studio</div>
          <div style={{ fontSize: '11px', color: '#00c851' }}>● Connected</div>
        </div>
        <button onClick={() => { setView('omni'); setLoadingOmni(true); fetchOmniStudioComponents(instanceUrl, accessToken).then(setOmniComponents).catch(console.error).finally(() => setLoadingOmni(false)) }} style={{ background: 'none', border: '1px solid #30363d', borderRadius: '4px', color: '#8b949e', cursor: 'pointer', fontSize: '10px', padding: '3px 6px' }}>OmniStudio</button>
        <button onClick={() => setView('settings')} style={{ background: 'none', border: 'none', color: '#8b949e', cursor: 'pointer', fontSize: '18px', padding: '0' }}>⚙️</button>
      </div>
      <div style={{ padding: '10px 16px 0' }}>
        <button onClick={() => setView('query')} style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 12px', borderRadius: '10px', cursor: 'pointer',
          border: '1px solid #1f6feb66', background: 'linear-gradient(135deg, #0d2a4a, #161b22)', color: '#fff', textAlign: 'left',
        }}>
          <span style={{ fontSize: '20px' }}>🔎</span>
          <span style={{ flex: 1 }}>
            <span style={{ display: 'block', fontSize: '13px', fontWeight: 700 }}>Query Editor</span>
            <span style={{ display: 'block', fontSize: '11px', color: '#8b949e' }}>Ask in plain English · SOQL · Insert, Update, Delete, Upsert</span>
          </span>
          <span style={{ color: '#58a6ff', fontSize: '16px' }}>›</span>
        </button>
        <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
          {([
            { key: 'logs', icon: '🐞', title: 'Debug Logs', sub: 'What failed and why' },
            { key: 'tests', icon: '🧪', title: 'Test Writer', sub: 'Draft Apex test classes' },
          ] as const).map(t => (
            <button key={t.key} onClick={() => { if (t.key === 'tests') { setTestPreset(undefined); setTestReturn('objects') } setView(t.key) }} style={{
              flex: 1, display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 10px', borderRadius: '10px', cursor: 'pointer',
              border: '1px solid #30363d', background: '#161b22', color: '#fff', textAlign: 'left',
            }}>
              <span style={{ fontSize: '16px' }}>{t.icon}</span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontSize: '12px', fontWeight: 700 }}>{t.title}</span>
                <span style={{ display: 'block', fontSize: '10px', color: '#8b949e', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.sub}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
      <div style={{ padding: '10px 16px', borderBottom: '1px solid #21262d' }}>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search objects..."
          style={{ width: '100%', padding: '8px 12px', background: '#1a2332', border: '1px solid #30363d', borderRadius: '8px', color: '#ffffff', fontSize: '13px', boxSizing: 'border-box', outline: 'none', marginBottom: '8px' }} />
        <div style={{ display: 'flex', gap: '4px' }}>
          {[
            { key: 'all', label: `All ${objects.length}` },
            { key: 'custom', label: `Custom ${objects.filter(o => o.custom && !o.name.includes('__') || o.custom && o.name.split('__').length <= 2).length}` },
            { key: 'managed', label: `Packages ${objects.filter(o => o.custom && o.name.split('__').length > 2).length}` },
            { key: 'standard', label: `Standard ${objects.filter(o=>!o.custom).length}` },
          ].map(f => (
            <button key={f.key} onClick={() => setObjectFilter(f.key as any)} style={{
              flex: 1, padding: '4px 2px', borderRadius: '6px', border: 'none',
              background: objectFilter === f.key ? '#00a1e0' : '#1a2332',
              color: objectFilter === f.key ? '#fff' : '#8b949e',
              fontSize: '10px', cursor: 'pointer', fontWeight: objectFilter === f.key ? '600' : '400'
            }}>{f.label}</button>
          ))}
        </div>
      </div>
      {error && (
        <div style={{ padding: '10px 16px', background: '#cf222e22', border: '1px solid #cf222e44', margin: '8px', borderRadius: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: '11px', color: '#cf222e' }}>⚠️ {error}</span>
          <button onClick={() => setError('')} style={{ background: 'none', border: 'none', color: '#cf222e', cursor: 'pointer', fontSize: '14px' }}>×</button>
        </div>
      )}
      <div style={{ flex: 1, overflowY: 'auto', padding: '8px' }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: '60px 20px', color: '#8b949e' }}>
            <div style={{ fontSize: '28px', marginBottom: '12px' }}>⚡</div>
            <div style={{ fontSize: '13px', fontWeight: '600', marginBottom: '4px' }}>Loading objects...</div>
            <div style={{ fontSize: '11px', color: '#484f58' }}>Fetching from Salesforce</div>
          </div>
        ) : (
          filteredObjects.map(obj => (
            <div key={obj.name} onClick={() => handleSelectObject(obj)} style={{ padding: '10px 12px', borderRadius: '8px', marginBottom: '4px', cursor: 'pointer', background: '#161b22', border: '1px solid #21262d', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: '600' }}>{obj.label}</div>
                <div style={{ fontSize: '11px', color: '#8b949e' }}>{obj.name}</div>
              </div>
              {obj.custom && <span style={{ fontSize: '10px', background: '#032d60', color: '#00a1e0', padding: '2px 6px', borderRadius: '4px' }}>Custom</span>}
            </div>
          ))
        )}
      </div>
      <div style={{ padding: '10px 16px', borderTop: '1px solid #21262d', fontSize: '11px', color: '#484f58', textAlign: 'center' }}>
        {filteredObjects.length} of {objects.length} objects shown
      </div>
    </div>
  )
}

export default App
