# 腾讯 Marvis · magpie 供应商插件

把腾讯 Marvis 的模型接进 magpie 的供应商插件。
非官方插件，与腾讯公司无关。

**本版本固定走纯 JS 算法出票**（`@zhuweiyou/magpie-marvis-fallback`，所有平台都用它的纯 JS 实现）。

旧版本用的两个原生平台包暂时留在仓库里，主包已不再依赖，本版也不再使用：

- **Windows x64**：`@zhuweiyou/magpie-marvis-win32-x64`（4 个文件：`beacon_napi.node`、`qimei.dll`、`beacon_sdk.dll`、`beacon_wrapper.dll`）
- **macOS（Apple Silicon）**：`@zhuweiyou/magpie-marvis-darwin-arm64`（`beacon_napi.node` 和同目录的 `BeaconAPI_Base.framework`）
- **纯 JS 算法包**：`@zhuweiyou/magpie-marvis-fallback`（不依赖 native 文件）

## 在 magpie 里安装

1. 打开 magpie → **设置 → 插件 → 添加插件**
2. 在安装地址里填：

   ```
   @zhuweiyou/magpie-marvis
   ```

3. 装好后到 **设置 → 供应商**，启用 **腾讯 Marvis TENCENT**
4. 在该供应商下点 **添加账号**，用 QQ / 微信登录
5. 在模型列表里选一个 `marvis/...` 模型即可开始对话

命令行等价写法：

```bash
magpie plugin add @zhuweiyou/magpie-marvis
magpie plugin login marvis
magpie provider on marvis
```

## 提供的模型

共 8 个模型（模型列表里以 `marvis/` 开头）：

- `deepseek-v4-1-flash-261017`（主路由）
- `deepseek-v4-1-flash-261017-antidowngrade`（防降级路由）
- `deepseek-v4-flash-ga-260731`
- `hy3`
- `claude-sonnet-4-6`
- `claude-opus-4-6`
- `gpt-5.4-2026-03-05`
- `HY-Vision-2.0-instruct`

## 常见问题

- **图片识别有问题**：默认视觉模型是 `marvis/HY-Vision-2.0-instruct`；如果识别不准或识别不了，请在供应商设置中指定其它视觉模型。
- **`503 header_unavailable`**：确认已装 `@zhuweiyou/magpie-marvis-fallback`（本版固定走纯 JS 算法）。
- **`403 risk_blocked`（4100404）**：上游风控拦截，不是登录失效。先停用等待冷却，不要连续重试。
- **登录过期**：重新走一遍「添加账号」的登录方式。
- **主路由答非所问 / 模型被换**：账号可能被服务端改路由到旧快照 `deepseek-v4-flash-ga-260731`，可改用 `deepseek-v4-1-flash-261017-antidowngrade` 槽位。
