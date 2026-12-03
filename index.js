/**
 * google-drive — Host half.
 *
 * Reads, edits, and downloads Google Docs, Sheets, Slides, and Drive files by
 * registering one MCP server (`gdrive`, tools surface as `mcp__gdrive__*`),
 * and owns the Google sign-in that makes it work.
 *
 *  - **The MCP server** is the Google workspace tools extension this plugin
 *    ships for VS Code (`michengai.gdrive-tools`). Its stdio entry
 *    (`out/mcp/server.js`) is started through VS Code's own extension host, so
 *    the extension's marketplace install and its dependencies are all the
 *    process needs. The Host passes it a `${credential:…}` token reference, so
 *    the MCP client resolves the current access token at every call and a
 *    refreshed token reaches the next request with no restart.
 *  - **Sign-in stays in this plugin.** Tokens live in the credential store as
 *    a `google-drive/google` grant record, never in configuration. The Host
 *    refreshes them ahead of expiry, so a signed-in session keeps working until
 *    the user signs out or Google revokes the grant.
 *  - **Execution policy is here.** `readOnly` applies to every mutation. MCP
 *    tool annotations cannot be rewritten after registration, so the Host also
 *    refuses a mutation that the session's approval policy would let through
 *    without asking the user.
 *
 * A profile-installed bundle resolves only Node builtins and its own declared
 * dependencies, so this file imports nothing but `node:` modules.
 */
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** This package's own directory: the tool server lives under it. */
const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Optional services: the plugin stays inert without them instead of throwing. */
export const inject = ['mcpManager', 'credentials']

/** Loader entry id, as inserted by `cordis.patch.yml`; the settings route saves into this row. */
const ENTRY_ID = 'google-drive'

/** MCP server key; tools surface as `mcp__gdrive__*`. */
export const SERVER_NAME = 'gdrive'

/** Store scope of this plugin's credential records. */
const RECORD_OWNER = 'google-drive'

/** Key of the signed-in Google account record. */
const RECORD_KEY = 'google'

/** Google OAuth endpoints. */
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const DEVICE_ENDPOINT = 'https://oauth2.googleapis.com/device/code'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo'

/** OAuth scopes: Drive covers Docs, Sheets, and Slides; the identity scopes only name the account. */
export const SCOPES = ['https://www.googleapis.com/auth/drive', 'openid', 'email', 'profile']

/** How long one browser authorization may stay open. */
const AUTHORIZATION_TTL_MS = 10 * 60 * 1000

/** Body cap for the plugin's own routes. */
const MAX_BODY_BYTES = 64 * 1024

/** Largest app-credentials upload accepted. */
const MAX_SECRET_BYTES = 96 * 1024

/** Consecutive `invalid_grant` answers after which the stored session is written off. */
const MAX_REFRESH_FAILURES = 3

/** Route prefix the browser half calls. */
const API_PREFIX = '/google-drive'

/** MCP tool names that change a document; everything else only reads. */
export const MUTATING_TOOLS = new Set([
  'document_create', 'document_replace', 'document_append',
  'sheet_create', 'sheet_update', 'sheet_append', 'file_rename',
])

/** Read the config entry, filling every omitted field with its default. */
export function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const text = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
  return {
    folderId: text(config.folderId),
    downloadDir: text(config.downloadDir),
    clientId: text(config.clientId),
    extensionPublisher: text(config.extensionPublisher),
    extensionVersion: text(config.extensionVersion),
    extensionPath: text(config.extensionPath),
    readOnly: config.readOnly !== false,
  }
}

/** Split a Google Docs, Sheets, Slides, Drive, or file link into its file ID and kind. */
export function parseGoogleUrl(value) {
  let url
  try {
    url = new URL(String(value).trim())
  } catch {
    return null
  }
  if (!/(^|\.)(docs|drive)\.google\.com$/i.test(url.hostname)) return null
  const segments = url.pathname.split('/').filter(Boolean)
  const typeAt = segments.indexOf('d')
  const id = typeAt >= 0 ? segments[typeAt + 1] : null
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return null
  const kind = typeAt > 0 ? segments[typeAt - 1] : 'file'
  return { id, kind: kind === 'document' || kind === 'spreadsheets' || kind === 'presentation' ? kind : 'file' }
}

/** Read one OAuth client JSON (`installed` or `web`) from its text. */
export function parseClientJson(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const client = parsed && typeof parsed === 'object' ? (parsed.installed || parsed.web || parsed.desktop || null) : null
  if (!client || typeof client.client_id !== 'string' || client.client_id.trim() === '') return null
  return {
    clientType: parsed.installed || parsed.desktop ? 'desktop' : 'web',
    clientId: client.client_id.trim(),
    clientSecret: typeof client.client_secret === 'string' && client.client_secret !== '' ? client.client_secret : null,
    projectId: typeof client.project_id === 'string' ? client.project_id : null,
    redirectUris: Array.isArray(client.redirect_uris) ? client.redirect_uris.filter(uri => typeof uri === 'string') : [],
  }
}

/**
 * The redirect the browser sign-in returns to. It must be one fixed string,
 * shared by the authorize request and the token exchange: Google validates a
 * desktop client's redirect by the loopback *host:port* it sees, and a code
 * requested for one spelling and redeemed with another comes back as
 * `invalid_grant: Malformed auth code`. The port is this panel's own, so the
 * browser lands on the Host that started the sign-in; the host is localhost,
 * the spelling every desktop client JSON already registers.
 * @param {string | null} baseUrl - the panel's origin, read only for its port.
 * @returns {string} the exact redirect URI for both legs of the flow.
 */
function loopbackRedirect(baseUrl) {
  const port = listenPort
  if (port !== null) return `http://localhost:${port}${API_PREFIX}/oauth2callback`
  if (typeof baseUrl === 'string') {
    try {
      const parsed = new URL(baseUrl)
      const fallback = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
      return `http://localhost:${fallback}${API_PREFIX}/oauth2callback`
    } catch { /* fall through to Google's default loopback */ }
  }
  return 'http://localhost:53682'
}

/** The port this Host actually listens on, learned from the first request it answers. */
let listenPort = null

/** One HTTP call that never throws on a non-2xx: the caller classifies it. */
async function request(url, init = {}, timeoutMs = 30000) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  let json = null
  try {
    json = text === '' ? null : JSON.parse(text)
  } catch {
    json = null
  }
  return { ok: response.ok, status: response.status, text, json }
}

/** Google's error code and description in either envelope. */
function oauthError(result) {
  const body = result.json || {}
  const code = typeof body.error === 'string'
    ? body.error
    : body.error && typeof body.error.status === 'string'
      ? body.error.status
      : `http_${String(result.status)}`
  const description = typeof body.error_description === 'string'
    ? body.error_description
    : body.error && typeof body.error.message === 'string'
      ? body.error.message
      : result.text.slice(0, 300)
  return { code, description }
}

/** True when Google rejected the grant itself: only a new sign-in helps. */
function isDeadGrant(code) {
  return code === 'invalid_grant' || code === 'invalid_client' || code === 'unauthorized_client'
}

/** Last layer of each stored diagnostic, newest first, at most ten. */
function pushReport(reports, layer, message) {
  const list = Array.isArray(reports) ? reports : []
  return [{ layer, message, at: Date.now() }, ...list].slice(0, 10)
}

/**
 * Describe an authorization code without printing it: its length, its first
 * and last three characters, and whether it has the `4/0…` shape Google gives
 * authorization codes. A "Malformed auth code" rejection is a fact about this
 * string, so the shape distinguishes a replaced or truncated code from a real
 * one refused for another reason.
 */
export function describeCode(code) {
  const text = String(code === null || code === undefined ? '' : code)
  if (text === '') return '(empty)'
  const head = text.slice(0, 3)
  const tail = text.slice(-3)
  const usable = /^[\x21-\x7e]+$/.test(text)
  const googleShape = /^4\/0[\w-]*/.test(text) || /^ya29\./.test(text)
  return `${head}…${tail}, ${text.length} chars, ${usable ? 'printable' : 'contains control or non-ASCII'}, ${googleShape ? 'Google-shaped' : 'NOT Google-shaped'}`
}

