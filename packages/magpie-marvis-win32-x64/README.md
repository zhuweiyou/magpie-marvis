# Windows x64 native

来自 Marvis Windows 客户端 1.60.3700.78 的 `win32-native` 目录，随 `@zhuweiyou/magpie-marvis` 主包按 os/cpu 自动安装。

| 文件 | 说明 |
| --- | --- |
| `beacon_napi.node` | Beacon SDK 的 Node-API 入口，`fingerprint.mjs` 加载的就是它 |
| `beacon_sdk.dll` | Beacon SDK |
| `beacon_wrapper.dll` | Beacon wrapper |
| `qimei.dll` | Qimei 设备指纹 |

四个文件必须齐全并放在同一目录：`beacon_napi.node` 会从同目录动态加载其余 DLL，缺一个就无法初始化。
