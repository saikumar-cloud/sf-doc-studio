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
- Create test data in a @TestSetup method. Set every required field listed below so inserts pass validation.
- Cover every public and global method (or, for a trigger, every insert/update/delete path): a positive case, a negative or exception case, and a bulk case with 200 records where the code handles lists.
- Wrap the code under test in Test.startTest() and Test.stopTest().
- Use System.assertEquals / System.assertNotEquals with a clear message on every assertion; assert real outcomes (field values, record counts, exceptions), not just that no error occurred.
- Callouts: add an inner class implementing HttpCalloutMock and call Test.setMock.
- Batch: Database.executeBatch inside start/stop. Queueable: System.enqueueJob. Schedulable: System.schedule with a cron string. Future methods: call them inside start/stop.
- Use only objects and fields that appear in the code or in the schema below. Aim for at least 90% coverage.
- Output only the Apex code for the test class. No explanation, no markdown fences.

Apex syntax rules (this is Apex, not Java or JUnit):
- Every statement ends with a semicolon. Every opening brace has a matching closing brace.
- Assertions are System.assertEquals(expected, actual, 'message'), System.assertNotEquals(...) or System.assert(condition, 'message'). Never use assertThat, Assertions., expect( or JUnit annotations.
- Test methods are written as: @isTest static void methodName() { ... }
- Query records back after the code runs: Account result = [SELECT Id, Name FROM Account WHERE Id = :acc.Id];
- To test an expected exception: try { ...; System.assert(false, 'Expected an exception'); } catch (Exception e) { System.assert(e.getMessage() != null, 'Exception expected'); }

Example of a correct test class (style only; write your own for the code below):
@isTest
private class AccountServiceTest {
    @TestSetup
    static void setup() {
        insert new Account(Name = 'Test Account');
    }

    @isTest
    static void markHotSetsRating() {
        Account acc = [SELECT Id FROM Account LIMIT 1];
        Test.startTest();
        AccountService.markHot(acc.Id);
        Test.stopTest();
        Account result = [SELECT Rating FROM Account WHERE Id = :acc.Id];
        System.assertEquals('Hot', result.Rating, 'Rating should be Hot');
    }
}

Objects used by the code (from this org):
${schema.join('\n') || '- (none detected)'}

Code under test (${item.type} ${item.name}):
${body}`
}

export function cleanApex(text: string): string {
  let s = text.trim()
  const fence = /```[a-zA-Z]*\s*([\s\S]*?)```/.exec(s)
  if (fence) s = fence[1].trim()
  const start = s.search(/@isTest|@IsTest|\bprivate\s+class|\bpublic\s+class/i)
  if (start > 0) s = s.slice(start)
  return s.trim()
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