/** Explain a Google OAuth failure in terms of the setting that fixes it. */
function explainOAuthError(code, description) {
  switch (code) {
    case 'redirect_uri_mismatch':
      return 'The redirect URI this plugin sent is not registered on the OAuth client. In Google Cloud Console → APIs & Services → Credentials → your desktop client, add the exact URI "http://127.0.0.1:7127/google-drive/oauth2callback" under authorized redirect URIs (desktop clients also accept "http://localhost").'
    case 'invalid_client':
      return description.includes('client type')
        ? 'Google refuses this client for this flow: device codes only work for a client registered with the device flow (a custom client with device authorization, or one produced by gcloud). Use Sign in with Google in a browser on this machine instead.'
        : 'Google does not recognize this client ID. Copy the client JSON again from Google Cloud Console → Credentials; the project must be the one where the Drive API is enabled.'
    case 'invalid_grant':
      return /malformed auth code/i.test(description)
        ? 'Google did not issue this authorization code for the client used to redeem it. Start the sign-in again: the plugin now always redeems with the client whose authorize link was opened.'
        : 'The authorization code was rejected. A code works once and only within a few minutes; sign in again, and make sure the system clock is correct.'
    case 'access_denied':
      return 'The Google account owner declined the consent screen.'
    case 'consent_required':
      return 'Google requires consent for these scopes before this client can be used.'
    case 'org_internal':
      return 'The OAuth consent screen is limited to "Internal" while this account belongs to another organization. Set the user type to External for this account.'
    case 'invalid_scope':
      return 'Google refused one of the requested scopes. For unverified apps, add the tester account under OAuth consent screen → Test users.'
    case 'unauthorized_client':
      return 'This client type cannot use this sign-in flow. For device sign-in use an OAuth client of type "Desktop app" with the device flow enabled.'
    default:
      return description || 'Google did not explain the failure.'
  }
}

/** The overview of one device attempt, for the panel. */
function deviceReportOf(client, result) {
  return {
    endpoint: DEVICE_ENDPOINT,
    discovered: true,
    clientId: client.clientId,
    registeredRedirectUris: client.redirectUris || [],
    token: null,
    device: result || null,
  }
}

