# echo-plugin-xiaoya-speaker

为 [EchoMusic](https://github.com/hoowhoami/EchoMusicPlugins) 开发的 **小雅 Home 音箱远程输出插件**。

启用后，EchoMusic 解析的在线音乐直链（含账号权限内的 320K / FLAC / VIP 歌曲）可一键推送到局域网内运行 [xiaoya-home-player](https://github.com/asiflying/xiaoya-home-player) 的小雅 Home 音箱播放，同时电脑端保持歌词、进度条和播放队列同步。

## 功能特性

- **播放栏一键切换**：右侧播放栏新增「小雅音箱」按钮（启用时显示 `雅` 徽标），在电脑扬声器与小雅音箱之间切换；
- **原生音量条直接联动（v1.2.0）**：切到小雅模式时，自动通过本地回环静音 WAV 流（`ctx.webServer`）保持电脑无声，**直接复用 EchoMusic 自带的播放栏音量滑块与静音按钮调节小雅硬件音量**；切回本机扬声器时自动恢复原电脑音量，无需多余的第二个音量图标；
- **多端归属锁（防串台）**：基于服务端 `trackSeq` 判断当前曲目归属，手机端接管音箱后电脑插件不会误暂停或误拖动手机正在播放的歌曲；
- **设置与控制页**：左侧栏「小雅音箱」与「插件设置」页支持修改音箱地址、测试连接、调节小雅硬件音量（0–100%）以及暂停/继续/停止音箱。

## 安装方法

1. 打开 EchoMusic → **插件管理** → **打开目录**；
2. 将本仓库目录复制为 `<EchoMusic插件目录>/xiaoya-speaker`（确保 `manifest.json` 在该目录第一层）；
3. 启用 **「小雅 Home 音箱输出」**；
4. 在左侧栏 **「小雅音箱」** 中填写你的音箱地址（例如 `http://192.168.1.100:8080`），点击 **保存并测试**。

## 权限说明

- `audioSource: true`：捕获 EchoMusic 解析后的真实音频 URL 推送给小雅，并在小雅模式下将本机输出替换为等长静音流；
- `webServer: true`：仅在 `127.0.0.1` 回环地址提供等长静音 WAV 流（支持 HTTP Range 拖动进度）；
- `unrestrictedNetwork: true`：访问局域网 HTTP 音箱控制接口（`/api/play`、`/api/control`、`/api/status`）。

## License

MIT
