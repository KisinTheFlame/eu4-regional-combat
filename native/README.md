# EU4 区域战斗：原生运行版

本目录提供 Windows x64 启动器 `regional-combat.exe` 和进程内模块 `regional_combat_native.dll`。运行时不需要 Python、Frida、JavaScript 宿主或独立的策略 DLL。Rust 负责启动、界面、游戏状态读取、命令提交和存档绑定；既有 C++ 决策核心、C++ SEH 适配层及 MinHook C 代码静态链接到原生模块。

玩家安装说明见 `player-readme.txt`。0.3.1 分发包可直接复制到游戏根目录；旧的显式配置布局仍支持 `--config`，用于开发与隔离验证。

## 支持的基线

仅支持已分析的第三方 unrestricted `eu4.exe`，完整 SHA-256 为：

```text
97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e
```

启动器和 DLL 都核验该身份，各原生入口还检查机器码前缀。不同版本、Steam 原版或改动后的同名程序不属于支持范围。现有游戏资源、DLC、Mod 及中文字体插件属于游戏基线，需另行保留；增强模块不包含或替代这些组件。

显式配置必须声明 `single_player: true`；复制安装版自动生成这一单人声明。这表示使用者确认单人模式，**不是已实现的原生多人模式检测或强制阻止机制**；目前的验证范围仅为单人游戏。

## 0.3.1 复制安装

将玩家包内全部文件复制到现有游戏目录并覆盖，正常启动根目录 `eu4.exe`。
不需要玩家填写 JSON、运行安装脚本或单独准备第三方底本。包内布局：

```text
eu4.exe
regional-combat/
  regional_combat_native.dll
  THIRD_PARTY_NOTICES.txt
  bin/eu4.exe
interface/unitpanel_main.gui
interface/regional_combat.gfx
localisation/rc_l_english.yml
区域战斗-安装说明.txt
```

根入口仍是原生启动器，子目录底本保持 `eu4.exe` 文件名，兼容已有汉化加载器。
启动器以 Windows 原生 API 在私有运行目录建立到现有游戏资源目录的 junction，
并同步根目录 DLL / TXT / JSON / INI / CFG 文件，保留原有插件及其配置。
配置按原始字节同步，每次启动更新，扩展名不区分大小写；不会修改根目录原文件。
0.3.0 漏掉了 INI / CFG，因此依赖 EXE/DLL 所在目录查找配置的现有组件可能启动失败。
分发包不包含用户的插件配置。不会复制整套游戏或启动脚本宿主。
需要支持目录 junction 的本地 Windows 游戏盘及游戏目录写权限。

用户目录优先读取现有 `userdir.txt`；没有或为空时使用 Windows Documents 已知文件夹
（包含系统重定向）下的 `Paradox Interactive/Europa Universalis IV`。
支持现有绝对路径和相对游戏根目录的路径；不默默修正 BOM、控制字符或引号。
私有子目录的 `userdir.txt` 自动生成；根目录原文件不改写。
内部运行记录自动保存在用户目录 `regional-combat/launcher-v3/<安装路径摘要>/`，
不随包分发。底本、DLL 和界面资源仍先验证，再启动本次创建的子进程。
`--check` 在复制安装布局下也会准备这些本地运行文件，但不启动游戏或加载钩子。

复制覆盖无法在覆盖发生前自动备份旧入口。玩家说明明确了可选备份及 Steam 验证文件恢复方式。
当前复制安装面向完整游戏及已有中文字体插件；不包含完整游戏资源、DLC 或个人存档。
原有 `single_player=true` 声明由此单人产品布局自动生成，不代表新增了原生多人检测。

## 架构与边界

| 文件 | 职责 |
| --- | --- |
| `src/launcher.rs` | 校验配置、EXE 与 DLL，创建自己的游戏子进程，等待基线初始化，再加载 DLL 并调用明确的初始化导出。没有按 PID 接管已有游戏的入口。 |
| `src/bootstrap.rs` | 初始化日志、模块与钩子，写就绪记录；DLL 固定在游戏进程中，避免原生界面回调指向已卸载代码。 |
| `src/runtime.rs` | 在已确认的游戏界面线程协调任务、可见性证明、用户操作、败退、读档及配置恢复。 |
| `src/world.rs` | 验证玩家与军队身份，读取可见敌军和本国失陷省份，计算地理范围并建立决策快照。 |
| `src/orders.rs` | 查询游戏路径、复核命令条件、提交移动或停止，并验证实际安装的路径。只有持有本模块路径凭据时才可取消或替换已有行军路径。 |
| `src/core.rs`、`../src/combat_core.cpp` | 通过静态链接的 C ABI 调用既有决策核心；核心不直接读写游戏内存。 |
| `src/ui.rs`、`src/localization.rs`、`resources/` | 部队按钮、设置草稿、范围预览和中文标签。 |
| `src/saves.rs` | 关联原生读写档事件，把任务设置保存在外部 JSON 文件中。 |
| `src/hooks.rs`、`bridge.cpp`、`vendor/minhook/` | 原生观察钩子及调用桥。原始游戏函数执行时不保留 Rust 调用帧；异常退出也会通知观察器清理状态。显式游戏调用经过 C++ SEH 边界。 |

