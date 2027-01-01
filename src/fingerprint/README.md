# 设备指纹（纯 JS）

原 `@zhuweiyou/magpie-marvis-fallback` 包，已并入主包 `src/fingerprint/`。

- `index.mjs`：导出 `mintUskey` / `mintMacUskey` / `macBusInfo` / `generateQimei` / `macForOpenid` / `qimeiConfig`
- `local-uskey.mjs`：Windows 版 uskey 纯 JS 现签（504 字符，AES-128-CBC + TEA 双反馈 + 自定义 base64）
- `mac-uskey.mjs`：macOS 版 uskey 纯 JS 现签（376 字符，WS `ext_meta` 用；TLV 载荷 + TEA16 双反馈 + XOR + AES-128-CBC + field16/crc16 + 自定义 base64）
- `qimei-wire.mjs`：qimei 请求的 protobuf 风格编码
- `qimei-sign.mjs`：qimei 请求签名（含纯 JS ChaCha20）
- `qimei-packet.mjs`：qimei 外层包组装（RSA + AES）
- `qimei-protocol.mjs`：qimei 响应解密解析
- `qimei-client.mjs`：qimei36 申请（generateQimei）
- `qimei-default.json`：qimei 申请配置（端点与公钥，不含凭据）
