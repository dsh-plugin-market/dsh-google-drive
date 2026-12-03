# Google Drive 插件 — 页面验证清单（供用户在已登录的 GUI 中逐项确认）

插件已安装并在运行中的 Web 进程里激活（无需重启）。因为设置页调用的是只对已认证浏览器开放的
`/google-drive/*` 路由，命令行拿不到页面登录态，下面的项目前无法在无浏览器环境中截图验证；
每一步的预期结果都已在 Host 侧用假上下文验证过（见每条括注）。

## 1. 找到入口
- [ ] 侧边栏 **设置 → Google Drive**（排在 技能管理 之后）。
  预期：标题「Google Drive」+ 副标题「登录一次即可长期使用，直到你主动退出。」
- [ ] 输入框下方出现一个小按钮 **Google Drive**（悬停显示提示文字）。

## 2. 选择应用凭据（首次）
- [ ] 在「应用凭据（你自己的 OAuth 应用）」卡片点 **选择客户端 JSON…**，选 Google Cloud 控制台
    下载的桌面应用客户端 JSON。
  预期：右侧出现客户端 ID；提示「已保存」。
  （Host 验证：POST /client 返回 200 + hasClient:true；选错文件返回 400 CLIENT_INVALID。）

## 3. 登录
- [ ] 点 **使用 Google 账号登录**。
  预期：新标签页打开 accounts.google.com 授权页；本页显示「请在浏览器里完成 Google 登录…」和
     **取消** 按钮；授权完成后标签页显示「Signed in」，本页 2 秒内变为「已登录：邮箱」。
  （Host 验证：授权 URL 的 redirect_uri = `http://127.0.0.1:7127/google-drive/oauth2callback`，
   scope 含 `https://www.googleapis.com/auth/drive`，PKCE S256、access_type=offline、prompt=consent。）
- [ ] 或点 **用设备码登录**。
  预期：显示「在 https://www.google.com/device 输入代码：XXXX-XXXX」+ **复制**；完成后变已登录。
  （Host 验证：POST /device/start 会真的去问 Google，凭据无效时如实返回错误。）

## 4. 登录状态维护
- [ ] 关闭并重新打开设置页，仍是「已登录」。
- [ ] 点击 **退出登录**：变回「未登录」，Google 侧的授权被撤销（下次要用需重新授权）。

## 5. 插件设置
- [ ] 修改 **工作文件夹 ID** / **下载目录** / **只读模式** 后点 **保存插件设置**，预期显示「已保存」，
     重新打开设置页仍保持。
  （Host 验证：POST /settings 走 configEditor；本测试环境里 configEditor 不可用时返回 409 并说明原因。）
- [ ] 工具是否可用：让助手「列出我的 Drive 最近文件」。若出现黄字提示
     「The Google workspace tools extension … is not installed」，说明工具进程还没装好
     （需要安装 VS Code 扩展 `michengai.gdrive-tools`，或在插件配置里设 `extensionPath`）。

## 6. 输入框的 Google Drive 按钮
- [ ] 点开，粘贴一个 Google 文档链接 → **添加文档**。
  预期：成功时把「已导出 Google 文档：`<本地路径>`（来源：…）」插入输入框；失败时显示原因
     （例如文档未共享、需要登录）。格式不对时提示「这不是 Google 文档、表格或幻灯片链接。」
  （Host 验证：坏链接返回 400 INVALID_LINK。）
