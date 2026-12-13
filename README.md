# DSH Voice Lab

把本机语音模型接进 **DeepSeek Harness**：管理声线、做多音频训练、导出能直接拿去 AutoDL 的训练包，并在回复时实时合成语音。

这是公开发布版，插件 ID、界面、功能与 `dsh-voice-lab` 基本一致，但**不包含任何个人声线、个人权重、训练数据、日志或账号配置**。

## 功能

| 能力 | 说明 |
| --- | --- |
| 本机语音引擎 | MOSS-TTS-Nano、VoxCPM2（含 LoRA）、OpenAI 兼容接口、HTTP JSON、任意命令行 |
| 声线库 | 内置音色、克隆音色、多轮训练声线、只读声线 |
| Studio | 上传素材、参考音、试听、文本阅读、选择预设 |
| 多音频训练 | 批量上传、编号对齐台词、多选删除、调整顺序、LoRA/步数/检查点 |
| 台词导入 | 上传 `.txt`，按编号把台词写进对应音频 |
| 训练导出 | 生成与 AutoDL 实测可用包同结构的 `audio/N.wav + train.jsonl + README_AutoDL.txt` |
| 智能保护 | 内存/显存检测、训练前资源拦截、训练中自动停机 |
| 实时配音 | 助手消息朗读、自动朗读、可选与 `dsh-douyin-edge` 联动 |
| 本机 HTTP 桥 | 同源 `POST /voice-lab-main/api/tts` |

## 每个声线独立训练空间

- 每条自建声线都有自己的训练草稿、音频、台词、训练会话、版本记录和权重；不同声线之间不会串台。
- 同一声线内，多音频训练和权重训练各自使用独立草稿：切换模式不会把多音频素材带进权重参考音，反之亦然。
- 从 Studio 的「开启训练」进入当前声线的训练空间；从其它入口进入训练页时，需要先选择一个已有声线，或创建新声线。
- 多音频训练模式：上传多条音频和台词，训练出的权重只属于当前声线。
- 权重训练模式：有独立的「权重训练参考音」区域，只上传 1 条参考音；可载入自己的 LoRA 权重直接使用，也可以把权重作为初始化继续训练。
- Studio 的参考音：多音频模式显示当前声线的全部训练音频（可展开/收起）；权重模式显示单条参考音。
- 训练版本、导出包、训练参数都按声线和训练模式隔离保存。

## 声线分层目录

侧栏分为 **录音棚 / 训练 / 引擎 / 配音历史 / 设置**。每条自建声线在 `%USERPROFILE%\.dsh\voice-lab-main\saves\<声线名>\` 下独立保存：

```text
saves/<声线名>/
  voice.json        名称、绑定预设、当前引擎
  emotion.json      Studio 朗读台词旁的情绪
  engine/           引擎配置、权重、参考音、speak.py
  train/            训练配置、会话、版本、日志、权重
