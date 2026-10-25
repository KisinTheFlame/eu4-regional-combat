EU4 区域自动作战增强（开发中）
2026-10-26

本目录包含已实现的规则核心、外置状态存储、测试以及原生接入验证工具。
目前不是可以安装后自动作战的成品。原生自动命令、完整设置界面、存档
生命周期接入和原版读档验收仍需完成；不能将单元测试等同于游戏内验收。

支持的唯一开发底本
E:\SteamLibrary\steamapps\workshop\content\236850\3813939575\unrestricted\eu4.exe
SHA256 97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e
不对未知版本应用偏移。开发验证使用隔离work/game-stage、独立userdir及
复制的存档；尚未替换游戏安装目录、创意工坊底本或用户原始存档。

规则
详细验收依据见docs/requirements.txt。固定中心，每支陆军独立设置半径。
范围使用地理省份相邻步数，忽略要塞和控制区；保留通行权及可通行海峡。
实际行动仍使用原生合法寻路，无法到达的目标跳过。敌军只使用当前视野，
收复仅限本国敌对占领省份；当前有效目标持续执行，无目标返回中心。
手动接管、战败、拆分合并、草稿设置、命令确认与严格存档匹配均有核心测试。

编译与验证
Windows x64，Visual Studio 2022 Build Tools的MSVC C++20组件：
  powershell -ExecutionPolicy Bypass -File .\build.ps1
脚本只在当前进程初始化MSVC环境，不修改系统PATH。
输出build/core_bridge_test/core_bridge.dll，由外部host加载，不注入游戏。
Python客户端测试：
  python tests/test_core_client.py --dll build/core_bridge_test/core_bridge.dll -v
其他Python测试：
  python -m unittest discover -s tests -p "test_*.py" -v
测试默认读取build.ps1生成的DLL，也可用--dll指定别处的构建。
地理图及原生边界的合成测试：
  node tests/test_native_geography.cjs
原生探针需要独立Python环境中的frida 17.24.3；不要求全局安装。

已经在游戏中验证的接入
- 独立RC按钮可接收左键开关、右键设置事件，正常取消订阅。
- 指定省份集合可临时着色，退出后恢复进入前的地图模式并卸载。
- 当前玩家迷雾缓存的实际更新；随后读取到5支可见、合法敌军，不改变迷雾。
- 在原生UI线程调用普通寻路，得到完整路线并释放临时节点；军队路径未改。
- 实际地理图通过C++核心生成3/5/7步范围，分别预览28/66/107省，正常恢复。
- 右键打开设置、5改6后取消仍为5、应用后重新打开为6，均已实测。
- 设置与范围图已联动：新中心2750的5/6步范围为73/99省；取消恢复政治图。
- 关闭军队面板取消草稿并恢复地图；面板关闭时也能安全卸载。
- 地理/可见敌军/原生路线/暂停状态组合快照已通过真实C++核心校验，未发令。
- 隔离铁人保存的最终move成功与实际磁盘副本匹配；外部状态绑定尚未启用。
这些是接入验证，不代表自动攻击/收复已生效。

源码分工
src/combat_core.*           地理范围、目标选择、动作/反馈状态机。
src/state_store.*           外部配套状态，存档内容摘要与位置匹配，原子写入。
src/combat_session.*        多军队及保存/加载生命周期抽象。
src/core_bridge.*           固定POD C ABI，外部host安全调用规则核心。
tools/core_client.py        Python ctypes封装，RC_OK后才返回可执行命令。
tools/inspect_baseline.py   PE布局、SHA256和第三方新增节验证。
tools/probe_runtime.py      有界观测及必须确认的回调清理。
tools/native_*.js           版本绑定的原生接入探针；按各文件说明使用。
tools/range_demo.py         地理图->核心草稿范围->原生地图着色的验证链。
tools/settings_preview.py   真实设置按钮->版本校验->核心BFS->地图范围的开发演示。
docs/native-*              静态和运行证据、准确调用约定、仍未验证的边界。

开发工具使用限制
这些探针只接受隔离game-stage，不是常驻插件。使用range_demo前必须暂停
复制的单人测试局并选中一支自军，测试期间保持军队面板打开。它只调用
草稿预览，从不启用核心任务或发送军队命令。示例（替换PID和实际路径）：
  python tools/range_demo.py --pid <PID> --exe <work/game-stage/eu4.exe> --dll <build/core_bridge_test/core_bridge.dll> --output <new-trace.jsonl> --radii 3 5 7 --hold 8
所有输出使用新建语义，已有文件不会被覆盖。
回调清理不能确认时host保留连接并明确报告，不能强行卸载仍被游戏引用的
回调；可结束这一专用隔离游戏来回收。不要将探针加载到实际游玩进程。

剩余集成验收
逐日主线程调度组合、实际命令接受反馈、手动命令/战败生命周期、选择切换、
原生保存完成事件和加载恢复、普通/铁人/换回原版读档。
原版隔离副本在启动pops_api.dll时崩溃，尚未进入读档；兼容性结论仍待验证。
目标距离当前表示原生加权寻路所选路线的省份步数，不保证最少合法步数；
地理范围则明确采用等权BFS最少步数。这两个概念必须保持分开。
