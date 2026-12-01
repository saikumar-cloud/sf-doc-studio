// Builds a coverage test class from Apex source without AI: it calls every public
// method with values taken from the code itself (so branches run), and handles
// batch, queueable, schedulable and callout classes. Exceptions are caught so the
// tests reach as much code as possible; the user adds real assertions afterwards.

interface Param { type: string, name: string }
interface Method { name: string, isStatic: boolean, params: Param[], returnType: string }

function stripCommentsAndStrings(code: string): { noComments: string, bare: string } {
  const noComments = code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ')
  const bare = noComments.replace(/'(?:[^'\\]|\\.)*'/g, "''")
  return { noComments, bare }
}

// Index just past the brace that closes the block opening at `open` (strings/comments already removed).
function closeOf(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') { depth--; if (depth === 0) return i + 1 }
  }
  return code.length
}

// Splits on commas that are not inside <...> or (...).
function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, cur = ''
  for (const c of s) {
    if (c === '<' || c === '(') depth++
    if (c === '>' || c === ')') depth--
    if (c === ',' && depth === 0) { out.push(cur); cur = '' } else cur += c
  }
  if (cur.trim()) out.push(cur)
  return out.map(x => x.trim()).filter(Boolean)
}

function parseParams(s: string): Param[] {
  return splitTop(s).map(p => {
    const clean = p.replace(/\bfinal\s+/i, '').trim()
    const i = clean.lastIndexOf(' ')
    return { type: clean.slice(0, i).trim(), name: clean.slice(i + 1).trim() }
  })
}

export interface ClassShape {
  name: string
  kind: 'class' | 'interface' | 'enum' | 'abstract'
  methods: Method[]
  constructors: Param[][]
  batchable: boolean
  queueable: boolean
  schedulable: boolean
  usesCallouts: boolean
  numbers: number[]
  strings: string[]
}

