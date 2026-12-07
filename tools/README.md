# 验证工具

这两个脚本不参与插件运行，只用于在没有浏览器控制的环境里验证面板与图表。

## render-check.mjs — 离线渲染回归

```bash
node tools/render-check.mjs
```

用假的模块加载器 + 迷你 React + 代理 canvas 跑真实的 `client.js`，逐段断言：指数条、
情绪、板块（含全量列表与搜索）、个股详情（盘口/资金/技术面/新闻/AI）、板块推演
（方向条 + 六张维度卡）、K 线交互（十字光标、缩放、平移）、模拟买卖与持仓。

- 数据优先走真实接口，失败时回退 `payload.fixture.json`（一次真实快照的抓取）
- 任一渲染或图表崩溃都会以退出码 1 抛出
- 依赖：无（只用 Node 内置模块）

预期输出以 `harness ok` 结束。

## shot-server.mjs + shots/index.html — 无头截图

在没有 GUI 权限的机器上给 README 生成真实截图：

```bash
# 1) 拿到运行中的 Harness 端口（设置页或启动日志里的 http://127.0.0.1:<port>）
UPSTREAM=http://127.0.0.1:5000 node tools/shot-server.mjs
# 2) 用无头 Chrome 截图
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --headless=new --disable-gpu --hide-scrollbars --window-size=1560,1400 \
  --force-device-scale-factor=2 --virtual-time-budget=32000 \
  --screenshot=dashboard.png "http://127.0.0.1:8901/?view=dashboard"
```

页面把 `/ashare-radar/api/*` 反代到 `UPSTREAM`，`/client.js` 直接取自包根目录。
`?view=dashboard` 会切到某个完整交易日；`?view=detail` 会打开个股详情并切到日 K。

`shots/index.html` 里注入了 DSH 深色主题的 12 个 `--dsw-alias-*` 值，所以配色与 App 内一致。
