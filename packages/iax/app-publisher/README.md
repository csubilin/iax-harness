---
description: "Package published IAX functions with a domain executable and a local Python runtime."
kind: "package-bundle"
---

# AppPublisher — 发布应用

## Summary

Publish selected IAX functions with the domain executable, native libraries, and a portable Python runtime. The publisher writes an app descriptor and produces a per-user installer by default on Windows. Use the same publisher from `dsh app publish`, `iam_app_publish`, or the sidebar’s **App publishing** dialog. Choose a Mining, Architecture, Civil, or Drawing executable for the destination app.

## Table of Contents

- [Command line](#命令行)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## 概览

一个 host-only `tool` 插件：把**已发布的功能**（公有存储与各工作区 `.iax/functions/<name>/`）连同对应领域的基础可执行文件、`bridge.py`、绑定和 Python 运行时复制成一个可移植桌面应用，并可选把不依赖模型的**内置功能**（导入、渲染）生成为随包工作流。

**功能是数据，发布应用就是一次文件复制。** 第二个桌面应用不需要重新构建，只是换一份选择；已发布的功能已经连同 `function.json`（固定参数、元数据）复制进应用的 `workflows/<name>/`，所以 Harness 和桌面应用的参数字段与预填值一致。Windows 上默认（且 `iam_app_publish` 工具始终）**只输出安装包** `<out>-setup.exe`（组装用的暂存目录编完即删），不生成文件夹或 zip；只有 `dsh app publish` 显式传 `--no-installer`（或非 Windows 平台）才输出可移植文件夹，此时可再加 `--zip`。签名、升级和卸载的其余部分不在发布这一步。

| 工具 | 做什么 | 不做什么 |
|---|---|---|
| `iam_app_publish` | 围绕 `IamMining`（默认）、`IaaArchitecture`、`IacCivil` 或 `IaxDrawing` 组装桌面应用并写 `iam-app.json`；`functions` 选择已发布的功能，`builtins` 选择内置功能；Windows 上默认只输出安装包 `<out>-setup.exe` | 不构建、不执行能力封装、不发布功能、不运行能力 |

浏览器左侧栏**功能**区的**发布应用**按钮打开同一个发布器的 HTTP 对话框（`GET /iax-app-publisher/functions` 与 `POST /iax-app-publisher/publish`）：列出公有存储和所有已知工作区私有存储里可发布的功能，选择目标程序（采矿 / 建筑 / 土木），填写输出路径后发布。

桌面应用文件夹（`installer: false` / `--no-installer` 或非 Windows）的形状，也是安装包内的内容：

```
<out>/
  IamMining.exe + IaxDrawing.exe + 运行时 DLL   （对应领域程序 + 2D Drawing 查看器；DLL 只含实际依赖闭包）
  IaxMiningDataExportTool.exe                  （包含 IamMining 且原生工具可用时）
  IamImportTool.exe / IaxDwgTool.exe / IaxDxfTool.exe / IaxMiningDataImportTool.exe （选中 import-document 时）
  IamNativeHeadlessMining.exe                   （选中 render-document 时）
  Fonts/  resource/                  （resource 不含浏览器用的 fonts/ 大字库）
  workflows/<name>/manifest.json + workflow.py + function.json + icon.svg （已发布功能 + 生成的内置功能）
  python/bridge.py
  python/vendor/iam_algorithms
  python/vendor/iam
  python/vendor/iax
  python-runtime/                   （可移植解释器，去掉测试与开发工具）
  workspace/
  iam-app.json                       （Ribbon 描述，schema 1）
  publish.json                       （工作流、哈希与验收证据的回执）
```

## 规则

- **只发布已发布的功能。** 选择来自功能库（`<workspace>/.iax/functions/<name>` 或公有存储），而不是直接来自 `.iax/workflows`。每个目录必须带 `function.json`（schema `iax.frozen-function/1`，名称/范围/工作区匹配）与 `manifest.json`；manifest 缺少标题/说明、输入对话框画不出来、程序文件不存在，目录名与 `function.json` 不一致，draft，都会在写目标目录之前被拒绝。发布前还会核对 `manifest.source_sha256`：程序在功能发布后被改过，发布会被拒绝。
- **验收证据也是发布门控。** manifest 声明了 `acceptance_checks` 时，必须带 `acceptance_evidence`，且 `passed` 为真、逐条 verdict 通过、check id 与 manifest 一致； 私有功能按 `function.json` 记录的工作区检查结果文件仍在工作区内、sha256 与能力封装时一致。结果被删、被改，或 manifest 只有检查没有证据（门控前的旧能力包），都在写目标目录之前被拒绝，重新封装能力即可。 没有 `acceptance_checks` 的功能不受这条影响。发布只验证证据，不改写 manifest； 验证过的证据原样写进 `publish.json` 的 `workflows[].acceptanceEvidence`，与回执里的两个哈希一起构成发布时的验收记录。 工作区里的 capability lock 会随功能复制到 `workflows/<name>/lock.json`。
- **Ribbon 的标题与图标由发布器生成。** 每个条目在 `iam-app.json` 里带 `label`（已发布功能用 `function.json`/manifest 的 `title`，内置功能用本地化标签）和 `icon`（`import`、`render`、`report`、`compute`、`cube`、`layers`、`section`、`search`、`check`、`export`、`flow` 之一，按名称、标题和说明的语义关键词选出）；原生端按 `icon` 画出带功能含义的矢量图标，缺少 `icon` 的旧配置按 manifest 元数据分类，`icon` 不是这些语义键时仍可指向应用自带图标注册表。
- **`functions` 的顺序就是 Ribbon 顺序，`functions` 与 `builtins` 一起构成发布选择。** `functions` 条目是 `public:<name>`、`private:<name>` 或 `{ scope, name, workspace? }`（对话框选择其它工作区的私有功能时带 `workspace`）。`iam_app_publish` 不猜选择：两个字段少一个，工具不发布，而是返回 `needs_selection` 和候选清单（已发布功能带 id、可发布标记与原因，内置功能带 id 与标题），由模型带着清单去问用户（`ask_user_question`）——除非对话本身已经确定了选择。`[]` 表示这一类不要；两边都是 `[]` 不是发布，而是再要一次选择。只有操作者直接运行的 `dsh app publish` 保留命令行语义：省略 `--functions` 发布全部可发布的功能，省略 `--builtins` 一个内置功能都不加。
- **`out` 按 workspace 解析，且必须留在 workspace 内**；workspace 根、`.git`、 `.iax`、`.agents` 下的任何路径都不能作为目标，能力存储根目录本身及其祖先也不能。 已存在的非空目录需要 `force` 才替换；成功编译后旧 `<out>-setup.exe` 会被替换。发布先在目标旁的暂存目录组装：安装包模式直接用暂存目录编译 `<out>-setup.exe`，成功后删除暂存目录且不保留 `<out>` 文件夹（若此前遗留同名的 `<out>` 文件夹或 `<out>.zip` 会一并删除）；文件夹模式把暂存目录换入 `<out>`。中途失败不会动已经发布的旧应用。发布全程持有 `<workspace>/.iax/locks/workspace.lock`；另一个能力封装或发布操作正在运行时， 最多等待 60 秒后明确拒绝，而不是并发写同一份能力或产物。
- 发布的桌面应用通过 `python/bridge.py` 直接运行功能：**不需要 Harness 安装，也不需要模型端点**。 目录里的 `publish.json` 是运行端的完整性回执：原生运行端有它时会启用 `--verify-package --isolate --trusted-package`，哈希不符的能力被拒绝运行。 同一份回执也让原生端把 `workflows`/`workspace`/`python`/`bridge`/`pythonPath` 限制在应用目录内，清除 `PYTHONHOME`/`PYTHONSTARTUP`，并拒绝超过 16 MiB 的 workflow stdout；stderr 只保留尾部 1 MiB。
- **成功运行后直接打开成果。** 结果里的 `run.result_path` 或 `artifacts[]` 指向 `.iam/.iamh/.iaxp/.iaa/.iaah/.iac/.iach` 时，应用自动用对应的查看器打开它（当前 exe 类型不符时用目录里的另一个），用户不需要手工去找文件；CSV/JSON/PNG 这类查看器 画不了的结果仍留在结果里（渲染功能的路径与尺寸写在结果里）。随包 exe 都在目标目录内，发布时缺一个就拒绝。
- **目标程序与随包查看器。** `base` 选择领域程序：`mining` → `IamMining.exe`，`architecture` → `IaaArchitecture.exe`，`civil` → `IacCivil.exe`，`drawing` → `IaxDrawing.exe`。Mining/Drawing 仍是互为随包查看器的一对；Architecture 与 Civil 附带 `IaxDrawing.exe`，让 `.iaxp` 结果也能在目录内的查看器打开。缺少基础程序或随包查看器都会明确拒绝。
- **Windows 安装包是默认且唯一的输出。** 发布在 Windows 上默认用 NSIS 编译 `<out>-setup.exe`，不再输出单独的 `<out>` 文件夹。`iam_app_publish` 工具不暴露 `installer`/`zip` 参数，旧会话如果仍传 `zip: true` 或 `installer: false` 会得到明确拒绝，不会误按便携版再发布一份安装包；`dsh app publish` 仅在显式 `--no-installer` 时才输出可移植文件夹（可加 `--zip` 写 `<out>.zip`），安装包模式与 `zip` 同时使用会明确拒绝。安装向导有安装位置选择页（默认 `%LOCALAPPDATA%\Programs\<标题>`，可修改或浏览），按用户安装，不需要管理员权限，创建开始菜单与桌面快捷方式、卸载项和卸载程序。安装时为随包查看器注册文档类型：`.iam`/`.iamh` → `IamMining.exe`，`.iaxp` → `IaxDrawing.exe`，`.iaa`/`.iaah` → `IaaArchitecture.exe`，`.iac`/`.iach` → `IacCivil.exe`；只注册实际随包的 exe，每个 ProgID 的 `DefaultIcon` 指向对应 exe 的图标索引 0。ProgID 带桌面应用的标识，卸载时只删除仍指向本安装目录的关联与值；扩展名已被其他程序设为默认时不覆盖卸载。
- **工作区里的安装包会把完整性级别提升到 Medium。** Harness 的 Windows 文件沙箱会给 workspace 及其子目录写入可继承的 Low mandatory label；在其中生成的可执行文件双击时会以 Low 完整性运行，无法在 `%TEMP%` 写入 NSIS 启动探针，于是报 “Error writing temporary file. Make sure your temp folder is valid.”，也不显示向导。发布器编译安装包后检查 `icacls`，如果文件带有 Low 标签，就为当前用户补齐权限并用 `/setintegritylevel Medium` 提升到 Medium；普通目录下无操作，后续改名为 `<out>-setup.exe` 会保留该安全描述符。
- **安装包运行时不依赖 NSIS 插件临时解包。** 向导脚本不调用 `System::*` 等插件（不向 `%TEMP%` 解包插件 DLL），系统界面语言用注册表 `Control Panel\International\LocaleName` 判断（简体中文系统显示中文向导）。
- **安装包编译器来源固定。** 发布器依次使用 `config.makensis` / `IAM_MAKENSIS`、`NSISDIR`、`PATH`、标准 NSIS 安装目录和 electron-builder 下载缓存中的 `makensis.exe`；找不到时发布明确失败。安装版 Desktop 在 `resources/nsis/` 自带 NSIS 并在 `main.ts` 设置 `IAM_MAKENSIS`，所以安装版里发布不需要额外安装 NSIS。
- **只发布运行需要的库。** 发布器读取所选可执行文件（基础程序 + 随包查看器 + 选中的随包工具）的 PE 导入表，计算 DLL 传递闭包，并补上原生端按名动态加载的 `IAXVulkan`、`IAXGripPoints`、`IamC`、`IAXDrawingDraft`；`build/exe/<platform>` 里没被用到的库（PDF、Civil/Architecture、未选中的导入 Provider、测试程序依赖等）不复制。`iam_algorithms` 的原生依赖（`IAXBrepAlg` 等大库）只在选中功能的 Python 源码里确实引用 `iam_algorithms` 时带入。可执行文件不是可解析的 PE 时回退为复制目录内全部 DLL，避免发布出缺库的应用。
- **资源与 Python 运行时也裁剪。** `resource/fonts`（浏览器构建约 60 MiB 的 CJK 回退字形库，桌面端用系统字体）不复制，保留图标与纹理；`python-runtime` 排除 `test`/`lib-dynload/_test*` 等测试模块、`idlelib`/`tkinter`/`turtledemo`/`venv`/`ensurepip`、文档/头文件/配置模板与 `__pycache__`；`iam`、`iax`、`iam_algorithms` 与复制的工作流跳过 `__pycache__`/`*.pyc`。
- 运行时必须自带功能 `import` 的包（例如 numpy）；平台自己的 `iam/`、`iax/`、`iam_algorithms/` 和 `bridge.py` 由发布器复制，不会从目标机借用。
- 相对路径与解释器都不猜：缺哪个就点名哪个。

## 内置功能：不依赖模型的能力

**发布的桌面应用里没有 Node，也没有 Harness。** 所以插件的 host 端 TypeScript 不能 原样随包运行；能发布的是「插件背后真正干活的那一份」——平台自带、已经独立于 Harness 的原生程序。`iam-import` 的导入器与 `iam-render` 的无界面渲染器就属于这一种。

发布器把它们表达成**生成的工作流**：`functions/<id>/` 里放 `manifest.json` 与 `workflow.py`，发布时复制到 `workflows/<id>/`，写入 `name` 与 `source_sha256`， 和已发布的功能走同一个 Ribbon、同一个参数对话框、同一个 `bridge.py workflow-run`。 原生端不需要任何改动，`publish.json` 的完整性回执同样覆盖它们。

| 功能 id | 来源插件 | 做什么 | 随包工具 |
|---|---|---|---|
| `import-document` | `@deepseek-ai/iam-import` | 导入 DWG/DXF、Dimine、DataMine、MicroMine、Surpac、MineSight、3DMine，返回转换计数 | `IamImportTool`、`IaxDwgTool`、`IaxDxfTool`、`IaxMiningDataImportTool` |
| `render-document` | `@deepseek-ai/iam-render` | `.iam/.iamh` → PNG，可给尺寸、视角与整幅取景 | `IamNativeHeadlessMining` |

生成的工作流自带 `source_sha256`，运行端按同一规则核对；程序被改过就拒绝运行。 导入的非零退出与「没有产物」都是拒绝，导入器写出的报告（`<out>.report`）解析后 随结果返回，读完即删——和 Import 插件一样，避免把上一次的计数当成本次的。

- `builtins` 是选择的一部分：`functions: []` 可以只发布内置功能（工作区里还没有任何已发布功能也允许）。未知 id、缺少对应 exe、内置功能名与已选功能重名，都在写目标目录之前拒绝。
- 一个内置功能 = 一个目录 + 发布器里的一行目录项（`APP_FUNCTIONS`）。新增功能不改 Ribbon、对话框或运行端。
- 原生端参数对话框读取 `workflows/<name>/function.json`：固定参数、标题和说明会像 Harness 一样预填，字段提示、必填标记、路径选择规则与布尔控件保持一致；成功运行后参数对话框关闭，结果显示在右侧停靠面板（可点击打开成果文件、展开完整报告），对应 Harness 对话框上方的结果面板。
- `mining-repository` 与 `algorithm-bridge` 不在这里：写门是 Harness 会话里的 `.iaxd` 评审/提交流程（原生应用自己已经有编辑界面），算法执行的价值绑定在工作区 算法目录与会话上下文上。它们需要的工作端并不在「一个便携文件夹」里。

## 来源（环境变量或 row 的 `config:`）

| 需要 | 默认 |
|---|---|
| 基础程序与 DLL | `IAM_NATIVE_DIR`，否则同级 IAX 的 `build/exe/<platform>` |
| 字体 / 图标资源 | `IAM_FONTS_DIR` / `ACAD`；`IAX_RESOURCE`，否则基础程序同目录的 `resource` |
| `bridge.py` | `IAM_BRIDGE_SCRIPT`，否则同级 `algorithm-bridge/python/bridge.py` |
| `iam_algorithms` / `iam` | `IAM_PYTHON_PACKAGE_DIR` / `IAM_MINING_PYTHON_DIR`，否则 `bridge.py` 旁的 `vendor/`，再否则 IAX 构建目录 |
| Python 运行时 | `IAX_APP_PYTHON_DIR` 或 `IAM_BRIDGE_PYTHON`（目录或其中一个解释器） |
| 公有功能存储 | `publicRoot` 配置，否则 `IAX_FUNCTIONS_DIR`，否则 `<home>/iax/functions`（`DSH_HOME` 或 `~/.dsh`） |
| NSIS 编译器 | `IAM_MAKENSIS`，否则 `NSISDIR`、`PATH`、标准 NSIS 安装目录或 electron-builder 缓存；发布后的 Desktop 使用 `resources/nsis/Bin/makensis.exe` |

发布后的 Desktop 已经在 `main.ts` 里设好这些变量，所以安装版里发布不需要额外配置。 `config:` 优先于环境变量；解释器必须是可移植目录，裸 `python` 名字会被拒绝。

## 命令行

```sh
dsh app publish --base mining --workspace <dir> --out <path> [--functions public:a,private:b] [--workspaces x,y] [--builtins import-document,render-document] [--zip] [--no-installer] [--makensis <exe>]
```

`--base` 可选 `mining`、`architecture`、`civil`、`drawing`。Windows 上默认只生成 `<out>-setup.exe`；要输出文件夹或附加 zip，使用 `--no-installer`（此时 `<out>` 为文件夹路径，`--zip` 可同时生成 `<out>.zip`）。

发布的对象是流程作者先做**能力封装**（`.iax/workflows`）、再经**功能发布**进入功能库（`iax_function_publish` / 侧栏**发布功能**）的能力；这条命令、`iam_app_publish` 工具与侧栏**发布应用**对话框共用同一个发布器，不存在第二份实现。 `dsh` 从随安装的共享 bundle（`@deepseek-ai/iax-platform-workspace`）解析发布器， 所以公共 `dsh` 包不新增私有依赖；安装里没有这个 bundle 时，命令明确报错而不是装不上。

## 测试

```sh
node --test packages/iax/iam/tests/app-publisher.test.mjs
```

测试把工具挂在假 `ctx` 上并调用：没有选择时的 `needs_selection` 与候选清单、拒绝 draft/损坏功能/画不出对话框的 manifest、Ribbon 顺序与分组、输出布局、`force`、越界拒绝和 `bin/` 运行时布局都在这里；`mining`/`architecture`/`civil` 三个目标程序与随包 Drawing 查看器、公有与跨工作区私有功能的选择、内置功能的随包工具、生成工作流的程序哈希、空工作区与重名拒绝也在这里。HTTP 路由的候选列举（含多工作区私有存储）与发布、工具 schema 不暴露 `installer`/`zip` 断言也在这里。安装包脚本的关联与图标注册、安装位置选择页与不调用插件的约束有纯文本断言；Windows 上还有编译后按 `/D=` 指定目录静默安装/卸载与隔离注册表键的集成测试，以及默认只输出 `<out>-setup.exe`（不保留文件夹/zip，旧参数 `zip`/`installer:false` 明确拒绝）与底层 `zip` 冲突拒绝的测试，没有 `makensis` 时跳过。内置功能的两个 Python 程序（产品命名与 PPM→PNG）用一个 `python -c` 自检覆盖，没有 Python 时跳过。

## Model Experience

### App publishing tool

#### What the model sees

`iam_app_publish` 的参数与结果：`functions`（已发布功能）、`builtins`（内置功能）、`base`、`out` 的选择，以及发布成功后的输出（Windows 上只返回 `<out>-setup.exe` 路径）、安装包路径与拒绝原因。工具不暴露文件夹/zip 输出参数；要求显式选择，省略时返回候选清单。

#### Token effect

工具 schema、一次调用和结果留在当前会话；发布出的文件不进入模型上下文。

#### KV Cache effect

无直接请求前缀影响；工具定义与结果按宿主工具的常规路径进入会话。

## Known Limitations and Deferred Work

- **The desktop app format is shared across domains.** Mining (`IamMining`), Architecture (`IaaArchitecture`), Civil (`IacCivil`) and Drawing (`IaxDrawing`) ship the same `bridge.py`, workflow manifest and portable Python runtime; Architecture and Civil travel with `IaxDrawing` for `.iaxp` results, while mining/drawing remain a pair.
- **Publishing is a file copy plus a Windows installer.** On Windows the installer is the only default output; the installer is per-user, unsigned, and installs the published folder as-is; it does not sign, upgrade another published app, or change the user's existing default handler for an extension owned by another program. Removing `System::Call` means file-association changes rely on the shell noticing registry updates rather than an immediate `SHChangeNotify` broadcast.
- **The output is confined to the session workspace.** The root, `.git`, `.iax` and `.agents` are never replaceable, and a caller cannot opt out of that rule.

<a id="dev-note"></a>
### Dev Note

The same publisher serves the command, model tool, and sidebar dialog.
