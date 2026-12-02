# B 方案网页声浪技术说明

B27 在本机 `main` 的 `vico_web_b/` 提供 14 款实时合成候选。对应原始合并提交 `11060eb`，功能提交 `dc401c6`。完整计划共 20 款，仍有 6 款等候原始名单确认。接入、发布和实物验收分别登记。[B27 接入记录](../变更记录/B-20261202-01.md)

## 本机运行

使用 Node.js 22 或以上版本，在主项目根目录执行：

```powershell
npm --prefix vico_web_b test
npm --prefix vico_web_b run build
npm --prefix vico_web_b run serve
```

打开 `http://127.0.0.1:10233/`。服务器只监听回环地址。默认端口被占用时，在 `vico_web_b` 目录执行 `node tools/serve.mjs --root dist --port 10245`，并使用对应地址。车库路由为 `#/garage`，驾驶台由车库卡片进入。早期车型的 URL 标识和配置键有历史差异。车库按配置键加载本机 WebP。默认显示圆盘展台渲染，可切换实拍照片，两个视图共用车名和驾驶台入口。图源和许可来自 `vico_web_b/src/vehicle-photos.mjs`，可在车库页底展开。远端仓库提供逐文件署名和许可索引。[图片署名表](../../vico_web_b/assets/IMAGE-CREDITS.md)

- 演示输入提供固定起步、巡航、加速与减速工况。手动输入由虚拟速度控制。
- 加速度输入需要支持线性 DeviceMotion 的安全上下文。停车固定设备，选择正向轴和符号。静止校准 5 秒，按提示核对方向，再点击开始。首个线性样本等待上限 6 秒，样本超过 300 毫秒即失效。该模式只生成虚拟驱动工况，车速和挡位保持未知。
- GPS 实验只用浏览器报告的速度，样本最多保留 2 秒。真实车辆转速和挡位仍未知。加速度与位置输入在页面内存中处理，网页不保存坐标或上传传感器数据。

## 信号与安全

1. `app.mjs` 选择车型和输入。运动校准、演示速度映射和各车型命令范围分别由 `motion-input.mjs`、`input-model.mjs` 和 `vehicle-controls.mjs` 处理。
2. `session.mjs` 校验同源配置哈希和命令范围，用会话编号及序号将控制送入 48 kHz 单声道 AudioWorklet。控制帧为 960 样本，即 20 毫秒。浏览器回调块可按音频环境拆分。
3. 燃烧源由 `realtime-core.mjs` 生成压力事件、传播与腔体响应，再用 Frozen 辐射。Taycan 由 `electric-renderer.mjs` 生成独立前后电机、后轴两速过渡和负速度斜率的回收代理。
4. `worklet.mjs` 在音量前检查每点原始输出。绝对值超过 0.9、非有限数据或渲染短读触发停声。没有新的有效控制时，独立看门狗按样本计算 750 毫秒期限。页面隐藏、切车、主动停止和输入过期同样要求重新主动开始。

车型配置以 `vico_web_b/src/realtime-config.json` 为准。既有九款使用 800–6,000 rpm 命令校验，常规页面虚拟控制为 800–5,200 rpm。

| 车型 | 配置键 | 声源及控制 |
|---|---|---|
| Mercedes-AMG C63 W204 | `c63_w204` | identity 压力源 |
| Dodge Challenger Hellcat | `hellcat_storage` | 储气压力源，网页负荷上限 0.55 |
| Ferrari 458 Italia | `ferrari_458` | batch2 压力源 |
| Lexus LFA | `lexus_lfa` | batch2 压力源 |
| Nissan GT-R R35 | `gtr_r35` | identity 压力源 |
| Toyota Supra JZA80 | `supra_jza80` | batch2 压力源 |
| Lamborghini Aventador LP700-4 | `aventador_lp700` | batch2 压力源 |
| Mazda RX-7 FD | `rx7_fd` | 双转子，偏心轴 360° 周期 |
| BMW M4 F82 S55 原厂 6MT | `m4_f82_s55_stock` | batch2 直六，两组三缸排气 |
| Porsche 911 GT3 RS 992 4.0 | `gt3_rs_992` | 水平对置六缸，双排气组，800–9,000 rpm |
| 1969 Dodge Charger R/T 426 Street HEMI | `charger_rt_1969_426` | V8，800–5,500 rpm，关闭合成回火 |
| 2019 Ram 2500 6.7 Cummins 标准输出 68RFE | `ram_2500_2019_cummins` | 柴油直六，700–3,000 rpm，关闭合成回火 |
| 2020–2024 Ducati Panigale V2 955 | `panigale_v2_955` | L 双缸，采用 270°／450° 建模间隔，1,300–11,000 rpm，关闭合成回火 |
| Porsche Taycan Turbo S 首发代 | `taycan_turbo_s` | 双电机，800–5,200 传输坐标映射无量纲驱动需求，零燃烧事件 |

## 验收与维护

| 项目 | 当前证据 |
|---|---|
| 软件和构建 | 本机主分支 37 项 Node 测试通过，覆盖车型名单、输入、相位、启停、峰值、看门狗。17 项构建资源经过本机 HTTP 校验 |
| 来源 B27 数字长跑 | 五款新增车型各 600 秒普通工况和 48 秒加速、收油。幅值、相位和分块一致在报告工况内验证 |
| 来源 B27 浏览器 | 五车均能启停，新增顺序记录原始欠载 25、2、2、2、1 次，未观察到 Worklet 时钟跳变 |
| 回调 CPU | Node 的处理块墙钟数据已记录，实际浏览器逐回调 CPU 仍待验证 |
| 物理和声学 | FIIL 与有线同工况对照、物理延迟、真机传感器、原生、OEM 和人耳验收待完成 |
| 发布 | 当前为本机主分支工程预览，网站待验收 |

构建输出在 `vico_web_b/dist/`，包括 `build-manifest.json` 和供页面读回的 `src/identity.mjs`。以 `vico_web_b/src/` 为修改入口，构建目录由源码生成。App、源配置、Worklet 与可复现证据的版本对应关系见记录页。[接入与构建记录](../版本记录.md)
