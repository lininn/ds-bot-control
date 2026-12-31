import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

async function load() {
  const code = await loadClientBundle(`
    export { ApiPage } from './src/client/api-page.js'
  `)
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (id === 'react-dom' ? { createPortal: el => el } : harness.React))
  return { harness, ...mod.exports }
}

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined) })
const Section = ({ title, children }) => h('section', {}, h('h3', null, title), ...(children ?? []))
const Row = ({ label, hint, settingId, children }) => h('div', { 'data-setting': settingId }, h('span', null, label), hint ? h('span', null, hint) : null, ...(children ?? []))

function findAll(tree, match, out = []) {
  if (Array.isArray(tree)) { for (const child of tree) findAll(child, match, out); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  for (const child of tree.children ?? []) findAll(child, match, out)
  return out
}
const find = (tree, match) => findAll(tree, match)[0]
const textOf = node => (typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : (node?.children ?? []).map(textOf).join(''))
const button = (root, label) => find(root, node => node.type === 'button' && textOf(node) === label)
const tick = () => new Promise(resolve => setImmediate(resolve))

const baseRoster = {
  bots: [{ id: 'b1', name: 'Chief' }],
  rooms: [],
  api: {
    enabled: true,
    host: '127.0.0.1',
    port: 17830,
    boundPort: 17830,
    openaiCompat: true,
    maxConcurrentRuns: 4,
    rateLimitPerMin: 120,
    status: 'running',
    baseUrl: 'http://127.0.0.1:17830',
    mcpUrl: 'http://127.0.0.1:17830/mcp',
    tokens: [{
      keyId: 'k1', name: 'nice', prefix: 'dsb_live_k1',
      scopes: ['read', 'message'], targetScope: 'selected', botIds: ['b1'], roomIds: [], privateBotIds: [],
      paused: false, lastUsedAt: null, maxConcurrentRuns: 8, rateLimitPerMin: 120,
    }],
  },
}

function renderPage(harness, ApiPage, roster, actions) {
  return harness.render(harness.React.createElement(ApiPage, { roster, actions, Section, Row }))
}

test('API page edits limits of an existing token', async () => {
  const { harness, ApiPage } = await load()
  const calls = []
  const actions = {
    apiSet: patch => { calls.push(['apiSet', patch]); return Promise.resolve(patch) },
    apiTokenCreate: () => Promise.resolve(null),
    apiTokenUpdate: (keyId, patch) => { calls.push(['apiTokenUpdate', keyId, patch]); return Promise.resolve({ keyId, ...patch }) },
    apiTokenRevoke: () => Promise.resolve(true),
    apiAudit: () => Promise.resolve({ entries: [], total: 0 }),
    apiAuditClear: () => Promise.resolve(true),
  }
  let tree = renderPage(harness, ApiPage, baseRoster, actions)
  const tokenText = textOf(tree)
  assert.ok(tokenText.includes('Max concurrent runs: 8'))
  assert.ok(tokenText.includes('Requests / min: 120'))

  const edit = button(tree, 'Edit limits')
  assert.ok(edit)
  edit.props.onClick()
  tree = renderPage(harness, ApiPage, baseRoster, actions)
  const form = find(tree, node => node.props?.className === 'bt-api-form bt-api-token-limits-form')
  assert.ok(form)
  const inputs = findAll(form, node => node.type === 'input')
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].props.value, '8')
  assert.equal(inputs[1].props.value, '120')
  inputs[0].props.onChange({ target: { value: '12' } })
  inputs[1].props.onChange({ target: { value: '' } })
  tree = renderPage(harness, ApiPage, baseRoster, actions)
  const save = button(find(tree, node => node.props?.className === 'bt-api-form bt-api-token-limits-form'), 'Save')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await tick()
  assert.deepEqual(calls, [['apiTokenUpdate', 'k1', { maxConcurrentRuns: 12, rateLimitPerMin: null }]])
  harness.unmount()
})

test('API page saves default limits for tokens without overrides', async () => {
  const { harness, ApiPage } = await load()
  const calls = []
  const actions = {
    apiSet: patch => { calls.push(['apiSet', patch]); return Promise.resolve(patch) },
    apiTokenCreate: () => Promise.resolve(null),
    apiTokenUpdate: () => Promise.resolve(null),
    apiTokenRevoke: () => Promise.resolve(true),
    apiAudit: () => Promise.resolve({ entries: [], total: 0 }),
    apiAuditClear: () => Promise.resolve(true),
  }
  const roster = { ...baseRoster, api: { ...baseRoster.api, tokens: [] } }
  let tree = renderPage(harness, ApiPage, roster, actions)
  const row = find(tree, node => node.props?.['data-setting'] === 'api-default-limits')
  assert.ok(row)
  const inputs = findAll(row, node => node.type === 'input')
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].props.value, '4')
  assert.equal(inputs[1].props.value, '120')
  inputs[0].props.onChange({ target: { value: '8' } })
  inputs[1].props.onChange({ target: { value: '240' } })
  tree = renderPage(harness, ApiPage, roster, actions)
  const rowAfter = find(tree, node => node.props?.['data-setting'] === 'api-default-limits')
  const save = button(rowAfter, 'Save')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await tick()
  assert.deepEqual(calls, [['apiSet', { maxConcurrentRuns: 8, rateLimitPerMin: 240 }]])
  harness.unmount()
})
