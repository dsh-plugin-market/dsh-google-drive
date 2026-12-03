# Google Drive plugin for DeepSeek Harness

Read, edit, and download Google Docs, Sheets, Slides, and other Drive files from a DSH chat, with sign-in from the plugin's own settings page.

## What it is

A DSH bundle (`@local/dsh-google-drive`) with three parts:

| Part | File | Role |
|---|---|---|
| Host | `index.js` | Google sign-in, token storage and refresh, MCP tool-server registration, panel routes |
| Client | `client.js` | Settings page (account, sign-in, app credentials, plugin settings) and the composer's **Google Drive** import button |
| Tool server | `mcp/tools.mjs` | A self-contained MCP stdio server exposing 15 Drive/Docs/Sheets/Slides tools |

The tool server ships inside the bundle and needs no VS Code extension or other external program.

## Install

1. Copy this directory somewhere stable on the target machine.
2. In DSH: **Plugins → Add plugin**, choose this folder (the one with `package.json`).
3. Optional pre-flight check — no Google account needed:

   ```powershell
   node mcp/selftest.mjs
   ```

   Expect `PASS (protocol; …)` and 15 listed tools.

## Sign in

1. **Settings → Google Drive**
2. **App credentials → Choose client JSON…**: a desktop-type OAuth client from Google Cloud Console (enable the Drive API first).
3. **Sign in with Google**, approve in the browser.

Sign-in state lives in the local credential store, never in this repository or in the package. Each machine signs in on its own.

Alternative sign-in paths when the browser loopback cannot complete:

- **Sign in with gcloud** — runs `gcloud auth application-default login --no-launch-browser` and adopts the credentials (needs the Google Cloud SDK).
- **Paste an access token** — `gcloud auth print-access-token` elsewhere, pasted into the panel (valid about an hour).
- **Service account** — share documents with the service account, use its JSON key.

Troubleshooting for sign-in is in [`docs/SIGN-IN.zh.md`](docs/SIGN-IN.zh.md).

## Tools

`mcp__gdrive__*`, fifteen in total:

- **Find**: `search`, `list_folder`, `file_info`
- **Read**: `read_document` (Docs → Markdown), `read_spreadsheet`, `read_slides`, `read_file`
- **Download**: `download` (Google-native files export as docx/xlsx/pptx/pdf/…)
- **Edit**: `document_create`, `document_replace`, `document_append`, `sheet_create`, `sheet_update`, `sheet_append`, `file_rename`

Read-only mode is **on by default**: edit tools answer `READ_ONLY` until it is turned off in the plugin settings, and every edit is still subject to the session's approval policy.

## Configuration

`cordis.patch.yml` inserts the plugin row; everything it can change is in the plugin's settings page and saved through the DSH configuration editor:

| Setting | Meaning |
|---|---|
| Working folder ID | Where new files are created; the starting point for search |
| Download folder | Local target for downloads (empty: the session working directory) |
| Read-only mode | Refuse every edit tool |
| App credentials | The OAuth client JSON, stored in the credential store |

Sign-in tokens are never configuration: they live in the credential store under `google-drive/google` and are refreshed ahead of expiry.

## Packaging for another machine

```powershell
node scripts/package.mjs            # → dist/dsh-google-drive-<version>-<date>.zip
node scripts/package.mjs --out C:\out
```

The script copies the declared files, runs the packaged copy's self-test, and only then writes the archive. No credentials or machine paths are included.

## Not used

`mcp/server.mjs` is the earlier JSON-lines bridge. It is no longer loaded by the Host and can be deleted; it is kept only as a reference for the REST calls it wraps.

## Limitations

- The agent sees only what the signed-in account can see.
- Google-native files never download as raw bytes: a format must be chosen.
- Signing out revokes the grant at Google as well as forgetting it locally.
