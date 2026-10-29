# 嫁衣接力设计验证

final result: passed

## Source and implementation

- Source visual truth: `design/reference.png`（用户选择的第二张概念图）。
- Source pixels: 1435 × 1096。
- Implementation: `http://localhost:4173/`，首页、无弹层、初始浏览状态。
- Implementation screenshot: `qa/desktop-home-final.png`，1435 × 1096。
- CSS viewport: 1435 × 1096；截图按 CSS 像素 1:1 捕获，无设备外框。
- Browser: Codex in-app browser；使用浏览器渲染和 CDP 页面截图，非源码或 HTTP 健康检查代替。
- Full-view combined comparison: `qa/comparison-final.jpg`（左：原图，右：实现）。
- Focused comparison: `qa/header-comparison.png`（上：原图，下：实现）；检查中文字体、品牌位置、导航间距。
- Extended scrolling section: `qa/desktop-white-section.png`。
- Mobile evidence: `qa/mobile-home.png`（390 × 844），`qa/mobile-detail.png`。

## Comparison history

1. 初次捕获的浏览器截图被侧栏可见区域裁切，尺寸不一致，不作为有效 QA 证据。改为按明确页面区域捕获后再对照。
2. `qa/comparison-01.jpg`：发现 P2 品牌与导航跟随偏置白色背景居中，导致向右偏移；分类图裁切偏远。
3. 修复：品牌和导航对整个页面居中，保留右偏白色页眉；分类图片调整裁切。
4. `qa/comparison-final.jpg` 与 `qa/header-comparison.png`：修复后复查，无剩余 P0/P1/P2。

## Required fidelity surfaces

- Typography: 本地 Noto Serif SC 作为标题与品牌字体，操作文字采用系统无衬线体。主标题、页眉、正文层级清晰；手机标题不截断。
- Spacing/layout: 保留偏置页眉、大幅首图、跨越图片底边的白色标题带、下方三列画册入口。用户补充的三个纵向礼服章节采用大图与说明交替布局。320、390、768、1435px 检查无横向内容溢出。
- Colors: 白色、浅灰和石板灰按钮与选定图保持一致；中式嫁衣与香槟礼服章节使用克制的浅色底。
- Imagery: 独立生成照片与所选图的浅灰建筑、自然光和面料方向一致。所有图片均已接入；图片主体和尺寸正确，无占位绘图。WebP 四张合计约 630KB，源图保留。
- Copy: 保留“一件嫁衣，不止一次幸福”。补充真实可理解的操作文案，并将示例服装、费用与预约状态明确标出。用户故事以发起人已有说明为依据；衣主寄语标为示例。

## Browser interaction validation

- 首页 CTA 到礼服列表与分类入口到章节。
- L 码 + 苏州组合只显示中式嫁衣；冲突示例婚期显示空结果；清除筛选恢复列表。
- 收藏白婚纱，心愿单正确只显示已收藏项目。
- 礼服详情进入申请表；必填与邮箱/尺寸输入采用原生校验。
- 白婚纱 2026-11-08 冲突被拦截；改为 2026-11-12 后成功生成申请预览。
- 出借图片选择后正确预览；填写名称、城市、尺寸、费用与邮箱后成功显示登记预览。
- 手机导航展开与选择、详情弹层滚动均可用。390px 弹层实际宽度 370px，内容无横向溢出。
- 浏览器 console error/warning: none during tested interactions。
- Production build: passed。

## Findings and limitations

无剩余 P0/P1/P2。源图本身没有手机稿，手机布局按同一视觉体系适配；新增滚动章节按用户后续要求延展，不作原图之外的逐像素对照。原图照片由单独生成的同方向素材替代，正式运营仍需真实授权实拍。

P3: 实拍素材到位后可进一步统一不同衣主的摄影、照片色温和细节图数量。

## Implementation checklist

- [x] 所选方向落地与首屏视觉对照
- [x] 多屏礼服浏览与移动布局
- [x] 筛选、收藏、详情、申请、出借预览
- [x] 浏览器交互、console 与构建验证
- [x] 保持本地预览供用户查看
