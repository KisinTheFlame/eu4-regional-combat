# 区域战斗（Regional Combat）

[English](README.md) | 简体中文

**基于 [和鸣（Harmony）](https://github.com/KisinTheFlame/eu4-harmony) 框架的《欧陆风云4》1.37.5 自动区域作战模组。**

![区域战斗游戏内实机界面](workshop/media/raw/capture-zone-en.png)

选中任意一支己方陆军，点击军队面板按钮区的「区域」（英文 `Zone`），即可为该部队划定固定半径的作战区——自动追击区域内可见敌军、收复本国失陷省份，空闲时自动返回中心驻守。

## 核心功能

- **左键点击「区域」**：以当前省份为固定中心，开启或关闭该陆军的区域作战任务。
- **右键点击「区域」**：打开半径设置窗口并在地图上实时高亮覆盖省份，调整半径后即时生效（默认半径 5；按住 `Shift` 调整 ±5、`Ctrl` 调整 ±10）。
- **清晰的三级行动优先级**：
  1. 优先追击作战半径内可见的敌对部队。
  2. 无可见敌军时，自动收复半径内被敌对势力占领的本国省份。
  3. 区域安全且无目标时，自动返回固定中心省份待命。
- **完全遵循原版规则与边界**：
  - 范围按省份地理相邻步数计算；实际行军完全遵循原版通行权、海峡封锁与要塞控制区规则。
  - 不会打断处于战斗、围城、撤退、流亡、移动锁定、附着于其他部队或正在执行原版任务的部队。
  - 玩家手动下达行军命令或该部队战败后，自动取消任务，绝不抢控制权。
  - 不开视野作弊、不比较敌我兵力、不绕路帮属国、不擅自登运输船。
- **原生存档持久化**：每支军队的开关、固定中心与半径随存档保存，读档后自动恢复。
- **多语言界面**：随 Harmony 语言自动显示简体中文、繁体中文或英文（其余语言回退英文）。

## 依赖与安装

1. 先安装 **[和鸣（Harmony）](https://steamcommunity.com/sharedfiles/filedetails/?id=3850559443)**（`1.0.0` 或更高版本，[GitHub](https://github.com/KisinTheFlame/eu4-harmony)），并按说明将 `version.dll` 复制到 `eu4.exe` 同级目录一次。
2. 在 Steam 创意工坊订阅 **[区域战斗（Regional Combat）](https://steamcommunity.com/sharedfiles/filedetails/?id=3850559487)**，并在 Paradox 启动器播放集中启用本 Mod。
3. 仅支持 Steam 平台的 Windows 版 EU4 1.37.5 单人游戏。

同属和鸣生态的另一款推荐作品：**[便捷工具（Convenience Tools）](https://steamcommunity.com/sharedfiles/filedetails/?id=3850559528)**（[GitHub](https://github.com/KisinTheFlame/eu4-convenience-tools)）——一键全国设立直辖州、取消直辖州与焚掠。

## 仓库目录

| 路径 | 说明 |
| --- | --- |
| `mod/` | Mod 本体（`descriptor.mod`、封面 `thumbnail.png`、Harmony 扩展目录） |
| `mod/eu4-harmony/manifest.toml` | 框架清单：`id`、`api_version` 与声明能力 |
| `mod/eu4-harmony/lua/core.lua` | 纯决策核心：每日判定追敌、收复或返程 |
| `mod/eu4-harmony/lua/world.lua` | 通过框架能力构建决策所需的世界快照 |
| `mod/eu4-harmony/lua/main.lua` | 任务生命周期、开关与半径弹窗、地图范围预览与存档读写 |
| `mod/eu4-harmony/ui/` | 注入军队面板按钮区的原生界面片段 |
| `mod/eu4-harmony/localisation/` | 简体中文、繁体中文与英文文本 |
| `mod/eu4-harmony/tests/` | Lua 单元测试（`core_test.lua`）与模拟游戏集成测试（`mod_test.lua`） |
| `workshop/` | 双通道创意工坊配置、五语言 BBCode 简介、展示图生成与上传脚本 |

## 本地开发

使用 [Harmony Releases](https://github.com/KisinTheFlame/eu4-harmony/releases) 提供的命令行工具 `eu4-harmony.exe`：

```powershell
eu4-harmony check mod            # 静态校验清单、Lua、界面与本地化
eu4-harmony test mod             # 运行 core_test.lua 与 mod_test.lua
eu4-harmony reload --watch mod   # 游戏运行时热重载 Lua 与本地化（改 UI 或清单需重启）
eu4-harmony types mod            # 重新生成编辑器 LuaLS 类型定义
eu4-harmony link mod             # 登记到本地 Paradox Mod 目录以便在启动器启用
```

创意工坊媒体生成与双通道上传详见 [workshop/README.md](workshop/README.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 开源协议

基于 [MIT License](LICENSE) 开源。
