# 嫁衣接力前端

[打开互动演示](https://mr-shanqiu.github.io/jiayi-jieli/) · [礼服目录](https://mr-shanqiu.github.io/jiayi-jieli/#/dresses) · [体验出借](https://mr-shanqiu.github.io/jiayi-jieli/#/lend/new)

## 两种运行方式

在 website 目录安装依赖后，按目标选择命令。

| 目标 | 本地运行 | 构建 |
| --- | --- | --- |
| 公开互动演示 | `npm run dev:demo` | `npm run build:demo` |
| 连接 Express 服务端的业务版本 | `npm run dev` | `npm run build` |

两种构建共用输出目录。公开静态托管前最后一次构建必须为 `build:demo`。只发布 `dist/client/` 中的文件，保留 assets、images 和 index.html 的相对位置。通过 HTTP 或 HTTPS 服务，支持子目录和 Hash 路由。此包无需数据库、API、第三方字体服务或密钥。GitHub Pages 使用独立 gh-pages 分支，更新 main 不会自动覆盖公开版。

业务版本使用 BrowserRouter，需要服务器为前端路径提供 index.html 回退，并代理 /api。登录、实名核验、真实申请和管理端沿用业务版本。原 Sites Worker 仍是只读演示的兼容入口，不能替代业务服务。

## 体验和验收

- 在桌面查看五秒自动轮播、暂停和手动切换。窄屏纵向浏览，展开筛选，可组合婚期、尺码、城市、押金与费用排序。
- 选择月光缎面主纱，收藏后提交模拟申请，按步骤完成借还。清洗上限 128 元加押金 200 元，暂付 328 元。清洗 98 元、验收无争议时退 230 元。超过上限由衣主承担。
- 打开「分享嫁衣」，使用示例礼服设置清洗上限和押金，模拟上架、审核申请、交接与结算。礼服、衣主故事、档期和资金均为示例。
- 「我的体验」可继续订单、查看心愿单或重置。本标签页使用 sessionStorage 保存进度，关闭后可能丢失。留言仅本次体验可见，请勿输入个人信息。
- `npm run test:demo` 检查档期、费用和状态变化。构建后运行 `npm run test:sites` 检查静态资源、回退和 Sites 打包。公开包应含「模拟审核通过并上架」文案，不能含管理端路由或业务 API 地址。

## 资料

设计参考见 `design/reference.png`。示例照片来自 ImageGen，WebP 存放于 `public/images/`。正式运营前须替换为授权实拍并核对衣况、尺寸和费用。运营准备与服务端开发见仓库根目录的 README 和 docs。
