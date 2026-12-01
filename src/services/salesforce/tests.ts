// Apex test class drafts: list classes/triggers, collect the schema the code
// touches, and build a prompt that asks the AI for a complete test class.

import { runQuery, describeObject, SessionExpiredError, type FieldInfo } from './data'
import type { SFObject } from './metadata'

export interface ApexItem { id: string, name: string, type: 'ApexClass' | 'ApexTrigger', table?: string }

export async function listApex(instanceUrl: string, token: string): Promise<ApexItem[]> {
  const [classes, triggers] = await Promise.all([
    runQuery(instanceUrl, token, 'SELECT Id, Name FROM ApexClass WHERE NamespacePrefix = null ORDER BY Name LIMIT 2000'),
    runQuery(instanceUrl, token, 'SELECT Id, Name, TableEnumOrId FROM ApexTrigger WHERE NamespacePrefix = null ORDER BY Name LIMIT 500'),
  ])
  const isTestName = (n: string) => /(_?Tests?|_TC|TestClass|Mock)$/i.test(n) || /^Test/i.test(n)
  return [
    ...classes.records.filter((c: any) => !isTestName(c.Name)).map((c: any) => ({ id: c.Id, name: c.Name, type: 'ApexClass' as const })),
    ...triggers.records.map((t: any) => ({ id: t.Id, name: t.Name, type: 'ApexTrigger' as const, table: t.TableEnumOrId })),
  ]
}

export async function fetchApexBody(instanceUrl: string, token: string, item: { name: string, type: 'ApexClass' | 'ApexTrigger' }): Promise<{ body: string, table?: string }> {
  const safe = item.name.replace(/[^A-Za-z0-9_]/g, '')
  const soql = item.type === 'ApexClass'
    ? `SELECT Body FROM ApexClass WHERE Name = '${safe}' AND NamespacePrefix = null LIMIT 1`
    : `SELECT Body, TableEnumOrId FROM ApexTrigger WHERE Name = '${safe}' AND NamespacePrefix = null LIMIT 1`
  const r = await runQuery(instanceUrl, token, soql)
  const rec = r.records[0]
  if (!rec?.Body) throw new Error(`Couldn't read the code of ${item.name}.`)
  return { body: rec.Body, table: rec.TableEnumOrId }
}

