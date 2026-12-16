# 腾讯 Marvis · magpie 供应商插件

把腾讯 Marvis 的模型接进 magpie 的供应商插件。非官方插件，与腾讯公司无关。

## 安装

> ⚠ 不要直接填 GitHub 仓库地址来安装插件——本仓库是 pnpm workspace，仓库根不是插件包，这样装不了。请填 npm 包名。

在 magpie 设置 → 插件 → 添加插件 里填：

```
@zhuweiyou/magpie-marvis
```

或命令行：

```bash
magpie plugin add @zhuweiyou/magpie-marvis
```

装好后到 设置 → 供应商，启用 **腾讯 Marvis TENCENT**，点 **添加账号** 用 QQ / 微信登录。

完整说明见 [packages/magpie-marvis/README.md](./packages/magpie-marvis/README.md)。
