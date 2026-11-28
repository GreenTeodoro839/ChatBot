# AGENTS.md

本项目把 DeepSeek 开源的 chat-demo 改造成自托管聊天站。方案在 `doc/README.md`，文档按主题拆成了小文件，做哪部分就读哪一份。

## 工作方式

- 在 `chatbot` 分支开发。每完成一个可验证的小块就 `git commit`，不用等人确认；不要 push。
- 动手前先读对应的里程碑文档，按里面的验证项自测。
- 文档保持小文件，新增内容按主题拆开。

## 测试规则

- 提交前必须通过 `pnpm type` 和 `pnpm lint`；后端建立后还要通过 `pnpm test`（`node --test`）。
- 改了界面就在浏览器里实际操作一遍，不能只看类型检查。
- 后端的纯逻辑（协议、上下文、截断、路径检查）都要有单元测试；沙箱用真实 Docker 做集成测试。
- 密钥只通过配置里的 `apiKeyFile`、`apiKeyEnv` 读取，任何情况下不打印，不写进代码和文档。

## 前端

- 整体必须保持 DeepSeek chat-demo 现在的风格：不改布局、配色、字体、间距和动效，不引入 UI 库。
- 新控件照现有同类控件写，用 `src/app/theme.css` 里的变量和 `src/components/base/` 的组件。
- 新文案同时加到 `src/i18n/zh.ts` 和 `en.ts`。

## 代码约定

- 前端沿用现有写法，导入用 `.js` 后缀，用 oxlint 和 oxfmt。
- 后端在 `server/`，导入用 `.ts` 后缀，由 Node 原生运行，不打包，少加依赖。
