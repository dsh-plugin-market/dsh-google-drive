# Google Drive

Read, edit, and download Google Docs, Sheets, Slides, and other Drive files through the agent's tools, and sign in to Google from this plugin's own settings page.

![The Google Drive settings page: account card, app credentials, and plugin settings](preview.svg)

## Where to find it

- **Settings → Google Drive** — the account card, Google sign-in, your own OAuth client JSON, and the plugin settings.
- **A Google Drive button under the chat input** — paste a Docs, Sheets, or Slides link to export it to a local file and write that path into the message.

## Before signing in

The plugin needs an OAuth app of your own:

1. In Google Cloud Console, enable the **Drive API**.
2. Create an OAuth client of type **Desktop app** and download its JSON.
3. Choose that JSON under **App credentials** in this page, then press **Sign in with Google** (or **Device sign-in** on a machine without a browser).

Access covers Drive, Docs, Sheets, and Slides. Tokens are kept in the credential store, never in configuration, refreshed in the background, and revoked on sign-out.

## Tools

The agent calls these as `mcp__gdrive__*`: `search`, `list_folder`, `file_info`, `read_document`, `read_spreadsheet`, `read_slides`, `read_file`, `download`, and the editing tools `document_create`, `document_replace`, `document_append`, `sheet_create`, `sheet_update`, `sheet_append`, `file_rename`. They run inside the companion VS Code extension `michengai.gdrive-tools`; the settings page says when that extension is missing.

## Limitations

- Edit tools need **Read-only mode** turned off; until then the agent can only read and download. Every edit is still a normal tool call the session's approval policy can stop.
- The agent sees only what the signed-in account can see.
- Google-native files export in a chosen format (`docx`, `xlsx`, `pptx`, `pdf`, `csv`, `md`, …); uploaded Office files are downloaded unchanged.
- Turning the plugin off withdraws its tools and its settings page; the stored sign-in stays until you sign out.
