# HA 地图替换器（高德底图）

把 Home Assistant 内置的 OSM 底图替换为**高德地图栅格瓦片**，与本家 GCJ-02 主坐标完全对齐，深色模式自动反色。

> **v2.0 重大升级**：HA 2026.9 起地图从 Leaflet 栅格改为 MapLibre GL 矢量瓦片，旧版（v1.x）拦截 `rastertiles/voyager/*.png` 的方案已完全失效。v2 另起实现，直接拦 style、挂高德 raster 图层，直连高德、零纠偏、零代理依赖。

## 功能特点

- 🗺️ 拦截地图 style 请求，原生 OSM 矢量底图零加载（零 `/api/map_tiles/` 请求）
- 📍 挂载高德栅格瓦片，raw GCJ-02 原样渲染（**零纠偏、零代理依赖**）
- 🌙 深色主题自动反色（CSS filter），与 HA 原生深色底图观感一致
- 🔄 递归扫描 shadow DOM 深处的 `<ha-map>`，兼容 HA 2026.9+ 新前端架构
- ⚡ 直连高德，无需本地代理容器
- 🧭 可选 wgs84 纠正模式：坐标未火星化的用户也能对齐高德底图
- 🖱 地图右下角内置「WGS-84 On/Off」开关，点击即切换（状态存浏览器）

## 背景：为什么需要 v2

Home Assistant 2026.9 起把地图引擎从 Leaflet（栅格瓦片）升级为 MapLibre GL（矢量瓦片）。原生底图是 OSM（WGS-84 坐标系），而本家的 `ha_gaode_server` 已经把主坐标火星化为 GCJ-02，于是标记/zone 圈与 OSM 底图错位约 500 米。

新架构下地图不再请求 `rastertiles/voyager/*.png`，旧版「拦 `img.src`」的方案无瓦片可拦，地图退回 OSM。v2 针对新架构重新实现。

## 双层火星化体系

本插件是「前端火星化」这一层，需与本家 `ha_gaode_server`（坐标火星化）配套，两层缺一不可：

| 层 | 组件 | 职责 |
| --- | --- | --- |
| 坐标层 | `ha_gaode_server` | 把实体主坐标从 WGS-84 转 GCJ-02 写回 |
| 前端层 | 本插件（`ha-map-replacer.js`） | 挂 GCJ-02 高德底图 raw 渲染，不做任何纠偏 |

两层配套后，标记、zone 圈与高德底图**完全对齐，无偏移**。因此默认**直连高德、不纠偏**。

### 前置依赖：安装 ha_gaode_server

本插件**必须**配合坐标层 `ha_gaode_server` 使用：它把实体主坐标从 WGS-84 转成 GCJ-02 并写回，本插件只负责挂 GCJ-02 高德底图。**只装本插件、不装 ha_gaode_server，地图仍会偏移约 500 米**（坐标仍是 WGS-84，落在高德底图上照样错位）。

1. 安装 `ha_gaode_server`（HACS 默认库「dxgaodeserver」，或手动把 `custom_components/ha_gaode_server/` 放进配置目录）。仓库：<https://github.com/lxg20082008/ha_gaode_server>
1. 配置高德「Web 服务」类型的 key（与前端 JS API 的 key 区分开）
1. `configuration.yaml` 开启坐标写回：

   ```yaml
   ha_gaode_server:
     gaode_server_key: 你的高德Web服务key
     change_gpslogger_state: true
     change_gpslogger_coord: true   # 关键：把 GCJ-02 写回 latitude/longitude
   ```

   > `change_gpslogger_coord: true` 必须开启——它把 GCJ-02 写回主坐标，本插件才能拿到 GCJ-02 主坐标与高德底图对齐。

## 安装

### 方式一：Marketplace（HA 内置，推荐）

在 HA 的「设置 → 附加组件 → 资源库 / Marketplace」中搜索「HA地图替换器」或按仓库地址 `https://github.com/lxg20082008/amap_ha` 添加，安装后在资源列表中加载 `ha-map-replacer.js`。

### 方式二：HACS