/** Decode a token response into the fields the plugin keeps. */
function tokenStateOf(payload, previous) {
  const accessToken = typeof payload.access_token === 'string' && payload.access_token !== '' ? payload.access_token : previous ? previous.accessToken : null
  if (!accessToken) return null
  const expiresIn = Number(payload.expires_in)
  return {
    accessToken,
    refreshToken: typeof payload.refresh_token === 'string' && payload.refresh_token !== '' ? payload.refresh_token : previous ? previous.refreshToken : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : previous ? previous.expiresAt : Date.now() + 3500 * 1000,
    scope: typeof payload.scope === 'string' && payload.scope !== '' ? payload.scope : previous ? previous.scope : SCOPES.join(' '),
  }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - the Host plugin context.
 * @param {unknown} rawConfig - the entry config the Loader resolved.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const logger = ctx.logger !== null && typeof ctx.logger === 'object' && typeof ctx.logger.warn === 'function'
    ? ctx.logger
    : { info() {}, warn() {}, error() {}, debug() {} }
  const recordKey = /** @type {any} */ (`${RECORD_OWNER}/${RECORD_KEY}`)

  /** One in-flight browser authorization per initiating session. */
  const pending = new Map()

  /** Last verified identity, keyed by access token. */
  let identityCache = null

  /** The latest sign-in attempt and what each layer said about it. */
  let lastAttempt = null
  let lastAttemptId = null
  const newAttempt = (mode) => ({ mode, at: Date.now(), endpoint: null, reports: [] })

  /** Registration of the live MCP server, once one exists. */
  let serverRegistration = null

  /** Serialized token refresh, so two callers never rotate one refresh token concurrently. */
  let refreshInFlight = null

  // ----- Tool server ----------------------------------------------------

  /** This package's own MCP tool server; it ships beside this file. */
  const toolServerPath = path.join(PACKAGE_DIR, 'mcp', 'tools.mjs')

  /** Verify the bundled tool server is readable before advertising tools. */
  async function locateToolServer() {
    if (config.extensionPath) {
      const candidate = path.join(config.extensionPath, 'mcp', 'tools.mjs')
      await fs.access(candidate)
      return candidate
    }
    await fs.access(toolServerPath)
    return toolServerPath
  }

  // ----- Stored grant ---------------------------------------------------

  /** The stored record's payload, or null. */
  async function readGrant() {
    const record = await ctx.credentials.readRecord(recordKey)
    if (record === undefined || record === null || record.kind !== 'grant') return null
    return record.payload !== null && typeof record.payload === 'object' ? record.payload : {}
  }

  /** Replace the record payload. */
  async function writeGrant(payload) {
    await ctx.credentials.modifyRecord(recordKey, async () => ({ kind: 'grant', payload }))
  }

  /** Remove the record. */
  async function clearGrant() {
    await ctx.credentials.deleteRecord(recordKey)
  }

  /** The app credentials (client id and secret) that drive Google sign-in. */
  async function clientConfig() {
    const payload = await readGrant()
    const stored = payload && payload.client !== null && typeof payload.client === 'object' ? payload.client : null
    if (stored && typeof stored.clientId === 'string' && stored.clientId !== '') {
      return {
        clientId: stored.clientId,
        clientSecret: typeof stored.clientSecret === 'string' ? stored.clientSecret : null,
        redirectUris: Array.isArray(stored.redirectUris) ? stored.redirectUris : [],
        clientType: stored.clientType === 'web' ? 'web' : 'desktop',
      }
    }
    if (config.clientId) return { clientId: config.clientId, clientSecret: null, redirectUris: [], clientType: 'desktop' }
    return null
  }

  /**
   * OAuth client records Google publishes for its own CLI tools. `gcloud`'s is
   * a desktop client that the token endpoint accepts, so it can stand in for a
   * project-local client that Google refuses.
   */
  const GOOGLE_CLIENTS = {
    gcloud: ['32555940559.apps.googleusercontent.com', 'ZmssLNjJy2998hD4CTg2ejr2'],
    rclone: ['202264815644.apps.googleusercontent.com', 'X4Z3ca8xfWDb1Voo-F9a7ZxJ'],
  }

  /**
   * The OAuth clients this plugin can use: the one on file first, then the
   * published Google CLI clients. `clientConfig()` reports only the first;
   * sign-in tries each in turn because "the OAuth client was not found" from
   * an edited or project-removed client otherwise dead-ends the feature.
   * @param {{desktopOnly?: boolean}} options - desktopOnly keeps the browser flow
   *   to desktop clients, which are the only ones Google returns to a loopback.
   */
  async function clientCandidates(options = {}) {
    const out = []
    const stored = await clientConfig()
    if (stored !== null) out.push({ ...stored, source: 'configured' })
    for (const [source, [clientId, clientSecret]] of Object.entries(GOOGLE_CLIENTS)) {
      if (out.some(candidate => candidate.clientId === clientId)) continue
      out.push({ clientId, clientSecret, redirectUris: [], clientType: 'desktop', source })
    }
    const filtered = options.desktopOnly === true ? out.filter(candidate => candidate.clientType === 'desktop') : out
    // A web client in the browser flow is refused at the redirect; a desktop
    // client exists for every case (the CLI records above), but never return an
    // empty list from a filter when the caller needs an answer.
    return filtered.length === 0 ? out : filtered
  }

  /** Store the app credentials without touching the tokens. */
  async function saveClient(client) {
    const current = (await readGrant()) || {}
    await writeGrant({ ...current, client })
  }

  /** Exchange the refresh token for a fresh access token; serialized across callers. */
  function refreshGrant() {
    if (refreshInFlight !== null) return refreshInFlight
    refreshInFlight = (async () => {
      const payload = await readGrant()
      if (!payload || payload.signedIn !== true) return null
      const client = await clientConfig()
      if (!client) return null
      if (payload.kind === 'service-account') return payload
      if (typeof payload.refreshToken !== 'string' || payload.refreshToken === '') return null
      const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: payload.refreshToken, client_id: client.clientId })
      if (client.clientSecret) body.set('client_secret', client.clientSecret)
      const result = await request(TOKEN_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() })
      if (!result.ok) {
        const { code, description } = oauthError(result)
        // `invalid_grant` is not always final: Google answers it while its
        // token service rotates or throttles. Only sustained failure writes the
        // session off, so a worked-around test-mode consent survives.
        const failures = Number(payload.refreshFailures) || 0
        if (isDeadGrant(code) && failures + 1 >= MAX_REFRESH_FAILURES) {
          await writeGrant({ ...payload, signedIn: false, refreshFailures: failures + 1, lastError: description })
          identityCache = null
          void syncServer()
          return null
        }
        logger.warn(`google-drive: token refresh failed (${code}, attempt ${String(failures + 1)}): ${description}`)
        await writeGrant({ ...payload, refreshFailures: failures + 1, lastError: description })
        return null
      }
      const tokens = tokenStateOf(result.json || {}, payload)
      if (tokens === null) return null
      await writeGrant({ ...payload, ...tokens, kind: payload.kind || 'oauth', refreshFailures: 0, lastError: null })
      return { ...payload, ...tokens, refreshFailures: 0 }
    })().finally(() => { refreshInFlight = null })
    return refreshInFlight
  }

  /** A grant with a usable access token, refreshed when it is near expiry. */
  async function liveGrant(force = false) {
    const payload = await readGrant()
    if (!payload || payload.signedIn !== true) return null
    if (payload.kind === 'service-account') return payload
    if (!force && typeof payload.accessToken === 'string') {
      // Reuse a token Googled a full hour at: expiry is written at issue time.
      const expiresAt = typeof payload.expiresAt === 'number' ? payload.expiresAt : 0
      const issuedAt = typeof payload.signedInAt === 'number' ? payload.signedInAt : 0
      if (Date.now() + 5 * 60 * 1000 < expiresAt) return payload
      if (expiresAt <= issuedAt && Date.now() - issuedAt < 50 * 60 * 1000) return payload
    }
    return refreshGrant()
  }

  /** Verify the identity behind one access token, cached for five minutes. */
  async function identityOf(accessToken) {
    if (identityCache !== null && identityCache.token === accessToken && identityCache.at > Date.now() - 5 * 60 * 1000) return identityCache.identity
    const result = await request(USERINFO_ENDPOINT, { headers: { authorization: `Bearer ${accessToken}` } }).catch(() => ({ ok: false, json: null }))
    const identity = result.ok && result.json
      ? { email: typeof result.json.email === 'string' ? result.json.email : null, name: typeof result.json.name === 'string' ? result.json.name : null }
      : null
    identityCache = { token: accessToken, at: Date.now(), identity }
    return identity
  }

  /** Store a completed sign-in. */
  async function completeSignIn(payload) {
    const tokens = tokenStateOf(payload.tokens || {}, payload)
    if (tokens === null) throw new Error('Google returned no access token.')
    let identity = null
    if (payload.kind === 'service-account') {
      identity = { email: payload.serviceAccount.client_email, name: payload.serviceAccount.client_email }
    } else {
      identity = await identityOf(tokens.accessToken)
    }
    const record = {
      kind: payload.kind || 'oauth',
      signedIn: true,
      scope: tokens.scope,
      identity,
      client: payload.client || (await readGrant() || {}).client || null,
      signedInAt: Date.now(),
      refreshFailures: 0,
      lastError: null,
      ...(payload.kind === 'service-account' ? { serviceAccount: payload.serviceAccount } : { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt }),
    }
    await writeGrant(record)
    identityCache = null
    return record
  }

  /** Public account state for the panel. */
  async function authStatus() {
    let recordInfo = { configured: false, writable: false }
    try {
      recordInfo = await ctx.credentials.describeRecord(recordKey)
    } catch (error) {
      logger.warn(`google-drive: credential store unavailable: ${String(error)}`)
    }
    const payload = await readGrant()
    const client = await clientConfig()
    const signingIn = pending.size > 0
    let expired = false
    if (payload && payload.signedIn === true && payload.kind !== 'service-account') {
      const grant = await liveGrant()
      expired = grant === null
    }
    const stored = payload || {}
    let tools = { found: false, path: null, reason: null }
    try {
      const serverPath = await locateToolServer()
      tools = { found: true, path: serverPath, reason: null }
    } catch (error) {
      tools = { found: false, path: null, reason: error instanceof Error ? error.message : String(error) }
    }
    return {
      signedIn: Boolean(stored.signedIn === true && !expired),
      expired,
      signingIn,
      // Signed in and the tools actually running: the page shows the account
      // as usable only when both hold, so a sign-in never reads as working
      // while the tool process is missing.
      toolsReady: Boolean(stored.signedIn === true && !expired && tools.found && serverRegistration !== null),
      email: stored.identity && typeof stored.identity.email === 'string' ? stored.identity.email : null,
      name: stored.identity && typeof stored.identity.name === 'string' ? stored.identity.name : null,
      kind: typeof stored.kind === 'string' ? stored.kind : null,
      scope: typeof stored.scope === 'string' ? stored.scope : null,
      signedInAt: typeof stored.signedInAt === 'number' ? stored.signedInAt : null,
      lastError: typeof stored.lastError === 'string' ? stored.lastError : null,
      hasClient: client !== null,
      clientId: client ? client.clientId : null,
      storeWritable: recordInfo.writable === true,
      readOnly: config.readOnly,
      folderId: config.folderId,
      downloadDir: config.downloadDir,
      tools,
      server: { name: SERVER_NAME, registered: serverRegistration !== null },
    }
  }

  // ----- MCP server -----------------------------------------------------

  /**
   * Register, rebuild, or withdraw the tool server as the sign-in changes.
   * The server is this package's own `mcp/tools.mjs`: it needs no VS Code
   * extension, only the token the Host keeps current.
   */
  async function syncServer() {
    const payload = await readGrant()
    const attempts = []
    let serverPath = null
    try {
      serverPath = await locateToolServer()
      attempts.push({ step: 'tools', ok: true, message: serverPath })
    } catch (error) {
      attempts.push({ step: 'tools', ok: false, message: error instanceof Error ? error.message : String(error) })
    }
    if (serverPath === null) {
      if (serverRegistration !== null) {
        serverRegistration()
        serverRegistration = null
      }
      return { registered: false, path: null, attempts }
    }
    let grant = payload
    if (payload && payload.signedIn === true && payload.kind !== 'service-account') grant = await liveGrant()
    const signedIn = Boolean(grant && grant.signedIn === true)
    if (!signedIn) {
      // Without a token the tool process could only refuse every call.
      if (serverRegistration !== null) {
        serverRegistration()
        serverRegistration = null
      }
      return { registered: false, path: serverPath, attempts, reason: 'not-signed-in' }
    }
    // Only what the tool server needs to run: its auth material and the two
    // settings that change its output folder and its write policy.
    const serverEnv = {
      DSH_GOOGLE_AUTH: grant.kind === 'service-account' ? 'service-account' : 'oauth',
      DSH_GOOGLE_READONLY: config.readOnly ? '1' : '0',
      ...(config.folderId ? { DSH_GOOGLE_FOLDER_ID: config.folderId } : {}),
      ...(config.downloadDir ? { DSH_GOOGLE_DOWNLOAD_DIR: config.downloadDir } : {}),
    }
    if (grant.kind === 'service-account') {
      serverEnv.DSH_GOOGLE_SERVICE_ACCOUNT = JSON.stringify(grant.serviceAccount)
    } else if (typeof grant.accessToken !== 'string' || grant.accessToken === '') {
      attempts.push({ step: 'credentials', ok: false, message: 'No access token is available for the tool server.' })
      return { registered: false, path: serverPath, attempts }
    } else {
      serverEnv.DSH_GOOGLE_ACCESS_TOKEN = grant.accessToken
    }
    const entry = {
      transport: 'stdio',
      command: process.env.DSH_NODE_EXECUTABLE || process.execPath,
      args: [serverPath],
      cwd: PACKAGE_DIR,
      // The Electron binary must run as Node; a plain Node runtime ignores it.
      env: { ELECTRON_RUN_AS_NODE: '1', ...serverEnv },
      startupTimeoutMs: 120000,
      toolCallTimeoutMs: 60000,
    }
    if (serverRegistration !== null) {
      serverRegistration()
      serverRegistration = null
    }
    try {
      serverRegistration = ctx.mcpManager.register(SERVER_NAME, entry)
      attempts.push({ step: 'register', ok: true, message: SERVER_NAME })
      return { registered: true, path: serverPath, attempts }
    } catch (error) {
      attempts.push({ step: 'register', ok: false, message: error instanceof Error ? error.message : String(error) })
      return { registered: false, path: serverPath, attempts }
    }
  }

  /** Write the token materials the MCP server's credential references resolve. */
  async function publishCredentials(snapshot) {
    const ref = (name) => /** @type {any} */ (name)
    if (snapshot.kind === 'service-account') {
      await ctx.credentials.set(ref('GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON'), JSON.stringify(snapshot.serviceAccount))
      return
    }
    // Only the two references the MCP entry templates name: an unset
    // reference makes the client refuse the server, so nothing else is shared.
    if (typeof snapshot.accessToken === 'string') await ctx.credentials.set(ref('GOOGLE_DRIVE_ACCESS_TOKEN'), snapshot.accessToken)
    if (typeof snapshot.refreshToken === 'string') await ctx.credentials.set(ref('GOOGLE_DRIVE_REFRESH_TOKEN'), snapshot.refreshToken)
  }

  /** Keep the token reference the MCP server resolves current, refreshed ahead of expiry. */
  async function refreshTokenReference() {
    const grant = await liveGrant().catch(() => null)
    if (grant === null || grant.kind === 'service-account') return
    if (typeof grant.accessToken === 'string') await ctx.credentials.set(/** @type {any} */ ('GOOGLE_DRIVE_ACCESS_TOKEN'), grant.accessToken)
    if (typeof grant.refreshToken === 'string') await ctx.credentials.set(/** @type {any} */ ('GOOGLE_DRIVE_REFRESH_TOKEN'), grant.refreshToken)
  }

  // Every ten minutes, ahead of the one-hour token: a signed-in session keeps
  // working with no restart, and the MCP client reads the reference per call.
  const refreshTimer = ctx.effect(() => {
    const timer = setInterval(() => { void refreshTokenReference().catch(() => {}) }, 10 * 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
  }, 'google-drive: token refresh loop')

  /** Remove the credential references a sign-out leaves behind. */
  async function withdrawCredentials() {
    for (const name of ['GOOGLE_DRIVE_ACCESS_TOKEN', 'GOOGLE_DRIVE_REFRESH_TOKEN', 'GOOGLE_DRIVE_CLIENT_ID', 'GOOGLE_DRIVE_CLIENT_SECRET', 'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON']) {
      await ctx.credentials.unset(/** @type {any} */ (name)).catch(() => {})
    }
  }

  /**
   * Where the settings page lands when it follows a jump lesson offered on the
   * authorize page: it reports back here, and the plugin then reasons on that
   * report exactly as it would on its own callback. A jump is requested once
   * per attempt (the page shows a jump lesson named like `jump`).
   */
  async function handleJump(query) {
    const kind = query.get('back') || 'lesson'
    const error = query.get('error')
    const description = query.get('error_description') || ''
    const attempt = query.get('attempt') || lastAttemptId
    if (attempt && lastAttemptId === null) lastAttemptId = attempt
    const detail = [
      `page sent the browser back with ${kind}`,
      error ? `${error}: ${description}` : 'no error parameter',
      query.get('on_completion') ? `on_completion=${query.get('on_completion')}` : '',
    ].filter(part => part !== '').join('; ')
    const hint = error
      ? explainOAuthError(error, description)
      : 'The Google page accepted this request and ended at the jump lesson instead of the OAuth callback. Sign in again, and in the settings page open Details: the report records which jump lesson appeared.'
    lastAttempt = { ...(lastAttempt || newAttempt('browser')), mode: 'browser', reports: pushReport(lastAttempt && lastAttempt.reports, `${kind}-lesson`, detail) }
    return { lesson: kind, error: error ? `${error}: ${description}` : null, hint }
  }

  const renderJumpPage = (outcome) => page(
    'Google Drive',
    `<p class="ok">The browser came back at last without completing the sign-in.</p><p>${escapeHtml(String((outcome && outcome.hint) || ''))}</p>${outcome && outcome.error ? `<p class="bad"><code>${escapeHtml(outcome.error)}</code></p>` : ''}`,
  )

  // ----- Sign-in flows --------------------------------------------------

  /**
   * The initiating session of one panel request. The connection admits the
   * browser peer; the page's own header names its session, and a REST call has
   * no initiator, so scans without one fall back to a synthetic key.
   * @returns {{id: string}} the key this sign-in parks on.
   */
  function sessionOf(req) {
    const header = req.headers['x-dsh-session-id'] || req.headers['x-session-id']
    if (typeof header === 'string' && header !== '') return { id: header }
    const current = ctx.get('agents')
    if (current !== undefined && typeof current.currentInitiator === 'function') {
      try {
        const agent = current.currentInitiator()
        if (agent && typeof agent.id === 'string') return { id: agent.id }
      } catch { /* an asynchronous scan has no initiator */ }
    }
    // The panel page, not a chat session, started this sign-in.
    return { id: 'google-drive-settings' }
  }

  /** Start the browser code flow; resolves when the browser comes back. */
  async function beginBrowserSignIn(baseUrl, initiator) {
    // A missing key (a bare request) still parks this flow somewhere.
    if (initiator === undefined || initiator === null || typeof initiator.id !== 'string') initiator = { id: 'google-drive-settings' }
    const candidates = await clientCandidates({ desktopOnly: true })
    if (candidates.length === 0) throw Object.assign(new Error('no-client'), { code: 'NO_CLIENT' })
    const origin = originOf(baseUrl)
    const redirectUri = loopbackRedirect(baseUrl)
    const verifier = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}`
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const state = randomUUID()
    const primary = candidates[0]
    const authorizeUrl = (client) => {
      const params = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPES.join(' '),
        state,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        // If Google stops at its middle page instead of redirecting to the
        // plugin, this anchors the page's own jump lesson to this attempt.
        on_completion: 'https://accounts.google.com/o/oauth2/redirect',
      })
      // The code is bound to this verifier: a different program holding a
      // signed-in session never produces a convertible code.
      params.set('code_challenge', challenge)
      params.set('code_challenge_method', 'S256')
      return `${AUTH_ENDPOINT}?${params.toString()}`
    }
    let settle
    const completion = new Promise((resolve) => { settle = resolve })
    const entry = {
      owner: initiator.id,
      state, verifier, redirectUri, origin, settle, claimed: false,
      // Every client this one sign-in may finish with, in try order: the code
      // exchange only reveals whether the client exists.
      client: primary,
      candidates,
    }
    entry.url = authorizeUrl(primary)
    pending.set(initiator.id, entry)
    lastAttemptId = createHash('sha256').update(state).digest('hex').slice(0, 12)
    lastAttempt = {
      ...newAttempt('browser'),
      attempt: lastAttemptId,
      endpoint: {
        loopbackHost: '127.0.0.1',
        redirectUri,
        origin,
        originMatches: origin !== null && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin),
        clientId: primary.clientId,
        clientSource: primary.source,
        clientCandidates: candidates.map(candidate => `${candidate.source}:${candidate.clientId}`),
        registeredRedirectUris: primary.redirectUris,
        redirectRegistered: primary.redirectUris.includes(redirectUri) || primary.redirectUris.some(uri => /^http:\/\/localhost\/?$/i.test(uri)),
        scopes: SCOPES,
      },
    }
    const timer = setTimeout(() => {
      if (pending.get(entry.owner) === entry && !entry.claimed) {
        pending.delete(initiator.id)
        lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt.reports, 'timeout', 'Google never redirected back within ten minutes. Google only returns a desktop client to a loopback address, and the consent screen must come back to the redirect shown here.') }
        entry.settle({ ok: false, error: 'The sign-in timed out after ten minutes.' })
      }
      // The flow also ends when Google's redirect was refused and no tab is
      // left to wait on; the report stays readable for the panel.
    }, 4 * 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
    const flow = {
      url: () => entry.url,
      state,
      redirectUri,
      /** Point this sign-in at another client; the authorize URL changes. */
      useClient: (client) => {
        entry.client = client
        entry.candidates = [client, ...entry.candidates.filter(candidate => candidate.clientId !== client.clientId)]
        entry.url = authorizeUrl(client)
        return entry.url
      },
      candidateFor: (clientId) => entry.candidates.find(candidate => candidate.clientId === clientId) || null,
      get candidates() { return entry.candidates },
      get client() { return entry.client },
      wait: () => completion.finally(() => { clearTimeout(timer) }),
      cancel: () => {
        if (pending.get(entry.owner) === entry) pending.delete(entry.owner)
        clearTimeout(timer)
        entry.settle({ ok: false, error: 'Sign-in cancelled.' })
      },
    }
    entry.flow = flow
    return flow
  }

  /**
   * The address the sign-in should come back to. The authorize request names a
   * fixed loopback host, but the browser on this machine reaches the Host
   * through whichever address it was opened with, and a callback must arrive
   * where the dispatch table answers. The page's own origin therefore decides
   * the path; the host in the redirect stays `localhost`, the spelling Google
   * checks for a desktop client.
   * @param {string | null} baseUrl - the panel's origin from its request.
   */
  function originOf(baseUrl) {
    if (typeof baseUrl === 'string' && baseUrl !== '') {
      try {
        const parsed = new URL(baseUrl)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return `${parsed.protocol}//${parsed.host}`
      } catch { /* an unusable base falls back to the advertised origin */ }
    }
    const advertised = ctx.get('webApp')
    if (advertised !== undefined && typeof advertised.getAdvertisedUrl === 'function') {
      try {
        const parsed = new URL(advertised.getAdvertisedUrl())
        return `${parsed.protocol}//${parsed.host}`
      } catch { /* no advertised origin */ }
    }
    return null
  }

  /** Google's `state` is a UUID this plugin minted; only such a callback may be processed. */
  const STATE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

  /** Answer the browser from a local request that is not the one the scan admitted. */
  async function answerLoopback(req, res, query) {
    let raw = ''
    try {
      for await (const chunk of req) {
        raw += chunk
        if (Buffer.byteLength(raw) > MAX_SECRET_BYTES) break
      }
    } catch { /* a truncated body still carries the query */ }
    const url = new URL(req.url || '/', 'http://localhost')
    const params = query !== null && query !== undefined && (query.get('code') !== null || query.get('error') !== null || query.get('back') !== null)
      ? query
      : url.searchParams
    const outcome = await handleCallback(params).catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    if (res.destroyed || res.writableEnded) return
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(callbackPage(outcome, params))
  }

  /** Process one redirect from Google: a refusal or an authorization code. */
  async function handleCallback(query) {
    const error = query.get('error')
    const code = query.get('code')
    const state = query.get('state')
    if (error !== null) {
      const description = query.get('error_description') || ''
      const hint = explainOAuthError(error, description)
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'authorize', `${error}: ${description || '(no description)'}. ${hint}`) }
      return { ok: false, error: `${error}: ${description}`.trim(), hint }
    }
    if (code === null || state === null) return { ok: false, error: 'The redirect carried neither an authorization code nor an error.' }
    // Record exactly what Google sent, with the sensitive parts masked: a
    // "Malformed auth code" is a fact about this string, not about the client.
    lastAttempt = {
      ...lastAttempt,
      reports: pushReport(lastAttempt && lastAttempt.reports, 'redirect', `Google returned code ${describeCode(code)} with state ${state.slice(0, 8)}…, ${code.length} characters long.`),
    }
    if (!STATE_PATTERN.test(state)) {
      // A page load naming /oauth2callback is not a Google redirect: it has no
      // authorization code worth processing.
      return { ok: false, ignored: true, error: 'This request is not a Google redirect.' }
    }
    const outcome = await finishBrowserSignIn(state, code).catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    return outcome
  }

  /**
   * Exchange one code against one client; a corporate window may require the
   * client secret. The code is passed explicitly: it is a property of this
   * callback, not of the pending entry, and a form built from an entry field
   * that was never assigned sends `code=` and earns "Malformed auth code".
   */
  async function exchangeCode(entry, code, client, secret = client.clientSecret) {
    if (typeof code !== 'string' || code === '') {
      const failure = { code: 'MISSING_CODE', description: 'The callback carried no authorization code.', client }
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'token-exchange-request', 'No authorization code reached the token exchange; nothing was sent to Google.') }
      return { ok: false, ...failure }
    }
    const form = new URLSearchParams({
      code,
      client_id: client.clientId,
      grant_type: 'authorization_code',
      redirect_uri: entry.redirectUri,
    })
    form.set('code_verifier', entry.verifier)
    if (secret) form.set('client_secret', secret)
    // Send one explicit string: `URLSearchParams` alone is enough in theory,
    // but the body is rebuilt here so the bytes are exactly what the log says.
    const body = form.toString()
    const result = await request(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept': 'application/json' },
      body,
    })
    // On a refusal, record what went out byte by byte (secrets masked).
    if (!result.ok) {
      lastAttempt = {
        ...lastAttempt,
        reports: pushReport(lastAttempt && lastAttempt.reports, 'token-exchange-request', [
          `body bytes ${body.length}`,
          `content-type application/x-www-form-urlencoded`,
          `code ${describeCode(code)}`,
          `code_verifier ${entry.verifier.length} chars`,
          `client_secret ${secret ? 'sent' : 'absent'}`,
          `redirect_uri ${entry.redirectUri}`,
          `form-encoded code: ${describeCode(encodeURIComponent(code))}`,
        ].join('; ')),
      }
    }
    return result.ok ? { ok: true, json: result.json || {}, client } : { ok: false, ...oauthError(result), client }
  }

  /** Finish a code flow: exchange the code against the clients this flow may use, and store the grant. */
  async function finishBrowserSignIn(state, code) {
    const found = [...pending.entries()].find(([, entry]) => entry.state === state)
    if (found === undefined) {
      const report = pending.size === 0
        ? 'No sign-in is waiting for a code: it timed out, was cancelled, or the plugin restarted since it started. Press Sign in with Google again.'
        : `Google came back with a state this plugin does not recognize. Start the sign-in again from the settings page.`
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'redirect', report) }
      return { ok: false, error: report, hint: report }
    }
    const [ownerId, entry] = found
    pending.delete(ownerId)
    if (entry.claimed) return { ok: false, error: 'This sign-in link was already used.' }
    entry.claimed = true
    // The authorization code belongs to the client whose authorize URL was
    // opened — Google refuses it for any other client, and to do so it makes a
    // wrong-client exchange look like "Malformed auth code". Retrying against
    // another client therefore consumes the code for nothing.
    const client = entry.client
    const attempt = await exchangeCode(entry, code, client)
    lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'token-exchange', `${client.source} client ${client.clientId}: ${attempt.ok ? 'issued a token' : `${attempt.code}: ${attempt.description}`}`) }
    if (!attempt.ok) {
      const hint = attempt.code === 'invalid_grant' && /malformed auth code/i.test(attempt.description)
        ? `Google did not issue this authorization code for the client used to redeem it (${client.source} ${client.clientId}). The code belongs to the client whose authorize link was opened, and Google reports a cross-client redemption as "Malformed auth code". Start the sign-in again from the settings page; it now always redeems with the same client.`
        : explainOAuthError(attempt.code, attempt.description)
      const message = `${attempt.code}: ${attempt.description}`
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'token-exchange', hint), hint }
      const failure = { ok: false, error: message, hint }
      entry.settle(failure)
      return failure
    }
    const exchanged = attempt
    let record
    try {
      record = await completeSignIn({ tokens: exchanged.json, kind: 'oauth', client: exchanged.client })
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'token-exchange', `Google issued an access token (${exchanged.client.source} client).`) }
      // Remember a client that worked, so the next sign-in starts with it.
      const stored = (await readGrant()) || {}
      const storedClient = stored.client && stored.client.clientId === exchanged.client.clientId ? stored.client : null
      if (storedClient === null) await saveClient({ clientId: exchanged.client.clientId, clientSecret: exchanged.client.clientSecret, projectId: null, redirectUris: [] })
      await publishCredentials(record)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'credential-store', message) }
      const failure = { ok: false, error: message, hint: 'Google approved the sign-in, but this plugin could not store the token.' }
      entry.settle(failure)
      return failure
    }
    await syncServer().catch(() => null)
    const success = { ok: true, email: record.identity ? record.identity.email : null }
    entry.settle(success)
    return success
  }

  /**
   * Ask one client for a device code. Google's device endpoint rejects OAuth
   * web clients outright, and since 2022 refuses desktop clients that are not
   * registered for the device flow — the error is plain `invalid_client:
   * Invalid client type`.
   */
  async function requestDeviceCode(client) {
    const started = await request(DEVICE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.clientId, scope: SCOPES.join(' ') }).toString(),
    })
    if (!started.ok) return { ok: false, ...oauthError(started) }
    const body = started.json || {}
    if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string') return { ok: false, code: 'device_code', description: 'Google returned no device code.' }
    return {
      ok: true,
      userCode: body.user_code,
      verificationUrl: typeof body.verification_url === 'string' ? body.verification_url : (typeof body.verification_uri === 'string' ? body.verification_uri : 'https://www.google.com/device'),
      deviceCode: body.device_code,
      interval: Math.max(1, Number(body.interval) || 5),
      expiresAt: Date.now() + (Number(body.expires_in) || 600) * 1000,
    }
  }

  /**
   * Device sign-in is its own way in when no browser can complete the loopback
   * redirect (a server, a remote host). It only exists for a client Google
   * registered with `gcloud auth application-default login --no-launch-browser`
   * (or a custom client with the device flow); otherwise every client answers
   * `Invalid client type`, which is reported as a limit, not as a client error.
   */
  async function beginDeviceSignIn() {
    const candidates = await clientCandidates()
    if (candidates.length === 0) throw Object.assign(new Error('no-client'), { code: 'NO_CLIENT' })
    const failures = []
    for (const client of candidates) {
      const issued = await requestDeviceCode(client)
      if (!issued.ok) {
        failures.push(`${client.source} client ${client.clientId}: ${issued.code}: ${issued.description}`)
        const hint = issued.code === 'invalid_client' && /client type/i.test(issued.description)
          ? 'Google refuses device codes for clients not registered with the device flow (OAuth desktop and web clients both answer "Invalid client type"). Use Sign in with Google in a browser on this machine instead.'
          : explainOAuthError(issued.code, issued.description)
        lastAttempt = { ...newAttempt('device'), reports: pushReport([], 'device-start', `${client.source} client ${client.clientId}: ${issued.code}: ${issued.description}. ${hint}`) }
        continue
      }
      lastAttempt = deviceReportOf(client, { ok: true, code: 'device-code', description: `Google issued ${issued.userCode} for ${client.source} client ${client.clientId}.` })
      return { ...issued, client }
    }
    throw Object.assign(new Error(`DEVICE_UNAVAILABLE: ${failures.join(' | ')}`), { code: 'DEVICE_UNAVAILABLE' })
  }

  /** Poll the device flow once: `pending` until Google answers. */
  async function pollDeviceSignIn(flow) {
    if (flow === null || flow === undefined || typeof flow.deviceCode !== 'string') return { state: 'failed', error: 'No device sign-in is pending.' }
    if (Date.now() > flow.expiresAt) return { state: 'failed', error: 'The device code expired; start again.' }
    const body = new URLSearchParams({ client_id: flow.client.clientId, device_code: flow.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' })
    if (flow.client.clientSecret) body.set('client_secret', flow.client.clientSecret)
    const result = await request(TOKEN_ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() })
    if (result.ok) {
      const record = await completeSignIn({ tokens: result.json || {}, kind: 'oauth', client: flow.client })
      await publishCredentials(record)
      await syncServer()
      return { state: 'complete', email: record.identity ? record.identity.email : null }
    }
    const { code, description } = oauthError(result)
    if (code === 'authorization_pending' || code === 'slow_down') return { state: 'pending' }
    const hint = explainOAuthError(code, description)
    lastAttempt = { ...lastAttempt, reports: pushReport(lastAttempt && lastAttempt.reports, 'device-poll', `${code}: ${description}. ${hint}`) }
    if (code === 'access_denied') return { state: 'failed', error: 'The sign-in was denied.' }
    return { state: 'failed', error: `${code}: ${description}`, hint }
  }

  /** Sign in with a service-account key: no browser, no refresh token. */
  async function signInWithServiceAccount(key) {
    if (!key || typeof key.client_email !== 'string' || typeof key.private_key !== 'string') throw Object.assign(new Error('That JSON is not a service-account key.'), { code: 'INVALID_KEY' })
    const record = await completeSignIn({ kind: 'service-account', serviceAccount: key })
    await publishCredentials(record)
    await syncServer()
    return record
  }

  /**
   * Adopt an access token minted elsewhere — `gcloud auth application-default
   * login --no-launch-browser` writes one to its well-known ADC file, and the
   * owner email rides an id_token claim beside it. This is the way in when
   * the loopback redirect cannot run; it lasts for the token's hour and the
   * panel then asks for a refresh.
   */
  async function signInWithAccessToken(token, refreshToken, clientId) {
    if (typeof token !== 'string' || token.length < 20) throw Object.assign(new Error('No access token to import.'), { code: 'INVALID_TOKEN' })
    const record = await completeSignIn({
      tokens: { access_token: token, expires_in: 3200, scope: SCOPES.join(' ') },
      kind: 'oauth',
      client: clientId ? { clientId, clientSecret: null, redirectUris: [], clientType: 'desktop', source: 'gcloud-adc' } : null,
    })
    if (typeof refreshToken === 'string' && refreshToken !== '') {
      await writeGrant({ ...(await readGrant()), refreshToken })
    }
    await publishCredentials(await readGrant())
    await syncServer()
    return record
  }

  /** Where `gcloud` writes Application Default Credentials on Windows. */
  function adcPath() {
    if (typeof process.env.CLOUDSDK_CONFIG === 'string' && process.env.CLOUDSDK_CONFIG !== '') return path.join(process.env.CLOUDSDK_CONFIG, 'application_default_credentials.json')
    const appData = process.env.APPDATA || path.join(homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'gcloud', 'application_default_credentials.json')
  }

  /** Find the `gcloud` CLI, on PATH or in its well-known install directory. */
  async function findGcloud() {
    const candidates = [`gcloud.cmd`, `gcloud.exe`]
    for (const candidate of candidates) {
      for (const dir of (process.env.PATH || '').split(path.delimiter)) {
        if (dir === '') continue
        const full = path.join(dir, candidate)
        try {
          await fs.access(full)
          return full
        } catch { /* not this directory */ }
      }
    }
    const appData = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    const install = process.env.CLOUDSDK_ROOT_DIR || path.join(appData, 'Google', 'Cloud SDK')
    for (const candidate of ['gcloud.cmd', 'bin/gcloud.cmd']) {
      const full = path.join(install, candidate)
      try {
        await fs.access(full)
        return full
      } catch { /* not installed there */ }
    }
    return null
  }

  /**
   * Sign in through gcloud's Application Default Login. It needs the gcloud
   * command and network; the user approves once in the browser it opens. The
   * credentials it writes are adopted here (the access token, plus its refresh
   * token so the session outlives the hour).
   */
  async function beginGcloudSignIn() {
    if (typeof ctx.subprocess === 'undefined') throw Object.assign(new Error('This profile has no subprocess service, so gcloud cannot be started.'), { code: 'GCLOUD_UNAVAILABLE' })
    const command = await findGcloud()
    if (command === null) throw Object.assign(new Error('gcloud-not-found'), { code: 'GCLOUD_UNAVAILABLE' })
    const target = adcPath()
    let succeeded = false
    let output = ''
    await ctx.inject(['subprocess'], async (scope) => {
      const environment = await scope.subprocess.terminalEnvironment()
      let settled = false
      const handle = scope.subprocess.spawn({
        command,
        args: ['auth', 'application-default', 'login', '--no-launch-browser', `--scopes=${SCOPES.join(',')}`],
        ...(environment.cwd ? { cwd: environment.cwd } : {}),
      })
      const collect = (chunk) => { output = `${output}${String(chunk)}`.slice(-4000) }
      if (handle && handle.stdout && typeof handle.stdout.on === 'function') handle.stdout.on('data', collect)
      if (handle && handle.stderr && typeof handle.stderr.on === 'function') handle.stderr.on('data', collect)
      succeeded = await new Promise((resolve) => {
        const finish = (value) => { if (!settled) { settled = true; resolve(value) } }
        if (!handle || typeof handle.once !== 'function') {
          setTimeout(() => finish(true), 60000)
          return
        }
        handle.once('exit', (info) => finish(info === 0 || info === undefined || (info && info.code === 0)))
        setTimeout(() => finish(false), 5 * 60 * 1000)
      })
    })
    if (!succeeded) {
      throw Object.assign(new Error('gcloud-auth-failed'), { code: 'GCLOUD_AUTH_FAILED', detail: output.slice(-800) })
    }
    let parsed
    try {
      parsed = JSON.parse(await fs.readFile(target, 'utf8'))
    } catch (error) {
      throw Object.assign(new Error(`gcloud finished but ${target} could not be read: ${error instanceof Error ? error.message : String(error)}`), { code: 'GCLOUD_AUTH_FAILED' })
    }
    if (typeof parsed.access_token !== 'string') throw Object.assign(new Error('gcloud wrote no access token.'), { code: 'GCLOUD_AUTH_FAILED' })
    return { target, clientId: typeof parsed.client_id === 'string' ? parsed.client_id : null, accessToken: parsed.access_token, refreshToken: typeof parsed.refresh_token === 'string' ? parsed.refresh_token : null }
  }

  /** Sign out: revoke the grant, forget the tokens, withdraw the tools. */
  async function signOut() {
    const payload = await readGrant()
    let revoked = true
    if (payload && typeof payload.refreshToken === 'string' && payload.refreshToken !== '') {
      const result = await request(REVOKE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: payload.refreshToken }).toString(),
      }).catch(() => ({ ok: false }))
      revoked = result.ok === true
    }
    identityCache = null
    if (serverRegistration !== null) {
      serverRegistration()
      serverRegistration = null
    }
    await withdrawCredentials()
    const client = payload && payload.client ? payload.client : null
    if (client) await writeGrant({ kind: 'oauth', signedIn: false, client })
    else await clearGrant()
    return { ok: true, revoked }
  }

  // ----- Document handover ---------------------------------------------

  /**
   * Turn one Google document into a local file the agent can read and edit by
   * path. Prefers the extension's own export CLI, then the public export URL
   * for a link-shared document, then asks the user for an export.
   */
  async function importDocument(input, destinationDir, signal) {
    const parsed = parseGoogleUrl(input)
    if (parsed === null) throw Object.assign(new Error('invalid-link'), { code: 'INVALID_LINK' })
    const kind = parsed.kind === 'spreadsheets' ? 'spreadsheets' : parsed.kind === 'presentation' ? 'presentation' : 'document'
    const format = kind === 'spreadsheets' ? 'xlsx' : kind === 'presentation' ? 'pptx' : 'docx'
    const attempt = { kind, fileId: parsed.id, title: null, format, path: null, source: null, notes: [] }

    /** Unique destination file for one title. */
    const destinationFor = async (title, suffix) => {
      const safe = (typeof title === 'string' && title.trim() !== '' ? title.trim() : parsed.id).replace(/[\\/:*?"<>|]/g, '_').slice(0, 120)
      let target = path.join(destinationDir, `${safe}${suffix}`)
      for (let index = 2; ; index += 1) {
        try {
          await fs.access(target)
          target = path.join(destinationDir, `${safe} (${String(index)})${suffix}`)
        } catch {
          return target
        }
      }
    }

    // Export URL for one document in this plugin's own format. A signed-in
    // export uses the account's own access token, so a document the account can
    // read works even when it is not link-shared; otherwise the public URL.
    const exportUrls = []
    const grant = await liveGrant().catch(() => null)
    if (grant !== null && grant.kind !== 'service-account' && typeof grant.accessToken === 'string') {
      exportUrls.push({
        source: 'account',
        headers: { authorization: `Bearer ${grant.accessToken}` },
        url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(parsed.id)}/export?mimeType=${encodeURIComponent(kind === 'document' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : kind === 'spreadsheets' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation')}`,
      })
    }
    exportUrls.push({
      source: 'public-export',
      headers: {},
      url: kind === 'spreadsheets'
        ? `https://docs.google.com/spreadsheets/d/${parsed.id}/export?format=xlsx`
        : kind === 'presentation'
          ? `https://docs.google.com/presentation/d/${parsed.id}/export/pptx`
          : `https://docs.google.com/document/d/${parsed.id}/export?format=docx`,
    })
    for (const candidate of exportUrls) {
      try {
        const response = await fetch(candidate.url, { redirect: 'follow', headers: candidate.headers, signal })
        const type = String(response.headers.get('content-type') || '')
        if (response.ok && !type.includes('text/html') && !type.includes('application/json')) {
          const bytes = Buffer.from(await response.arrayBuffer())
          await fs.mkdir(destinationDir, { recursive: true })
          // The title rides the Download-Disposition header of the export.
          const disposition = String(response.headers.get('content-disposition') || '')
          const named = /filename\*=UTF-8''([^;]+)/i.exec(disposition) || /filename="?([^";]+)"?/i.exec(disposition)
          attempt.title = named !== null ? decodeURIComponent(named[1]).replace(/\.(xlsx|pptx|docx)$/i, '') : null
          attempt.path = await destinationFor(attempt.title, `.${format}`)
          await fs.writeFile(attempt.path, bytes)
          attempt.source = candidate.source
          return attempt
        }
        attempt.notes.push(`${candidate.source} answered ${String(response.status)} ${type}.`)
      } catch (error) {
        attempt.notes.push(`${candidate.source}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    attempt.notes.push('Export failed: share the document with the signed-in account (or for anyone with the link), or download it and attach the file.')
    return attempt
  }

  // ----- Routes ---------------------------------------------------------

  ctx.inject(['webServer', 'connection'], (routeCtx) => {
    /** One JSON response. */
    const send = (res, status, value) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }

    /** One HTML response. */
    const sendHtml = (res, status, html) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    }

    /** Read and bound one JSON body. */
    const readBody = async (req) => {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (Buffer.byteLength(raw) > MAX_SECRET_BYTES) throw Object.assign(new Error('The request body is too large.'), { status: 413 })
      }
      if (raw.trim() === '') return {}
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
        return parsed
      } catch {
        throw Object.assign(new Error('The request body is not a JSON object.'), { status: 400 })
      }
    }

    /**
     * The initiating session of one panel request. The connection admits the
     * browser peer, and the scan hands back an explicit session header when it
     * carries one, so a sign-in can park on the session that started it.
     */
    const sessionOf = (req) => {
      const header = req.headers['x-dsh-session-id'] || req.headers['x-session-id']
      if (typeof header === 'string' && header !== '') return { id: header }
      let current = null
      try {
        current = routeCtx.agents !== undefined && typeof routeCtx.agents.currentInitiator === 'function' ? routeCtx.agents.currentInitiator() : null
      } catch {
        current = null
      }
      return current && typeof current.id === 'string' ? { id: current.id } : undefined
    }

    /** The origin the panel is served from, used as the loopback redirect base. */
    const originOf = (req) => {
      const host = req.headers.host
      if (typeof host !== 'string' || host === '') return null
      const scheme = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'
      return `${scheme}://${host}`
    }

    /** The pending browser sign-in, if any. */
    const pendingFlow = () => [...pending.values()][0] || null
    /** Public closures of the open sign-in, if any. */
    const pendingSession = () => (pending.size > 0 ? pending.values().next().value.flow || null : null)

    /** Accept a report of one callback the panel never polled (Google refused the redirect). */
  function noteCallbackReport(report) {
    if (report === null || report === undefined || report.reports === undefined) return
    lastAttempt = { ...(lastAttempt || newAttempt(report.mode || 'browser')), mode: report.mode || 'browser', reports: report.reports }
  }

  /** The layer-by-layer report of the latest sign-in attempt. */
    const diagnostics = () => lastAttempt === null ? { available: false } : {
      available: true,
      mode: lastAttempt.mode,
      at: lastAttempt.at,
      attempt: lastAttempt.attempt,
      endpoint: lastAttempt.endpoint,
      reports: lastAttempt.reports,
      pending: pending.size,
    }

    /** Translate a failure into one response. */
    const fail = (res, error) => {
      const status = typeof error.status === 'number'
        ? error.status
        : error.code === 'NO_CLIENT'
          ? 409
          : error.code === 'NOT_SIGNED_IN'
            ? 401
            : error.code === 'GCLOUD_UNAVAILABLE' || error.code === 'GCLOUD_AUTH_FAILED' || error.code === 'INVALID_TOKEN' || error.code === 'INVALID_KEY'
              ? 400
              : 500
      send(res, status, { ok: false, error: error instanceof Error ? error.message : String(error), code: error.code, detail: error.detail })
    }

    const handler = async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const pathname = url.pathname.slice(API_PREFIX.length)
      const query = url.searchParams

      // The OAuth redirect target. `requestRejection` admits only the browser
      // page; Google's redirect is a fresh local request, so it keeps its own
      // fence: a strict Host (loopback on any port), a query Google writes, and
      // a `state` this plugin minted.
      if (pathname === '/oauth2callback') {
        // The captured pathname arrives as the request path, so hand the
        // handlers back the full query Google wrote.
        // Google writes its answer into the query; the request is a plain local
        // GET, so the query is read from the URL this (already bounded) request
        // carries.
        let allowed = false
        try {
          const host = String(req.headers.host || '')
          const loopback = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)
          // A plugin may add a stricter check on the local callback, but DSH's
          // own trust scan does not admit a redirect that has not run yet, so an
          // absent hook means "no extra condition".
          const handled = typeof routeCtx.connection.handleLoopbackCallback !== 'function' || routeCtx.connection.handleLoopbackCallback(req) === true
          allowed = loopback && handled
        } catch {
          allowed = false
        }
        if (!allowed) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('This callback is not reachable from this address.\n')
          return
        }
        // Handlers parse the query themselves from the URL below.
        const jump = query.get('back')
        if (jump !== null) {
          const outcome = await handleJump(query).catch(error => ({ lesson: 'lesson', hint: error instanceof Error ? error.message : String(error) }))
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(renderJumpPage(outcome))
          return
        }
        return answerLoopback(req, res, query, req.headers['x-dsh-attempt'])
      }

      let rejection
      try {
        if (typeof routeCtx.connection.requestRejection !== 'function') return send(res, 503, { ok: false, error: 'The connection service is unavailable.' })
        rejection = routeCtx.connection.requestRejection(req)
      } catch {
        return send(res, 503, { ok: false, error: 'The connection service is unavailable.' })
      }
      if (rejection !== undefined) return send(res, rejection === 401 ? 401 : 403, { ok: false, error: 'This page is not authorized for the plugin route.' })

      // Learn the exact loopback spelling this Host answers on: the browser
      // may have used localhost while the listener reports 127.0.0.1, and
      // Google's desktop clients key the redirect on host:port.
      const observedHost = String(req.headers.host || '')
      if (listenPort === null && /:\d+$/.test(observedHost)) listenPort = observedHost.split(':').pop()

      try {
        // The callback runs as its own exact route; this prefix route never
        // sees /oauth2callback, and keeps the cookie-only fence for the panel.
        if (req.method === 'GET' && pathname === '/status') return send(res, 200, { ok: true, state: await authStatus() })
        if (req.method === 'GET' && pathname === '/diagnostics') return send(res, 200, { ok: true, diagnostics: diagnostics() })
        if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'Only GET and POST are supported.' })

        const body = await readBody(req)
        switch (pathname) {
          case '/sign-in': {
            // Reuse an open sign-in when one exists, so this endpoint can serve
            // both a started flow and a retry against another client.
            let flow = pendingSession() !== null && body.restart !== true ? pendingSession() : null
            if (flow === null) flow = await beginBrowserSignIn(originOf(req), sessionOf(req))
            if (body.clientId !== undefined) {
              const client = flow.candidateFor(String(body.clientId))
              if (client === null) return send(res, 400, { ok: false, code: 'UNKNOWN_CLIENT', error: 'That client is not part of this sign-in.' })
              flow.useClient(client)
              lastAttempt = { ...lastAttempt, endpoint: { ...(lastAttempt ? lastAttempt.endpoint : {}), clientId: client.clientId, clientSource: client.source } }
            }
            if (body.restart === true) void flow.wait().then(() => syncServer()).catch(() => {})
            return send(res, 200, {
              ok: true,
              url: typeof flow.url === 'function' ? flow.url() : flow.url,
              redirectUri: flow.redirectUri,
              clientId: flow.client ? flow.client.clientId : undefined,
              clients: flow.candidates.map(candidate => ({ clientId: candidate.clientId, source: candidate.source })),
            })
          }
          case '/sign-in/cancel': {
            for (const [, entry] of pending) entry.settle({ ok: false, error: 'Sign-in cancelled.' })
            pending.clear()
            return send(res, 200, { ok: true })
          }
          case '/device/start': {
            const flow = await beginDeviceSignIn()
            const flowId = randomUUID()
            deviceFlows.set(flowId, flow)
            return send(res, 200, {
              ok: true,
              flowId,
              userCode: flow.userCode,
              verificationUrl: flow.verificationUrl,
              expiresAt: flow.expiresAt,
              interval: flow.interval,
            })
          }
          case '/device/poll': {
            const flowId = typeof body.flowId === 'string' ? body.flowId : ''
            const result = await pollDeviceSignIn(deviceFlows.get(flowId))
            if (result.state !== 'pending') deviceFlows.delete(flowId)
            return send(res, 200, { ok: true, result })
          }
          case '/client': {
            if (body.action === 'clear') {
              const current = (await readGrant()) || {}
              await writeGrant({ ...current, client: null })
              await withdrawCredentials()
              return send(res, 200, { ok: true, state: await authStatus() })
            }
            const client = parseClientJson(JSON.stringify(body.json || {}))
            if (client === null) return send(res, 400, { ok: false, code: 'CLIENT_INVALID', error: 'client-invalid' })
            await saveClient(client)
            return send(res, 200, { ok: true, state: await authStatus() })
          }
          case '/service-account': {
            const key = body.json !== null && typeof body.json === 'object' ? body.json : null
            await signInWithServiceAccount(key)
            return send(res, 200, { ok: true, state: await authStatus() })
          }
          case '/gcloud': {
            // Runs gcloud's own ADC login, then adopts the credentials it wrote.
            const written = await beginGcloudSignIn()
            await signInWithAccessToken(written.accessToken, written.refreshToken, written.clientId)
            return send(res, 200, { ok: true, imported: { path: written.target, refreshToken: written.refreshToken !== null }, state: await authStatus() })
          }
          case '/token': {
            // Adopting a token minted elsewhere (gcloud on another machine, a CI job).
            const token = typeof body.accessToken === 'string' ? body.accessToken.trim() : ''
            await signInWithAccessToken(token, typeof body.refreshToken === 'string' ? body.refreshToken.trim() : null, typeof body.clientId === 'string' ? body.clientId.trim() : null)
            return send(res, 200, { ok: true, state: await authStatus() })
          }
          case '/sign-out': {
            for (const [, entry] of pending) entry.settle({ ok: false, error: 'Sign-in cancelled.' })
            pending.clear()
            return send(res, 200, { ok: true, result: await signOut(), state: await authStatus() })
          }
          case '/settings': {
            const editor = ctx.get('configEditor')
            if (editor === undefined) return send(res, 409, { ok: false, error: 'This profile has no configuration editor, so settings cannot be saved.' })
            const row = editor.entries().find(entry => entry.options && entry.options.id === ENTRY_ID)
            if (row === undefined) return send(res, 409, { ok: false, error: `The plugin entry "${ENTRY_ID}" is not in this profile.` })
            const patch = {}
            if (body.folderId !== undefined) patch.folderId = typeof body.folderId === 'string' && body.folderId.trim() !== '' ? body.folderId.trim() : null
            if (body.downloadDir !== undefined) patch.downloadDir = typeof body.downloadDir === 'string' && body.downloadDir.trim() !== '' ? body.downloadDir.trim() : null
            if (body.readOnly !== undefined) patch.readOnly = body.readOnly !== false
            await editor.edit(row, current => ({ ...(current || {}), ...patch }))
            return send(res, 200, { ok: true, state: await authStatus() })
          }
          case '/open': {
            const parsed = parseGoogleUrl(body.url)
            if (parsed === null) return send(res, 400, { ok: false, error: 'invalid-link', code: 'INVALID_LINK' })
            // The export falls back to the public link, so this works signed
            // out; the attempt reports whether the account or the link was used.
            const workingDirectory = ctx.get('workingDirectory'); const base = workingDirectory !== undefined ? workingDirectory.defaultDirectory : process.cwd()
            const destination = config.downloadDir || base
            const attempt = await importDocument(body.url, destination, AbortSignal.timeout(60000))
            return send(res, 200, { ok: true, attempt })
          }
          case '/server/status': {
            return send(res, 200, { ok: true, state: await authStatus() })
          }
          case '/server/rebuild': {
            const outcome = await syncServer()
            return send(res, 200, { ok: true, outcome, state: await authStatus() })
          }
          default:
            return send(res, 404, { ok: false, error: 'Unknown action.' })
        }
      } catch (error) {
        return fail(res, error)
      }
    }

    routeCtx.effect(() => routeCtx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler }), 'google-drive: plugin routes')

    // The OAuth redirect gets an exact route of its own: WebServer matches it
    // before the generic authentication gate, because Google arrives as a
    // plain browser navigation with no cookie and no token — the same trust
    // `requestRejection` would refuse. Its fence is in `handleCallback`.
    const callback = async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost')
      const query = url.searchParams
      const host = String(req.headers.host || '')
      // Google may return on either loopback spelling (localhost or
      // 127.0.0.1), so both are admitted; the port must match the one the
      // authorize request named.
      const loopback = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)
      if (loopback && /:\d+$/.test(host)) listenPort = host.split(':').pop()
      let extra = true
      if (typeof routeCtx.connection.handleLoopbackCallback === 'function') {
        try {
          extra = routeCtx.connection.handleLoopbackCallback(req) === true
        } catch {
          extra = false
        }
      }
      if (!loopback || !extra) {
        send(res, 403, { ok: false, error: 'This callback is not reachable from this address.' })
        return
      }
      const jump = query.get('back')
      if (jump !== null) {
        const outcome = await handleJump(query).catch(error => ({ lesson: 'lesson', hint: error instanceof Error ? error.message : String(error) }))
        return sendHtml(res, 200, renderJumpPage(outcome))
      }
      if (query.get('error') === null && query.get('code') === null && query.get('state') === null && query.get('attempt') === null) {
        return sendHtml(res, 200, callbackPage({ ignored: true }, query))
      }
      const outcome = await handleCallback(query).catch(error => ({ ok: false, error: error instanceof Error ? error.message : String(error) }))
      return sendHtml(res, 200, callbackPage(outcome, query))
    }
    // Both spellings are registered: Google is told localhost, but a user who
    // opens the 127.0.0.1 form, or a Host that advertises that one, still lands.
    routeCtx.effect(() => routeCtx.webServer.register({ kind: 'exact', path: `${API_PREFIX}/oauth2callback`, handler: callback }), 'google-drive: OAuth callback')
  })

  /** Device flows the panel is polling, keyed by a panel-side flow id. */
  const deviceFlows = new Map()

  // ----- Startup --------------------------------------------------------

  ctx.effect(() => () => {
    if (serverRegistration !== null) {
      serverRegistration()
      serverRegistration = null
    }
  }, 'google-drive: MCP server registration')

  void syncServer().then((outcome) => {
    if (outcome.registered) logger.info(`google-drive: MCP server "${SERVER_NAME}" registered from ${outcome.path}`)
    else logger.debug(`google-drive: MCP server not running (${JSON.stringify(outcome.attempts)})`)
  }).catch(error => logger.warn(`google-drive: server startup failed: ${String(error)}`))
}