日志在线程安全队列中暂存，由独立日志线程写 JSONL。决策、UI 和游戏命令仍在游戏线程执行。Rust 回调包含 panic；发现身份、阶段、可见性或命令确认失效时拒绝该次操作。SEH 适配不构成游戏不会崩溃的保证。

任务以选定军队与固定中心记录，范围按地理邻接步数计算；范围计算不以要塞控制区切割。实际移动仍使用游戏自己的寻路与命令条件。目标在提交命令前再次核验，因此敌军离开原位置、消失或超出范围时，旧目标命令会被拒绝。

### 0.2.3 按钮说明与设置背景

区域按钮使用原生悬停提示流程显示中文功能说明，文字来自 `resources/localisation/source.zh.json` 的 `tooltip_lines`。范围设置增加原版对话框同款深色边框背景，随设置打开、应用或取消显示和隐藏。

更新时必须同步安装 `resources/interface/unitpanel_main.gui` 和新增的 `resources/interface/regional_combat.gfx` 到实际游戏的 `interface` 目录；仅替换 DLL 不足以更新背景。两份资源随分发包提供。

### 0.2.2 Steam / Paradox 启动兼容

安装时，游戏根目录的 `eu4.exe` 是 `regional-combat.exe` 的改名副本；它启动 `regional-combat-native/game/eu4.exe`，加载增强 DLL 后退出。通常直接从 Steam 启动即可，无需另外打开 `regional-combat.exe`。

启动器接受并原样转发 Paradox「开始游戏」实际传入的会话令牌、账号 ID 和遥测标志；这些临时值不写入增强配置或日志。未知参数仍拒绝。此修改针对「开始游戏」，不代表启动器「继续」入口已经实测。

### 0.2.1 地图缓存

静态省份几何及邻接关系在第一次预览或决策时读取，由同一会话的预览和全部任务共用。读档会清空缓存，即使游戏复用了全部地址；世界对象、地图对象或省份数组地址/长度变化也会重建。首次读取仍有一次全地图开销。

缓存命中时，只遍历中心范围，并核验该范围、军队当前位置及其直接相邻省份的 ID、几何对象、地形标志、邻接指针和邻接内容。发现变化时拒绝当前操作、清空缓存，后续重试重建。此优化依赖已支持基线中地图结构在单次载入期间保持静态；不支持其他插件绕过游戏载入流程任意重写地图。

所有权仍每次读取全部省份；通行权、海峡封锁、可见敌军、控制权及路线仍逐次查询。下命令前保留第二次完整动态快照及目标有效性核验，只复用其中的静态地图数据。存档及任务配置格式没有变化。

`decision` 新增 `timing_us`（geography、ownership、targets、routes、total）及 `core_us`；`command-recheck` 记录第二次快照；`preview-timing` 区分范围计算和原生地图刷新。`geography_metrics.cache_hit` 标示缓存命中，`scan_read_calls` 只统计冷缓存构建的读取，不代表整次操作的总读取次数。ownership 从旧版 geography 中单独拆出，对比旧版时应相加。实际性能结果见 `../docs/geography-cache-validation.md`。

## 构建

需要 Windows x64、Rust MSVC 工具链、Visual Studio C++ Build Tools 和 Windows SDK。`build.rs` 要求 x86_64 Windows，C++ 部分使用 C++20；保留本目录的 `Cargo.lock` 和已纳入源码的 `vendor/minhook`。

从本目录运行：

```powershell
cargo test --locked --all-targets
cargo build --locked --release
```

产物为：

```text
target/release/regional-combat.exe
target/release/regional_combat_native.dll
```

原生模块内已包含策略核心、SEH 桥与 MinHook；无需再分发旧 Python/Frida 方案的运行环境。Windows 系统及编译工具链的运行库依赖仍以最终 PE 导入表为准，不把“静态链接上述模块”解释为完全无系统依赖。