1. HACS 中添加自定义仓库：`https://github.com/lxg20082008/amap_ha`，类别 `Plugin`（`Dashboard`）
1. 搜索「HA地图替换器」下载
1. （可选）把 `config.json` 放到 `config/www/community/amap_ha/` 下自定义配置

### 方式三：手动安装

1. 把 `ha-map-replacer.js`（和可选的 `config.json`）复制到 `config/www/community/amap_ha/`
1. 全局加载。`configuration.yaml`：

   ```yaml
   frontend:
     extra_module_url:
       - /local/community/amap_ha/ha-map-replacer.js?v=20261211
   ```

   > `?v=` 版本号必带：HA 对该资源返回 `Cache-Control: max-age=2678400`（31 天），
   > 不带版本号时更新插件后浏览器会一直用缓存旧版。**每次更新插件后把 v 改为当天日期**。

1. 重启 Home Assistant 或重新加载 YAML

## 配置

插件**默认直连高德、无需任何配置**。只有想走瓦片代理或改瓦片源时才需要 `config.json`（`wgs84_mode` 例外：可直接用地图上的开关切换，见下文）：

```json
{
  "tile_url": "https://wprd01.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7",
  "proxy_url": "",
  "minzoom": 3,
  "maxzoom": 18,
  "wgs84_mode": false
}
```

配置参数：

| 参数 | 说明 | 默认 |
| --- | --- | --- |
| `tile_url` | 高德瓦片 URL 模板（`{x}`/`{y}`/`{z}` 占位） | 直连高德（见上） |
| `proxy_url` | 可选：瓦片代理 URL 模板，非空时优先走代理 | 空（直连） |
| `minzoom` | 高德底图最低层级（低于此层高德无瓦片） | `3` |
| `maxzoom` | 高德底图最高层级 | `18` |
| `wgs84_mode` | 可选：wgs84 纠正模式（坐标未火星化用户用，见下文） | `false` |

`config.json` 放在 `config/www/community/amap_ha/config.json`（即 `/local/community/amap_ha/config.json`）。不存在的字段用默认值填充。

## wgs84 纠正模式（可选）

### 谁需要它

主坐标仍是 **WGS-84** 的用户：未安装 `ha_gaode_server`，或已安装但 `change_gpslogger_coord: false`（未开启坐标覆盖）。此时标记/zone 圈是 WGS-84，直接挂 GCJ-02 高德底图会错位约 500 米——开启本模式即可对齐。

> 已装 ha_gaode_server 且坐标覆盖的用户（本家）**不要开启**，见文末「与坐标层方案的关系」。

### 开启步骤

**方式一：地图上的开关（推荐）**

地图右下角有「**WGS-84 On/Off**」小按钮，样式跟随 HA 主题（与右上角缩放按钮同款控件组）：白底「Off」= 关闭（默认），主题主色高亮「On」= 开启。点击即切换并自动刷新页面，状态存在浏览器里（localStorage），**优先于** config.json。

**方式二：config.json 设默认值**

把以下内容保存为 `config/www/community/amap_ha/config.json`（即 HA 前端路径 `/local/community/amap_ha/config.json`）：

   ```json
   {
     "tile_url": "https://wprd01.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7",
     "proxy_url": "",
     "minzoom": 3,
     "maxzoom": 18,
     "wgs84_mode": true
   }
   ```

   只需把 `wgs84_mode` 设为 `true`，其余字段可省略（缺省用内置默认值）。若在地图上点过开关，开关状态优先于此处的配置。

**验证**：F12 控制台应出现 `[ha-map-replacer] 高德底图已挂载，瓦片源: ...（wgs84 纠正模式）`；地图上手机标记应落在高德底图正确位置（对齐建筑物）。

### 坐标系自洽：后端数据与 zone 标注

本模式**只影响地图显示**：渲染时把 WGS-84 坐标转 GCJ-02 与高德底图对齐，HA 后端存的原始坐标不动。因此：

