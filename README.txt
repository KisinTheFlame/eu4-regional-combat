EU4 区域自动作战（EU4 Harmony Mod）
2026-10-27

本仓库是基于 EU4 Harmony 框架（D:\Workspace\eu4-harmony）的一个 Mod。
游戏读取、行军命令、界面注入、地图着色和存档数据都由框架提供；
这里只保留区域作战自己的逻辑：C++ 决策核心、任务管理、设置界面和范围预览。
需要先在游戏目录安装 EU4 Harmony，再在 Paradox 启动器的合集里启用本 Mod。

玩法
选中一支自己的陆军，左键军队面板按钮区的"区域"按钮启用/关闭；右键调整半径并预览、应用或取消。
默认半径 5，以启用当时的位置为固定中心。手动给这支军队下令或战败会关闭它的任务。
范围按省份地理相邻步数计算，考虑通行权和海峡封锁，忽略要塞；实际移动用游戏自己的寻路。
可见敌军优先，其次收复本国被敌对势力占领的省份；没有目标则返回固定中心。
不预测拦截，不比较敌我兵力，不帮助属国，不使用运输船。
需求确认稿见 docs/requirements.txt。

保存
任务设置作为本扩展的存档数据，由框架写在存档之外，按存档完整 SHA256、路径和日期绑定；
对不上时任务默认关闭。拆分出的新军队默认关闭；合并后只保留主体军队的设置。

限制
- 只支持单人；框架尚未识别多人模式，不要在多人游戏中使用。
- 战斗、围城、撤退、流亡、移动锁定、附属或有附属部队、原生任务中的军队不会自动改令。
- 不接管不是本任务下达的已有路线（包括刚启用或读档时已有的路线），等它走完。
- 目标排序用游戏寻路所选路线的步数，不保证最少步数；首选路线经过海域时跳过。

目录
mod/                      Mod 本体（descriptor.mod、界面片段、资源、本地化）
mod/eu4-harmony/          框架清单和注入到军队面板的界面片段；win64/ 放构建出的扩展 DLL
mod/gfx/interface/        半径设置框背景（由 extension/tools/settings_background.py 从原版贴图生成）
mod/extension/            扩展的 Rust 工程（依赖 eu4-harmony/sdk）
  src/lib.rs              任务、开关与设置界面、范围预览、存档数据
  src/world.rs            用框架能力拼出决策核心的世界快照
  src/core.rs             决策核心 C ABI 的 Rust 封装
  src/localization.rs     中文文本；生成 mod/localisation/rc_l_english.yml
  resources/source.zh.json 可编辑的中文原文
src/                      C++ 决策核心（combat_core）及其 C ABI（core_bridge）
tests/                    决策核心的 C++ 测试
docs/requirements.txt     需求确认稿
（原生版的逆向发现已移到框架仓库 docs/research/regional-combat/，框架的游戏能力据此实现）

构建与测试（eu4-harmony.exe 由框架仓库 cargo build --release 生成）
cd mod
eu4-harmony build                编译扩展（release；--debug 为调试版），放到 mod\eu4-harmony\win64\regional_combat.dll
eu4-harmony link                 在用户目录 mod\ 下登记，之后在启动器里勾选
eu4-harmony package              生成上传创意工坊用的干净目录 ..\regional-combat-package
扩展测试：cd mod\extension 后 cargo test --release
C++ 决策核心的独立测试：powershell -ExecutionPolicy Bypass -File .\build.ps1
修改中文原文后重新生成本地化文件（在 mod\extension 下）：
cargo test --release --lib localization::tests::regenerate -- --ignored
