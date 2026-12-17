# AporiaX Local 1.1.4

[本地版下载与更新](https://captainland.github.io/AporiaX_web/#download) · [使用教程](https://captainland.github.io/AporiaX_web/#guide) · [连接模型](https://captainland.github.io/AporiaX_web/#api-key) · [English](README_EN.md)

在自己的工作区里读代码、修改文件、运行测试并检查结果。任务和执行记录保存在本机，不需要注册。支持本地模型和自备 API，使用远程服务时请求会发送给你选择的服务商。

Windows x64 安装包与普通版使用独立的安装目录和配置。应用不包含模型权重；使用本地模型时请先启动兼容的模型服务。联网工具及首次下载 OCR 语言包需要网络。

## 从源码启动

安装 Node.js 22.16 或更新版本，依次运行 `npm ci`、`npm run build`、`npm start`。打开「设置 → 模型与 API」添加模型服务。Windows x64 可用 `npm run dist:win` 构建安装包，默认不会发布。

[本地控制接口](docs/LOCAL_CONTROL.md) · [源码许可](LICENSE) · [第三方声明](licenses/NOTICE.txt)
