# LX在线歌单适配说明

本适配器参考LX Music Desktop开源项目的QQ音乐、酷我、咪咕歌单请求和字段协议，保留上游Apache-2.0许可，见同目录LICENSE-LX-Music.txt。

上游项目：https://github.com/lyswhut/lx-music-desktop

参考文件（2026-09-05核对）：

- src/renderer/utils/musicSdk/tx/songList.js
- src/renderer/utils/musicSdk/kw/songList.js
- src/renderer/utils/musicSdk/mg/songList.js
- src/renderer/utils/musicSdk/mg/musicSearch.js
- src/renderer/utils/musicSdk/mg/musicInfo.js

本项目改动：将客户端请求适配为有超时、响应大小上限、取消与来源隔离的 Node 模块；仅读取公开歌单元数据；歌曲匹配到点歌机器人已有网易云播放后端；新增聊天候选和顺序/乱序导入。

LX Music为客户端聚合项目，在线歌单与音频权利属于对应平台和权利人。此模块未集成落雪自定义音源，也不提供音频下载或账号权益扩展。酷狗在线详情当前未接通。
