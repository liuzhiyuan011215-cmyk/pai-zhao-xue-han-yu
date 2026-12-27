# 拍照学韩语 (pai-zhao-xue-han-yu)

Muse web artifact（TypeScript Space）的源码快照，导出于 2026-12-27，供外部模型审阅/改进后回灌。

拍照上传生活照片，AI 识别实物并钉上韩语标签（韩语词 + 音变读音 + 中文意思 + 汉字词/词源拆解 + 常用搭配 + 罗马音 + 例句），
支持服务端 TTS 发音播放、例句点词念到下个标点、前端录音跟读对比、点图补标、Anki 开源 FSRS-5 动态间隔复习与 Anki TSV 导出。
同一个韩语词全局只存一条：重复拍到同一物件只新增照片锚点，不重复建词、不重复排复习。

## 贴纸原理（重要）

首页贴纸**不是原图分割抠图**，而是「模型重绘 + 品红键控」：

1. Muse 内置图像编辑模型（`server/src/privileged.ts` 的 `cutOutSticker`）拿到原图 + 物体中韩文名 + 锚点坐标，
   把单个物品重新生成到纯品红 `#FF00FF` 底上（模型不能直接输出透明通道）；
2. `server/src/sticker-image.ts` 对品红底做 flood-fill 键控（含封闭区域如马克杯把手孔洞的种子填充）、
   边缘羽化去溢色、裁切缩放，纯 JS 编码出透明底 PNG；
3. 结果缓存进 `ctx.blobs` 并写入 `words.sticker_blob_key`，前端拿到 `stickerUrl` 后用 CSS 沿轮廓描白边。

所以每个贴纸都是模型按原图重绘的：看得清的物体还原度高、像真抠图；被遮挡或细节少的物体
（如鸡蛋）会被模型补全成一个「标准版」，细节可能与实物有出入（包装上的字等）。

## 结构

- `client/src/App.tsx` — 全部前端 UI（CapWords 风格无框日期分组贴纸墙、透明贴纸轮廓白边、顶部迷你贴纸胶片条、歌词式目标词高亮例句、点图补标、跟读对比、缺失贴纸自动补抠队列）
- `client/src/components/liquid-glass/` — 液态玻璃组件（WebGL2 真折射）
- `client/src/theme.css` — 设计 token（暖白手账底 / 深色炭黑、贴纸轮廓白边与暖橙高亮）
- `server/src/actions.ts` — 全部服务端 action（识别、点图补标、锚点移除、词库、FSRS 复习、TTS 缓存、`ensureSticker` 贴纸生成与缓存）
- `server/src/fsrs.ts` — 零依赖 Anki 开源 FSRS-5 记忆调度核心（官方 19 参数、90% 留存率、4 档间隔预告）
- `server/src/schema.ts` — Drizzle schema：`photos` / `words`（含 `sticker_blob_key` 透明贴纸键与 FSRS 状态）/ `word_anchors`
- `server/src/privileged.ts` — 特权能力（韩语 TTS 合成 + 图像编辑模型单物重绘 `cutOutSticker`，调用 Muse 内置 CLI）
- `server/src/sticker-image.ts` — 品红键控去背景（flood-fill、封闭区域种子填充、羽化去溢色、透明 PNG 编码，纯 JS）
- `drizzle/` — SQL 迁移（0003 去重，0004 音变/词源/搭配，0005 锚点裁切框，0006 FSRS 字段，0007 透明贴纸键，0008 词条来源照片 `origin_photo_id` 防误删手动词与拆卡丢弃新词）
- `DATA-PLAN.md` — 数据与设计决策记录（识别、TTS、去重、贴纸管线的来龙去脉）
- `space.json` / `package.json` — Muse artifact 元数据与依赖

## 运行环境说明

这是 Muse 平台的 artifact，不是独立可部署的 Web 应用：

- 客户端通过 `@hatch/space-sdk/client` 调用服务端 action；
- 服务端依赖平台注入的 `ctx.db`（SQLite/Drizzle）、`ctx.blobs`、`ctx.inference`（视觉识别）、
  以及特权 TTS / 图像编辑通道。在平台外无法直接 `bun run` 起来，改代码时请保持这些接口不变。
- 改完后把改动发回 Muse，由 Muse 写回 artifact 并重新构建/审计上线。

## 不包含的内容

用户数据不在仓库里：照片、词库数据库（app.db / blobs）、审计截图、构建产物、
node_modules、图标二进制均未导出。仓库里只有程序源码。
