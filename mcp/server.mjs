/**
 * google-drive MCP server — a thin JSON-lines bridge between the plugin's Host
 * half and one Google auth method.
 *
 * The Host half (`../index.js`) owns everything that must happen before a
 * request leaves the machine: Google sign-in, refresh-token rotation, the
 * read-only setting, honest MCP annotations for the model-side approval
 * policy, and the turn-boundary confirmation gate for mutations. This process
 * owns the transport to Google:
 *
 *  - `oauth`        — the plugin's own OAuth client; the Host hands over an
 *                     access token it has already refreshed.
 *  - `service-account` — the service-account JSON key; the bridge mints the
 *                     access token itself with a WebCrypto JWT assertion
 *                     because only this process holds the private key.
 *
 * Protocol (one JSON object per line, both directions):
 *   in   {"requestId": string, "method": string, "params"?: object}
 *   out  {"requestId": string, "result"?: unknown, "error"?: {code, message}}
 *
 * Node builtins only: a profile-installed bundle resolves neither packages
 * that ship inside the DSH installation nor anything else it did not declare.
 */
import readline from 'node:readline'
import { promises as fs } from 'node:fs'

/** OAuth scope for every Google Workspace and Drive operation this plugin needs. */
const SCOPE = 'https://www.googleapis.com/auth/drive'

/** Deadline for one HTTP request. */
const HTTP_TIMEOUT_MS = 60_000

/** Native Google files export to these MIME types, addressed by a short alias. */
const NATIVE_EXPORTS = {
  'application/vnd.google-apps.document': {
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    html: 'text/html',
    odt: 'application/vnd.oasis.opendocument.text',
    rtf: 'application/rtf',
    epub: 'application/epub+zip',
  },
  'application/vnd.google-apps.spreadsheet': {
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    pdf: 'application/pdf',
    html: 'text/html',
    zip: 'application/zip',
  },
  'application/vnd.google-apps.presentation': {
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    pdf: 'application/pdf',
    txt: 'text/plain',
  },
  'application/vnd.google-apps.drawing': {
    png: 'image/png',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
  },
}

/** Fields every metadata read asks for. */
const FILE_FIELDS = 'id,name,mimeType,description,size,createdTime,modifiedTime,owners(displayName,emailAddress),parents,shared,webViewLink,capabilities(canEdit,canDownload),trashed'

/** Crossing-client caveat stated on every tool. */
const ACCOUNT_NOTE = 'Access is limited to files the signed-in Google account can see: documents shared with it, or files it created.'

/** Write-tool handover: execution policy belongs to the Host. */
const WRITE_NOTE = 'A cloud change: the plugin may refuse it (read-only mode, or a declined confirmation).'

