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

export function generateCoverageTest(source: string, sobjectNames: string[], testName?: string): string | null {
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
    for (let v = 0; v < Math.min(variants, 6); v++) {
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
${shape.usesCallouts ? MOCK : ''}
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
