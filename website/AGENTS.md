# Prototype Instructions

Run the local server yourself and open the preview in the browser available to this environment. Do not give the user server-start instructions when you can run it.

Before making substantial visual changes, use the Product Design plugin's `get-context` skill when the visual source is unclear or no longer matches the current goal. When the user gives durable prototype-specific design feedback, preferences, or decisions, record them in `AGENTS.md`.

When implementing from a selected generated mock, treat that image as the source of truth for layout, component anatomy, density, spacing, color, typography, visible content, and hierarchy.

Build app UI in `src/`. Keep `.openai/hosting.json`, `worker/index.js`, `scripts/prepare-sites-build.mjs`, and `tests/sites-worker.test.mjs` intact so the same local prototype can be handed to Sites. Before a Sites handoff, run `npm run build` and `npm run test:sites`; the build must leave `dist/client/index.html`, `dist/server/index.js`, and `dist/.openai/hosting.json`.

## 用户确认过的设计决策（2026-10-25）

- 首屏整屏左右横滑，**打开即自动轮播（5 秒一屏）**；点箭头/圆点/方向键手动切换（手动后暂停一个周期）；**鼠标滚轮永远只做页面上下滚动**，与画册无关。≤820px 退回竖向堆叠。
- 页头是独立白色横条（白底深字、sticky 吸顶、底部 6px 收边），画册从页头下方开始，图片不被切开。
- 导航最后一项：未登录显示「登录 / 注册」，登录后显示「个人中心」。
- 发起出借或上传礼服照片前必须先登录，且出借人必须完成实名登记（登记后人工核验，通过才放行）；用户选择的是手机号 + 验证码登录。
