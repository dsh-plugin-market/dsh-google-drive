#!/usr/bin/env node
/**
 * Self-check for the Google Drive tool server, for another computer.
 *
 *   node mcp/selftest.mjs                 # protocol only: initialize, tools/list
 *   node mcp/selftest.mjs --live          # also one real Drive call, using
 *                                         # DSH_GOOGLE_ACCESS_TOKEN from the env
 *
 * The protocol check starts this same server with a placeholder token, so it
 * needs no Google account: it proves the Node runtime can run the file and
 * that the MCP handshake and the tool catalog are intact. Exit code 0 means
 * the tool layer itself is healthy; a non-zero exit names the failing step.
 */
import { spawn } from 'node:child_process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const SERVER = fileURLToPath(new URL('./tools.mjs', import.meta.url))
const live = process.argv.includes('--live')
const token = process.env.DSH_GOOGLE_ACCESS_TOKEN || ''

if (live && token === '') {
  console.error('--live needs DSH_GOOGLE_ACCESS_TOKEN in the environment.')
  process.exit(2)
}

const child = spawn(process.execPath, [SERVER], {
  env: {
    ...process.env,
    // A placeholder is enough for the protocol check; a real token only for --live.
    DSH_GOOGLE_AUTH: 'oauth',
    DSH_GOOGLE_ACCESS_TOKEN: token === '' ? 'selftest-placeholder' : token,
    DSH_GOOGLE_READONLY: '1',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})

const replies = new Map()
const pending = new Map()
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  try {
    const message = JSON.parse(line)
    replies.set(message.id, message)
  } catch {
    // Ignore anything that is not a JSON-RPC reply; stderr carries diagnostics.
  }
})

let stderr = ''
child.stderr.on('data', (chunk) => { stderr += String(chunk) })

/** Send one request and wait for its reply. */
async function call(id, method, params, timeoutMs = 20000) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  const started = Date.now()
  while (!replies.has(id)) {
    if (Date.now() - started > timeoutMs) throw new Error(`${method} timed out after ${String(timeoutMs)} ms`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return replies.get(id)
}

/** Fail with a readable message and leave no process behind. */
function fail(step, detail) {
  console.error(`FAILED at ${step}: ${detail}`)
  if (stderr !== '') console.error(`server stderr:\n${stderr.slice(-1200)}`)
  child.kill()
  process.exit(1)
}

try {
  const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } })
  if (!init.result || !init.result.serverInfo) fail('initialize', JSON.stringify(init.error || init))
  console.log(`ok  initialize        protocol ${init.result.protocolVersion}, server ${init.result.serverInfo.name} ${init.result.serverInfo.version}`)

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)

  const list = await call(2, 'tools/list', {})
  const tools = (list.result && list.result.tools) || []
  if (tools.length === 0) fail('tools/list', 'the server listed no tools')
  console.log(`ok  tools/list        ${String(tools.length)} tools: ${tools.map((tool) => tool.name).join(', ')}`)

  if (live) {
    const search = await call(3, 'tools/call', { name: 'search', arguments: { pageSize: 3 } }, 30000)
    const text = search.result && search.result.content ? search.result.content[0].text : JSON.stringify(search.error)
    if (search.result && search.result.isError === true) fail('tools/call search', text)
    const parsed = JSON.parse(text)
    console.log(`ok  tools/call        search returned ${String(parsed.count)} file(s): ${parsed.files.map((file) => file.name).join(' | ')}`)
  }

  console.log(live ? 'PASS (protocol + live Drive call)' : 'PASS (protocol; add --live with a token to test Google access)')
  child.stdin.end()
  setTimeout(() => process.exit(0), 100)
} catch (error) {
  fail('unexpected', error instanceof Error ? error.message : String(error))
}
void pending