/** Tool catalog, sorted by job: find → read → download → edit. */
const TOOLS = [
  {
    name: 'search',
    title: 'Search Drive',
    description: `Find Drive files by name or content. ${ACCOUNT_NOTE} Returns id, name, MIME type, size, modified time, owner, and link, newest first.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to match in the file name and indexed content. Omit to list recently modified files.' },
        mimeType: { type: 'string', description: 'Exact MIME type to keep, e.g. application/vnd.google-apps.document, application/vnd.google-apps.spreadsheet, application/vnd.google-apps.presentation, application/pdf.' },
        folderId: { type: 'string', description: 'Only files directly inside this folder ID. Omit to use the plugin working folder when one is set.' },
        pageSize: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum files to return (default 25).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'list_folder',
    title: 'List a folder',
    description: `List the direct children of a Drive folder with IDs and types. ${ACCOUNT_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'Folder ID; "root" is the account root. Omit to use the plugin working folder, else root.' },
        pageSize: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum children to return (default 100).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'file_info',
    title: 'File metadata',
    description: `Read one file's metadata: name, MIME type, owner, timestamps, size, parents, sharing, and whether it can be edited. ${ACCOUNT_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: { fileId: { type: 'string', description: 'Drive file ID from the URL or from search.' } },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_document',
    title: 'Read a document',
    description: 'Read a Google Docs document as Markdown: headings, lists, tables, and links preserved; inline links as [text](url); smart chips as their display text.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Document ID from the URL or from search.' },
        maxChars: { type: 'integer', minimum: 100, maximum: 200000, description: 'Maximum characters to return (default 60000).' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_spreadsheet',
    title: 'Read a spreadsheet',
    description: 'Read a Google Sheets region as rows of values. Omit range to list every sheet with its title, sheet ID, size, and header row.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Spreadsheet ID from the URL or from search.' },
        range: { type: 'string', description: 'A1 range including the sheet name, e.g. Sheet1!A1:F50. Omit for the sheet listing.' },
        valueRender: { type: 'string', enum: ['FORMATTED', 'UNFORMATTED', 'FORMULA'], description: 'FORMATTED keeps display strings, UNFORMATTED keeps raw values, FORMULA shows formula text. Default FORMATTED.' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_slides',
    title: 'Read a presentation',
    description: 'Read a Google Slides presentation: each slide in order with every shape\'s text and placeholder role.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Presentation ID.' },
        maxChars: { type: 'integer', minimum: 100, maximum: 200000, description: 'Maximum characters to return (default 60000).' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'read_file',
    title: 'Read a file',
    description: 'Read any Drive file. Google-native files have no raw bytes: pass exportFormat (text/plain, text/markdown, text/csv, application/pdf, …) to read an export. Text-like files return text; other binary files return base64, or are saved to path when one is given.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Drive file ID.' },
        exportFormat: { type: 'string', description: 'Export MIME type for a Google-native file, e.g. text/plain, text/markdown, text/csv, application/pdf.' },
        path: { type: 'string', description: 'Save the bytes to this local path instead of returning them.' },
        maxBytes: { type: 'integer', minimum: 1024, maximum: 50000000, description: 'Refuse content larger than this (default 20 MiB).' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'download',
    title: 'Download a file',
    description: 'Download a Drive file to local disk. Google-native files need a format: Docs docx/pdf/txt/md/html/odt/rtf/epub, Sheets xlsx/csv/tsv/pdf/html/zip, Slides pptx/pdf/txt, Drawings png/svg/pdf. Binary files are copied unchanged. Without path the file lands in the plugin download folder, else the session working directory.',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Drive file ID.' },
        format: { type: 'string', description: 'Export format for a Google-native file, e.g. docx, xlsx, pptx, pdf, csv, md.' },
        path: { type: 'string', description: 'Local file path or directory.' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: 'document_create',
    title: 'Create a document',
    description: `Create a Google Docs document from text or simple Markdown. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Document title.' },
        text: { type: 'string', description: 'Initial content.' },
        markdown: { type: 'boolean', description: 'Render # headings, - bullets, **bold**, *italic*, and [links](url). Default false inserts the text verbatim.' },
        folderId: { type: 'string', description: 'Parent folder ID; defaults to the plugin working folder.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'document_replace',
    title: 'Replace text in a document',
    description: `Replace exact text in a Google Docs document and report how many occurrences changed. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Document ID.' },
        oldText: { type: 'string', description: 'Exact text to find, as it appears in read_document.' },
        newText: { type: 'string', description: 'Replacement text; empty deletes the match.' },
        matchCase: { type: 'boolean', description: 'Match letter case exactly (default true).' },
        all: { type: 'boolean', description: 'Replace every occurrence (default true); false replaces only the first.' },
      },
      required: ['fileId', 'oldText', 'newText'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'document_append',
    title: 'Append to a document',
    description: `Append text at the end of a Google Docs document, starting on a new line. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Document ID.' },
        text: { type: 'string', description: 'Text to append.' },
        markdown: { type: 'boolean', description: 'Render simple Markdown in text (default false).' },
      },
      required: ['fileId', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'sheet_create',
    title: 'Create a spreadsheet',
    description: `Create a Google Sheets spreadsheet, optionally filled with headers and data rows. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Spreadsheet title.' },
        headers: { type: 'array', description: 'Header row written across row 1.', items: { type: 'string' } },
        rows: { type: 'array', description: 'Data rows written below the headers.', items: { type: 'array', items: {} } },
        folderId: { type: 'string', description: 'Parent folder ID; defaults to the plugin working folder.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'sheet_update',
    title: 'Write sheet values',
    description: `Write values into a spreadsheet range, growing the grid as needed. Values are written with USER_ENTERED: numbers, booleans, dates, and formulas (leading "=") keep their type. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Spreadsheet ID.' },
        range: { type: 'string', description: 'Top-left cell or full range, e.g. Sheet1!B2.' },
        values: { type: 'array', description: 'Rows (or columns) of cell values.', items: { type: 'array', items: {} } },
        majorDimension: { type: 'string', enum: ['ROWS', 'COLUMNS'], description: 'Whether values is row-major or column-major (default ROWS).' },
      },
      required: ['fileId', 'range', 'values'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'sheet_append',
    title: 'Append sheet rows',
    description: `Append rows below the last row with data in a sheet. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Spreadsheet ID.' },
        range: { type: 'string', description: 'A1 range naming the sheet, e.g. Sheet1!A1.' },
        values: { type: 'array', description: 'Rows to append.', items: { type: 'array', items: {} } },
      },
      required: ['fileId', 'range', 'values'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'file_rename',
    title: 'Rename a file',
    description: `Change a Drive file's name. ${WRITE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: 'Drive file ID.' },
        name: { type: 'string', description: 'New file name, with its extension for binary files.' },
      },
      required: ['fileId', 'name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
]

/** Base64url without padding. */
function base64url(input) {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** A failure carrying a stable code for the Host to map. */
function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** Decode a Google API failure; a non-JSON body is a proxy or HTML error page. */
function apiError(status, body) {
  let code = `HTTP ${String(status)}`
  let message = ''
  try {
    const parsed = JSON.parse(body)
    const error = parsed && parsed.error
    if (error && typeof error === 'object') {
      if (typeof error.status === 'string') code = `${String(status)} ${error.status}`
      if (typeof error.message === 'string') message = error.message
    } else if (typeof error === 'string') {
      message = error
    }
  } catch { /* not JSON */ }
  if (message === '') {
    const text = String(body || '').replace(/\s+/g, ' ').trim()
    message = text === '' ? `HTTP ${String(status)}` : text.length > 300 ? `${text.slice(0, 300)}…` : text
  }
  const status64 = Number(status) === 401 ? 'AUTH_EXPIRED' : Number(status) === 403 ? 'FORBIDDEN' : Number(status) === 404 ? 'NOT_FOUND' : 'UPSTREAM'
  return coded(status64, `${message} (${code})`)
}

/** Resolve a possibly relative local path. */
function resolvePath(base, path) {
  if (/^([A-Za-z]:[\\/]|\\\\|\/)/.test(path)) return path
  if (typeof base !== 'string' || base.trim() === '') return coded('INVALID_ARGUMENT', `A relative path needs a base directory; pass an absolute path (got ${JSON.stringify(path)}).`)
  return /[\\/]$/.test(base) ? `${base}${path}` : `${base}/${path}`
}

/** Clip long text and report the cut. */
function clip(text, max) {
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true }
}

/** Invisible structural fold used to fingerprint a document's visible content. */
function fingerprint(text) {
  // FNV-1a over the normalised visible text: stable across exports, sensitive to edits.
  let hash = 0x811c9dc5
  const normalised = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim()
  for (let index = 0; index < normalised.length; index += 1) {
    hash ^= normalised.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${hash.toString(16)}-${String(normalised.length)}`
}

/** Docs text runs → Markdown, with links, bold/italic, lists, and tables. */
function docsToMarkdown(content) {
  const lines = []
  for (const item of content || []) {
    if (item && item.paragraph) {
      const para = item.paragraph
      const bullet = para.bullet && typeof para.bullet === 'object' && typeof para.bullet.listId === 'string' ? para.bullet.listId : null
      // One paragraph line spans many runs (each bold word is its own run), so
      // assemble the runs first and decorate the line once.
      let line = ''
      let bold = false
      let italic = false
      let link = null
      for (const element of para.elements || []) {
        const textRun = element && element.textRun
        if (!textRun || typeof textRun.content !== 'string') continue
        line += textRun.content
        const style = textRun.textStyle || {}
        if (style.bold === true) bold = true
        if (style.italic === true) italic = true
        if (style.link && /^https?:\/\//i.test(String(style.link.url || ''))) link = style.link.url
      }
      line = line.replace(/\n$/, '').trim()
      if (line === '') continue
      if (bold && italic) line = `***${line}***`
      else if (bold) line = `**${line}**`
      else if (italic) line = `*${line}*`
      if (link !== null) line = `[${line}](${link})`
      lines.push(`${bullet ? '- ' : ''}${line}`)
    } else if (item && item.table) {
      const rows = (item.table.tableRows || []).map(row => (row.tableCells || []).map(cell => docsToMarkdown(cell.content).split('\n').filter(line => line !== '').join(' ').replace(/\|/g, '\\|')))
      if (rows.length > 0) {
        lines.push('', `| ${rows[0].join(' | ')} |`, `| ${rows[0].map(() => '---').join(' | ')} |`, ...rows.slice(1).map(row => `| ${row.join(' | ')} |`), '')
      }
    } else if (item && item.sectionBreak) {
      lines.push('')
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** One inline Markdown feature: its marker length, label, and style. */
const INLINE_FEATURES = [
  { open: '***', close: '***', bold: true, italic: true },
  { open: '**', close: '**', bold: true, italic: false },
  { open: '*', close: '*', bold: false, italic: true },
  { open: '[', close: ']', bold: false, italic: false, link: true },
]

/**
 * Remove inline markers from one Docs block while remembering where each
 * styled span lands in the insertion's final index space. Docs applies styles
 * by absolute index, so the clean-text offsets are the final ones.
 * @param {string} text - one Markdown block, without its trailing newline
 * @returns {{ text: string, styles: Array<{start: number, end: number, bold: boolean, italic: boolean, url: string | null}> }} clean text and its styles
 */
function stripInline(text) {
  let out = ''
  const styles = []
  let index = 0
  while (index < text.length) {
    let matched = false
    for (const feature of INLINE_FEATURES) {
      if (!text.startsWith(feature.open, index)) continue
      const contentStart = index + feature.open.length
      if (feature.link) {
        const closeBracket = text.indexOf(']', contentStart)
        if (closeBracket < 0 || text[closeBracket + 1] !== '(') continue
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen < 0) continue
        const url = text.slice(closeBracket + 2, closeParen)
        if (!/^https?:\/\//i.test(url)) continue
        const label = text.slice(contentStart, closeBracket)
        styles.push({ start: out.length, end: out.length + label.length, bold: false, italic: false, url })
        out += label
        index = closeParen + 1
        matched = true
        break
      }
      // The innermost delimiter wins, so "**a *b* c**" nests instead of failing.
      const closeAt = text.indexOf(feature.close, contentStart)
      if (closeAt < 0) continue
      const content = text.slice(contentStart, closeAt)
      if (content === '') continue
      styles.push({ start: out.length, end: out.length + content.length, bold: feature.bold, italic: feature.italic, url: null })
      // Recurse into the content so nested emphasis keeps working.
      const inner = stripInline(content)
      out += inner.text
      for (const style of inner.styles) styles.push({ ...style, start: style.start + out.length - inner.text.length, end: style.end + out.length - inner.text.length })
      index = closeAt + feature.close.length
      matched = true
      break
    }
    if (matched) continue
    out += text[index]
    index += 1
  }
  return { text: out, styles }
}

/**
 * Render simple Markdown into one Docs insertion (plain index 1).
 * @param {string} markdown - the Markdown block
 * @param {number} startIndex - index the block is inserted at
 * @returns {Array<object>} Docs batchUpdate requests
 */
function markdownRequests(markdown, startIndex) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const plans = []
  let body = ''
  let cursor = startIndex
  for (const line of lines) {
    const heading = /^(#{1,3})\s+(.*)$/.exec(line)
    const bullet = /^[-*]\s+(.*)$/.exec(line)
    const content = heading ? heading[2] : bullet ? bullet[1] : line
    const stripped = stripInline(content)
    plans.push({
      heading: heading ? `HEADING_${String(heading[1].length)}` : null,
      bullet: bullet !== null,
      start: cursor,
      end: cursor + Math.max(0, stripped.text.length - 1),
      styles: stripped.styles,
      lineStart: cursor,
    })
    body += `${stripped.text}\n`
    cursor += stripped.text.length + 1
  }
  const requests = [{ insertText: { location: { index: startIndex }, text: body } }]
  for (const plan of plans) {
    if (plan.heading !== null) {
      requests.push({ updateParagraphStyle: { range: { startIndex: plan.lineStart, endIndex: Math.max(plan.lineStart + 1, plan.end + 1) }, paragraphStyle: { namedStyleType: plan.heading }, fields: 'namedStyleType' } })
    }
    if (plan.bullet) {
      requests.push({ createParagraphBullets: { range: { startIndex: plan.lineStart, endIndex: Math.max(plan.lineStart + 1, plan.end + 1) }, bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE' } })
    }
    for (const style of plan.styles) {
      if (style.end <= style.start) continue
      const range = { startIndex: plan.lineStart + style.start, endIndex: plan.lineStart + style.end }
      if (style.bold || style.italic) {
        requests.push({ updateTextStyle: { range, textStyle: { bold: style.bold, italic: style.italic }, fields: 'bold,italic' } })
      }
      if (style.url !== null) {
        requests.push({ updateTextStyle: { range, textStyle: { link: { url: style.url } }, fields: 'link' } })
      }
    }
  }
  return requests
}

/** One authenticated Google client for one invocation. */
class Google {
  constructor(options) {
    this.token = options.token
    this.downloadDir = options.downloadDir
    this.workingFolder = options.workingFolder
  }

  /** Authenticated JSON call. */
  async json(url, init = {}) {
    const response = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${this.token}`, ...(init.headers || {}) },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    })
    const body = await response.text()
    if (!response.ok) throw apiError(response.status, body)
    if (body === '') return {}
    try {
      return JSON.parse(body)
    } catch {
      return { raw: body }
    }
  }

  /** Authenticated binary call. */
  async bytes(url) {
    const response = await fetch(url, { headers: { authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) })
    if (!response.ok) throw apiError(response.status, await response.text())
    return Buffer.from(await response.arrayBuffer())
  }

  /** File metadata. */
  async meta(fileId) {
    return this.json(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}&supportsAllDrives=true`)
  }

  /** Escape a Drive query literal. */
  quote(value) {
    return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  }

  /** Save bytes locally. */
  async save(path, bytes) {
    const target = resolvePath(this.downloadDir, path)
    await fs.mkdir(pathDirname(target), { recursive: true })
    await fs.writeFile(target, bytes)
    return { path: target, bytes: bytes.length }
  }

  /** Export a Google-native file. */
  export(fileId, mimeType) {
    return this.bytes(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(mimeType)}`)
  }

  /** Raw file content. */
  media(fileId) {
    return this.bytes(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`)
  }
}

/** Directory part of a path, without pulling in node:path's platform special cases. */
function pathDirname(path) {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index <= 0 ? '.' : path.slice(0, index)
}

/** Map a requested alias or MIME type to an export MIME type. */
function exportMimeFor(mimeType, requested) {
  const table = NATIVE_EXPORTS[mimeType]
  if (!table) return null
  if (requested === undefined || requested === null || requested === '') return null
  const key = String(requested).toLowerCase().replace(/^\./, '')
  if (table[key] !== undefined) return table[key]
  for (const mime of Object.values(table)) if (mime === requested) return mime
  return undefined
}

/** Read a document as Markdown, with its fingerprint. */
async function documentContent(google, fileId) {
  const fields = 'documentId,title,body(content(paragraph(elements(textRun(content,textStyle(bold,italic,link(url)))),bullet),table(tableRows(tableCells(content(paragraph(elements(textRun(content,textStyle(bold,italic,link(url))))))))),sectionBreak))'
  const data = await google.json(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(fields)}`)
  const markdown = docsToMarkdown((data.body && data.body.content) || [])
  return { title: data.title, markdown, fingerprint: fingerprint(markdown) }
}