中文资源的可编辑来源是 `resources/localisation/source.zh.json`。修改后运行：

```powershell
cargo test --locked --lib localization::tests::regenerate_resource -- --ignored
cargo test --locked --lib localization::tests
```

本地化文件经过现有中文字体插件所需的编码转换，不能直接用普通中文 UTF-8 覆盖生成文件。详细说明见 [resources/README.md](resources/README.md)。

## 运行配置

复制安装版默认自动确定配置。以下显式配置用于开发/隔离布局：使用 `--config` 指定绝对路径；未检测到复制安装底本时保留启动器旁 `regional-combat.json` 的旧兼容入口。

```json
{
  "schema_version": 1,
  "single_player": true,
  "game_exe": "C:/EU4-test/game/eu4.exe",
  "dll_path": "C:/EU4-test/regional_combat_native.dll",
  "user_dir": "C:/EU4-test/user",
  "log_path": "C:/EU4-test/logs/runtime.jsonl",
  "ready_path": "C:/EU4-test/logs/ready.json",
  "game_args": []
}
```

所有路径必须绝对。EXE、DLL、用户目录及日志/就绪文件的父目录须已存在。未知配置字段、路径冲突、无效文件类型及不支持的 EXE 身份会被拒绝。

`game_exe` 同目录必须有 `userdir.txt`，内容是与 `user_dir` 相同的绝对目录，使用 UTF-8，不能带 BOM、引号、换行或制表符。该文件决定游戏实际使用的数据目录；启动器只核验，不代写。正式布局可指向实际的 `Documents/Paradox Interactive/Europa Universalis IV`，隔离测试应保持独立用户目录。

```powershell
.\regional-combat.exe --check --config C:\EU4-test\regional-combat.json
.\regional-combat.exe --config C:\EU4-test\regional-combat.json
```

`--check` 检查文件和配置，不启动游戏、不安装钩子，也不证明界面或战斗功能正常。常规启动只向本次创建的子进程加载模块，约等待 10 秒让既有基线插件初始化。启动器不会自动终止游戏；加载失败时查看错误提示和日志，并正常关闭自己启动的测试实例。

`ready_path` 记录 PID、基线摘要和原生初始化结果。已有就绪文件只有在确认属于本产品且对应游戏已不再运行时才可复用；不能用任意旧 JSON 覆盖。就绪表示初始化完成，具体操作结果需看 `log_path` 中的命令确认、保存和恢复事件。DLL 在游戏生命周期内保持加载，更新 DLL 或资源后需退出游戏再重新启动。

## 操作与存档

选中本国陆军后，标为“区域”的按钮左键切换区域战斗任务，右键打开范围设置和预览。加减按钮默认调整 1，按 Shift 调整 5，按 Ctrl 调整 10；应用提交设置，取消丢弃草稿。手动行军和败退等外部状态变化会取消相应自动任务。工具提示与发光效果的当前验证状态见下节。

外部配置写入：

```text
<user_dir>/regional-combat/<路径摘要>-<存档内容SHA256>.runtime.json
```

文件绑定规范化绝对存档路径、完整文件 SHA-256、日期及军队 ID。保存时冻结配置，仅在匹配的原生写入、关闭和最终文件移动成功后生成绑定；写 JSON 时使用临时文件与原子替换。读档时验证身份，恢复前重新核验当前玩家的军队名单。加载期间不运行战斗任务。

铁人开局可能在任务恢复前再次保存。对此保留已有认证配置，并在观察到新存档身份、成功恢复任务且上下文仍匹配后，用明确的恢复来源记录绑定启动存档；不会把暂时为空的任务表当成用户清空配置。过期、换档、手动操作或其他上下文变更会拒绝待恢复记录。

此机制不向 `.eu4` 写入新增字段，也不更改游戏存档格式。旧 Python 原型的相同 schema sidecar 可读取；复制或改名存档不会仅因内容一样自动继承另一绝对路径的配置。**已验证一个普通存档在更换为 Steam 原版 EXE 后可读**：保留既有汉化/Mod 环境，载入同一内容摘要的埃塞俄比亚 `1445_03_02` 存档副本。该结果不推及所有铁人存档或其他 Mod 组合。

## 当前验证记录与待完成项

以下是本次开发会话的隔离测试记录，非正式部署记录：

