# @zhuweiyou/magpie-marvis-fallback

`@zhuweiyou/magpie-marvis` 的**纯 JS 设备指纹兜底包**。

主包在两个已有原生平台上走原生平台包（Windows x64 → `@zhuweiyou/magpie-marvis-win32-x64`，
macOS Apple Silicon → `@zhuweiyou/magpie-marvis-darwin-arm64`）。**其他平台（Linux 等）
没有原生平台包，自动走本包**：不需要 `beacon_napi.node` / DLL，`uskey` 和 `qimei36` 都由纯 JS
算法算出来。

## 主包怎么用它

- `uskey`：`mintUskey(qimei36, busInfo)`，按本次请求的 busInfo 现签（504 字符）
- `qimei36`：按 `originOpenID` 派生固定 MAC → 向 `snowflake.qq.com/ola/v2` 申请 → 按 openid 落盘缓存
  （第一次约 600ms，之后 1ms）
- 一个 openid 一台独立虚拟设备，MAC 由 openid 的 sha256 确定性派生，重启不换指纹

主包以 dependencies 自动安装本包，无需手动安装。

## 文件

| 文件 | 说明 |
| --- | --- |
| `index.mjs` | 入口：导出 `mintUskey` / `generateQimei` / `macForOpenid` / `qimeiConfig` |
| `src/local-uskey.mjs` | uskey 纯 JS 现签（AES-128-CBC + TEA 双反馈 + 自定义 base64） |
| `src/qimei-wire.mjs` | qimei 请求的 protobuf 风格编码 |
| `src/qimei-sign.mjs` | qimei 请求签名（含纯 JS ChaCha20） |
| `src/qimei-packet.mjs` | qimei 外层包组装（RSA + AES） |
| `src/qimei-protocol.mjs` | qimei 响应解密解析 |
| `src/qimei-client.mjs` | qimei36 申请（generateQimei） |
| `src/qimei-default.json` | qimei 申请配置（端点与公钥，不含凭据） |