/** One tool call. */
async function invoke(method, args, google) {
  args = args !== null && typeof args === 'object' ? args : {}
  switch (method) {
    case 'search': {
      const clauses = []
      if (typeof args.query === 'string' && args.query.trim() !== '') clauses.push(`fullText contains ${google.quote(args.query.trim())}`)
      const folder = typeof args.folderId === 'string' && args.folderId.trim() !== '' ? args.folderId.trim() : google.workingFolder
      if (folder) clauses.push(`${google.quote(folder.replace(/^root$/, 'root'))} in parents`)
      if (typeof args.mimeType === 'string' && args.mimeType.trim() !== '') clauses.push(`mimeType = ${google.quote(args.mimeType.trim())}`)
      clauses.push('trashed = false')
      const size = Number.isInteger(args.pageSize) ? Math.min(100, Math.max(1, args.pageSize)) : 25
      const params = new URLSearchParams({
        q: clauses.join(' and '),
        pageSize: String(size),
        orderBy: 'modifiedTime desc',
        fields: 'files(id,name,mimeType,size,modifiedTime,owners(displayName,emailAddress),webViewLink)',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        corpora: 'allDrives',
      })
      const data = await google.json(`https://www.googleapis.com/drive/v3/files?${params.toString()}`)
      const files = (data.files || []).map(file => ({
        id: file.id,
        name: file.name,
        mimeType: file.mimeType,
        size: file.size === undefined ? null : Number(file.size),
        modifiedTime: file.modifiedTime,
        owner: file.owners && file.owners[0] ? file.owners[0].emailAddress || file.owners[0].displayName : null,
        link: file.webViewLink,
      }))
      return { query: clauses.join(' and '), files, count: files.length }
    }
    case 'list_folder': {
      const folder = typeof args.folderId === 'string' && args.folderId.trim() !== '' ? args.folderId.trim() : google.workingFolder || 'root'
      const size = Number.isInteger(args.pageSize) ? Math.min(200, Math.max(1, args.pageSize)) : 100
      const params = new URLSearchParams({
        q: `${google.quote(folder)} in parents and trashed = false`,
        pageSize: String(size),
        orderBy: 'folder,name',
        fields: 'files(id,name,mimeType,size,modifiedTime,webViewLink)',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
      })
      const data = await google.json(`https://www.googleapis.com/drive/v3/files?${params.toString()}`)
      const items = (data.files || []).map(file => ({
        id: file.id,
        name: file.name,
        type: file.mimeType === 'application/vnd.google-apps.folder' ? 'folder' : file.mimeType,
        size: file.size === undefined ? null : Number(file.size),
        modifiedTime: file.modifiedTime,
        link: file.webViewLink,
      }))
      return { folderId: folder, items, count: items.length }
    }
    case 'file_info': {
      const meta = await google.meta(String(args.fileId))
      return {
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        description: meta.description || '',
        size: meta.size === undefined ? null : Number(meta.size),
        createdTime: meta.createdTime,
        modifiedTime: meta.modifiedTime,
        owner: meta.owners && meta.owners[0] ? meta.owners[0].emailAddress || meta.owners[0].displayName : null,
        parents: meta.parents || [],
        shared: meta.shared === true,
        trashed: meta.trashed === true,
        canEdit: meta.capabilities ? meta.capabilities.canEdit === true : null,
        link: meta.webViewLink,
      }
    }
    case 'read_document': {
      const fileId = String(args.fileId)
      const { title, markdown, fingerprint: print } = await documentContent(google, fileId)
      const max = Number.isInteger(args.maxChars) ? Math.min(200000, Math.max(100, args.maxChars)) : 60000
      const sliced = clip(markdown, max)
      return { fileId, title, markdown: sliced.text, characters: markdown.length, truncated: sliced.truncated, fingerprint: print }
    }
    case 'read_spreadsheet': {
      const fileId = String(args.fileId)
      const render = args.valueRender === 'UNFORMATTED' || args.valueRender === 'FORMULA' ? args.valueRender : 'FORMATTED'
      if (typeof args.range === 'string' && args.range.trim() !== '') {
        const params = new URLSearchParams({ valueRenderOption: render })
        const grid = await google.json(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(fileId)}/values/${encodeURIComponent(args.range.trim())}?${params.toString()}`)
        return { fileId, range: grid.range || args.range.trim(), values: grid.values || [], majorDimension: grid.majorDimension || 'ROWS' }
      }
      const data = await google.json(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(fileId)}?includeGridData=true&ranges=&fields=spreadsheetId,properties(title),sheets(properties(sheetId,title,index,gridProperties),data(rowData(values(formattedValue))))`)
      const sheets = (data.sheets || []).map(sheet => {
        const properties = sheet.properties || {}
        const first = sheet.data && sheet.data[0] && sheet.data[0].rowData && sheet.data[0].rowData[0]
        return {
          title: properties.title,
          sheetId: properties.sheetId,
          index: properties.index,
          rows: properties.gridProperties ? properties.gridProperties.rowCount : null,
          columns: properties.gridProperties ? properties.gridProperties.columnCount : null,
          header: first ? (first.values || []).map(cell => (cell.formattedValue === undefined ? '' : cell.formattedValue)) : [],
        }
      })
      return { fileId, title: data.properties ? data.properties.title : null, sheets }
    }
    case 'read_slides': {
      const data = await google.json(`https://slides.googleapis.com/v1/presentations/${encodeURIComponent(String(args.fileId))}`)
      const lines = []
      for (const [index, slide] of (data.slides || []).entries()) {
        lines.push(`## Slide ${String(index + 1)}`)
        for (const element of slide.pageElements || []) {
          const text = element.shape && element.shape.text && element.shape.text.textElements
          if (!Array.isArray(text)) continue
          const parts = text.filter(item => item.textRun && typeof item.textRun.content === 'string').map(item => item.textRun.content.replace(/\n$/, '')).filter(part => part.trim() !== '')
          if (parts.length === 0) continue
          const role = element.shape.placeholder && element.shape.placeholder.type ? element.shape.placeholder.type : 'SHAPE'
          lines.push(`- [${role}] ${parts.join(' / ')}`)
        }
        lines.push('')
      }
      const markdown = lines.join('\n').trim()
      const max = Number.isInteger(args.maxChars) ? Math.min(200000, Math.max(100, args.maxChars)) : 60000
      const sliced = clip(markdown, max)
      return { fileId: String(args.fileId), title: data.title, slideCount: (data.slides || []).length, markdown: sliced.text, truncated: sliced.truncated }
    }
    case 'read_file': {
      const fileId = String(args.fileId)
      const meta = await google.meta(fileId)
      const max = Number.isInteger(args.maxBytes) ? Math.min(50000000, Math.max(1024, args.maxBytes)) : 20 * 1024 * 1024
      const native = typeof meta.mimeType === 'string' && meta.mimeType.startsWith('application/vnd.google-apps.')
      if (native) {
        const mime = exportMimeFor(meta.mimeType, args.exportFormat)
        const choices = Object.keys(NATIVE_EXPORTS[meta.mimeType] || {}).join(', ')
        if (mime === null || mime === undefined) {
          throw coded('INVALID_ARGUMENT', mime === null
            ? `${meta.name} is a ${String(meta.mimeType)} without a text export; use download with a format such as ${choices === '' ? 'pdf' : choices}.`
            : `Unsupported exportFormat ${JSON.stringify(args.exportFormat)} for ${String(meta.mimeType)}; one of: ${choices}.`)
        }
        const bytes = await google.export(fileId, mime)
        if (typeof args.path === 'string' && args.path !== '') return { fileId, name: meta.name, mimeType: mime, exported: true, ...(await google.save(args.path, bytes)) }
        if (/^text\//.test(mime) || mime === 'application/json') {
          const text = bytes.toString('utf8')
          const sliced = clip(text, max > 52428800 ? 200000 : Math.min(200000, max))
          return { fileId, name: meta.name, mimeType: mime, exported: true, text: sliced.text, characters: text.length, truncated: sliced.truncated }
        }
        if (bytes.length > max) throw coded('INVALID_ARGUMENT', `The export is ${String(bytes.length)} bytes, above maxBytes ${String(max)}; pass path to save it locally.`)
        return { fileId, name: meta.name, mimeType: mime, exported: true, bytes: bytes.length, encoding: 'base64', data: bytes.toString('base64') }
      }
      if (typeof args.path === 'string' && args.path !== '') return { fileId, name: meta.name, mimeType: meta.mimeType, ...(await google.save(args.path, await google.media(fileId))) }
      if (Number(meta.size) > max) throw coded('INVALID_ARGUMENT', `${meta.name} is ${String(meta.size)} bytes, above maxBytes ${String(max)}; pass path to save it locally or raise maxBytes.`)
      const bytes = await google.media(fileId)
      const type = meta.mimeType || ''
      if (/^text\//.test(type) || /json|xml|csv|javascript|svg|yaml|markdown/.test(type)) {
        const text = bytes.toString('utf8')
        const sliced = clip(text, 200000)
        return { fileId, name: meta.name, mimeType: meta.mimeType, text: sliced.text, characters: text.length, truncated: sliced.truncated }
      }
      return { fileId, name: meta.name, mimeType: meta.mimeType, bytes: bytes.length, encoding: 'base64', data: bytes.toString('base64') }
    }
    case 'download': {
      const fileId = String(args.fileId)
      const meta = await google.meta(fileId)
      const native = typeof meta.mimeType === 'string' && meta.mimeType.startsWith('application/vnd.google-apps.')
      let bytes
      let extension = ''
      if (native) {
        const mime = exportMimeFor(meta.mimeType, args.format)
        const choices = Object.keys(NATIVE_EXPORTS[meta.mimeType] || {}).join(', ')
        if (mime === null || mime === undefined) throw coded('INVALID_ARGUMENT', `Choose a format for ${meta.name} (${String(meta.mimeType)}) from: ${choices}.`)
        bytes = await google.export(fileId, mime)
        extension = `.${String(args.format).toLowerCase().replace(/^\./, '')}`
      } else {
        bytes = await google.media(fileId)
      }
      const safeName = `${meta.name}${native ? extension : ''}`.replace(/[\\/:*?"<>|]/g, '_')
      const requested = typeof args.path === 'string' && args.path !== '' ? args.path : ''
      const target = requested === '' || /[\\/]$/.test(requested) ? `${requested.replace(/[\\/]+$/, '')}/${safeName}` : requested
      return { fileId, name: meta.name, mimeType: meta.mimeType, ...(await google.save(target, bytes)) }
    }
    case 'document_create': {
      const folder = typeof args.folderId === 'string' && args.folderId.trim() !== '' ? args.folderId.trim() : google.workingFolder
      const created = await google.json('https://docs.googleapis.com/v1/documents', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: String(args.title) }),
      })
      const fileId = created.documentId
      if (folder) {
        const meta = await google.meta(fileId)
        const previous = (meta.parents || [])[0]
        if (previous && previous !== folder) {
          await google.json(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(folder)}&removeParents=${encodeURIComponent(previous)}&supportsAllDrives=true`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: '{}',
          })
        }
      }
      const text = typeof args.text === 'string' ? args.text : ''
      if (text !== '') {
        const requests = args.markdown === true ? markdownRequests(text, 1) : [{ insertText: { location: { index: 1 }, text } }]
        await google.json(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}:batchUpdate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requests }),
        })
      }
      return { fileId, title: String(args.title), link: `https://docs.google.com/document/d/${String(fileId)}/edit` }
    }
    case 'document_replace': {
      const fileId = String(args.fileId)
      const reply = await google.json(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}:batchUpdate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [{
            replaceAllText: {
              containsText: { text: String(args.oldText), matchCase: args.matchCase !== false },
              replaceText: args.newText === undefined || args.newText === null ? '' : String(args.newText),
            },
          }],
        }),
      })
      const changed = reply.replies && reply.replies[0] && reply.replies[0].replaceAllText ? reply.replies[0].replaceAllText.occurrencesChanged || 0 : 0
      if (args.all === false && changed > 1) {
        // Docs replaces every occurrence in one call; report honestly that more than one changed.
        return { fileId, occurrencesChanged: changed, note: 'Google Docs replaced every occurrence; the document contained more matches than one.' }
      }
      return { fileId, occurrencesChanged: changed, replaced: changed > 0 }
    }
    case 'document_append': {
      const fileId = String(args.fileId)
      const data = await google.json(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}?fields=documentId,body(content(endIndex))`)
      const content = (data.body && data.body.content) || []
      const last = content[content.length - 1]
      const insertAt = Math.max(1, (typeof last.endIndex === 'number' ? last.endIndex : 2) - 1)
      const text = String(args.text)
      const requests = args.markdown === true
        ? markdownRequests(text, insertAt)
        : [{ insertText: { location: { index: insertAt }, text: `\n${text}` } }]
      await google.json(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(fileId)}:batchUpdate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requests }),
      })
      return { fileId, appended: text.length }
    }
    case 'sheet_create': {
      const folder = typeof args.folderId === 'string' && args.folderId.trim() !== '' ? args.folderId.trim() : google.workingFolder
      const payload = { properties: { title: String(args.title) } }
      if (folder) payload.parents = [folder]
      const created = await google.json('https://sheets.googleapis.com/v4/spreadsheets', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const fileId = created.spreadsheetId
      const sheet = created.sheets && created.sheets[0] && created.sheets[0].properties ? created.sheets[0].properties.title : 'Sheet1'
      const rows = []
      if (Array.isArray(args.headers)) rows.push(args.headers)
      if (Array.isArray(args.rows)) rows.push(...args.rows)
      if (rows.length > 0) {
        await google.json(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(fileId)}/values/${encodeURIComponent(`${sheet}!A1`)}?valueInputOption=USER_ENTERED&includeValuesInResponse=false`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ majorDimension: 'ROWS', values: rows }),
        })
      }
      return { fileId, title: String(args.title), sheet, rowsWritten: rows.length, link: created.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${String(fileId)}/edit` }
    }
    case 'sheet_update': {
      const values = Array.isArray(args.values) ? args.values : []
      const grid = await google.json(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(String(args.fileId))}/values/${encodeURIComponent(String(args.range))}?valueInputOption=USER_ENTERED&includeValuesInResponse=false`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ range: String(args.range), majorDimension: args.majorDimension === 'COLUMNS' ? 'COLUMNS' : 'ROWS', values }),
      })
      return { updatedRange: grid.updatedRange, updatedRows: grid.updatedRows || 0, updatedColumns: grid.updatedColumns || 0, updatedCells: grid.updatedCells || 0 }
    }
    case 'sheet_append': {
      const values = Array.isArray(args.values) ? args.values : []
      const data = await google.json(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(String(args.fileId))}/values/${encodeURIComponent(String(args.range))}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ values }),
      })
      const updates = data.updates || {}
      return { updatedRange: updates.updatedRange, updatedRows: updates.updatedRows || 0, updatedCells: updates.updatedCells || 0 }
    }
    case 'file_rename': {
      const meta = await google.json(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(String(args.fileId))}?fields=id,name&supportsAllDrives=true`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: String(args.name) }),
      })
      return { fileId: meta.id, name: meta.name }
    }
    default:
      throw coded('INVALID_METHOD', `Unknown method ${JSON.stringify(method)}.`)
  }
}

/** Mint an access token from a service-account key. */
async function serviceAccountToken(key) {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(JSON.stringify({
    iss: key.client_email,
    scope: SCOPE,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now - 30,
    exp: now + 3600,
  }))
  const signingInput = `${header}.${claims}`
  const pem = String(key.private_key).replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  const privateKey = await crypto.subtle.importKey('pkcs8', Buffer.from(pem, 'base64'), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(signingInput))
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${signingInput}.${base64url(Buffer.from(signature))}` }).toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  })
  const body = await response.text()
  if (!response.ok) throw apiError(response.status, body)
  const data = JSON.parse(body)
  if (typeof data.access_token !== 'string') throw coded('AUTH_FAILED', 'Google returned no access token for the service-account key.')
  return { accessToken: data.access_token, expiresIn: Number(data.expires_in) || 3600 }
}

