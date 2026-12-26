# st-avatar-model-badge

在 SillyTavern / TauriTavern 每次 AI 回复的头像下方显示当次回复使用的**模型名称**与**预设名称**。

## 特性
- 自动记录每次 AI 回复（含重新生成/Swipe）时的模型名称与预设名称，随聊天记录持久化保存。
- 兼容历史聊天消息（若消息中已存在 `extra.model`，也会自动展示）。
- 可在「扩展 → 模型与预设标签」中开关显示项或开启「简化模型名称」。
- 纯原生 ES2020 + 基础 CSS，完整兼容 **iOS 15.4 / Safari 15** WebKit。

## 安装
在酒馆「扩展 → 安装扩展」中填入仓库地址：
`https://github.com/WNAL253/st-avatar-model-badge`
