# 腾讯 Marvis · magpie 供应商插件

把腾讯 Marvis 的模型接进 magpie 的供应商插件。
非官方插件，与腾讯公司无关。

## 在 magpie 里安装

<p>
  <a href="https://usemagpie.ai/p/@zhuweiyou/magpie-marvis">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://usemagpie.ai/img/add-to-magpie-light.svg">
      <img src="https://usemagpie.ai/img/add-to-magpie.svg" alt="Add to magpie" width="176" height="40">
    </picture>
  </a>
</p>

点击上面的按钮会打开 magpie 的插件页并弹出 `@zhuweiyou/magpie-marvis` 的详情，确认后点「安装」即可（链接本身不会自动安装）。

1. 打开 magpie → **设置 → 插件 → 添加插件**
2. 在安装地址里填 npm 包名 `@zhuweiyou/magpie-marvis`（也可以直接填 GitHub 仓库地址 `https://github.com/zhuweiyou/magpie-marvis`）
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

模型列表（模型列表里以 `marvis/` 开头，模型名就是上游 `api.id`）：

- `deepseek-v4.1-flash-external`
- `deepseek-v4-pro-external`
- `deepseek-v4.1-flash-official`
- `deepseek-v4-flash-official`
- `deepseek-v4-pro-official`
- `deepseek-v4-flash-volcengine`
- `hy3-preview-agent-real`
- `hy4`
- `hy4-flash`
- `hunyuan-turbos-vision`
- `venus-vision-llm`
- `main-auto`
- `file-auto`
- `computer-auto`
- `browser-auto`
- `app-auto`
- `marvis-image`（文生图，在 magpie 的「生图模型」里用，不走对话）

## 文生图

`marvis-image` 是图像生成模型，走 `/v1/images/generations`（OpenAI images 形状），不走 `/v1/chat/completions`。

### 在 magpie 里配置

1. 安装/升级插件后，模型列表里会出现 `marvis/marvis-image`
2. 打开 **设置 → 模型 → 生图模型**（图像生成），选择 `marvis/marvis-image` —— 不选或选「自动」时，magpie 可能会挑别的生图模型
3. 可选：在 **设置 → 模型 → 生图超时** 调整等待时间（默认 5 分钟，可设 1~60 分钟；插件自己轮询上限 15 分钟，到点由 magpie abort）
4. 要在 Agent 里用：在 magpie 的 **资源库** 把 **Magpie Image** 添加给对应 Agent（Claude Code / Codex / DSH 等；也可以在「生图模型」页面点「把 Magpie Image 添加给 Agent…」）。Agent 会得到 `generate_image` / `generation_result` 工具，图片默认保存在当前项目的 `generated-images/`，可以用 `path` 指定位置
5. 不通过 Agent 时，也可以直接调用 magpie 的 `/v1/images/generations`：

```bash
curl -s http://127.0.0.1:3425/v1/images/generations \
  -H "Content-Type: application/json" \
  -d '{"model":"marvis/marvis-image","prompt":"一只坐在窗台上的橘猫，水彩风","size":"1024x1024","n":1}'
```

返回 `{"created":…,"data":[{"b64_json":"…"}]}`（PNG base64）。

### 边界

- 生成较慢：实测 512×512 约 50 秒，尺寸越大越慢；Magpie Image 的工具调用约 20 秒没完成会先返回 id，再用 `generation_result` 等结果
- `size` 写 `宽x高`（如 `1024x1024`）；不写或写 `auto` 由上游自己定
- `n` 最多 4（逐个排队生成，时间翻倍）
- 不支持 `/images/edits`（返回 400）；Magpie Image 的 `reference_images` 编辑/合成也不可用
- 在对话里选 `marvis-image` 会返回本地 404（提示去「生图模型」里选）

## 流式输出是一块一块的

上游不是逐 token flush，而是攒到 ~4KB 才发一片（直连实测 read 大小扎堆 4090 / 4096B）：正文每 1.1~1.8 秒才到 100~170 字。客户端拿到的粒度就是「停一下、蹦一段」，任何 UI 都做不出逐字效果 —— 数据里就没有那个粒度。

这不是插件或 magpie 的缓冲：同一条网络、同一个网关跑别的供应商，是每 10ms 一个 delta。

想要打字机手感，在供应商卡片上打开 **流式平滑**（默认关）。它在插件里把**已经收到的正文**重新按节奏放出去：

- 常态滞后的时间常数默认 800ms（调大更顺、也更晚）；收尾有**硬上限**：进入收尾（`finish_reason`、`[DONE]` 或上游正常结束）后最多再把缓冲摊 `max(400ms, 预算 ÷ 2)`，不会让 agent 等；
- 只动 `choices[].delta.content`：`role` / `tool_calls` / `finish_reason` / `usage` / `[DONE]` 原样透传，工具调用不排队；
- 只对 `chat/completions` 的流式请求生效；`/messages`（Anthropic）与 `/responses` 的 delta 形状不同，这层不认，原样放行；
- 上游中途断流不会被伪装成「正常结束」：流以 error 收尾，宿主可以重试（已经显示出去的正文不受影响，缓冲里没放完的按截断处理）；
- 实测（同一份上游字节 tee 两路）：100ms 窗口里有新字 **16~26% → 78~85%**，每次出现的字数 p50 **64~77 → 2**，最后一个字晚约 0.4 秒。

本地调试用 `MARVIS_SMOOTH`（**优先于**供应商卡片上的开关）：

- `off` / `0` 关；`on` / `1` / `true` 开，用默认预算；数字（如 `800`）开，并把这个数当预算（毫秒）。

想看 A/B（需要本地 magpie 网关）：

```bash
npm run demo:smooth -- marvis/deepseek-v4.1-flash-external 800
# 等价于 node scripts/smooth-demo.mjs <model> [budgetMs] [catchupEndS] [tailMs]
```

想去掉这一层：删 `src/marvis/smooth-stream.mjs`、`src/marvis/weir-pacing.mjs`、`src/marvis/THIRD-PARTY.md`、两个测试文件和 `scripts/smooth-demo.mjs`，再去掉 `loader.mjs` 顶部的 `import { smoothSetting, smoothStream }` 与 `maybeSmooth` 那一段、`context.mjs` 里的 `smooth_stream` 选项、`package.json` 里的 `demo:smooth`（没有别处引用）。

## 常见问题

- **`403 risk_blocked`（4100404）**：上游设备级风控拦截，不是登录失效。插件之后会在本地冷却（10 → 20 → 40 → 80 → 120 分钟），冷却期内不再向上游发请求；冷却结束后也别连续重试。上游的设备级封禁可能持续很久，建议在供应商设置里把每分钟请求数（maxRPM）设为 20 左右。
- **登录过期**：重新走一遍「添加账号」的登录方式。