// Objects the code mentions, most relevant first (trigger object, then custom objects).
export function objectsUsed(body: string, objects: SFObject[], triggerObject?: string, max = 5): string[] {
  const code = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ').replace(/'(?:[^'\\]|\\.)*'/g, "''")
  const idents = new Set((code.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []).map(s => s.toLowerCase()))
  const found = objects.filter(o => idents.has(o.name.toLowerCase()) && !/(History|Share|Feed|ChangeEvent)$/.test(o.name))
  found.sort((a, b) => Number(b.custom) - Number(a.custom))
  const names = found.map(o => o.name)
  if (triggerObject) names.unshift(triggerObject)
  return [...new Set(names)].filter(n => !/^0[0-9A-Za-z]{2}/.test(n)).slice(0, max)
}

function requiredFieldLine(f: FieldInfo): string {
  let line = `${f.name} (${f.type})`
  if (f.type === 'picklist' && f.picklistValues?.length) {
    const v = f.picklistValues.find(p => p.active)
    if (v) line += ` e.g. '${v.value}'`
  }
  if (f.type === 'reference' && f.referenceTo?.length) line += ` -> ${f.referenceTo.join('/')}`
  return line
}

export async function buildTestPrompt(
  instanceUrl: string, token: string, item: { name: string, type: 'ApexClass' | 'ApexTrigger' },
  body: string, objects: SFObject[], triggerObject?: string,
): Promise<string> {
  const used = objectsUsed(body, objects, triggerObject)
  const schema: string[] = []
  for (const name of used) {
    try {
      const fields = await describeObject(instanceUrl, token, name)
      const required = fields.filter(f => f.createable && !f.nillable && !f.defaultedOnCreate && f.type !== 'boolean')
      schema.push(`- ${name}: required fields when inserting: ${required.map(requiredFieldLine).join(', ') || 'none beyond defaults'}`)
    } catch { /* object not describable: skip */ }
  }
  const testName = (item.name.length > 36 ? item.name.slice(0, 36) : item.name) + 'Test'
  const kind = item.type === 'ApexTrigger' ? `trigger on ${triggerObject || 'its object'}` : 'class'

  return `You are a senior Salesforce developer. Write a complete, deployable Apex test class for the ${kind} below.

Requirements:
- Class name: ${testName}. Annotate with @isTest and make it private. Do not use SeeAllData=true.
- Test data: ONLY if the code under test queries or changes records, create those records in a @TestSetup method and set every required field listed below. If the code does not use records, do not insert anything and do not add a @TestSetup method.
- Cover every public and global method (or, for a trigger, every insert/update/delete path): a positive case, a negative or exception case, and a bulk case with 200 records where the code handles lists.
- Wrap the code under test in Test.startTest() and Test.stopTest().
- Use System.assertEquals / System.assertNotEquals with a clear message, and assert real outcomes: returned values, field values queried back, record counts, or exceptions. Never compare a value with itself (for example System.assertEquals('x', 'x')). If a method returns nothing and changes no records (for example it only writes System.debug), just call it for each branch and use System.assert(true, 'message').
- Callouts: add an inner class implementing HttpCalloutMock and call Test.setMock.
- Batch: Database.executeBatch inside start/stop. Queueable: System.enqueueJob. Schedulable: System.schedule with a cron string. Future methods: call them inside start/stop.
- Use only objects and fields that appear in the code or in the schema below. Aim for at least 90% coverage.
- Governor limits: never put SOQL queries or DML (insert/update/delete) inside loops in the test. Build records in a List and insert the list once. Call Test.startTest() and Test.stopTest() exactly once per test method.
- Batch classes: in a test, Database.executeBatch runs only one execute() with up to 200 records, so create at most 200 records for the batch to process.
- Use only real Apex APIs. To run a batch: Database.executeBatch(new MyBatch(), 200). Do not invent classes or methods.
- Output only the Apex code for the test class. No explanation, no markdown fences.

Apex syntax rules (this is Apex, not Java or JUnit):
- Every statement ends with a semicolon. Every opening brace has a matching closing brace.
- Assertions are System.assertEquals(expected, actual, 'message'), System.assertNotEquals(...) or System.assert(condition, 'message'). Never use assertThat, Assertions., expect( or JUnit annotations.
- Test methods are written as: @isTest static void methodName() { ... }   (the annotation is @isTest, never @Test)
- Query records back after the code runs: Account result = [SELECT Id, Name FROM Account WHERE Id = :acc.Id];
- To test an expected exception: try { ...; System.assert(false, 'Expected an exception'); } catch (Exception e) { System.assert(e.getMessage() != null, 'Exception expected'); }

Example of a correct test class (style only; write your own for the code below). It tests a class that uses no records, so it inserts nothing:
@isTest
private class DiscountServiceTest {
    @isTest
    static void appliesDiscountForLargeOrders() {
        Test.startTest();
        Decimal result = DiscountService.priceAfterDiscount(200);
        Test.stopTest();
        System.assertEquals(180, result, '10% discount expected for orders of 200 or more');
    }

    @isTest
    static void rejectsNegativeAmounts() {
        try {
            DiscountService.priceAfterDiscount(-1);
            System.assert(false, 'Expected an exception for a negative amount');
        } catch (IllegalArgumentException e) {
            System.assert(e.getMessage() != null, 'Exception expected');
        }
    }
}

Objects used by the code (from this org):
${schema.join('\n') || '- (none detected)'}

Code under test (${item.type} ${item.name}):
${body}`
}

// Finds the index just past the brace that closes the block opening at `open`,
// skipping braces inside strings and comments.
function blockEnd(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    const c = code[i], n = code[i + 1]
    if (c === '/' && n === '/') { const e = code.indexOf('\n', i); i = e < 0 ? code.length : e; continue }
    if (c === '/' && n === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 1; continue }
    if (c === "'") { for (i++; i < code.length && code[i] !== "'"; i++) if (code[i] === '\\') i++; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i + 1 }
  }
  return -1
}

interface TopClass { start: number, end: number, name: string, text: string, isTest: boolean }

