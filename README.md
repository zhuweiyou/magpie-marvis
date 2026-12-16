# magpie-marvis

pnpm workspace：

- `packages/magpie-marvis` — 主包，npm：`@zhuweiyou/magpie-marvis`
- `packages/magpie-marvis-win32-x64` — Windows x64 平台包
- `packages/magpie-marvis-darwin-arm64` — macOS arm64 平台包

主包的 `optionalDependencies` 指向两个平台包，npm 按 os/cpu 只安装当前平台的那个；两个平台包的版本固定为对应 Marvis 客户端的版本号。

## 发版

- 主包 `@zhuweiyou/magpie-marvis`：GitHub Actions → Release → Run workflow，选 `patch` / `minor` / `major`。workflow 自动 bump 版本、提交 main、打 tag、建 GitHub Release、发布 npm。
- 平台包 `@zhuweiyou/magpie-marvis-win32-x64`（1.60.3700）、`@zhuweiyou/magpie-marvis-darwin-arm64`（1.60.3111）版本固定，不进自动化，需要时手动 `npm publish --access public`。