- 较早的复制卡斯蒂利亚存档：铁人读取、任务配置恢复及启动自动保存后的绑定流程通过实测。
- 埃塞俄比亚普通开局，测试进程 PID 41960：启用半径 6 后，原生命令确认从省份 1224 移动至 2771；收复后继续追逐至 2772；战败后自动关闭任务。
- 同一普通局使用中文文件名保存，观察到原生保存完成与 `sidecar-saved` 事件。
- PID 77072 成功读取中文文件名的普通存档，恢复关闭状态的半径 6 配置。随后保存启用状态的新存档 `1445_03_02`，PID 34076 再次读取后恢复启用状态、半径 6、中心省份 1213，并显示范围预览。
- 手动行军触发 `external-movement-dispatch`，对应任务关闭已实测。
- 紧凑的“区域”按钮、应用、取消、设置标题及半径中文已通过实机显示验证。旧版静态 `pdx_tooltip` 在 PID 58088 未显示；0.2.3 已通过原生提示回调显示中文说明，详见 `../docs/ui-polish-validation.md`。
- 发光控件的原生可见性变化 `0→1→0` 及原生动画边框资源已核验；尚未从画面证实预期的小光点移动效果。
- 0.2.2 `cargo test --locked --all-targets`：65 项库测试和 11 项启动器测试通过；1 项显式资源生成测试默认忽略。新增 Paradox 参数原样转发及错误信息不回显敏感值的测试。Shift/Ctrl 的步长与优先级通过自动测试，但本次自动化工具不支持持续按住修饰键再点击，尚未实机验收该组合。

0.2.1 缓存实测：26 次完整快照平均 14.52 ms，一次成功命令 33 ms；同一暂停状态的冷/热范围计算 12.973 / 5.227 ms。读档后确认重建缓存。完整统计与限制见 `../docs/geography-cache-validation.md`。下表保留 0.2.0 批量读取优化的历史样本：

| 测试进程 | 完整快照样本 | 完整快照耗时 | 含复查与提交的完整命令 |
| --- | --- | --- | --- |
| PID 41960，批量读取优化前 | 11 次 | 65–78 ms，平均 67.4545 ms | 两次：138、142 ms |
| PID 77072，批量读取优化后 | 8 次 | 23–25 ms，平均 23.75 ms | 一次：50 ms |

这些是完整快照及命令路径的内部耗时，**不是 FPS 或 CPU 占用基准**。两组均为埃塞俄比亚、半径 6，但日期和局势不同，未构成受控 A/B 对照。多个任务会增加总工作量，调度限制每支军队每个游戏日作一次正常决策；这些工作仍在主线程执行，多军队规模尚未验证。

Steam 原版的隔离进程 PID 65892 已成功读取上述普通存档副本，实际进入地图：国家 ETH，日期 1445 年 3 月 2 日，主力约 6.4k，与增强版保存时一致。进程使用已核验的原版 EXE，未加载区域战斗模块、Frida 或 Python；仍保留原有汉化/Mod 环境。这验证了该案例的更换 EXE 兼容性，不等于无 Mod 环境或全部存档兼容性验收。

其余明确边界：

- 加载器可能在所观察的原生加载入口前已经缓冲字节；当前验证磁盘文件摘要、路径、日期和新鲜军队身份，尚未证明预缓冲内容的逐字节摘要与磁盘完全相同。
- 军队完整 ID 按加载会话隔离；同一会话内极端的原生 ID/地址复用仍缺少完整寿命证明。
- 主线程工作量随范围和目标数增加；已有数量、时间和状态界限，但同步磁盘 I/O 的单次系统调用不能由这些界限强制中断。
- 本版尚未完成所有边界场景、多版本基线、多人环境或长期游戏验证。

## 打包

开发者使用 PowerShell 7，从本目录运行：

```powershell
pwsh -NoProfile -File ./package.ps1 -Destination C:/EU4-packages/RegionalCombat -BaselineExe C:/approved-baseline/eu4.exe
```

脚本检查完整底本 SHA256，包含底本、启动入口、增强 DLL、三份界面资源、短安装说明和
合并的完整第三方许可证。`Cargo.lock`、配置示例、源 JSON、开发文档、源码和构建缓存
不进入玩家包；逐文件摘要写在玩家目录之外的 `<Destination>.manifest.json`，供发布校验。
压缩时仅压缩玩家目录内的内容，使解压后可以直接看到 `eu4.exe` 和资源目录。

底本来自用户指定的第三方 unrestricted 程序；增强自身没有改写其磁盘字节。
本包不包含完整游戏资源、DLC、中文字体插件或用户配置；依赖许可不代表第三方游戏底本的许可。
