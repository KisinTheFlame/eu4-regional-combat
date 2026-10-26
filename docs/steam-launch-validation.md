# Steam 启动验证：0.2.2

2026-10-26，通过 Steam 库中的「开始游戏」打开 Paradox Launcher，再点击其「开始游戏」。保留用户的 Initial playset 与游戏配置。

0.2.1 的启动器只接受 `--check`、`--config`，拒绝了 Paradox 附带的参数，弹出用法提示而没有创建游戏。0.2.2 保留原有参数校验，增加实际观察到的四种选项：`--pdx-launcher-session-token`、`--paradox-account-userid`、`-enabletelemetry`、`-gdpr-compliant`。前两者支持分离值和等号值；账号值可为空。仅向自己创建的游戏子进程转发，不写入模块配置、日志或错误信息。

## 结果

- `cargo test --locked --all-targets`：65 项库测试、11 项启动器测试通过，1 项资源生成测试忽略；release 构建通过。
- 部署前核对上一版 EXE、DLL 的 SHA-256，并备份到 `outputs/eu4-program-backups/20261026-before-steam-launch-fix-0.2.2`；安装后核验文件哈希及 `--check`。
- Steam UI → Paradox Launcher UI → 根目录引导程序 PID 10256 → 游戏 PID 53480。观察到根目录引导程序父进程为 29384，游戏父进程为 10256。
- 游戏实际路径为 `E:/SteamLibrary/steamapps/common/Europa Universalis IV/regional-combat-native/game/eu4.exe`，SHA-256 为已支持底本 `97dd63a811487fbe2c917f2c15b1e68f7222bef74a833889cf943c8010049d5e`。
- 当前 PID 53480 的 ready 记录和模块列表均确认原生 DLL 已加载；根目录引导程序已退出。
- 实际观察到中文主菜单，显示 EU4 v1.37.5.0 Inca (491d)、单人游戏/多人游戏按钮。游戏保持打开，未加载或覆盖用户存档。

部署产物 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| regional-combat.exe / 根目录 eu4.exe | bf351a1ed74b07e0f29cd4bd654dd65f3765defdce05013d23341fff169ec4a8 |
| regional_combat_native.dll | 989bd86badc91e4cea93f6160041e04a163622383b3d62a39af41fcfc7c9150b |

本次验证正常「开始游戏」及主菜单加载；没有验证 Paradox 的「继续」按钮，也没有重新执行战斗场景。战斗运行逻辑本次未改变，历史验证见 `geography-cache-validation.md`。
