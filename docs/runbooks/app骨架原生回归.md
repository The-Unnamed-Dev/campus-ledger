# app 骨架原生回归

关联 issue：[#21](https://git.tongji.edu.cn/tj-cs10102302-sw/g10/campus-ledger/-/issues/21)。工具链及构建步骤见根 README；本手册只描述 Android 设备验证步骤。

## 准备

使用专用测试模拟器，记录 Android 版本、API、ABI 和被测代码版本。以下命令中的 `emulator-5554` 必须替换成实际测试设备序列号，不能省略 `-s`。不得在真实用户设备上改变配置或清除日志。

```powershell
adb devices -l
adb -s emulator-5554 shell getprop ro.build.version.release
adb -s emulator-5554 shell getprop ro.build.version.sdk
adb -s emulator-5554 shell getprop ro.product.cpu.abi
adb -s emulator-5554 shell settings get system font_scale
adb -s emulator-5554 shell cmd uimode night
```

记录原来的字体缩放和夜间模式。安装本次 debug APK 并连接本次工作区的 Metro。多人或多个 worktree 同机开发时使用独立 Metro 端口，例如在 app 目录执行 `npm start -- --port 8021 --max-workers 2`，在设备的 React Native Dev Settings 中将 Debug server host & port 设为 `localhost:8081`，再执行 `adb -s emulator-5554 reverse tcp:8081 tcp:8021`。模拟器默认可能连接 `10.0.2.2:8081`，该地址不经过 adb reverse，不能只添加转发而不检查实际主机设置。

## 字体缩放与 Activity 重建

1. 在首页等待“进入骨架测试详情页”按钮真正出现；可使用下列 UI hierarchy 命令确认。不能在启动页、Metro 连接页或导航栈尚未挂载时触发。
2. 清空该测试模拟器日志，执行 `adb -s emulator-5554 shell settings put system font_scale 2.0`。等待重建完成，确认 app 仍显示首页，且 `adb ... shell dumpsys activity activities` 仍将 `com.campusledger/.MainActivity` 标为 resumed。
3. 进入详情，确认 `sample-001`，返回首页；确认可再次进入详情。
4. 将字体恢复到 1.0，在详情页和返回按钮都挂载后清空日志，再次切到 2.0。确认进程未崩溃，首页/详情仍可导航，参数正确。Activity 重建后 JS 导航可能重新从首页开始，本骨架不承诺跨重建保留路由。
5. 保存每次重建后的截图、UI hierarchy、Activity 状态和日志；检查是否出现 `FATAL EXCEPTION`、`Screen fragments should never be restored`、`Unable to instantiate fragment`。仅有进程 PID 不能证明页面已恢复可用。

```powershell
adb -s emulator-5554 shell uiautomator dump /sdcard/issue21-ui.xml
adb -s emulator-5554 pull /sdcard/issue21-ui.xml .
adb -s emulator-5554 logcat -c
adb -s emulator-5554 shell settings put system font_scale 2.0
adb -s emulator-5554 shell dumpsys activity activities
adb -s emulator-5554 logcat -d -v threadtime
```

## 状态栏

分别执行 `adb -s emulator-5554 shell cmd uimode night no` 和 `adb -s emulator-5554 shell cmd uimode night yes`。每种模式下都检查首页、详情：白色背景上的时间、信号和电池图标应为清晰的深色；导航按钮可用，页面布局及文案不变。每次切换后等待原生页面显示稳定再截图。

```powershell
adb -s emulator-5554 shell screencap -p /sdcard/issue21-screen.png
adb -s emulator-5554 pull /sdcard/issue21-screen.png .
```

使用设备截屏再 pull，避免 Windows PowerShell 将 `exec-out` 的二进制重定向当作文本损坏。修复前后应使用同一模拟器、同一字体缩放和夜间模式分别对比；保留原始图片，不以 Jest 样式快照代替检查。

## 清理与结果

无论通过或失败，均恢复原来的字体缩放和夜间模式，并移除本次添加的端口转发（如 `adb -s emulator-5554 reverse --remove tcp:8081`）。只关闭本次启动的 Metro/模拟器，不影响其他工作区的进程。

在验证记录中列出代码版本、工具版本、设备/API、首页和详情重建结果、导航与参数结果、四组状态栏截图和错误日志检查结果。任一必要验证未完成时如实记录，不能用 Jest mock 或仅构建成功宣称原生回归通过。
