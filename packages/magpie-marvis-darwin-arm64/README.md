# macOS native

提取自 Marvis 客户端安装包 `/Applications/Marvis.app`（Marvis 1.60.3111，arm64，build 20261208220923）：

随 `@zhuweiyou/magpie-marvis` 主包按 os/cpu 自动安装。运行时不读客户端，只用本平台包内这些文件。

| 文件 | 客户端原路径 |
| --- | --- |
| `beacon_napi.node` | `Contents/Resources/native/beacon/beacon_napi.node` |
| `BeaconAPI_Base.framework` | `Contents/Frameworks/BeaconAPI_Base.framework` |
| `qimei_napi.node` | `Contents/Resources/native/qimei_napi.node` |
| `libbeacon_wrapper.dylib` | `Contents/Resources/bin/libbeacon_wrapper.dylib` |

`fingerprint.mjs` 加载的是 `beacon_napi.node`。它依赖
`@rpath/BeaconAPI_Base.framework/Versions/A/BeaconAPI_Base`，而它的 LC_RPATH 含
`@loader_path` —— 所以 `BeaconAPI_Base.framework` 必须和 `beacon_napi.node` 放在同一目录，
不需要任何 `DYLD_*` 环境变量。

`qimei_napi.node` / `libbeacon_wrapper.dylib` 是客户端同组件的其他形态，一并提取备用；
当前指纹通道只加载 `beacon_napi.node`。