/** Resolve the token one request runs under. */
async function tokenFor(params) {
  if (params.mode === 'service-account') {
    if (!params.key || typeof params.key.private_key !== 'string') throw coded('NOT_SIGNED_IN', 'No service-account key was passed.')
    return (await serviceAccountToken(params.key)).accessToken
  }
  if (typeof params.accessToken !== 'string' || params.accessToken === '') throw coded('NOT_SIGNED_IN', 'No access token was passed.')
  return params.accessToken
}

/** Start one request's Google client. */
async function clientFor(params) {
  return new Google({ token: await tokenFor(params), downloadDir: params.downloadDir, workingFolder: params.folderId })
}

/** Serve the JSON-lines protocol until stdin closes. */
async function main() {
  const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  const reply = (value) => {
    if (!process.stdout.writable) return
    process.stdout.write(`${JSON.stringify(value)}\n`)
  }
  // Line-oriented: a chunk usually carries several replies at once.
  readline.createInterface({ input: process.stdout }).on('line', () => {})
  for await (const line of lines) {
    if (line.trim() === '') continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      reply({ requestId: null, error: { code: 'BAD_FRAME', message: 'A browser-side message is missing its trailing newline?' } })
      continue
    }
    const requestId = typeof message.requestId === 'string' ? message.requestId : null
    const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
    try {
      let result
      if (message.method === 'document.content') {
        const google = await clientFor(params)
        result = await documentContent(google, String(params.fileId))
      } else if (message.method === 'auth.check') {
        const google = await clientFor(params)
        const meta = await google.json('https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)')
        result = { ok: true, user: meta.user || null }
      } else {
        result = await invoke(message.method, params.args, await clientFor(params))
      }
      reply({ requestId, result: result === undefined ? null : result })
    } catch (error) {
      reply({
        requestId,
        error: {
          code: error && typeof error.code === 'string' ? error.code : 'ERROR',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
  }
}

/** `--catalog` prints the tool list once, for the Host to embed in its handover. */
if (process.argv.includes('--catalog')) {
  process.stdout.write(`${JSON.stringify(TOOLS.map(tool => ({ name: tool.name, description: tool.description, annotations: tool.annotations })))}\n`)
} else {
  main().catch((error) => {
    process.stderr.write(`google-drive bridge failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
