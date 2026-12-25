# 第三方代码与许可

## weir-smoothstreaming

`src/marvis/weir-pacing.mjs` 里的「积压比例速率」算法来自
[VII-Cae/weir-smoothstreaming](https://github.com/VII-Cae/weir-smoothstreaming)：

> Smooth streaming text for LLM chat UIs. ~215 lines of code, no dependencies, MIT.

本仓库只搬了它的速率公式（`cps = clamp(backlog / catchup, min, max)`），去掉了 DOM /
`requestAnimationFrame` 部分，并按 Node 里常驻定时器的场景改了 credit 规则
（缓冲空了清零、上限两帧的量），详见 `weir-pacing.mjs` 文件头的对照说明。

以下为该项目的完整许可声明：

```
MIT License

Copyright (c) 2026 VII-Cae (VII)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
