# HA 地图替换器（高德底图）

把 Home Assistant 内置的 OSM 底图替换为**高德地图栅格瓦片**，与本家 GCJ-02 主坐标完全对齐，深色模式自动反色。

> **v2.0 重大升级**：HA 2026.9 起地图从 Leaflet 栅格改为 MapLibre GL 矢量瓦片，旧版（v1.x）拦截 `rastertiles/voyager/*.png` 的方案已完全失效。v2 另起实现，直接拦 style、挂高德 raster 图层，直连高德、零纠偏、零代理依赖。

## 功能特点

- 🗺️ 拦截地图 style 请求，原生 OSM 矢量底图零加载（零 `/api/map_tiles/` 请求）
- 📍 挂载高德栅格瓦片，raw GCJ-02 原样渲染（**零纠偏、零代理依赖**）
- 🌙 深色主题自动反色（CSS filter），与 HA 原生深色底图观感一致
- 🔄 递归扫描 shadow DOM 深处的 `<ha-map>`，兼容 HA 2026.9+ 新前端架构
- ⚡ 直连高德，无需本地代理容器（`amap_proxy` 已废弃）

## 背景：为什么需要 v2

Home Assistant 2026.9 起把地图引擎从 Leaflet（栅格瓦片）升级为 MapLibre GL（矢量瓦片）。原生底图是 OSM（WGS-84 坐标系），而本家的 `ha_gaode_server` 已经把主坐标火星化为 GCJ-02，于是标记/zone 圈与 OSM 底图错位约 500 米。

新架构下地图不再请求 `rastertiles/voyager/*.png`，旧版「拦 `img.src`」的方案无瓦片可拦，地图退回 OSM。v2 针对新架构重新实现。

## 双层火星化体系

本插件是「前端火星化」这一层，需与本家 `ha_gaode_server`（坐标火星化）配套，两层缺一不可：

| 层 | 组件 | 职责 |
|---|---|---|
| 坐标层 | `ha_gaode_server` | 把实体主坐标从 WGS-84 转 GCJ-02 写回 |
| 前端层 | 本插件（`ha-map-replacer.js`） | 挂 GCJ-02 高德底图 raw 渲染，不做任何纠偏 |

两层配套后，标记、zone 圈与高德底图**完全对齐，无偏移**。因此默认**直连高德、不纠偏**，旧版的 `localhost:8280` 代理纠偏不再需要。

### 前置依赖：安装 ha_gaode_server

本插件**必须**配合坐标层 `ha_gaode_server` 使用：它把实体主坐标从 WGS-84 转成 GCJ-02 并写回，本插件只负责挂 GCJ-02 高德底图。**只装本插件、不装 ha_gaode_server，地图仍会偏移约 500 米**（坐标仍是 WGS-84，落在高德底图上照样错位）。

1. 安装 `ha_gaode_server`（HACS 默认库「dxgaodeserver」，或手动把 `custom_components/ha_gaode_server/` 放进配置目录）。仓库：<https://github.com/lxg20082008/ha_gaode_server>
2. 配置高德「Web 服务」类型的 key（与前端 JS API 的 key 区分开）
3. `configuration.yaml` 开启坐标写回：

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
2. 搜索「HA地图替换器」下载
3. （可选）把 `config.json` 放到 `config/www/community/amap_ha/` 下自定义配置

### 方式三：手动安装

1. 把 `ha-map-replacer.js`（和可选的 `config.json`）复制到 `config/www/community/amap_ha/`
2. 全局加载。`configuration.yaml`：

   ```yaml
   frontend:
     extra_module_url:
       - /local/community/amap_ha/ha-map-replacer.js?v=20261211
   ```

   > `?v=` 版本号必带：HA 对该资源返回 `Cache-Control: max-age=2678400`（31 天），
   > 不带版本号时更新插件后浏览器会一直用缓存旧版。**每次更新插件后把 v 改为当天日期**。

3. 重启 Home Assistant 或重新加载 YAML

## 配置

插件**默认直连高德、无需任何配置**。只有想走瓦片代理或改瓦片源时才需要 `config.json`：

```json
{
  "tile_url": "https://wprd01.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7",
  "proxy_url": "",
  "minzoom": 3,
  "maxzoom": 18
}
```

配置参数：

| 参数 | 说明 | 默认 |
|---|---|---|
| `tile_url` | 高德瓦片 URL 模板（`{x}`/`{y}`/`{z}` 占位） | 直连高德（见上） |
| `proxy_url` | 可选：瓦片代理 URL 模板，非空时优先走代理 | 空（直连） |
| `minzoom` | 高德底图最低层级（低于此层高德无瓦片） | `3` |
| `maxzoom` | 高德底图最高层级 | `18` |

`config.json` 放在 `config/www/community/amap_ha/config.json`（即 `/local/community/amap_ha/config.json`）。不存在的字段用默认值填充。

## 深色模式

深色主题下插件用 CSS filter 把高德浅色底图反色，观感与 HA 原生深色底图一致。判定依据 `<ha-map>` 元素的主题变量（`--primary-background-color` / `--card-background-color` / 背景色），每 2 秒轮询重判，主题切换即时生效。

## 常见问题

### 地图空白 / 底图没换过来

1. 确认 HA 版本 ≥ 2026.9（本插件依赖 MapLibre GL 新架构）
2. 确认 `ha-map-replacer.js` 已作为模块加载（浏览器控制台应有 `[ha-map-replacer] 高德底图已挂载` 日志）
3. 清除浏览器缓存（Ctrl+Shift+R），并确认 `?v=` 版本号已更新

### 标记位置与底图错位

本插件只做前端层，需确认坐标层 `ha_gaode_server` 已装且 `change_gpslogger_coord: true`（见上文「前置依赖：安装 ha_gaode_server」）。两层缺一就会错位约 500 米。

### 旧版 `amap_proxy` 代理容器还需要吗？

不需要。v2 直连高德（raw GCJ-02），本地代理纠偏已废弃，可停用该容器。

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