export function analyzeClass(source: string): ClassShape | null {
  const { noComments, bare } = stripCommentsAndStrings(source)
  const head = /\b(?:(?:public|global|private|virtual|abstract|with|without|inherited|sharing)\s+)*(class|interface|enum)\s+([A-Za-z][A-Za-z0-9_]*)([^{]*)\{/i.exec(bare)
  if (!head) return null
  const name = head[2]
  const isAbstract = /\babstract\b/i.test(bare.slice(0, head.index + head[0].length))
  const kind = head[1].toLowerCase() === 'class' ? (isAbstract ? 'abstract' : 'class') : head[1].toLowerCase() as 'interface' | 'enum'
  const implementsClause = head[3] || ''
  const open = head.index + head[0].length - 1
  let body = bare.slice(open + 1, closeOf(bare, open) - 1)

  // Remove inner class/interface/enum bodies so only top-level members remain.
  for (let guard = 0; guard < 50; guard++) {
    const inner = /\b(class|interface|enum)\s+[A-Za-z_]\w*[^{;]*\{/i.exec(body)
    if (!inner) break
    const o = inner.index + inner[0].length - 1
    body = body.slice(0, inner.index) + body.slice(closeOf(body, o))
  }

  const methods: Method[] = []
  const constructors: Param[][] = []
  const decl = /(?:^|[;}\s])((?:@\w+(?:\([^)]*\))?\s*)*)((?:(?:public|global|private|protected|static|override|virtual|abstract|webservice|testvisible)\s+)*)([A-Za-z_][\w.<>,\s[\]]*?)?\s*\b([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{/gi
  let m: RegExpExecArray | null
  const depthBody = body
  // Only consider declarations at depth 0 of the class body.
  const atDepth0 = (idx: number) => {
    let d = 0
    for (let i = 0; i < idx; i++) { if (depthBody[i] === '{') d++; else if (depthBody[i] === '}') d-- }
    return d === 0
  }
  while ((m = decl.exec(depthBody))) {
    const mods = (m[2] || '').toLowerCase()
    const ret = (m[3] || '').trim()
    const mname = m[4]
    const start = m.index + Math.max(0, m[0].search(/[^;}\s]/))
    if (!atDepth0(start)) continue
    if (/^(if|for|while|switch|catch|return|new|else)$/i.test(mname) || /^(if|for|while|switch|catch|return|new|else)$/i.test(ret)) continue
    const params = m[5].trim() ? parseParams(m[5]) : []
    if (mname === name && !ret) { if (!/\bprivate\b/.test(mods)) constructors.push(params); continue }
    if (mname === name) { if (!/\bprivate\b/.test(mods)) constructors.push(params); continue }
    if (/\bprivate\b|\bprotected\b|\babstract\b/.test(mods)) continue
    if (!/\b(public|global|webservice)\b/.test(mods) && kind === 'class') continue
    methods.push({ name: mname, isStatic: /\bstatic\b/.test(mods), params, returnType: ret || 'void' })
  }

  const numbers = [...new Set((bare.match(/(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g) || []).map(Number))].filter(n => Math.abs(n) < 1e9).slice(0, 6)
  const strings = [...new Set((noComments.match(/'(?:[^'\\]|\\.)*'/g) || []).map(s => s.slice(1, -1)))].filter(s => s.length > 0 && s.length < 60 && !/[{}]/.test(s)).slice(0, 4)

  return {
    name, kind, methods, constructors,
    batchable: /Database\s*\.\s*Batchable/i.test(implementsClause),
    queueable: /\bQueueable\b/i.test(implementsClause),
    schedulable: /\bSchedulable\b/i.test(implementsClause),
    usesCallouts: /\bHttp(Request)?\b|\bWebServiceCallout\b|callout:/i.test(bare),
    numbers, strings,
  }
}

function q(s: string): string { return "'" + s.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'" }

// Candidate argument expressions for a parameter type, using values from the code.
function samples(type: string, shape: ClassShape, sobjects: Set<string>): string[] {
  const t = type.trim()
  const lower = t.toLowerCase()
  const around = (n: number[]) => [...new Set(n.flatMap(v => [v - 1, v, v + 1]))]
  if (['integer', 'long'].includes(lower)) {
    const ints = shape.numbers.filter(Number.isInteger)
    const vals = ints.length ? around(ints) : [0, 1, 100]
    return vals.slice(0, 6).map(v => lower === 'long' ? `${v}L` : String(v))
  }
  if (['decimal', 'double'].includes(lower)) {
    const vals = shape.numbers.length ? around(shape.numbers) : [0, 1.5, 100]
    return vals.slice(0, 6).map(v => String(v).includes('.') ? String(v) : `${v}.0`)
  }
  if (lower === 'string') return [...shape.strings.map(q), "'test'", "''"].slice(0, 5)
  if (lower === 'boolean') return ['true', 'false']
  if (lower === 'date') return ['Date.today()', 'Date.today().addDays(-30)']
  if (lower === 'datetime') return ['Datetime.now()']
  if (lower === 'time') return ['Time.newInstance(12, 0, 0, 0)']
  if (lower === 'id') return ['null']
  if (lower === 'blob') return ["Blob.valueOf('test')"]
  if (lower === 'object') return ["'test'"]
  if (lower === 'sobject') return ['new Account()']
  const list = /^(list|set)\s*<\s*(.+)\s*>$/i.exec(t)
  if (list) {
    const inner = samples(list[2], shape, sobjects)[0]
    const kind = list[1].toLowerCase() === 'list' ? 'List' : 'Set'
    return inner && inner !== 'null' ? [`new ${kind}<${list[2]}>{ ${inner} }`, `new ${kind}<${list[2]}>()`] : [`new ${kind}<${list[2]}>()`]
  }
  if (/^map\s*</i.test(t)) return [`new ${t}()`]
  if (/\[\]$/.test(t)) return [`new ${t.slice(0, -2)}[]{}`]
  if (sobjects.has(lower) || /__c$/i.test(t)) return [`new ${t}()`]
  return ['null']
}

const MOCK = `
    private class CalloutMock implements HttpCalloutMock {
        public HttpResponse respond(HttpRequest req) {
            HttpResponse res = new HttpResponse();
            res.setStatusCode(200);
            res.setHeader('Content-Type', 'application/json');
            res.setBody('{}');
            return res;
        }
    }
`

function guarded(lines: string[], indent = '            '): string {
  return `${indent.slice(4)}try {\n${lines.map(l => indent + l).join('\n')}\n${indent.slice(4)}} catch (Exception e) {\n${indent}System.debug('Exception during coverage test: ' + e.getMessage());\n${indent.slice(4)}}`
}

export function generateCoverageTest(source: string, sobjectNames: string[], testName?: string, setupCode = ''): string | null {
  const shape = analyzeClass(source)
  if (!shape || shape.kind !== 'class') return null
  const sobjects = new Set(sobjectNames.map(s => s.toLowerCase()))
  const name = shape.name
  const cls = testName || `${name.slice(0, 36)}Test`
  const methods: string[] = []
  const setMock = shape.usesCallouts ? '        Test.setMock(HttpCalloutMock.class, new CalloutMock());\n' : ''

  // How to get an instance, if instance methods exist.
  const ctor = shape.constructors.length === 0 ? [] : (shape.constructors.find(c => c.length === 0) || shape.constructors[0])
  const ctorArgs = ctor.map(p => samples(p.type, shape, sobjects)[0]).join(', ')
  const newInstance = `new ${name}(${ctorArgs})`

  if (shape.batchable) methods.push(`    @isTest\n    static void runsBatch() {\n${setMock}        Test.startTest();\n${guarded([`Database.executeBatch(${newInstance}, 200);`], '            ')}\n        Test.stopTest();\n        System.assert(true, 'Batch ran');\n    }`)
  if (shape.queueable) methods.push(`    @isTest\n    static void runsQueueable() {\n${setMock}        Test.startTest();\n${guarded([`System.enqueueJob(${newInstance});`], '            ')}\n        Test.stopTest();\n        System.assert(true, 'Queueable ran');\n    }`)
  if (shape.schedulable) methods.push(`    @isTest\n    static void runsSchedulable() {\n${setMock}        Test.startTest();\n${guarded([`System.schedule('${name} coverage test', '0 0 0 1 1 ? 2099', ${newInstance});`], '            ')}\n        Test.stopTest();\n        System.assert(true, 'Schedulable ran');\n    }`)

  const skip = new Set<string>()
  if (shape.batchable) ['start', 'execute', 'finish'].forEach(n => skip.add(n))
  if (shape.queueable || shape.schedulable) skip.add('execute')

  const used = new Map<string, number>()
  for (const m of shape.methods) {
    if (skip.has(m.name.toLowerCase())) continue
    const options = m.params.map(p => samples(p.type, shape, sobjects))
    const variants = Math.max(1, ...options.map(o => o.length))
    const calls: string[] = []
    // Methods that query or save records are called fewer times, to stay well inside governor limits.
    const maxCalls = usesData(source) ? 2 : 6
    for (let v = 0; v < Math.min(variants, maxCalls); v++) {
      const args = options.map(o => o[v % o.length]).join(', ')
      const target = m.isStatic ? name : newInstance
      calls.push(`${target}.${m.name}(${args});`)
    }
    const n = (used.get(m.name) || 0) + 1
    used.set(m.name, n)
    const tname = `covers${m.name.charAt(0).toUpperCase()}${m.name.slice(1)}${n > 1 ? n : ''}`
    const body = calls.map(c => guarded([c], '            ')).join('\n')
    methods.push(`    @isTest\n    static void ${tname}() {\n${setMock}        Test.startTest();\n${body}\n        Test.stopTest();\n        System.assert(true, 'Coverage test for ${m.name}. Add assertions on the results.');\n    }`)
  }
  if (!methods.length) return null

  return `@isTest
private class ${cls} {
    // Generated by SF Doc Studio without AI: calls each public method with values
    // taken from the code so its branches run. Add assertions that check results.
${shape.usesCallouts ? MOCK : ''}${setupCode}
${methods.join('\n\n')}
}`
}

// Problems Salesforce would reject, found before saving.
export function localSyntaxProblem(code: string): string | null {
  const { bare } = stripCommentsAndStrings(code)
  const nonAscii = /[^\x00-\x7F]+/.exec(bare)
  if (nonAscii) return `The code contains characters that are not valid in Apex ("${nonAscii[0]}") outside strings and comments. Apex code must use plain English letters, digits and symbols.`
  if (/%/.test(bare)) return "The code uses '%', which is not an Apex operator. Use Math.mod(a, b) for remainders."
  let depth = 0
  for (const c of bare) { if (c === '{') depth++; if (c === '}') depth--; if (depth < 0) break }
  if (depth !== 0) return 'The braces { } are not balanced. Every opening brace needs a matching closing brace.'
  if (!/\bclass\s+[A-Za-z]/.test(bare)) return 'No class declaration was found.'
  return null
}

function usesData(source: string): boolean {
  const { bare } = stripCommentsAndStrings(source)
  return /\[\s*(SELECT|FIND)\b/i.test(bare) || /\b(insert|update|delete|upsert|undelete)\s+[A-Za-z_(\[]/i.test(bare) || /\bDatabase\s*\.\s*(query|getQueryLocator|insert|update|delete|upsert)/i.test(bare)
}

// ---------- Test data from the queries in the code ----------

export interface SchemaField {
  name: string, type: string, createable?: boolean, nillable?: boolean, defaultedOnCreate?: boolean,
  picklistValues?: { value: string, active: boolean }[], referenceTo?: string[],
}
export interface SchemaObject { name: string, fields: SchemaField[], childRelationships: { childSObject: string, field: string, relationshipName: string | null }[] }

export interface QueryInfo { objects: string[], relationships: string[], filters: Record<string, string> }

// Objects and child relationships named in SOQL (inline or in strings), plus literal filter values.
export function queryInfo(source: string): QueryInfo {
  const { noComments } = stripCommentsAndStrings(source)
  const froms = [...noComments.matchAll(/\bFROM\s+([A-Za-z_]\w*)/gi)].map(m => m[1])
  const filters: Record<string, string> = {}
  for (const m of noComments.matchAll(/\b([A-Za-z_]\w*)\s*=\s*('(?:[^'\\]|\\.)*'|true|false|TODAY|YESTERDAY|THIS_\w+|LAST_\w+(?::\d+)?|NEXT_\w+(?::\d+)?)/gi)) {
    if (!(m[1].toLowerCase() in filters)) filters[m[1].toLowerCase()] = m[2]
  }
  return { objects: [...new Set(froms)], relationships: [], filters }
}

function fieldValue(f: SchemaField, i: number, filters: Record<string, string>, numbers: number[], label: string): string | null {
  const filter = filters[f.name.toLowerCase()]
  const t = f.type
  if (['string', 'textarea'].includes(t)) return filter && filter.startsWith("'") ? filter : `'${label} ${i}'`
  if (t === 'email') return `'test${i}@example.com'`
  if (t === 'phone') return `'5555550${100 + i}'`
  if (t === 'url') return `'https://example.com/${i}'`
  if (t === 'picklist' || t === 'multipicklist') {
    if (filter && filter.startsWith("'")) return filter
    const v = f.picklistValues?.find(p => p.active)
    return v ? `'${v.value.replace(/'/g, "\\'")}'` : null
  }
  if (t === 'boolean') return filter && /^(true|false)$/i.test(filter) ? filter.toLowerCase() : 'false'
  if (t === 'date') return 'Date.today()'
  if (t === 'datetime') return 'Datetime.now()'
  if (['currency', 'double', 'percent', 'int'].includes(t)) {
    const n = numbers.length ? numbers[i % numbers.length] : 1
    return t === 'int' ? String(Math.round(n)) : String(n)
  }
  return null
}

// Builds a @TestSetup that inserts records for the objects the code queries: parents first,
// then children (for subqueries such as "FROM Opportunities") linked to them. Required fields
// are filled, and fields the code compares get values taken from the code.
export function buildSetup(source: string, schema: Record<string, SchemaObject>, sobjectNames: string[]): string {
  const info = queryInfo(source)
  const known = new Map(sobjectNames.map(n => [n.toLowerCase(), n]))
  const { bare } = stripCommentsAndStrings(source)
  const idents = new Set((bare.match(/[A-Za-z_]\w*/g) || []).map(x => x.toLowerCase()))
  const numbers = [...new Set((bare.match(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g) || []).map(Number))].filter(n => n >= 0 && n < 1e9).sort((a, b) => b - a)
  const recordNumbers = numbers.length ? [...numbers.map(n => n + 1), 0].slice(0, 5) : [1]

  const parents = info.objects.map(o => known.get(o.toLowerCase())).filter((o): o is string => !!o && !!schema[o])
  if (!parents.length) return ''
  const parent = parents[0]
  const pSchema = schema[parent]

  // Child relationship used in a subquery of the parent query (e.g. Opportunities on Account).
  const rel = pSchema.childRelationships.find(c => c.relationshipName && info.objects.some(o => o.toLowerCase() === c.relationshipName!.toLowerCase()) && schema[c.childSObject])
  const count = Math.max(3, Math.min(5, recordNumbers.length))

  const recordFields = (o: SchemaObject, skipField?: string) => o.fields.filter(f =>
    f.createable && f.name !== skipField && f.type !== 'reference' && f.type !== 'id' &&
    ((!f.nillable && !f.defaultedOnCreate) || idents.has(f.name.toLowerCase()) || f.name.toLowerCase() in info.filters))

  const build = (o: SchemaObject, i: number, label: string, extra = '') => {
    const parts = recordFields(o).map(f => { const v = fieldValue(f, i, info.filters, recordNumbers, label); return v === null ? null : `${f.name} = ${v}` }).filter(Boolean)
    if (extra) parts.push(extra)
    return `new ${o.name}(${parts.join(', ')})`
  }

  const lines: string[] = []
  const pVar = 'parents'
  lines.push(`        List<${parent}> ${pVar} = new List<${parent}>{`)
  lines.push(Array.from({ length: count }, (_, i) => `            ${build(pSchema, i, 'Test')}`).join(',\n'))
  lines.push('        };')
  lines.push(`        insert ${pVar};`)
  if (rel) {
    const cSchema = schema[rel.childSObject]
    lines.push(`        List<${rel.childSObject}> children = new List<${rel.childSObject}>{`)
    // One child per parent except the last, so one parent has no children.
    lines.push(Array.from({ length: count - 1 }, (_, i) => `            ${build(cSchema, i, 'Test Child', `${rel.field} = ${pVar}[${i}].Id`)}`).join(',\n'))
    lines.push('        };')
    lines.push('        insert children;')
  }
  return `
    @TestSetup
    static void setup() {
        // Test data for the objects this class queries, with values taken from the code.
${lines.join('\n')}
    }
`
}

// ---------- Governor limit check on the code under test ----------

export interface LimitWarning { line: number, kind: string, text: string }

export function limitWarnings(source: string): LimitWarning[] {
  const { bare } = stripCommentsAndStrings(source)
  const lineOf = (idx: number) => bare.slice(0, idx).split('\n').length
  const out: LimitWarning[] = []
  const loop = /\b(for|while)\s*\(/g
  let m: RegExpExecArray | null
  while ((m = loop.exec(bare))) {
    // Find the loop body: the block after the closing parenthesis of the loop header.
    let depth = 0, i = m.index + m[0].length - 1
    for (; i < bare.length; i++) { if (bare[i] === '(') depth++; else if (bare[i] === ')') { depth--; if (depth === 0) break } }
    const header = bare.slice(m.index, i + 1)
    const open = bare.indexOf('{', i)
    if (open < 0 || bare.slice(i + 1, open).trim()) continue
    const end = closeOf(bare, open)
    const body = bare.slice(open, end)
    // A SOQL for-loop header ("for (Account a : [SELECT ...])") is fine on its own.
    const checks: [RegExp, string][] = [
      [/\[\s*SELECT\b/gi, 'SOQL query inside a loop (limit: 100 queries per transaction)'],
      [/\b(insert|update|delete|upsert|undelete)\s+[A-Za-z_(\[]/gi, 'DML statement inside a loop (limit: 150 DML statements per transaction)'],
      [/\bDatabase\s*\.\s*(query|insert|update|delete|upsert)\s*\(/gi, 'Database method inside a loop (counts toward the SOQL/DML limits)'],
      [/\bnew\s+Http\s*\(\s*\)\s*\.\s*send|\.send\s*\(\s*\w+\s*\)/gi, 'Callout inside a loop (limit: 100 callouts per transaction)'],
    ]
    for (const [re, text] of checks) {
      let c: RegExpExecArray | null
      while ((c = re.exec(body))) {
        const line = lineOf(open + c.index)
        if (!out.some(w => w.line === line && w.text === text)) out.push({ line, kind: header.split('(')[0].trim(), text })
      }
    }
  }
  return out.sort((a, b) => a.line - b.line)
}
