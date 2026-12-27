# Muse 拍照背单词

<p align="center">
  <b>简体中文</b> · <a href="./README.ko.md">한국어</a> · <a href="./README.en.md">English</a>
</p>

> 用 Muse Space 拍照学韩语或英语。首页右上角点齿轮，在「设置 → 学习语言」切换，界面和释义保持中文。

首次打开默认学韩语，选择保存在当前设备。拍照或从相册选图后，Muse 识别物品并生成透明贴纸。韩语卡提供音变读音、汉字词源、罗马音和 TOPIK 3–5 级例句。英语卡提供美式音标、构词或用法、常用搭配和生活例句。

两种语言的照片、词库、FSRS-5 复习进度和 Anki TSV 导出相互独立。切换后可以随时切回来，原有内容保留。同一语言重复拍到同一个词，只会增加照片上的标签。点图补标和失败重试都沿用照片的原始语言。

两种语言都支持连点贴纸朗读、点例句中的词读到下一个标点、跟读录音对比与手动加词。朗读速度可在首页设置或词卡菜单切换。

## 贴纸原理（重要）

首页贴纸**不是原图分割抠图**，而是「模型重绘 + 品红键控」：

1. Muse 内置图像编辑模型（`server/src/privileged.ts` 的 `cutOutSticker`）拿到原图 + 物体的中文名与目标语言名称 + 锚点坐标，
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
- `server/src/privileged.ts` — 特权能力（韩语和英语 TTS 合成 + 图像编辑模型单物重绘 `cutOutSticker`，调用 Muse 内置 CLI）
- `server/src/sticker-image.ts` — 品红键控去背景（flood-fill、封闭区域种子填充、羽化去溢色、透明 PNG 编码，纯 JS）
- `drizzle/` — SQL 迁移（0003 去重，0004 音变/词源/搭配，0005 锚点裁切框，0006 FSRS 字段，0007 透明贴纸键，0008 词条来源照片 `origin_photo_id` 防误删手动词与拆卡丢弃新词，0009 上传去重和文件清理重试，0010 学习语言）
- `DATA-PLAN.md` — 数据与设计决策记录（识别、TTS、去重、贴纸管线的来龙去脉）
- `space.json` / `package.json` — Muse artifact 元数据与依赖

## 运行环境说明

这是 Muse 平台的 artifact，不是独立可部署的 Web 应用：

- 客户端通过 `@hatch/space-sdk/client` 调用服务端 action；
- 服务端依赖平台注入的 `ctx.db`（SQLite/Drizzle）、`ctx.blobs`、`ctx.inference`（视觉识别）、
  以及特权 TTS / 图像编辑通道。在平台外无法直接 `bun run` 起来，改代码时请保持这些接口不变。
- 改完后把改动发回 Muse，由 Muse 写回 artifact 并重新构建/审计上线。

## 同步到 Muse

先备份数据库和文件，在副本核对迁移记录。客户端、服务端和特权合约一起同步，保留原 Space 的 slug。已经完成主线 0009 的库只追加 `0010_learning_language`，给照片和词条各增加一个默认值为 `ko` 的语言字段。主线 0008 先补 0009，主线 0007 先补 0008 和 0009。不要混用其他分支的同编号迁移。

在 Muse 验收时，用同一件物品分别测试两种语言的拍照、补标、连点发音和复习。英语通过内置 TTS 请求 `en-US` 默认声音，需在宿主确认可用。自动化调用 `getReviewStats` 和 `warmSpeechCache` 时，英语传 `{"language":"en"}`，省略参数沿用韩语。

- 同一张待识别照片在重试时沿用 `uploadId`。每次重新选图产生新 ID。“后台继续”会关闭扫描界面，成功后仍保存到原图，不会弹出旧卡片。失败后留在扫描页可以重试或放弃。
- 删图保留手动词、来源不明的历史词、已复习的词和其他照片仍在使用的词。拆卡丢弃只会删除本图新建、未复习且已无其他标签的词。失败的图片文件清理会在后续清理时重试。
- 韩语词条保留句块读法（如 쇼핑백이에요），英语词条和两种语言的例句都按原文读。保留 4 路预取和 Cache Storage，播放内存最多保存 40 个音源。按语言预生成仍可调用 `warmSpeechCache`。
- 照片、单词、标签以分批写入和错误补偿保护，未假设宿主提供异步事务。突然断电、进程在两次写入间终止等情形仍需检查未完成的记录。

### 仅用于两种历史异常的迁移副本

已成功执行早期 0008（记录为 `1798379000000` 且已有 `origin_photo_id`）或仅运行过 0001 的实例，直接套用主线会重复加列或跳过建表。仅在上述情况，基于已导出的独立 SQLite 备份，在仓库外的临时目录准备一次性迁移副本。请使用 Node 24.4+，不要直接操作平台的 `app.db`。

```sh
node tools/legacy-migrations.mjs /path/to/export.sqlite /path/to/new-drizzle-copy
```

工具只读备份，校验版本、表结构和 SQL 哈希，输出到新目录。早期 0008 副本沿用该库已执行的时间。仅 0001 的副本只补建缺失的两张表，保留模板数据。由 Muse 在目标库的备份副本验证后，通过平台使用该次迁移副本。升到 0010 后继续使用主线目录。其他版本、时间或哈希不匹配时工具拒绝生成，需先核对宿主记录。

### 验证

装有项目原有 Drizzle 和 Zod 的环境可运行 `node --test tests/*.test.mjs`。测试用内存数据库和临时样本，模拟平台模型与文件服务。正式构建、审计及 iOS 触控和声音验收仍在 Muse 内完成。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。

## 不包含的内容

用户数据不在仓库里：照片、词库数据库（app.db / blobs）、审计截图、构建产物、
node_modules、图标二进制均未导出。仓库里只有程序源码。
