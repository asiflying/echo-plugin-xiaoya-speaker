# echo-plugin-xiaoya-speaker

为 [EchoMusic](https://github.com/hoowhoami/EchoMusicPlugins) 开发的 **小雅 Home 音箱远程输出插件**。

启用后，EchoMusic 解析的在线音乐直链（含账号权限内的 320K / FLAC / VIP 歌曲）可一键推送到局域网内运行 [xiaoya-home-player](https://github.com/asiflying/xiaoya-home-player) 的小雅 Home 音箱播放，同时电脑端保持歌词、进度条和播放队列同步。

## 功能特性

- **播放栏一键切换**：右侧播放栏新增「小雅音箱」按钮（启用时显示 `雅` 徽标），在电脑扬声器与小雅音箱之间切换；
- **播放栏快捷音量**：启用小雅输出后，播放栏自动显示「小雅音量」按钮及实时百分比徽标（`31%` / `静音`），点击弹出悬浮滑块支持拖动、`-5%` / `+5%`、一键静音与鼠标滚轮微调；
- **自动静音与音量恢复**：切到小雅时自动将电脑端静音，切回电脑或停用插件时恢复原电脑音量；
- **多端归属锁（防串台）**：基于服务端 `trackSeq` 判断当前曲目归属，手机端接管音箱后电脑插件不会误暂停或误拖动手机正在播放的歌曲；
- **独立音量与控制页**：左侧栏「小雅音箱」与「插件设置」页支持修改音箱地址、测试连接、调节小雅硬件音量（0–100%）以及暂停/继续/停止音箱。

## 安装方法

1. 打开 EchoMusic → **插件管理** → **打开目录**；
2. 将本仓库目录复制为 `<EchoMusic插件目录>/xiaoya-speaker`（确保 `manifest.json` 在该目录第一层）；
3. 启用 **「小雅 Home 音箱输出」**；
4. 在左侧栏 **「小雅音箱」** 中填写你的音箱地址（例如 `http://192.168.1.100:8080`），点击 **保存并测试**。

## 权限说明

- `audioSource: true`：使用只读 `transform` 捕获 EchoMusic 解析后的音频 URL，不篡改宿主播放源；
- `unrestrictedNetwork: true`：访问局域网 HTTP 音箱控制接口（`/api/play`、`/api/control`、`/api/status`）。

## License

MIT
