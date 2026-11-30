# M0 工程骨架

目标：让前端和后端能在同一个仓库里一起开发、一起构建。这一步不涉及功能。

## 任务

- 开发分支（最初叫 `chatbot`，2026-11-28 改名为 `main`）和 `.gitignore`（`data/`、`server/config.local.yaml`）已经在准备仓库时完成。
- 根目录加 `pnpm-workspace.yaml`：根包是前端，`server` 是另一个工作区包。
- 根 `package.json` 加脚本：`dev`（前端开发服务器 8090 加后端 8790）、`build`、`start`（后端同时提供 `dist/` 和 `/api`）、`type`、`lint`、`format`、`test`、`sandbox:build`。2026-11-30 加了 `sandbox:pull`（拉取 CI 发布的沙箱镜像）。
- 新建 `server/package.json`、`server/tsconfig.json`。后端的导入写 `.ts` 后缀，由 Node 原生执行，所以 tsconfig 要开 `allowImportingTsExtensions`、`verbatimModuleSyntax`、`erasableSyntaxOnly`、`noEmit`。代码里不用枚举、命名空间、参数属性这些不能被擦除的语法，类型一律用 `import type`。
- 新建 `shared/protocol.ts`。前端的 tsconfig 把 `shared` 加进 `include`。
- `rspack.config.ts`：去掉 `__API_ORIGIN__`，前端一律请求同源 `/api`。开发服务器把 `/api` 代理到 `http://127.0.0.1:8790`，并且关掉压缩（`compress: false`），否则流式输出会被攒着。
- 删掉上游的 GitHub Pages 工作流 `.github/workflows/pages.yml`。
- `src/env.d.ts` 里 `__API_ORIGIN__` 的声明一并删掉。

## 验证

`pnpm install && pnpm type && pnpm lint && pnpm build` 通过。`pnpm dev` 起来后，现有页面照常打开，样式和改造前一致。
