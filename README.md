# Yaya BMS 网页版

用于读取比亚迪骑行堡垒系列电池的本地蓝牙遥测。总览、单体电压、温度和设备页都可以用内置演示数据查看。真正连接时，网页通过 BLE Nordic UART 发送 F403 读取指令，无需后端或联网 API。

## 在同一台电脑上预览

从项目目录启动静态文件服务：

```sh
python3 -m http.server 8000 --bind 127.0.0.1 --directory web
```

在支持 Web Bluetooth 的 Chrome 或 Edge 打开 <http://localhost:8000/>。iPhone 上的 Safari 可以查看界面，直连蓝牙可用 Bluefy 打开 HTTPS 版实测。

## 部署到 GitHub Pages

将本目录的文件放进自己的 GitHub 仓库根目录。进入 **Settings → Pages**，选择 **Deploy from a branch**，来源选发布分支和 **/(root)**。发布后使用 GitHub 提供的 HTTPS 地址。也可以将这些文件放在仓库的 `docs/` 并选用该目录发布。Pages 网站通常对外可访问，适合上传网页文件。原始 APK 在本目录之外。

[GitHub Pages 发布来源说明](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)

## 连接电池

1. 唤醒电池并断开正在连接它的其他手机或 App。
2. 在网页点击「连接电池」，从系统选择器选中设备。若搜不到，进入「设备」勾选「扫描时显示全部设备」后重试。
3. 查看总电压和单体电压。首次确认兼容性时，用同一块电池分别在安卓 APK 与网页读取，核对串数、单体电压、电流方向和温度。
4. 若显示协议不匹配、回包超时或 CRC 错误，可在设备页查看连接信息。有过成功读数的会显示上一次成功读取的时间。退出网页或点击「断开连接」会停止轮询。

协议及字段依据随项目提供的 YayaBMS 1.1.0 APK 的静态检查。续航、剩余循环数和缺少 BMS 上报时的健康度是基于 APK 参考模型的估算。设备型号或固件兼容性以真机读取为准。网页没有写配置、切换 MOS 或更新固件功能。
