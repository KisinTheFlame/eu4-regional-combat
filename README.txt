区域战斗（Regional Combat，基于 Harmony 的 Mod）
2026-11-03

本仓库是基于 Harmony 框架（D:\Workspace\eu4-harmony）的一个 Mod，用 Lua 写成：
游戏读取、行军命令、界面注入、地图着色、存档数据和本地化都由框架提供；
这里只保留区域作战自己的逻辑：决策核心、任务管理、设置界面和范围预览。
安装：先按 Harmony 创意工坊页面的说明装好 Harmony，再在创意工坊订阅本 Mod，
然后在 Paradox 启动器的合集里启用它。
不需要编译：Mod 就是 Lua 脚本和文本文件。

玩法
选中一支自己的陆军，左键军队面板按钮区的"区域"按钮（英文为"Zone"）启用/关闭；右键打开设置窗口调整半径，同时在地图上预览范围，改动即时生效。
文字有中文和英文两份，由框架按玩家语言显示。
默认半径 5，以启用当时的位置为固定中心。手动给这支军队下令或战败会关闭它的任务。
范围按省份地理相邻步数计算，考虑通行权和海峡封锁，忽略要塞；实际移动用游戏自己的寻路。
可见敌军优先，其次收复本国被敌对势力占领的省份；没有目标则返回固定中心。
不预测拦截，不比较敌我兵力，不帮助属国，不使用运输船。
需求确认稿见 docs/requirements.txt。

保存
任务设置（每支军队是否开启、固定中心、半径）是本 Mod 的存档数据，由框架写进存档本身；
读档时恢复仍属于玩家的陆军的任务。形状与原生（DLL）版写的相同，原生版写过的存档也能读回。

限制
- 只支持单人；框架尚未识别多人模式，不要在多人游戏中使用。
- 战斗、围城、撤退、流亡、移动锁定、附属或有附属部队、原生任务中的军队不会自动改令。
- 不接管不是本任务下达的已有路线（包括刚启用或读档时已有的路线），等它走完。
- 目标排序用游戏寻路所选路线的步数，不保证最少步数；首选路线经过海域时跳过。

目录
mod/                                  Mod 本体（descriptor.mod、封面 thumbnail.png、资源）
mod/eu4-harmony/manifest.toml         框架清单：id、api_version、介绍
mod/eu4-harmony/lua/main.lua          任务、开关与设置界面、范围预览、存档数据
mod/eu4-harmony/lua/world.lua         用框架能力拼出决策核心的世界快照
mod/eu4-harmony/lua/core.lua          决策核心：每支军队每天选择攻击、收复或返回
mod/eu4-harmony/ui/single_unitpanel/  注入军队面板按钮区的界面片段（buttons/）
mod/eu4-harmony/localisation/         中文和英文文字
mod/eu4-harmony/tests/                测试：core_test.lua（决策核心）、mod_test.lua（Mod 本身，用假游戏）
docs/requirements.txt                 需求确认稿
workshop/                             创意工坊的标题和各语言描述（上传后粘贴到条目页）
CHANGELOG.md                          各版本的变化，上传时作为更新说明

开发（eu4-harmony.exe 由框架仓库构建）
cd mod
eu4-harmony test                 运行 eu4-harmony\tests\ 下的测试
eu4-harmony reload --watch       游戏运行时，Lua 和文字一改动就在游戏里就地重载（界面片段和清单要重启游戏）
eu4-harmony types                重新生成编辑器的类型定义（.eu4-harmony\types\）
eu4-harmony link                 在用户目录 mod\ 下登记，之后在启动器里勾选
eu4-harmony package              生成上传创意工坊用的干净目录 ..\regional-combat-package