history/            配音历史与音频
setting/            历史保留数量等设置
```

旧版声线/训练记录首次打开时自动迁移；旧文件保留。可在「设置 → 打开存档文件」直接查看。

## 隐私

- 公开发布版不包含个人声线、权重、训练数据、日志或账号配置。
- OpenAI API Key 在界面中以密码框显示；留空保存不会覆盖已有 Key。
- API Key 只保存在本机设置文档中，不写入仓库，也不会随插件包发布。

## 和 `dsh-voice-lab` 的关系

两个是**独立插件**，可以单独安装：

- 插件 ID：`dsh-voice-lab-main`
- 面板 ID：`voicelab-main-panel`
- API 前缀：`/voice-lab-main/api`
- 数据目录：`%USERPROFILE%\.dsh\voice-lab-main`
- Agent 工具名：`voice_speak_main`
- 默认不读取 `dsh-voice-lab` 的数据目录，也不会带出原插件的声线/日志。

## 环境要求

- DeepSeek Harness，Node.js >= 22
- Python 3.10+（按使用的引擎准备）
- FFmpeg（训练素材转 16 kHz WAV 时需要）
- 可选：
  - MOSS-TTS-Nano 仓库与 ONNX 模型
  - VoxCPM2 代码、底座与 LoRA 权重
  - 本机 `dsh-douyin-edge`

## 安装

```bash
git clone <your-repo-url> dsh-voice-lab-main
dsh plugin --profile desktop add link:<绝对路径>/dsh-voice-lab-main
```

重启或重新加载 DSH Web 后，侧边栏会出现声线工坊入口。

首次启动会在 `%USERPROFILE%\.dsh\voice-lab-main` 建空数据目录；不会自动创建个人声线。

## 配置

进入 **声线工坊 → 引擎**。这些字段按**当前声线**保存，点「保存到当前声线」后只影响该声线；启动/停止是全局运行时。合成时插件把该声线的参数合并进引擎：

- **MOSS-TTS-Nano**
  - Python 路径：例如 `%USERPROFILE%\miniconda3\envs\moss-tts-nano\python.exe`
  - MOSS 仓库目录
  - ONNX 模型目录
- **VoxCPM2**
  - Python 路径
  - VoxCPM2 底座目录
  - LoRA 权重目录（可选；没有就只用底座）
  - normalize（文本规范化）：默认关闭；开启后每次合成前按 VoxCPM 规则规范化文本，切换设置会重启常驻进程。
  - 朗读台词 / 文本阅读旁可选情绪（开心、温柔、难过等，或自定义）。VoxCPM2 用 reference-only 模式的 `(情绪)` 前缀控制语气，MOSS 会忽略；选择按预设分别记住。不选情绪仍走原来的 prompt 续写，音色不变；选了情绪会切到 reference-only 直推，音色可能略有差异。
- **OpenAI 兼容 / HTTP JSON / 命令**
  - 按自己的服务地址填写

所有路径都按当前机器配置，不写死在代码里。

## 训练流程

1. 写入端口批量上传音频；
2. 填写右侧台词，或上传 `.txt` 一键导入；
3. 选择模型采样率、LoRA r、步数、检查点间隔；
4. 开始训练；
5. 训练版本可试听、删除、使用此训练声线（直接切回 Studio）；
6. 导出训练包到自定义目录。

台词文件支持：

```text
（1）.台词
（1），台词
（1）,台词
（1）。台词
```

也兼容 `1.台词`。插件会去掉行首编号和那一个标点，并按编号写入对应音频。

## 导出训练包

导出结构：

```text
audio/1.wav ... audio/N.wav   # 16 kHz 单声道 PCM16
train.jsonl                    # {"audio": "audio/N.wav", "text": "台词"}
README_AutoDL.txt
```

- 音频统一转成 16 kHz 单声道 WAV；
- `train.jsonl` 使用相对路径，换机器不用改写；
- 不包含 `config.yaml`、`audio_16k/` 或绝对路径；
- 导出前要求每段都有台词。

## 权重训练

Train →「权重训练」是独立栏目，可在写入端口上传 `lora_weights.safetensors` + `lora_config.json` 作为初始化继续训练；导入会清空该栏目的旧草稿，避免串训。导出训练包卡片只负责导出，不再放训练按钮。

## 使用训练版本

训练版本的每一行有「使用此训练声线」，点它会用该检查点的 LoRA + 首段参考音生成一条新声线，并直接切回 Studio 选中；不会修改原有声线。

## 每个预设独立训练设置

在某个声线里点击「开启训练」后，训练步数、LoRA r、检查点间隔、路径模式、模型和导出目录会按该预设分别记忆。切换到其他声线的训练空间不会串用上一套参数，也不会共用训练版本。

## 训练日志

日志面板支持：

- **下载日志**
- **打开日志**：用系统默认编辑器打开本地日志文件
- **删除日志**：只删除日志，不删除权重和检查点
- **关闭日志 / 查看日志**：收起或展开日志内容

## 本机 API

```http
POST /voice-lab-main/api/tts
Content-Type: application/json

{"text":"你好","presetId":"可选","engine":"可选","emotion":"可选，如：开心，语气明亮"}
```

返回：

```json
{"ok":true,"url":"/voice-lab-main/audio/out/xxx.wav","path":"..."}
```

健康检查：

```http
GET /voice-lab-main/api/health
```

## Agent 工具

公共版工具名为 **`voice_speak_main`**，支持：

- `action: "speak"`，`text`，可选 `preset` / `engine` / `emotion`
- `action: "presets"`
- `action: "status"`

## 与抖音插件联动

如果同一 Host 安装了 `dsh-douyin-edge`，本插件会监听 `dye_reply` / `dye_comment` / `dye_chat_send` 的成功结果，用当前声线在本地合成语音并写入配音历史。抖音评论/私信本身仍然发送文字，音频只是本地可播放/下载的配音。

不需要联动时，可在「设置 → 实时配音」关闭。

## 数据与隐私

- 所有声线、素材、训练日志、权重都在本机数据目录；
- 默认使用本机模型；没有遥测，也不会上传声线素材；
- 只有当你主动配置 OpenAI 兼容 / HTTP JSON 等远程引擎时，待合成文本才会发送到你填写的接口；
- 公开仓库不包含任何个人声音、训练权重、日志或账号信息；
- `.dsh/`、音频、权重、训练输出和 ZIP 已加入 `.gitignore`。

## 已知限制

- VoxCPM2 2B 训练对显存要求较高；8 GB 显存可能在第一个 step 报错，建议 16 GB+ 或使用云端（如 AutoDL）。
- VoxCPM 命令/自训练声线每次朗读可能重新加载模型，首次较慢。
- 本机引擎需要自行准备 Python 环境和模型，插件不附带模型权重。

## 许可

MIT License。`python/voxcpm_train.py` 来自 OpenBMB/VoxCPM，按其上游许可证使用；详见 `THIRD_PARTY_NOTICES.md`。
