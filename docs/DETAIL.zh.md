# Google Drive

通过助手的工具读取、修改、下载 Google 文档、表格、幻灯片与 Drive 文件，并在这个插件自己的设置页里完成 Google 登录。

![Google Drive 设置页：账号卡片、应用凭据与插件设置](preview.zh.svg)

## 在哪里找到

- **设置 → Google Drive**：账号卡片、Google 登录、自己的 OAuth 客户端 JSON，以及插件设置。
- **输入框下方的 Google Drive 按钮**：粘贴文档、表格或幻灯片链接，导出成本地文件，并把路径写进消息。

## 登录前准备

插件需要一个属于你自己的 OAuth 应用：

1. 在 Google Cloud Console 启用 **Drive API**。
2. 新建类型为 **桌面应用** 的 OAuth 客户端，下载它的 JSON。
3. 在本页「应用凭据」里选择该 JSON，然后点 **使用 Google 账号登录**（没有浏览器时用 **设备码登录**）。

授权范围包含 Drive 以及文档、表格、幻灯片。令牌保存在凭据库而不是配置里，后台自动续期，退出登录时撤销授权。

## 工具

助手以 `mcp__gdrive__*` 调用这些工具：`search`、`list_folder`、`file_info`、`read_document`、`read_spreadsheet`、`read_slides`、`read_file`、`download`，以及编辑类 `document_create`、`document_replace`、`document_append`、`sheet_create`、`sheet_update`、`sheet_append`、`file_rename`。它们运行在配套的 VS Code 扩展 `michengai.gdrive-tools` 中；扩展缺失时设置页会直接提示。

## 限制

- 编辑工具要求关闭 **只读模式**；在此之前助手只能读取和下载。每次编辑仍然是一次普通工具调用，会话的审批策略可以拦截。
- 助手只能看到已登录账号能看到的内容。
- Google 原生文件按所选格式导出（`docx`、`xlsx`、`pptx`、`pdf`、`csv`、`md` 等）；上传的 Office 文件按原样下载。
- 关闭插件会撤下它的工具与设置页；已保存的登录状态保留到你主动退出。
