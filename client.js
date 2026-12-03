// Browser half: the Google Drive settings page and the composer's "Google
// Drive" import bar. Hand-written in the shape DSH's module loader expects, so
// the package needs no build step.
//
// Everything here talks to one route the Host half publishes:
//   /google-drive/*  — account status, sign-in, app credentials, settings,
//                      and turning a document link into a local file
// plus the Web composition's own services (ctx.get('locale'), and the slot
// props' `inputActions` for inserting the document reference). No Harness
// Client package is imported.
window.__ModuleLoader__.load({
  id: '@local/dsh-google-drive',
  factory: require => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API = '/google-drive';

    /**
     * Demo data for the static preview page this plugin also ships
     * (`demo/preview.html`): an inline script defines this global, and no real
     * request leaves the page when it is set.
     */
    const demo = typeof window !== 'undefined' && window.__GOOGLE_DRIVE_DEMO__ ? window.__GOOGLE_DRIVE_DEMO__ : null;

    /** Resolve `{name}` placeholders in one copy string. */
    function fill(text, values) {
      return String(text).replace(/\{(\w+)\}/g, (whole, key) => (values[key] === undefined ? whole : String(values[key])));
    }

    /** The localized line for how an export reached its bytes. */
    const sourceLabel = (t, source) => (source === 'account' ? t.sourceAccount : source === 'public-export' ? t.sourcePublic : '');

    // Module Loader factories have no `styles` symbol; the stylesheet is a
    // module-owned <style> tag removed by its disposer.
    const COPY = {
      zh: {
        title: 'Google Drive',
        subtitle: '登录一次即可长期使用，直到你主动退出。',
        account: '账号',
        connected: '已登录：{email}',
        connectedNoEmail: '已登录',
        toolsPending: '账号已连接，但工具尚未就绪',
        toolsPendingHint: '工具进程会随插件一起启动；若一直未就绪，点「重新检查」。',
        toolsMissing: '工具进程没有随插件运行：点「重新检查」重启它。',
        recheck: '重新检查',
        rechecking: '检查中…',
        notConnected: '未登录',
        expired: '登录已失效，请重新登录',
        expiredHint: 'Google 撤销或停用（例如测试状态下满 7 天）了这次的授权。',
        cancelNotice: '已取消登录。',
        checking: '检查中…',
        connecting: '请在浏览器里完成 Google 登录，完成后回到这里。',
        waitingState: '等待 Google 回调（state {state}）。如果浏览器端点没回来，打开右面的授权链接。',
        retryOther: '换用 Google 官方 CLI 客户端重试',
        retryGoogle: '用 Google 官方 CLI 客户端登录（无需自己的 OAuth 应用）',
        details: '详情',
        simulated: '处在模拟模式：只显示界面，不会真的发起请求。',
        yourClient: '你的客户端',
        cliClient: 'Google 官方 CLI 客户端',
        cancel: '取消',
        signIn: '使用 Google 账号登录',
        signOut: '退出登录',
        reconnect: '重新登录',
        deviceCode: '在 {url} 输入代码：',
        copy: '复制',
        copied: '已复制',
        deviceTitle: '设备码登录',
        deviceCancel: '取消设备码登录',
        gcloudButton: '用 gcloud 登录',
        gcloudRunning: '等待 gcloud 授权…',
        gcloudHint: '在本机运行 gcloud 的浏览器登录（Application Default Login），完成后自动接管凭据；这需要本机装有 Google Cloud SDK。',
        tokenTitle: '粘贴访问令牌',
        tokenHint: '在别的机器上执行 gcloud auth print-access-token，把输出粘到这里；令牌一小时有效。',
        tokenPlaceholder: 'ya29.…',
        tokenApply: '使用令牌',
        tokenApplying: '验证中…',
        tokenInvalid: '没有有效的访问令牌可按',
        clientCurrent: '当前凭据',
        clientReplace: '更换…',
        clientClear: '清除',
        secretTitle: '应用凭据（你自己的 OAuth 应用）',
        secretHint: '在 Google Cloud Console 启用 Drive API，新建类型为「桌面应用」的 OAuth 客户端，然后选择下载到的客户端 JSON。授权范围包含 Drive 与文档、表格、幻灯片。',
        chooseFile: '选择客户端 JSON…',
        verifying: '验证中…',
        saving: '保存中…',
        clientSaved: '客户端凭据已保存',
        settingsSaved: '插件设置已保存',
        settings: '插件设置',
        folderLabel: '工作文件夹 ID',
        folderHint: '取自 Drive 链接里的文件夹 ID。新建文件放在这里，搜索也优先从它开始；留空表示整个 Drive。',
        readOnlyLabel: '只读模式',
        readOnlyHint: '开启时模型只能读取和下载，不能新建或修改文件。',
        downloadDirLabel: '下载目录',
        downloadDirHint: '下载文件的本地目录；留空使用会话的工作目录。',
        saveSettings: '保存插件设置',
        serviceAccount: '服务账号',
        sourceAccount: '你的 Google 账号',
        sourcePublic: '文档公开链接',
        importButton: 'Google Drive',
        importTitle: '插入 Google 文档',
        importHint: '粘贴 Google 文档、表格或幻灯片链接：插件会把它导出成本地文件，并把文件路径写进输入框，助手可以按路径直接读取和修改。',
        importUrlLabel: '文档链接',
        importPlaceholder: 'https://docs.google.com/document/d/…',
        importAction: '添加文档',
        importing: '导出中…',
        importClose: '关闭',
        importSignIn: '打开 Google Drive 设置完成登录',
        importDetails: '详情',
        errors: {
          invalidLink: '这不是 Google 文档、表格或幻灯片链接。',
          noClient: '还没有可用的 OAuth 应用：请在下方选择你自己的客户端 JSON。',
          notSignedIn: '还没有登录 Google：请先在设置 → Google Drive 里登录。',
          importNotShared: '无法导出：请把文档共享给已登录的账号（或设为「知道链接的任何人可查看」），或先下载后作为附件发送。',
          signInFailed: '登录失败：{message}',
          signOutFailed: '退出登录失败：{message}',
          secretInvalid: '这个文件不是 OAuth 客户端 JSON。',
          secretSaveFailed: '应用凭据保存失败：{message}',
          clearFailed: '清除应用凭据失败：{message}',
          settingsFailed: '设置保存失败：{message}',
          importDone: '已导出 Google 文档：`{path}`（来源：{source}）',
          importFailed: '没能导出这个 Google 文档：{message}'
        }
      },
      en: {
        title: 'Google Drive',
        subtitle: 'Sign in once; it keeps working until you sign out.',
        account: 'Account',
        connected: 'Signed in as {email}',
        connectedNoEmail: 'Signed in',
        toolsPending: 'Connected, but the tools are not ready',
        toolsPendingHint: 'The tool process starts with the plugin; press Recheck if it never becomes ready.',
        toolsMissing: 'The tool process is not running with the plugin: press Recheck to restart it.',
        recheck: 'Recheck',
        rechecking: 'Checking…',
        notConnected: 'Not signed in',
        expired: 'Sign-in expired; sign in again',
        expiredHint: 'Google revoked or expired this grant (for example, seven days in testing status).',
        cancelNotice: 'Sign-in cancelled.',
        checking: 'Checking…',
        connecting: 'Finish signing in with Google in your browser, then come back here.',
        waitingState: 'Waiting for Google to redirect back (state {state}). If the browser never returns, open the authorize link.',
        retryOther: 'Retry with the Google CLI client',
        retryGoogle: 'Sign in with Google\'s own CLI client (no OAuth app of your own)',
        details: 'Details',
        simulated: 'Simulation mode: the page is rendered without calling the Host.',
        yourClient: 'your client',
        cliClient: 'Google CLI client',
        cancel: 'Cancel',
        signIn: 'Sign in with Google',
        signOut: 'Sign out',
        reconnect: 'Sign in again',
        deviceCode: 'Enter this code at {url}:',
        copy: 'Copy',
        copied: 'Copied',
        deviceTitle: 'Device sign-in',
        deviceCancel: 'Cancel device sign-in',
        gcloudButton: 'Sign in with gcloud',
        gcloudRunning: 'Waiting for gcloud…',
        gcloudHint: 'Runs gcloud\'s browser login (Application Default Login) on this machine and adopts the credentials; requires the Google Cloud SDK.',
        tokenTitle: 'Paste an access token',
        tokenHint: 'Run gcloud auth print-access-token on another machine and paste the output here; the token lasts an hour.',
        tokenPlaceholder: 'ya29.…',
        tokenApply: 'Use token',
        tokenApplying: 'Verifying…',
        tokenInvalid: 'No usable access token to apply',
        clientCurrent: 'Current credentials',
        clientReplace: 'Replace…',
        clientClear: 'Clear',
        secretTitle: 'App credentials (your own OAuth app)',
        secretHint: 'Enable the Drive API in Google Cloud Console, create an OAuth client of type “Desktop app”, then choose the client JSON you downloaded. Access covers Drive, Docs, Sheets, and Slides.',
        chooseFile: 'Choose client JSON…',
        verifying: 'Verifying…',
        saving: 'Saving…',
        clientSaved: 'Client credentials saved',
        settingsSaved: 'Plugin settings saved',
        settings: 'Plugin settings',
        folderLabel: 'Working folder ID',
        folderHint: 'Folder ID from the Drive URL. New files are created here and search starts here; empty means the whole Drive.',
        readOnlyLabel: 'Read-only mode',
        readOnlyHint: 'While on, the agent may only read and download, never create or modify.',
        downloadDirLabel: 'Download folder',
        downloadDirHint: 'Local folder for exports; empty means the session working directory.',
        saveSettings: 'Save plugin settings',
        serviceAccount: 'service account',
        sourceAccount: 'your Google account',
        sourcePublic: 'the public link',
        importButton: 'Google Drive',
        importTitle: 'Insert a Google document',
        importHint: 'Paste a Google Docs, Sheets, or Slides link: the plugin exports it to a local file and writes that path into the composer, so the agent can read and edit it by path.',
        importUrlLabel: 'Document link',
        importPlaceholder: 'https://docs.google.com/document/d/…',
        importAction: 'Add document',
        importing: 'Exporting…',
        importClose: 'Close',
        importSignIn: 'Open Google Drive settings to sign in',
        importDetails: 'Details',
        errors: {
          invalidLink: 'That is not a Google Docs, Sheets, or Slides link.',
          noClient: 'No OAuth app yet: choose your own client JSON below.',
          notSignedIn: 'Google is not connected yet: sign in from Settings → Google Drive first.',
          importNotShared: 'Could not export: share the document with the signed-in account (or for anyone with the link), or download it and attach the file.',
          signInFailed: 'Sign-in failed: {message}',
          signOutFailed: 'Sign-out failed: {message}',
          secretInvalid: 'That file is not an OAuth client JSON.',
          secretSaveFailed: 'Could not store the app credentials: {message}',
          clearFailed: 'Could not clear the app credentials: {message}',
          settingsFailed: 'Could not save settings: {message}',
          importDone: 'Exported the Google document to `{path}` (source: {source})',
          importFailed: 'Could not export that Google document: {message}'
        }
      }
    };

    /** The dictionary for one language tag; Chinese unless the Host speaks English. */
    const dict = lang => (/^en\b/i.test(lang || '') ? COPY.en : COPY.zh);

    /** This bundle's stylesheet, inserted once and removed by its disposer. */
    let styleTag = null;
    function insertStyles(css) {
      if (!styleTag || !styleTag.isConnected) {
        styleTag = document.createElement('style');
        styleTag.dataset.googleDrive = '';
        styleTag.textContent = css;
        document.head.append(styleTag);
      }
      const tag = styleTag;
      return () => {
        tag.remove();
        if (styleTag === tag) styleTag = null;
      };
    }

    const CSS = `
.gd-page { display:flex; flex-direction:column; gap:14px; padding:2px; max-width:720px; }
.gd-head { display:flex; flex-direction:column; gap:2px; }
.gd-title { margin:0; font-size:15px; font-weight:600; color:var(--dsw-alias-label-primary); }
.gd-sub { margin:0; font-size:12px; color:var(--dsw-alias-label-secondary); }
.gd-card { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; padding:12px 14px; background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); display:flex; flex-direction:column; gap:10px; }
.gd-h3 { margin:0; font-size:12px; font-weight:600; letter-spacing:.03em; text-transform:uppercase; color:var(--dsw-alias-label-secondary); }
.gd-row { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.gd-row.between { justify-content:space-between; }
.gd-account { display:flex; align-items:center; gap:12px; }
.gd-avatar { width:34px; height:34px; border-radius:50%; flex:none; display:grid; place-items:center;
  background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-weight:600; font-size:13px; }
.gd-avatar[data-on=true] { background:var(--dsw-alias-state-success-secondary); color:var(--dsw-alias-label-primary); }
.gd-who { display:flex; flex-direction:column; gap:2px; min-width:0; flex:1; }
.gd-who-main { font-weight:600; color:var(--dsw-alias-label-primary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gd-who-meta { font-size:12px; color:var(--dsw-alias-label-secondary); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.gd-dot { width:8px; height:8px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); flex:none; }
.gd-dot[data-on=true] { background:var(--dsw-alias-state-success-primary); }
.gd-field { display:flex; flex-direction:column; gap:4px; }
.gd-label { font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.gd-input { width:100%; box-sizing:border-box; padding:7px 10px; border-radius:8px; font:inherit; font-size:13px;
  border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
.gd-input:focus-visible, .gd-act:focus-visible, .gd-toggle:focus-visible, .gd-import-trigger:focus-visible, .gd-import-x:focus-visible {
  outline:2px solid var(--dsw-alias-brand-primary); outline-offset:-1px; }
.gd-hint { margin:0; font-size:12px; color:var(--dsw-alias-label-secondary); }
.gd-act { display:inline-flex; align-items:center; gap:6px; padding:6px 12px; border-radius:8px; font:inherit; font-size:13px;
  cursor:pointer; border:1px solid var(--dsw-alias-border-l2); background:transparent; color:var(--dsw-alias-label-primary); }
.gd-act:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); }
.gd-act:disabled { opacity:.55; cursor:default; }
.gd-act.primary { background:var(--dsw-alias-button-primary-fill); border-color:var(--dsw-alias-button-primary-fill);
  color:var(--dsw-alias-label-primary-foreground); }
.gd-act.primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); border-color:var(--dsw-alias-button-primary-hover); }
.gd-act.primary:disabled { background:transparent; border-color:var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); }
.gd-act.danger { color:var(--dsw-alias-state-error-primary); }
.gd-err { margin:0; font-size:12px; color:var(--dsw-alias-state-error-primary); word-break:break-word; }
.gd-ok { margin:0; font-size:12px; color:var(--dsw-alias-state-success-primary); word-break:break-word; }
.gd-warn { margin:0; font-size:12px; color:var(--dsw-alias-state-warn-primary); word-break:break-word; }
.gd-link { color:var(--dsw-alias-link); word-break:break-all; }
.gd-toggle { display:inline-flex; align-items:center; width:40px; height:22px; padding:2px; border-radius:11px; border:0;
  background:var(--dsw-alias-bg-layer-3); cursor:pointer; transition:background .15s; }
.gd-toggle[aria-checked=true] { background:var(--dsw-alias-button-primary-fill); }
.gd-toggle > span { width:18px; height:18px; border-radius:50%; background:var(--dsw-alias-switch-thumb, #fff); transition:transform .15s; }
.gd-toggle[aria-checked=true] > span { transform:translateX(18px); }
.gd-toggle:disabled { opacity:.55; cursor:default; }
.gd-code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; padding:6px 10px; border-radius:8px; background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-primary); letter-spacing:.08em; }
.gd-import-trigger { display:flex; align-items:center; gap:6px; padding:4px 10px; border-radius:8px; font:inherit; font-size:12px;
  cursor:pointer; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); }
.gd-import-trigger:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.gd-import-pop { display:flex; flex-direction:column; gap:8px; margin-top:8px; padding:10px 12px; border-radius:10px;
  border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.gd-import-head { display:flex; align-items:center; gap:8px; }
.gd-import-title { flex:1; font-size:12px; font-weight:600; color:var(--dsw-alias-label-primary); }
.gd-import-x { border:0; background:transparent; color:var(--dsw-alias-label-secondary); cursor:pointer; font-size:15px; line-height:1; padding:2px 4px; border-radius:6px; }
.gd-import-x:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.gd-import-details { font-size:12px; color:var(--dsw-alias-label-secondary); }
.gd-import-details > summary { cursor:pointer; }
.gd-import-notes { margin:6px 0 0; padding:8px; border-radius:8px; background:var(--dsw-alias-bg-layer-2);
  color:var(--dsw-alias-label-secondary); white-space:pre-wrap; word-break:break-word; font-size:11px; max-height:160px; overflow:auto; }
`;

    /** One HTTP call to the plugin's route. */
    async function call(path, options) {
      if (demo !== null) return demo.respond(path, options);
      const init = { headers: { accept: 'application/json' } };
      if (options !== undefined) {
        init.method = 'POST';
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(options);
      }
      const response = await fetch(`${API}${path}`, init);
      const body = await response.json().catch(() => null);
      return { ok: response.ok, body };
    }

    /** True when the text is a Google Docs, Sheets, or Slides link. */
    function isGoogleLink(text) {
      try {
        const url = new URL(String(text).trim());
        return /(^|\.)docs\.google\.com$/i.test(url.hostname) && /\/d\/[A-Za-z0-9_-]+/.test(url.pathname);
      } catch {
        return false;
      }
    }

    /** Read one language tag from the locale service. */
    function languageOf(locale) {
      if (!locale) return '';
      const snapshot = typeof locale.getSnapshot === 'function' ? locale.getSnapshot() : null;
      if (snapshot && typeof snapshot.language === 'string') return snapshot.language;
      const current = typeof locale.getLocale === 'function' ? locale.getLocale() : null;
      if (current && typeof current.language === 'string') return current.language;
      return '';
    }

    /** Subscribe to the Host locale and return `[lang, t]`. */
    function useCopy(ctx) {
      const [lang, setLang] = useState(() => languageOf(ctx ? ctx.get('locale') : undefined));
      useEffect(() => {
        const locale = ctx ? ctx.get('locale') : undefined;
        if (!locale || typeof locale.subscribe !== 'function') return undefined;
        const read = () => setLang(languageOf(locale));
        read();
        return locale.subscribe(read);
      }, [ctx]);
      return [lang, dict(lang)];
    }

    /** A switch with `role="switch"` semantics, labelled by its visible row label. */
    function Toggle(props) {
      return h('button', {
        type: 'button', className: 'gd-toggle', role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-labelledby': props.labelledBy, 'aria-describedby': props.describedBy,
        disabled: props.disabled,
        onClick: () => props.onChange(!props.checked),
      }, h('span', null));
    }

    /** Two initials for the avatar. */
    function initialsOf(state) {
      const source = state && (state.email || state.name) ? (state.email || state.name) : '';
      const first = String(source).split(/[@\s.]/)[0] || '';
      return first.slice(0, 2).toUpperCase() || '?';
    }

    /** The Google Drive settings page. */
    function SettingsPage(props) {
      const [, t] = useCopy(props.ctx);
      const simulation = demo !== null;
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState(null);
      const [notice, setNotice] = useState(null);
      const [signInUrl, setSignInUrl] = useState(null);
      const [signInClients, setSignInClients] = useState([]);
      const [report, setReport] = useState(null);
      const [device, setDevice] = useState(null);
      const [token, setToken] = useState('');
      const [draft, setDraft] = useState(null);
      const fileRef = useRef(null);

      const refresh = useCallback(async () => {
        const { ok, body } = await call('/status');
        if (ok && body && body.ok && body.state) {
          const next = body.state;
          setState(next);
          setDraft(current => current === null ? {
            folderId: next.folderId || '',
            downloadDir: next.downloadDir || '',
            readOnly: next.readOnly === true,
          } : current);
          return next;
        }
        return null;
      }, []);

      useEffect(() => { refresh(); }, [refresh]);

      // A browser sign-in resolves on the redirect page; this page polls until
      // it lands so the account card reflects it without a reload. A redirect
      // Google refused never comes back here, so a pending sign-in also reads
      // the Host's own report and says why. The last result wins: a refresh
      // can land while the token exchange is still writing, and the failure
      // check waits for the request to settle instead of reading that gap.
      useEffect(() => {
        if (!signInUrl) return undefined;
        let stopped = false;
        let attempts = 0;
        const timer = setInterval(async () => {
          if (stopped) return;
          attempts += 1;
          const next = await refresh();
          if (!next) return;
          if (next.signedIn) {
            stopped = true;
            setSignInUrl(null);
            setNotice({ ok: true, text: fill(t.connected, { email: next.email || '' }) });
            setReport(null);
            return;
          }
          // Give a slow exchange a few polls before calling the attempt failed.
          if (next.signingIn || attempts < 3) return;
          stopped = true;
          setSignInUrl(null);
          setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: next.lastError || 'unknown error' }) });
          const report = await call('/diagnostics');
          if (report.ok && report.body) setReport(report.body.diagnostics);
        }, 2000);
        return () => { stopped = true; clearInterval(timer); };
      }, [signInUrl, refresh, t]);

      // Device sign-in: the Host polls Google, this page polls the Host.
      useEffect(() => {
        if (!device || !device.flowId) return undefined;
        let stopped = false;
        const timer = setInterval(async () => {
          if (stopped) return;
          const { ok, body } = await call('/device/poll', { flowId: device.flowId });
          const result = ok && body && body.result ? body.result : null;
          if (!result) return;
          if (result.state === 'complete') {
            stopped = true;
            clearInterval(timer);
            setDevice(null);
            setNotice({ ok: true, text: fill(t.connected, { email: result.email || '' }) });
            refresh();
          } else if (result.state === 'failed') {
            stopped = true;
            clearInterval(timer);
            setDevice(null);
            setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: result.error || 'unknown' }) });
            const report = await call('/diagnostics');
            if (report.ok && report.body) setReport(report.body.diagnostics);
          }
        }, Math.max(5, Number(device.interval) || 5) * 1000);
        return () => { stopped = true; clearInterval(timer); };
      }, [device, refresh, t]);

      const failure = (key, body) => {
        if (body && body.code === 'NO_CLIENT') return t.errors.noClient;
        return fill(key, { message: (body && body.error) || 'unknown' });
      };

      /** Start a sign-in, optionally restarting it in place. */
      const startSignIn = async (options = {}) => {
        setBusy('sign-in');
        setNotice(null);
        setReport(null);
        try {
          // Open a blank tab inside the click gesture: the authorize URL only
          // exists after the Host answers, and a popup opened later is blocked.
          let popup = null;
          if (options.open !== false) {
            try { popup = window.open('', '_blank'); } catch { popup = null; }
          }
          const { ok, body } = await call('/sign-in', { restart: options.restart === true });
          if (ok && body && body.ok && typeof body.url === 'string') {
            setSignInUrl(body.url);
            setSignInClients(Array.isArray(body.clients) ? body.clients : []);
            if (popup !== null && !popup.closed) popup.location = body.url;
            else if (options.open !== false) window.location.assign(body.url);
          } else {
            if (popup !== null && !popup.closed) popup.close();
            setNotice({ ok: false, text: failure(t.errors.signInFailed, body) });
          }
        } catch (error) {
          setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: String(error && error.message ? error.message : error) }) });
        } finally {
          setBusy(null);
        }
      };

      /** Retry the open sign-in with another OAuth client. */
      const retryWith = async (clientId) => {
        setBusy('sign-in');
        setNotice(null);
        try {
          let popup = null;
          try { popup = window.open('', '_blank'); } catch { popup = null; }
          const { ok, body } = await call('/sign-in', { clientId });
          if (ok && body && body.ok && typeof body.url === 'string') {
            setSignInUrl(body.url);
            if (popup !== null && !popup.closed) popup.location = body.url;
            else window.location.assign(body.url);
          } else {
            if (popup !== null && !popup.closed) popup.close();
            setNotice({ ok: false, text: failure(t.errors.signInFailed, body) });
          }
        } finally {
          setBusy(null);
        }
      };

      /** Refresh the layer-by-layer report after a failure. */
      const loadReport = async () => {
        const { ok, body } = await call('/diagnostics');
        if (ok && body && body.diagnostics) setReport(body.diagnostics);
      };

      const cancelSignIn = async () => {
        await call('/sign-in/cancel', {});
        setSignInUrl(null);
        setNotice({ ok: true, text: t.cancelNotice });
      };

      const deviceSignIn = async () => {
        setBusy('device');
        setNotice(null);
        try {
          const { ok, body } = await call('/device/start', {});
          if (ok && body && body.ok) setDevice(body);
          else setNotice({ ok: false, text: failure(t.errors.signInFailed, body) });
        } catch (error) {
          setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: String(error && error.message ? error.message : error) }) });
        } finally {
          setBusy(null);
        }
      };

      const cancelDevice = () => {
        setDevice(null);
        setNotice({ ok: true, text: t.cancelNotice });
      };

      /** Run gcloud's own ADC login from the Host, then adopt what it wrote. */
      const gcloudSignIn = async () => {
        setBusy('gcloud');
        setNotice(null);
        try {
          const { ok, body } = await call('/gcloud', {});
          if (ok && body && body.state) {
            setState(body.state);
            setNotice({ ok: true, text: fill(t.connected, { email: body.state.email || '' }) });
          } else {
            setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: (body && (body.detail || body.error)) || 'unknown' }) });
          }
        } catch (error) {
          setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: String(error && error.message ? error.message : error) }) });
        } finally {
          setBusy(null);
        }
      };

      /** Adopt a token minted elsewhere. */
      const applyToken = async () => {
        if (token.trim() === '') {
          setNotice({ ok: false, text: t.tokenInvalid });
          return;
        }
        setBusy('token');
        setNotice(null);
        try {
          const { ok, body } = await call('/token', { accessToken: token.trim() });
          if (ok && body && body.state) {
            setState(body.state);
            setToken('');
            setNotice({ ok: true, text: fill(t.connected, { email: body.state.email || '' }) });
          } else {
            setNotice({ ok: false, text: fill(t.errors.signInFailed, { message: (body && (body.detail || body.error)) || 'unknown' }) });
          }
        } finally {
          setBusy(null);
        }
      };

      const signOut = async () => {
        setBusy('sign-out');
        setNotice(null);
        try {
          const { ok, body } = await call('/sign-out', {});
          if (ok && body && body.state) setState(body.state);
          else setNotice({ ok: false, text: fill(t.errors.signOutFailed, { message: (body && body.error) || 'unknown' }) });
        } finally {
          setBusy(null);
        }
      };

      const recheck = async () => {
        setBusy('recheck');
        setNotice(null);
        try {
          const { ok, body } = await call('/server/rebuild', {});
          if (ok && body && body.state) setState(body.state);
          else setNotice({ ok: false, text: failure(t.errors.signInFailed, body) });
        } finally {
          setBusy(null);
        }
      };

      const chooseClient = async event => {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;
        setBusy('client');
        setNotice(null);
        try {
          const text = await file.text();
          let json = null;
          try { json = JSON.parse(text); } catch { json = null; }
          if (json === null) {
            setNotice({ ok: false, text: t.errors.secretInvalid });
            return;
          }
          const { ok, body } = await call('/client', { json });
          if (ok && body && body.state) {
            setState(body.state);
            setNotice({ ok: true, text: t.clientSaved });
          } else {
            setNotice({
              ok: false,
              text: body && body.code === 'CLIENT_INVALID' ? t.errors.secretInvalid : fill(t.errors.secretSaveFailed, { message: (body && body.error) || 'unknown' }),
            });
          }
        } catch (error) {
          setNotice({ ok: false, text: fill(t.errors.secretSaveFailed, { message: String(error && error.message ? error.message : error) }) });
        } finally {
          setBusy(null);
        }
      };

      const clearClient = async () => {
        setBusy('client');
        setNotice(null);
        try {
          const { ok, body } = await call('/client', { action: 'clear' });
          if (ok && body && body.state) {
            setState(body.state);
            setNotice(null);
          } else {
            setNotice({ ok: false, text: fill(t.errors.clearFailed, { message: (body && body.error) || 'unknown' }) });
          }
        } finally {
          setBusy(null);
        }
      };

      const saveSettings = async () => {
        if (!draft) return;
        setBusy('settings');
        setNotice(null);
        try {
          const { ok, body } = await call('/settings', draft);
          if (ok && body && body.state) {
            setState(body.state);
            setDraft({ folderId: body.state.folderId || '', downloadDir: body.state.downloadDir || '', readOnly: body.state.readOnly === true });
            setNotice({ ok: true, text: t.settingsSaved });
          } else {
            setNotice({ ok: false, text: fill(t.errors.settingsFailed, { message: (body && body.error) || 'unknown' }) });
          }
        } catch (error) {
          setNotice({ ok: false, text: fill(t.errors.settingsFailed, { message: String(error && error.message ? error.message : error) }) });
        } finally {
          setBusy(null);
        }
      };

      // Three account postures the user must be able to tell apart: signed in
      // and working, signed in but the tools cannot run, and out of the
      // session either because they never signed in or because it expired.
      const toolsPending = state !== null && state.signedIn && !state.toolsReady;
      const account = state === null
        ? h('div', { className: 'gd-account' },
          h('span', { className: 'gd-dot', 'aria-hidden': true }),
          h('span', { className: 'gd-who-meta' }, t.checking),
        )
        : state.signedIn
          ? h('div', { className: 'gd-account' },
            h('div', { className: 'gd-avatar', 'data-on': 'true', 'aria-hidden': 'true' }, initialsOf(state)),
            h('div', { className: 'gd-who' },
              h('span', { className: 'gd-who-main' }, toolsPending ? t.toolsPending : state.email || t.connectedNoEmail),
              h('span', { className: 'gd-who-meta' }, toolsPending ? t.toolsPendingHint : state.name || ''),
            ),
            h('span', { className: 'gd-dot', 'data-on': toolsPending ? 'warn' : 'true', 'aria-hidden': true }),
          )
          : h('div', { className: 'gd-account' },
            h('div', { className: 'gd-avatar', 'aria-hidden': 'true' }, '?'),
            h('div', { className: 'gd-who' },
              h('span', { className: 'gd-who-main' }, state.expired ? t.expired : t.notConnected),
              h('span', { className: 'gd-who-meta' }, state.expired ? t.expiredHint : ''),
            ),
            h('span', { className: 'gd-dot', 'data-on': state.expired ? 'warn' : 'false', 'aria-hidden': true }),
          );

      const actions = [];
      const hasCliClient = signInClients.some(client => client.source !== 'configured');
      if (state !== null && state.signedIn) {
        actions.push(h('button', { key: 'out', type: 'button', className: 'gd-act danger', disabled: busy !== null, onClick: signOut }, t.signOut));
      } else if (signInUrl) {
        actions.push(h('button', { key: 'cancel', type: 'button', className: 'gd-act', onClick: cancelSignIn }, t.cancel));
        if (hasCliClient) {
          // "invalid_client" from a project-removed client dead-ends the flow;
          // the same sign-in can be pointed at a published Google CLI client.
          actions.push(h('button', {
            key: 'retry', type: 'button', className: 'gd-act', disabled: busy !== null,
            onClick: () => {
              const cli = signInClients.find(client => client.source !== 'configured');
              if (cli) retryWith(cli.clientId);
            },
          }, t.retryOther));
        }
      } else {
        actions.push(h('button', { key: 'in', type: 'button', className: 'gd-act primary', disabled: busy !== null, onClick: () => startSignIn() }, state && state.expired ? t.reconnect : t.signIn));
        actions.push(h('button', { key: 'dev', type: 'button', className: 'gd-act', disabled: busy !== null, onClick: deviceSignIn }, t.deviceTitle));
        actions.push(h('button', { key: 'gcloud', type: 'button', className: 'gd-act', disabled: busy !== null, onClick: gcloudSignIn }, busy === 'gcloud' ? t.gcloudRunning : t.gcloudButton));
      }
      if (toolsPending) {
        actions.push(h('button', { key: 'recheck', type: 'button', className: 'gd-act', disabled: busy !== null, onClick: recheck }, busy === 'recheck' ? t.rechecking : t.recheck));
      }

      const dirty = draft !== null && state !== null && (draft.folderId !== (state.folderId || '') || draft.downloadDir !== (state.downloadDir || '') || draft.readOnly !== (state.readOnly === true));
      const toolsMissing = state !== null && state.tools && !state.tools.found;
      const reportLines = report && Array.isArray(report.reports) && report.reports.length > 0
        ? report.reports.map(item => `[${item.layer}] ${item.message}`)
        : [];

      return h('div', { className: 'gd-page' },
        h('div', { className: 'gd-head' },
          h('h2', { className: 'gd-title' }, t.title),
          h('p', { className: 'gd-sub' }, t.subtitle),
        ),
        simulation ? h('p', { className: 'gd-warn' }, t.simulated) : null,
        h('div', { className: 'gd-card' },
          h('div', { className: 'gd-row between' }, h('h3', { className: 'gd-h3' }, t.account), h('div', { className: 'gd-row' }, actions)),
          account,
          signInUrl
            ? h('p', { className: 'gd-hint' },
              fill(t.waitingState, { state: (() => {
                try { return new URL(signInUrl).searchParams.get('state') || '?'; } catch { return '?'; }
              })() }),
              ' ',
              h('a', { className: 'gd-link', href: signInUrl, target: '_blank', rel: 'noreferrer' }, signInUrl))
            : null,
          device
            ? h('div', { className: 'gd-row' },
              h('span', { className: 'gd-hint' }, fill(t.deviceCode, { url: device.verificationUrl })),
              h('code', { className: 'gd-code' }, device.userCode),
              h('button', {
                type: 'button', className: 'gd-act',
                onClick: () => { if (navigator.clipboard) navigator.clipboard.writeText(device.userCode).catch(() => {}); },
              }, t.copy),
              h('button', { type: 'button', className: 'gd-act', onClick: cancelDevice }, t.deviceCancel),
            )
            : null,
          !signInUrl && !(state !== null && state.signedIn)
            ? h('details', { className: 'gd-import-details' },
              h('summary', null, t.tokenTitle),
              h('p', { className: 'gd-hint' }, t.tokenHint),
              h('div', { className: 'gd-row' },
                h('input', {
                  className: 'gd-input', type: 'password', value: token, placeholder: t.tokenPlaceholder,
                  'aria-label': t.tokenTitle, autoComplete: 'off',
                  onChange: event => setToken(event.target.value),
                }),
                h('button', { type: 'button', className: 'gd-act', disabled: busy !== null || token.trim() === '', onClick: applyToken }, busy === 'token' ? t.tokenApplying : t.tokenApply),
              ),
            )
            : null,
          toolsMissing ? h('p', { className: 'gd-warn' }, t.toolsMissing) : null,
        ),
        h('div', { className: 'gd-card' },
          h('div', { className: 'gd-row between' },
            h('h3', { className: 'gd-h3' }, t.secretTitle),
            state !== null && state.hasClient ? h('span', { className: 'gd-who-meta' }, t.clientCurrent + ' · ' + (state.clientId || '')) : null,
          ),
          h('p', { className: 'gd-hint' }, t.secretHint),
          h('div', { className: 'gd-row' },
            h('input', { ref: fileRef, type: 'file', accept: 'application/json,.json', style: { display: 'none' }, onChange: chooseClient }),
            h('button', {
              type: 'button', className: 'gd-act', disabled: busy !== null,
              onClick: () => { if (fileRef.current) fileRef.current.click(); },
            }, busy === 'client' ? t.verifying : state !== null && state.hasClient ? t.clientReplace : t.chooseFile),
            state !== null && state.hasClient
              ? h('button', { type: 'button', className: 'gd-act danger', disabled: busy !== null, onClick: clearClient }, t.clientClear)
              : null,
            !signInUrl && !(state !== null && state.signedIn) && !simulation
              ? h('button', { type: 'button', className: 'gd-act', disabled: busy !== null, onClick: () => startSignIn({ restart: true }) }, t.retryGoogle)
              : null,
          ),
        ),

        draft !== null
          ? h('div', { className: 'gd-card' },
            h('h3', { className: 'gd-h3' }, t.settings),
            h('label', { className: 'gd-field' },
              h('span', { className: 'gd-label' }, t.folderLabel),
              h('input', { className: 'gd-input', type: 'text', value: draft.folderId, onChange: event => setDraft({ ...draft, folderId: event.target.value }) }),
              h('span', { className: 'gd-hint' }, t.folderHint),
            ),
            h('label', { className: 'gd-field' },
              h('span', { className: 'gd-label' }, t.downloadDirLabel),
              h('input', { className: 'gd-input', type: 'text', value: draft.downloadDir, onChange: event => setDraft({ ...draft, downloadDir: event.target.value }) }),
              h('span', { className: 'gd-hint' }, t.downloadDirHint),
            ),
            h('div', { className: 'gd-row between' },
              h('label', { id: 'gd-readonly-label', htmlFor: 'gd-readonly', className: 'gd-label' }, t.readOnlyLabel),
              h(Toggle, {
                checked: draft.readOnly, labelledBy: 'gd-readonly-label', describedBy: 'gd-readonly-hint',
                onChange: value => setDraft({ ...draft, readOnly: value }),
              }),
            ),
            h('p', { id: 'gd-readonly-hint', className: 'gd-hint' }, t.readOnlyHint),
            h('div', { className: 'gd-row' },
              h('button', { type: 'button', className: 'gd-act primary', disabled: busy !== null || !dirty, onClick: saveSettings }, busy === 'settings' ? t.saving : t.saveSettings),
            ),
          )
          : null,
        notice ? h('p', { className: notice.ok ? 'gd-ok' : 'gd-err', role: notice.ok ? 'status' : 'alert' }, notice.text) : null,
        !notice || !notice.ok
          ? h('details', { className: 'gd-import-details', onToggle: event => { if (event.target.open) loadReport(); } },
            h('summary', null, t.details),
            reportLines.length > 0
              ? h('pre', { className: 'gd-import-notes' }, reportLines.join('\n'))
              : h('p', { className: 'gd-hint' }, report && report.available === false ? t.simulated : '…'),
            report && report.endpoint
              ? h('pre', { className: 'gd-import-notes' }, [
                `redirect_uri: ${report.endpoint.redirectUri}`,
                `origin: ${report.endpoint.origin || '(none)'}`,
                `client: ${report.endpoint.clientId} (${report.endpoint.clientSource || '?'})`,
                `clients tried: ${(report.endpoint.clientCandidates || []).join(', ')}`,
                `registered redirect URIs: ${(report.endpoint.registeredRedirectUris || []).join(', ') || '(none in the client JSON)'}`,
                `attempt: ${report.attempt || '(none)'}`,
              ].join('\n'))
              : null,
          )
          : null,
      );
    }

    /** The composer's Google Drive import bar. */
    function ComposerImport(props) {
      const [, t] = useCopy(props.ctx);
      const [open, setOpen] = useState(false);
      const [url, setUrl] = useState('');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [details, setDetails] = useState(null);
      const [signInNeeded, setSignInNeeded] = useState(false);
      const inputRef = useRef(null);
      const triggerRef = useRef(null);

      useEffect(() => {
        if (open && inputRef.current) inputRef.current.focus();
      }, [open]);

      // Closing returns focus to the trigger, so keyboard users are never
      // dropped on the document body.
      const close = () => {
        setOpen(false);
        setError(null);
        setDetails(null);
        setSignInNeeded(false);
        if (triggerRef.current && typeof triggerRef.current.focus === 'function') triggerRef.current.focus();
      };

      const insert = async () => {
        if (!isGoogleLink(url)) {
          setError(t.errors.invalidLink);
          return;
        }
        setBusy(true);
        setError(null);
        setDetails(null);
        setSignInNeeded(false);
        try {
          const { ok, body } = await call('/open', { url: url.trim() });
          if (!ok && body && (body.code === 'NOT_SIGNED_IN' || body.code === 'NO_CLIENT')) {
            setSignInNeeded(true);
            setError(t.errors.notSignedIn);
            return;
          }
          const attempt = ok && body && body.ok ? body.attempt : null;
          if (!attempt || !attempt.path) {
            setSignInNeeded(Boolean(body && body.code === 'NOT_SIGNED_IN'));
            setError(t.errors.importNotShared);
            setDetails(attempt && Array.isArray(attempt.notes) ? attempt.notes.join('\n') : (body && body.error) || 'unknown');
            return;
          }
          const message = fill(t.errors.importDone, { path: attempt.path, source: sourceLabel(t, attempt.source) });
          const actions = props.inputActions;
          if (actions && typeof actions.setDraft === 'function') {
            const draft = typeof props.useInput === 'function' ? props.useInput(current => current.draft) : '';
            const next = typeof draft === 'string' && draft.trim() !== '' ? `${draft.trimEnd()}\n\n${message}\n` : `${message}\n`;
            actions.setDraft(next);
          }
          setUrl('');
          close();
        } catch (thrown) {
          setError(t.errors.importNotShared);
          setDetails(String(thrown && thrown.message ? thrown.message : thrown));
        } finally {
          setBusy(false);
        }
      };

      const onKeyDown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          event.preventDefault();
          close();
        }
      };

      if (!open) {
        return h('button', {
          ref: triggerRef, type: 'button', className: 'gd-import-trigger',
          'aria-expanded': 'false', 'aria-haspopup': 'dialog', 'aria-controls': 'gd-import-pop',
          'aria-label': t.importButton, title: t.importButton,
          onClick: () => setOpen(true),
        }, t.importButton);
      }
      return h('div', {
        id: 'gd-import-pop', className: 'gd-import-pop', role: 'dialog', 'aria-label': t.importTitle,
        onKeyDown,
      },
        h('div', { className: 'gd-import-head' },
          h('span', { className: 'gd-import-title' }, t.importTitle),
          h('button', {
            type: 'button', className: 'gd-import-x', 'aria-label': t.importClose,
            onClick: close,
          }, '×'),
        ),
        h('p', { className: 'gd-hint' }, t.importHint),
        h('label', { className: 'gd-field' },
          h('span', { className: 'gd-label' }, t.importUrlLabel),
          h('input', {
            ref: inputRef, className: 'gd-input', type: 'url', value: url, placeholder: t.importPlaceholder,
            onChange: event => { setUrl(event.target.value); setError(null); },
            onKeyDown: event => { if (event.key === 'Enter' && !busy) { event.preventDefault(); insert(); } },
          }),
        ),
        h('div', { className: 'gd-row' },
          h('button', { type: 'button', className: 'gd-act primary', disabled: busy || url.trim() === '', onClick: insert }, busy ? t.importing : t.importAction),
        ),
        error ? h('p', { className: 'gd-err', role: 'alert' }, error) : null,
        signInNeeded ? h('p', { className: 'gd-hint' }, t.importSignIn) : null,
        details
          ? h('details', { className: 'gd-import-details' },
            h('summary', null, t.importDetails),
            h('pre', { className: 'gd-import-notes' }, details),
          )
          : null,
      );
    }

    return {
      name: 'google-drive',
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => insertStyles(CSS), 'google-drive: styles');
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'google-drive',
          order: 32,
          label: () => 'Google Drive',
        }, SettingsPage));
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'google-drive-import',
          order: 5,
          label: () => dict('').importButton,
        }, ComposerImport));
      },
    };
  },
});
