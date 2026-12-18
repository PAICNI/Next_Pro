# Next Pro 0.1.7 源码说明

Next Pro 自有代码采用 [Apache-2.0](LICENSE)。Mihomo 及其 Android 适配版本采用 [GPL-3.0](packaging/MIHOMO-LICENSE.txt)。其他依赖见 [第三方说明](packaging/THIRD-PARTY.txt)。

构建步骤见 README.md 第九节。使用 Node.js 22.12 或更新版本，依次运行 `npm ci`、`npm run check`、`npm run core:install` 和 `npm start`。安装依赖和构建需要联网。文档中的 dist 链接指向构建产物。

third-party 目录保存 Mihomo v1.19.35 上游源码和 Android 适配源码。补丁在 packaging/mihomo-android-vpn.patch。

本包未提供原 Android 签名密钥。首次构建会创建新测试密钥。覆盖安装原应用需要匹配的应用 ID 与签名。