// Top-level class declarations (with their annotations and modifiers) in order.
function topLevelClasses(code: string): TopClass[] {
  const out: TopClass[] = []
  const decl = /((?:@\w+(?:\([^)]*\))?\s*)*)((?:(?:public|private|global|virtual|abstract|with|without|inherited|sharing)\s+)*)class\s+([A-Za-z][A-Za-z0-9_]*)[^{;]*\{/gi
  let pos = 0
  while (pos < code.length) {
    decl.lastIndex = pos
    const m = decl.exec(code)
    if (!m) break
    const open = m.index + m[0].length - 1
    const end = blockEnd(code, open)
    if (end < 0) break
    out.push({ start: m.index, end, name: m[3], text: code.slice(m.index, end), isTest: /@isTest/i.test(m[1]) })
    pos = end
  }
  return out
}

// Turns AI output into exactly one top-level test class: drops markdown, explanations and
// copies of the code under test, and moves extra helper classes (mocks) inside the test class.
export function cleanApex(text: string, codeUnderTest?: string, codeUsesRecords = true): string {
  let s = text.trim()
  const fence = /```[a-zA-Z]*\s*([\s\S]*?)```/.exec(s)
  if (fence) s = fence[1].trim()
  s = s.replace(/@Test(?![A-Za-z])/g, '@isTest')          // JUnit-style annotation
  if (!codeUsesRecords) s = removeUnneededSetup(s)
  const classes = topLevelClasses(s)
  if (!classes.length) return s
  let main = classes.find(c => c.isTest) || classes.find(c => /test/i.test(c.name)) || classes[0]
  // A test class must not implement the interfaces of the code under test (Database.Batchable, Queueable...).
  const decl = /^([^{]*?\bclass\s+\w+)\s+(?:implements|extends)\b[^{]*\{/
  if (decl.test(main.text) && !/mock/i.test(main.name)) main = { ...main, text: main.text.replace(decl, '$1 {') }
  // Keep helper classes (mocks, wrappers); drop duplicates, other test classes and the code under test.
  const helpers = classes.filter(c => c !== main && c.name !== main.name && c.name !== codeUnderTest && (!/test/i.test(c.name) || /mock/i.test(c.name)))
  if (!helpers.length) return main.text.trim()
  const inner = helpers.map(h => h.text.replace(/^\s*@isTest\s*/i, '').replace(/^\s*(?:global|public)\s+/i, 'private ').replace(/\bglobal\b/g, 'public')).map(t => '\n    ' + t.trim().replace(/\n/g, '\n    ') + '\n').join('')
  const close = main.text.lastIndexOf('}')
  return (main.text.slice(0, close).trimEnd() + '\n' + inner + '}').trim()
}

// Plain-English hints for cryptic compile errors, added to the fix request.
export function compileHint(message: string): string {
  if (/Missing '<EOF>'/i.test(message)) return "\nHint: this error means the code contains more than one top-level class or extra text after the class. Apex allows only one top-level class per file. Put any mock or helper classes INSIDE the test class as inner classes, and do not include the class under test."
  if (/Variable does not exist|Field does not exist|Invalid field/i.test(message)) return '\nHint: a field or variable name is wrong. Use only fields listed in the schema or used in the code under test.'
  if (/Method does not exist|Method is not visible/i.test(message)) return '\nHint: a method name or signature is wrong, or the method is private. Call only public methods that exist in the code under test, with the right parameters.'
  return ''
}

// ---------- Save to org, run, and fix (sandboxes and developer orgs only) ----------

const API = '/services/data/v62.0/tooling'

async function tooling(instanceUrl: string, token: string, path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(instanceUrl + API + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  })
  if (r.status === 401) throw new SessionExpiredError()
  const text = await r.text()
  const data = text ? JSON.parse(text) : null
  if (!r.ok) {
    const errs = Array.isArray(data) ? data : [data]
    throw new Error(errs.map((e: any) => e?.message).filter(Boolean).join('\n') || `Salesforce error ${r.status}`)
  }
  return data
}

export function testClassName(code: string): string | null {
  return /\bclass\s+([A-Za-z][A-Za-z0-9_]*)/.exec(code)?.[1] || null
}

export function renameClass(code: string, from: string, to: string): string {
  return code.replace(new RegExp(`\\bclass\\s+${from}\\b`), `class ${to}`)
}

async function findClassId(instanceUrl: string, token: string, name: string): Promise<string | null> {
  const r = await tooling(instanceUrl, token, `/query?q=${encodeURIComponent(`SELECT Id FROM ApexClass WHERE Name = '${name}' AND NamespacePrefix = null LIMIT 1`)}`)
  return r.records?.[0]?.Id || null
}

// Picks a class name that doesn't clash with an existing class we didn't create.
export async function freeClassName(instanceUrl: string, token: string, base: string): Promise<string> {
  let name = base
  for (let i = 2; i < 20; i++) {
    if (!(await findClassId(instanceUrl, token, name))) return name
    name = `${base.slice(0, 36)}_v${i}`
  }
  return name
}

// Saves (or replaces) a class we created. Compile errors are thrown with Salesforce's message.
export async function saveClass(instanceUrl: string, token: string, name: string, body: string, existingId?: string): Promise<string> {
  if (existingId) await tooling(instanceUrl, token, `/sobjects/ApexClass/${existingId}`, { method: 'DELETE' })
  const r = await tooling(instanceUrl, token, '/sobjects/ApexClass', { method: 'POST', body: JSON.stringify({ Name: name, Body: body }) })
  return r.id
}

export async function deleteClass(instanceUrl: string, token: string, id: string): Promise<void> {
  await tooling(instanceUrl, token, `/sobjects/ApexClass/${id}`, { method: 'DELETE' })
}

export interface TestRun {
  run: number
  failures: { method: string, message: string, stack: string }[]
  coverage: { name: string, percent: number }[]
}

export async function runTests(instanceUrl: string, token: string, className: string): Promise<TestRun> {
  const r = await tooling(instanceUrl, token, '/runTestsSynchronous/', { method: 'POST', body: JSON.stringify({ tests: [{ className }] }) })
  return {
    run: r.numTestsRun ?? 0,
    failures: (r.failures || []).map((f: any) => ({ method: f.methodName, message: f.message, stack: f.stackTrace || '' })),
    coverage: (r.codeCoverage || []).map((c: any) => ({
      name: c.name,
      percent: c.numLocations ? Math.round(100 * (c.numLocations - c.numLocationsNotCovered) / c.numLocations) : 0,
    })),
  }
}

export function buildFixPrompt(originalPrompt: string, code: string, problem: string): string {
  return originalPrompt + `

A previous version of the test class is below. Salesforce reported this problem with it:
${problem.slice(0, 2500)}

Previous version:
${code}

Return the complete corrected test class. Fix the reported problem and anything else that would fail. Keep the same class name. Output only the Apex code.`
}

// Does the code under test read or write records? (SOQL, SOSL, DML or Database methods)
export function usesRecords(body: string): boolean {
  const code = body.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ').replace(/'(?:[^'\\]|\\.)*'/g, "''")
  return /\[\s*(SELECT|FIND)\b/i.test(code) || /\b(insert|update|delete|upsert|undelete|merge)\s+[A-Za-z_(\[]/i.test(code) || /\bDatabase\s*\.\s*(query|insert|update|delete|upsert|executeBatch|getQueryLocator)/i.test(code) || /\bTrigger\b/.test(code)
}

// Removes a @TestSetup method when the code under test uses no records and no test method queries them.
function removeUnneededSetup(code: string): string {
  const m = /@TestSetup\s+(?:(?:static|private|public)\s+)*void\s+\w+\s*\([^)]*\)\s*\{/i.exec(code)
  if (!m) return code
  const end = blockEnd(code, m.index + m[0].length - 1)
  if (end < 0) return code
  const rest = code.slice(0, m.index) + code.slice(end)
  if (/\[\s*SELECT\b/i.test(rest)) return code  // tests read the setup data: keep it
  return rest.replace(/\n\s*\n\s*\n/g, '\n\n')
}

// Plain-English hints for test failures that the AI tends to misread.
export function failureHint(problem: string, codeUsesRecords: boolean): string {
  const hints: string[] = []
  if (/CANNOT_INSERT_UPDATE_ACTIVATE_ENTITY/.test(problem)) {
    hints.push(codeUsesRecords
      ? 'Hint: a trigger or automation in the org failed while the test inserted or updated records. Change the test data so it does not hit that automation, and only insert records the code under test needs.'
      : 'Hint: the code under test does not use any records, so the test must not insert any. Remove the @TestSetup method and all insert/update statements.')
  }
  if (/REQUIRED_FIELD_MISSING|FIELD_CUSTOM_VALIDATION_EXCEPTION/.test(problem)) hints.push('Hint: test data fails validation. Set the required fields listed in the schema, with valid values.')
  return hints.length ? '\n' + hints.join('\n') : ''
}

// When every failure comes from org automation (not the test), name the trigger so the user can fix it.
export function orgAutomationProblem(failures: { message: string }[]): { trigger: string, cause: string, where: string } | null {
  if (!failures.length || !failures.every(f => /CANNOT_INSERT_UPDATE_ACTIVATE_ENTITY/.test(f.message))) return null
  const msg = failures[0].message
  const trigger = /,\s*(\w+): execution of (\w+)/.exec(msg)
  const cause = /caused by:\s*([^\n]+)/.exec(msg)
  const where = /(Class\.\w+\.\w+: line \d+)/.exec(msg)
  return { trigger: trigger ? `${trigger[1]} (${trigger[2]})` : 'a trigger', cause: cause ? cause[1].trim() : '', where: where ? where[1] : '' }
}
