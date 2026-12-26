# README 预览图与发版素材更新指南

本目录收纳 `README.md` 预览图的**可复用一键生成流程**（零额外 npm 依赖，直接驱动本机 Edge / Chrome 无头模式渲染最新构建的 `dist/monitor.html`）。

## 目录结构

| 文件 | 用途 |
| --- | --- |
| `demo-data.mjs` | 100% 脱敏的演示数据（模型目录、多模型任务卡片、积分胶囊、深色协作黑板）；新增功能时只需在这里微调展示字段 |
| `generate-previews.mjs` | 本地起临时 MCP Apps `2026-01-26` 仿真宿主页面，调用无头 Edge/Chrome 以 `2x` Retina 分辨率自动截取 3 张图到 `assets/` |

## 一键刷新全部预览图

在仓库根目录执行：

```bash
node scripts/build-ui.mjs
node docs/readme-preview/generate-previews.mjs
```

或使用 npm 脚本：

```bash
npm run build:ui
npm run preview:assets
```

> 如本机浏览器不在常见默认路径，可通过环境变量 `PREVIEW_BROWSER_PATH` 指定 Edge / Chrome 可执行文件路径。

## 后续发版复用 Checklist

1. **如需展示新控件/新文案**：按需编辑 `docs/readme-preview/demo-data.mjs`（严禁填入个人本机路径、真实 Token 或隐私项目名）。
2. **更新版本号**：同步修改 `package.json`、`package-lock.json` 与 `plugin.json` 中的 `version`。
3. **重生成预览图**：运行 `node scripts/build-ui.mjs && node docs/readme-preview/generate-previews.mjs`，目视抽查 `assets/preview-*.png` 无裁切或错位。
4. **同步微调 `README.md`**：更新必要的功能描述或示例，运行 `node --test tests/*.test.mjs` 与 `node scripts/sync-deploy.mjs`。
5. **提交并发布 Release**：提交代码、打 `vX.Y.Z` 标签、推送并执行 `gh release create vX.Y.Z --latest`。
