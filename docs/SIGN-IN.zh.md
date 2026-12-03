# Google Drive 登录排障（改版后的行为）

这次修改解决了三类问题：回调地址被 DSH 拒收、气泡里看不到真实错误、客户端被 Google 判为无效时无路可走。

## 1. 回调现在能回到插件了
Google 跳回的 `http://127.0.0.1:7127/google-drive/oauth2callback?...` 是一次**不带 Cookie 的普通浏览器跳转**，
原先被 DSH 的受信校验挡成 401。现在这个地址注册为独立路由，自带"只接受回环主机 + 一次性 state + 只处理 GET"的护栏；
面板的其它接口仍走原来的 Cookie 校验。已实测：未认证访问回调返回 200 页面，访问其它插件接口仍是 401。

## 2. 失败原因会直接显示在设置页
点「使用 Google 账号登录」后会：
- 新标签页打开 Google；若 Google 直接拒绝（例如 `redirect_uri_mismatch`），标签页会显示**原因 + 修复步骤**，
  并给出一个 `attempt` 编号；
- 设置页 2.5 秒轮询，一旦判定这次登录失败，会在气泡里显示服务端记录的最后一条原因；
- 展开「详情」可看到逐层报告（authorize / token-exchange / end-of-jump / device-start …），
  以及本次实际用的 `redirect_uri`、origin、客户端 ID、试过的客户端与客户端 JSON 里声明的重定向地址。

## 3. 客户端无效时的退路
- 「换用 Google 官方 CLI 客户端重试」：同一笔登录换成 rclone 公开的桌面客户端（Google 已知类型）再试；
- 「用 Google 官方 CLI 客户端登录」：不依赖你自己的 OAuth 应用。

注意：**设备码登录对桌面应用客户端不可用**（Google 返回 `invalid_client: Invalid client type`），
详情里会如实列出每个客户端的结果。桌面客户端请用浏览器登录。

## 最常见的失败与对应处理
| 页面错误 | 处理 |
|---|---|
| `redirect_uri_mismatch` | 在 Cloud Console → 凭据 → 你的桌面客户端 → 授权重定向 URI 里加上 `http://localhost:7127/google-drive/oauth2callback`（桌面客户端也接受不带路径的 `http://localhost`） |
| `invalid_client` | 重新下载客户端 JSON；项目要启用 Drive API |
| `invalid_grant: Malformed auth code` | 授权时与换码时用的 `redirect_uri` 不一致。桌面客户端按 **localhost:端口** 校验重定向，现在两处已统一为同一个固定字符串（`http://localhost:7127/google-drive/oauth2callback`），重新登录即可 |
| `access_denied` | 同意页被点了取消 |
| `org_internal` / `invalid_scope` | 同意屏幕用户类型与账号不匹配，或测试用户没加你的账号 |

## 回环地址的规则（重要）
Google 对桌面应用客户端按 **loopback host:port** 判断重定向身份。插件现在两条腿都用同一个字符串：

```text
http://localhost:7127/google-drive/oauth2callback
```

- 授权请求和换码请求逐字一致，不会再出现"同一客户端却报 Malformed auth code"；
- 浏览器上 `localhost` 与 `127.0.0.1` 两种写法都能落回插件；
- 若 DSH 换了端口，插件会从请求里自动学习，无需手工改配置。

若 Google 把地址转到中间的 "jump" 页而不是回到插件，详情里会记录 `lesson` 这一层，并带上 `on_completion` 值，便于继续定位。

## 设备码登录为什么总是 `Invalid client type`
Google 从 2022 年起只为**登记了设备流**的客户端签发设备码；自建的桌面应用客户端和官方便携 CLI 客户端都会被拒
（实测三个客户端在 `oauth2.googleapis.com/device/code` 与旧端点都返回 `invalid_client: Invalid client type`）。
所以设备码只适合用 `gcloud auth application-default login --no-launch-browser` 生成的那类凭据。
日常请用「使用 Google 账号登录」。

## 两条不依赖回环跳转的登录路径（本次新增）
- **用 gcloud 登录**：在装好 Google Cloud SDK 的机器上点这个按钮，插件会运行
  `gcloud auth application-default login --no-launch-browser --scopes=…`，你在它弹出的网页里确认一次，
  插件随即接管 gcloud 写下的凭据（含 refresh token，可持续使用）。
- **粘贴访问令牌**：在别处执行 `gcloud auth print-access-token`，把结果粘贴进来，一小时有效，到期需重新粘贴。
  （这一项连同上面的 gcloud 登录都在「账号」卡片里。）