- **device_tracker**：手机上报的 WGS-84 原样使用，无需任何处理 ✅
- **zone 必须标 WGS-84**：HA 的「回家/离家」判定在后端用原始坐标算距离。若 zone 是在高德 picker 上标的（GCJ-02），后端判定会偏约 500 米——本模式只管显示、不管判定。标 zone 的两种方式：
  1. **直接在地图上点击/拖拽标注**（推荐）：本模式已把点击、拖拽取出的坐标**反算回 WGS-84**，在地图上标好的 zone 存进后端的就是 WGS-84 ✅
  1. 用高德 picker 取 GCJ-02 后，用 gcoord 等工具转成 WGS-84 再填入
- **点击添加位置、拖拽编辑**：与 zone 同理，保存的坐标是 WGS-84，与后端判定一致 ✅

### 原理

在「HA → 地图」的坐标注入点做逐点转换（WGS-84 → GCJ-02），底图瓦片保持 raw GCJ-02 不动：

| 注入点 | 处理 |
| --- | --- |
| 实体标记、zone 中心图标（`maplibre.Marker.setLngLat`） | 入方向转 GCJ-02 |
| zone 圈、精度圈、轨迹线（`map.addSource` / `source.setData` 的 GeoJSON） | 入方向转 GCJ-02 |
| 视野聚焦（`map.fitBounds`） | 入方向转 GCJ-02 |
| 拖拽编辑取坐标（`Marker.getLngLat`）、点击地图（`map.on('click')` 的 `lngLat`） | 出方向反算回 WGS-84，保持 HA 侧认知坐标系不变 |

转换算法为**内置**的标准 GCJ-02 火星坐标公开算法（与 gcoord 库同源，MIT），零外部依赖、零网络加载；转换是精确的（round-trip 误差 < 0.1 米）。境外坐标（中国边界框外）原样不转换。

### 排障

| 现象 | 排查 |
| --- | --- |
| 开启后仍错位 | ① 控制台确认日志带「（wgs84 纠正模式）」② 检查右下角开关是否显示「On」且主题主色高亮（开关状态优先于 config.json）③ config.json 需在 `/local/community/amap_ha/config.json` 且 JSON 合法 |
| 控制台提示「拿不到 maplibre 命名空间」 | HA 前端版本差异（依赖引擎私有属性 `_maplibre`），需升级/适配本插件 |
| 标记对齐了但「手机回家判离家」 | 后端 zone 坐标不是 WGS-84（见上「坐标系自洽」）——本模式不管后端判定 |
| 标记对齐了但地图点击添加的位置不准 | 同上，检查保存进后端的坐标是否 WGS-84 |

### 与坐标层方案的关系（二选一）

| 方案 | 机制 | 适用 |
| --- | --- | --- |
| 坐标层（ha_gaode_server 坐标覆盖） | 后端把主坐标写成 GCJ-02，地图读 GCJ-02 天然对齐 | 本家采用 |
| 本模式（前端 `wgs84_mode`） | 渲染时逐点转 GCJ-02，后端保持 WGS-84 | 坐标未火星化的用户 |

**不要两个都开**：主坐标已是 GCJ-02 时再开 wgs84_mode，会再偏一次约 500 米（与首次偏移同量级）。

## 深色模式

深色主题下插件用 CSS filter 把高德浅色底图反色，观感与 HA 原生深色底图一致。判定依据 `<ha-map>` 元素的主题变量（`--primary-background-color` / `--card-background-color` / 背景色），每 2 秒轮询重判，主题切换即时生效。

## 常见问题

### 地图空白 / 底图没换过来

1. 确认 HA 版本 ≥ 2026.9（本插件依赖 MapLibre GL 新架构）
1. 确认 `ha-map-replacer.js` 已作为模块加载（浏览器控制台应有 `[ha-map-replacer] 高德底图已挂载` 日志）
1. 清除浏览器缓存（Ctrl+Shift+R），并确认 `?v=` 版本号已更新

### 标记位置与底图错位

本插件只做前端层，需确认坐标层 `ha_gaode_server` 已装且 `change_gpslogger_coord: true`（见上文「前置依赖：安装 ha_gaode_server」）。两层缺一就会错位约 500 米。

## 支持

如有问题，请在 GitHub 提交 Issue：<https://github.com/lxg20082008/amap_ha/issues>

## 许可证

MIT License

Copyright (c) 2025 lxg20082008

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
