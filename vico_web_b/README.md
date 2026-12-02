# VICO B27 本机工程预览

车库默认显示 14 款车型的圆盘展台渲染，车名在图下。可切换到实拍照片，在页底查看图源和许可。进入驾驶台后可选加速度、演示、手动虚拟速度和 GPS 实验。Taycan 使用双电机声源。

使用 Node.js 22 或以上版本，在本目录执行：

```powershell
npm test
npm run build
npm run serve
```

默认地址为 `http://127.0.0.1:10233/`，端口已占用时可执行 `node tools/serve.mjs --root dist --port 10245`。构建输出位于 `dist/`。

停车固定设备后选择加速度轴和符号，按页面提示静止校准、确认方向并开始。演示和手动输入可用于桌面预览。浏览器实时欠载、回调 CPU、物理延迟、真机和听感仍待验收。

完整技术说明位于主项目的 `docs/01-architecture/02-vico-web-b.md`。