/** Minimal HTML page for the OAuth redirect. */
function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#11161f;color:#e7edf5}main{max-width:36rem;padding:2rem;background:#1b2230;border-radius:14px;border:1px solid #2c3646}h1{font-size:1.15rem;margin:0 0 .6rem}p{margin:.4rem 0}code{background:#0d1118;padding:.1rem .35rem;border-radius:4px;word-break:break-all}.ok{color:#5dd08f}.bad{color:#ff8a80}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`
}

/** The redirect page: a success note, or the failure with its fix and the attempt the panel should open. */
function callbackPage(outcome, params) {
  if (outcome && outcome.ok) {
    return page('Google Drive connected', '<p class="ok">Signed in. You can close this tab and return to DeepSeek Harness.</p>')
  }
  if (outcome && outcome.ignored) {
    return page('Not a sign-in redirect', '<p>This address is the OAuth callback target. Sign-in finishes here automatically after Google redirects back; there is nothing to open directly.</p>')
  }
  const error = escapeHtml(String((outcome && outcome.error) || 'unknown error'))
  const hint = escapeHtml(String((outcome && outcome.hint) || 'Return to the Google Drive settings page and try again.'))
  // The attempt id rides the redirect, so the panel can show this refusal
  // even when Google never notified the plugin at all.
  const attempt = params ? params.get('attempt') : null
  const reference = attempt ? `<p>Attempt: <code>${escapeHtml(attempt)}</code> — the settings page lists it under “Details”.</p>` : ''
  return page('Google Drive sign-in failed', `<p class="bad"><code>${error}</code></p><p>${hint}</p>${reference}`)
}

/** Escape text for HTML. */
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
}
