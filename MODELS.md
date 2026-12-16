# 制图模型

- 期中原有入口保留，如 `?id=201`、`?id=26a_5` 和 `#22b_6`。
- 期末：`?id=m24b4`，课程 m 机械制图 / e 工程制图 / q 工程图学，学年起始年两位，a 第一学期或 b 第二学期，最后是题号。2019 年无学期。多件的第二、三件加 b、c。
- 例：`?id=m24b4&view=slice-2` 直接查看 B-B，点轴测图恢复完整体。断面题展示整个保留体，便于理解结构。旋转和换视角不自动改变比例。
- 按 H 或加入参数 `menu=1` 查看目录和模型说明。

## 发布结构

`public/models/catalog.json` 以唯一 id 关联模型；每题的运行资源只放在 `public/models/<id>/` 下。
完整体和每个剖切状态分别使用 GLB、棱线 JSON，固定视角使用相同坐标系的 SVG。更换资源需一并更新目录中的版本号。期中原有文件路径不变。
仅发布运行资源，不包含试卷、STEP、离线包或构建缓存。

Node 24：`npm ci && npm run build`。main 分支更新后由 Pages 工作流部署 dist。
本地离线版：`npm run offline`。安装 Python Playwright 和 Chromium 后可执行 `python tests/viewer.py`。
