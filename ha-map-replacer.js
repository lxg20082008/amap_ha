/**
 * ha-map-replacer.js —— HA 地图替换器（amap 集成重大升级版）
 *
 * 背景：HA 2026.9 起地图从 Leaflet 栅格改为 MapLibre GL 矢量瓦片，
 * 原生底图为 OSM（WGS-84）。旧版本插件拦截 HTMLImageElement.src
 * （Leaflet 栅格 rastertiles/voyager/*.png）的方案已完全失效，
 * 新架构下没有任何 rastertiles 请求可拦，导致地图退回 OSM 底图、
 * 与本家 GCJ-02 主坐标错位约 500 米。
 *
 * 本版另起实现，四步替换底图：
 *   1. 拦截 fetch：把 /static/map/light|dark.json 替换为空 style，
 *      原生 OSM 矢量底图不再加载（零请求 /api/map_tiles/）
 *   2. 扫描 <ha-map> 元素，读私有属性 _engine._map 取 MapLibre 实例
 *   3. 在实例上挂高德栅格瓦片图层，raw GCJ-02 原样渲染（零纠偏、零依赖）
 *   4. 深色模式自动反色（CSS filter）
 *
 * 双层火星化体系（与本家 ha_gaode_server 配套）：
 *   - 坐标火星化：ha_gaode_server 已把主坐标写回为 GCJ-02
 *   - 前端火星化：本插件挂 GCJ-02 高德底图原样渲染，不做任何纠正
 *   两层配套 → 标记/zone 圈与底图完全对齐，无偏移。
 *   因此默认【直连高德、不纠偏】，旧版的 localhost:8280 代理纠偏不再需要。
 *
 * 配置：/local/community/amap_ha/config.json（不存在时用下方默认值）
 * {
 *   "tile_url": "https://wprd01.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7",
 *   "proxy_url": "",   // 可选：瓦片代理 URL 模板（留空 = 直连高德）
 *   "minzoom": 3,      // 高德底图最低层级（低于此层高德无瓦片）
 *   "maxzoom": 18,     // 高德底图最高层级
 *   "wgs84_mode": false // 可选：true = wgs84 纠正模式（服务坐标未火星化的用户）
 * }
 *
 * wgs84_mode 的优先级：地图右下角「WGS-84 纠偏」开关（存浏览器 localStorage）
 * > config.json > 内置默认。点击开关切换后刷新页面生效。
 */
(() => {
  'use strict';

  const PLUGIN = 'ha-map-replacer';
  const CONFIG_URL = '/local/community/amap_ha/config.json';

  // 防重复加载（资源被注册两次时幂等）
  if (window.__haMapReplacerLoaded) return;
  window.__haMapReplacerLoaded = true;

  // 空 style：无 source 无 layer，MapLibre 合法 style，原生 OSM 不加载
  const EMPTY_STYLE = { version: 8, sources: {}, layers: [] };

  // 默认配置：直连高德（raw GCJ-02，不纠偏）
  const DEFAULT_CONFIG = {
    tile_url: 'https://wprd01.is.autonavi.com/appmaptile?x={x}&y={y}&z={z}&lang=zh_cn&size=1&scl=1&style=7',
    proxy_url: '',
    minzoom: 3,
    maxzoom: 18,
    wgs84_mode: false,
  };
  let cfg = Object.assign({}, DEFAULT_CONFIG);

  // 实际使用的瓦片 URL 模板（proxy_url 非空时优先走代理）
  function tileUrl() {
    return cfg.proxy_url || cfg.tile_url;
  }

  // ============ wgs84 纠正模式（可选，默认关闭） ============
  // 服务「坐标未火星化」的用户：主坐标仍是 WGS-84（未装 ha_gaode_server
  // 或未开启 change_gpslogger_coord），直接挂 GCJ-02 高德瓦片会偏约 500 米。
  //
  // 原理：在「HA → 地图」的坐标注入点做逐点转换（WGS-84 → GCJ-02），
  // 底图瓦片保持 raw GCJ-02 不动。逐点转换是精确的（无近似、无离散误差），
  // 这正是 gcoord 库的职责；本插件内置与其同源的标准算法（零外部依赖）：
  //   - Marker 坐标：maplibre.Marker.prototype.setLngLat（实体标记、zone 中心图标）
  //   - GeoJSON 坐标：map.addSource / source.setData（zone 圈、精度圈、轨迹线）
  //   - 视野：map.fitBounds（按实体范围聚焦时）
  // 反向转换（GCJ-02 → WGS-84，保持 HA 侧认知坐标系不变）：
  //   - Marker.getLngLat（拖拽编辑后 HA 读取坐标）
  //   - map.on('click') 事件的 lngLat（点击地图添加位置）
  // 标准 GCJ-02 火星坐标公开算法，与 gcoord 同源
  // （https://github.com/hujiulong/gcoord，MIT）。

  const GCJ_A = 6378245.0;
  const GCJ_EE = 0.00669342162296594323;
  function isInChina(lon, lat) {
    return lon >= 72.004 && lon <= 137.8347 && lat >= 0.8293 && lat <= 55.8271;
  }
  function transformLat(x, y) {
    let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(y * Math.PI) + 40.0 * Math.sin(y / 3.0 * Math.PI)) * 2.0 / 3.0;
    ret += (160.0 * Math.sin(y / 12.0 * Math.PI) + 320.0 * Math.sin(y * Math.PI / 30.0)) * 2.0 / 3.0;
    return ret;
  }
  function transformLon(x, y) {
    let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += (20.0 * Math.sin(6.0 * x * Math.PI) + 20.0 * Math.sin(2.0 * x * Math.PI)) * 2.0 / 3.0;
    ret += (20.0 * Math.sin(x * Math.PI) + 40.0 * Math.sin(x / 3.0 * Math.PI)) * 2.0 / 3.0;
    ret += (150.0 * Math.sin(x / 12.0 * Math.PI) + 300.0 * Math.sin(x / 30.0 * Math.PI)) * 2.0 / 3.0;
    return ret;
  }
  function wgs84ToGcj02(lon, lat) {
    if (!isInChina(lon, lat)) return [lon, lat];
    let dLat = transformLat(lon - 105.0, lat - 35.0);
    let dLon = transformLon(lon - 105.0, lat - 35.0);
    const radLat = (lat / 180.0) * Math.PI;
    let magic = Math.sin(radLat);
    magic = 1 - GCJ_EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic)) * Math.PI);
    dLon = (dLon * 180.0) / ((GCJ_A / sqrtMagic) * Math.cos(radLat) * Math.PI);
    return [lon + dLon, lat + dLat];
  }
  function gcj02ToWgs84(lon, lat) {
    if (!isInChina(lon, lat)) return [lon, lat];
    let wgsLon = lon;
    let wgsLat = lat;
    for (let i = 0; i < 10; i++) {
      const g = wgs84ToGcj02(wgsLon, wgsLat);
      const dx = g[0] - lon;
      const dy = g[1] - lat;
      if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) break;
      wgsLon -= dx;
      wgsLat -= dy;
    }
    return [wgsLon, wgsLat];
  }

  // 深拷贝 GeoJSON 并按 type 分派转换 coordinates（[lng, lat] → GCJ-02，境外原样）。
  // 注意必须按 type 区分：LineString 与 Polygon 的 coordinates 结构仅差一层数组深度，
  // 只靠 Array.isArray 递归会把线的「点」误当面的「环」。
  function transformGeoJson(data) {
    if (Array.isArray(data)) return data.map(transformGeoJson);
    if (!data || typeof data !== 'object') return data;
    const t = data.type;
    if (t === 'Point' && Array.isArray(data.coordinates)) {
      const g = wgs84ToGcj02(data.coordinates[0], data.coordinates[1]);
      return Object.assign({}, data, { coordinates: g });
    }
    if ((t === 'LineString' || t === 'MultiPoint') && Array.isArray(data.coordinates)) {
      return Object.assign({}, data, {
        coordinates: data.coordinates.map(function (pt) {
          const g = wgs84ToGcj02(pt[0], pt[1]);
          return [g[0], g[1]];
        }),
      });
    }
    if ((t === 'Polygon' || t === 'MultiLineString') && Array.isArray(data.coordinates)) {
      return Object.assign({}, data, {
        coordinates: data.coordinates.map(function (ring) {
          return ring.map(function (pt) {
            const g = wgs84ToGcj02(pt[0], pt[1]);
            return [g[0], g[1]];
          });
        }),
      });
    }
    if (t === 'MultiPolygon' && Array.isArray(data.coordinates)) {
      return Object.assign({}, data, {
        coordinates: data.coordinates.map(function (poly) {
          return poly.map(function (ring) {
            return ring.map(function (pt) {
              const g = wgs84ToGcj02(pt[0], pt[1]);
              return [g[0], g[1]];
            });
          });
        }),
      });
    }
    if (t === 'Feature' && data.geometry) {
      return Object.assign({}, data, { geometry: transformGeoJson(data.geometry) });
    }
    if (t === 'FeatureCollection' && Array.isArray(data.features)) {
      return Object.assign({}, data, { features: data.features.map(transformGeoJson) });
    }
    return data;
  }

  // 解析 MapLibre 的 setLngLat/fitBounds 坐标入参（数组 [lng,lat] 或 {lng,lat} 或 [[..],[..]]）
  function parseLngLat(v) {
    if (!v) return null;
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'number') {
      return { kind: 'array', lon: v[0], lat: v[1] };
    }
    if (typeof v.lng === 'number' && typeof v.lat === 'number') {
      return { kind: 'object', lon: v.lng, lat: v.lat };
    }
    return null;
  }

  // ============ 第 1 步：拦截 style 请求，返回空 style ============
  // HA 前端运行时通过 fetch 加载 /static/map/light.json、/static/map/dark.json
  // （路径无版本参数，实测确认）。拦截后返回空 style，原生 OSM 底图零加载；
  // 底图由本插件在第 3 步挂载高德栅格图层补上。
  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    let url = '';
    if (typeof input === 'string') {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else if (input && input.url) {
      url = input.url;
    }
    // 只拦 /static/map/ 下的 json（style 文件），其余请求一律放行
    if (url.includes('/static/map/') && url.endsWith('.json')) {
      return Promise.resolve(new Response(JSON.stringify(EMPTY_STYLE), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    return origFetch(input, init);
  };

  // ============ 第 2 步：扫描 <ha-map> 取 MapLibre 实例 ============
  const handledMaps = new WeakSet();  // 已挂载处理的地图实例（防重复）
  const shadowRoots = new Set();      // attachShadow 拦截收集的全部 shadow root
  const registered = [];              // 已挂载地图的 { map, haMap }（用于深色重判）

  // 拦截 attachShadow：确保任何时刻新创建的 shadow root 都进入扫描范围
  // （ha-map 是 LitElement，内部容器在 shadow DOM 里；但 _engine 属性
  //   挂在 ha-map 元素实例上，扫描元素本身即可，shadow 拦截是兜底）
  const origAttachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const sr = origAttachShadow.call(this, init);
    shadowRoots.add(sr);
    return sr;
  };

  // 递归收集一棵树（含嵌套 shadow DOM）里的全部 ha-map 元素
  function collectHaMaps(root, out) {
    if (!root || !root.querySelectorAll) return;
    const found = root.querySelectorAll('ha-map');
    for (let i = 0; i < found.length; i++) out.push(found[i]);
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i++) {
      const sr = all[i].shadowRoot;
      if (!sr) continue;
      // 记入全局集合：attachShadow 补丁装上前就已创建的 shadow root 也会被扫到，
      // 开关样式（注入各 shadowRoot）与后续扫描都依赖这份全量清单
      shadowRoots.add(sr);
      if (sr !== root) collectHaMaps(sr, out);
    }
  }

  // 全量扫描：document + 全部已收集 shadow root
  function scan() {
    const maps = [];
    collectHaMaps(document.documentElement, maps);
    shadowRoots.forEach(function (sr) { collectHaMaps(sr, maps); });
    maps.forEach(handleHaMap);
  }

  // ============ wgs84 纠正模式开关（地图右下角 UI） ============
  // 开关状态存浏览器 localStorage（键 amap_ha_wgs84_mode：'1' 开 / '0' 关），
  // 优先级高于 config.json；点击切换后刷新页面生效。
  const WGS84_STORAGE_KEY = 'amap_ha_wgs84_mode';
  function readStoredWgs84() {
    try {
      const v = window.localStorage.getItem(WGS84_STORAGE_KEY);
      if (v === '1') return true;
      if (v === '0') return false;
    } catch (e) { /* 隐私模式等 localStorage 不可用时忽略 */ }
    return null;
  }
  function toggleWgs84Mode() {
    try {
      window.localStorage.setItem(WGS84_STORAGE_KEY, cfg.wgs84_mode ? '0' : '1');
    } catch (e) { /* 写失败则本次切换不保留 */ }
    window.location.reload();
  }

  // MapLibre 控件：小按钮，跟随 HA 主题（容器借用 maplibre 原生控件组样式，开启时主题主色高亮）
  class Wgs84ToggleControl {
    onAdd() {
      this._btn = document.createElement('button');
      this._btn.type = 'button';
      this._btn.className = 'amap-wgs84-toggle-btn';
      this._btn.textContent = cfg.wgs84_mode ? 'WGS-84 On' : 'WGS-84 Off';
      this._btn.title = cfg.wgs84_mode
        ? 'wgs84 纠正模式：已开启（服务坐标未火星化用户）。点击关闭并刷新页面。'
        : 'wgs84 纠正模式：已关闭（默认）。主坐标为 WGS-84（未装 ha_gaode_server 或未开启坐标覆盖）时点击开启并刷新页面。';
      if (cfg.wgs84_mode) this._btn.classList.add('active');
      this._btn.addEventListener('click', toggleWgs84Mode);
      const c = document.createElement('div');
      c.className = 'maplibregl-ctrl maplibregl-ctrl-group amap-wgs84-toggle';
      c.appendChild(this._btn);
      this._container = c;
      return c;
    }
    onRemove() {
      if (this._container && this._container.parentNode) {
        this._container.parentNode.removeChild(this._container);
      }
    }
  }

  // 开关样式：注入每个 ha-map 的 shadowRoot（控件 DOM 在 shadow DOM 内，
  // document.head 的样式对其无效）。配色跟随 HA 主题：
  // 容器背景/圆角/阴影由 maplibre 原生 .maplibregl-ctrl-group 样式 +
  // HA 官方 .dark 规则接管；开启态用主题变量 --primary-color。
  function injectToggleCss() {
    const css = [
      '.amap-wgs84-toggle { margin: 8px; }',
      // 双类选择器（0,2,0）压过 maplibre 样式表的 .maplibregl-ctrl-group button（0,1,1）
      '.maplibregl-ctrl-group .amap-wgs84-toggle-btn {',
      '  width: auto; height: 29px; padding: 0 10px; display: block;',
      '  font-size: 12px; line-height: 1; color: #212121;',
      '  font-family: inherit; background-color: transparent; border: 0;',
      '  cursor: pointer; white-space: nowrap; box-sizing: border-box; user-select: none;',
      '}',
      '.maplibregl-ctrl-group .amap-wgs84-toggle-btn:hover { background-color: rgba(0, 0, 0, 0.05); }',
      '.maplibregl-ctrl-group .amap-wgs84-toggle-btn.active {',
      '  background-color: var(--primary-color, #03a9f4);',
      '  color: var(--text-primary-color, #fff);',
      '}',
      '.maplibregl-ctrl-group .amap-wgs84-toggle-btn.active:hover {',
      '  background-color: var(--primary-color, #03a9f4);',
      '}',
      // 深色模式：#map 容器带 .dark 类（HA 前端行为），在 shadow root 内匹配
      '.dark .maplibregl-ctrl-group .amap-wgs84-toggle-btn { color: #e8e8e8; }',
      '.dark .maplibregl-ctrl-group .amap-wgs84-toggle-btn:hover:not(.active) {',
      '  background-color: rgba(255, 255, 255, 0.08);',
      '}',
      '.dark .maplibregl-ctrl-group .amap-wgs84-toggle-btn.active {',
      '  background-color: var(--primary-color, #03a9f4);',
      '  color: var(--text-primary-color, #fff);',
      '}',
    ].join('\n');
    shadowRoots.forEach(function (sr) {
      if (!sr || !sr.getElementById || sr.getElementById('amap-wgs84-toggle-css')) return;
      const st = document.createElement('style');
      st.id = 'amap-wgs84-toggle-css';
      st.textContent = css;
      sr.appendChild(st);
    });
  }

  // 重放已存在 geojson source 的数据（幂等）：触发 prototype patch 转换存量坐标。
  // 跳过：① 模式未开（无需转换）② 已被 addSource 包装转换过（__amapWgs84Converted）
  // ③ 已重放过（__amapWgs84Replayed，防双转）。
  function replayExistingSources(map) {
    if (!cfg.wgs84_mode) return;
    try {
      const style = map.getStyle && map.getStyle();
      if (!style || !style.sources) return;
      Object.keys(style.sources).forEach(function (id) {
        const src = map.getSource(id);
        if (!src || !src.setData || !src._data || !src._data.geojson) return;
        if (src.__amapWgs84Converted || src.__amapWgs84Replayed) return;
        src.__amapWgs84Replayed = true;
        src.setData(src._data.geojson);
      });
    } catch (e) { /* 重放失败不影响主体功能 */ }
  }

  // 对单个地图实例包装坐标注入点（常驻）：cfg.wgs84_mode 开=逐点转换，关=直通。
  // 包装常驻而非按模式挂载，UI 开关切换后无需重新包装（handledMaps 保证每 map 一次）。
  function applyWgs84Mode(engine, map) {
    const maplibre = engine && engine._maplibre;  // HA 引擎持有的 maplibre 模块命名空间
    if (!maplibre) {
      if (cfg.wgs84_mode) {
        console.warn('[' + PLUGIN + '] wgs84_mode 开启但拿不到 maplibre 命名空间（_maplibre），纠正未生效');
      }
      return;
    }

    // ① Marker 坐标：setLngLat 入方向转换，getLngLat 出方向反转换（全局 patch 一次）
    if (maplibre.Marker && !maplibre.Marker.prototype.__amapWgs84Patched) {
      const MarkerProto = maplibre.Marker.prototype;
      const origSetLngLat = MarkerProto.setLngLat;
      MarkerProto.setLngLat = function (lngLat) {
        if (!cfg.wgs84_mode) return origSetLngLat.call(this, lngLat);
        const p = parseLngLat(lngLat);
        if (!p) return origSetLngLat.call(this, lngLat);
        const g = wgs84ToGcj02(p.lon, p.lat);
        return origSetLngLat.call(this, p.kind === 'array' ? [g[0], g[1]] : { lng: g[0], lat: g[1] });
      };
      const origGetLngLat = MarkerProto.getLngLat;
      MarkerProto.getLngLat = function () {
        const r = origGetLngLat.call(this);
        if (!cfg.wgs84_mode) return r;
        const w = gcj02ToWgs84(r.lng, r.lat);
        return new maplibre.LngLat(w[0], w[1]);
      };
      MarkerProto.__amapWgs84Patched = true;
    }

    // ② GeoJSON 坐标（zone 圈/轨迹等）：两条路径全覆盖，互斥不双转
    //   a. 更新路径：patch GeoJSONSource.prototype.setData 转换入参——
    //      引擎可能持有 source 引用直调 setData（不经过 getSource），原型 patch 最彻底
    //   b. 新增路径：包装 map.addSource 转换 spec.data——
    //      maplibre 构造 source 时数据直接进 _data（不走 setData），必须在此转换
    const GeoJSONSource = maplibre.GeoJSONSource;
    if (GeoJSONSource && GeoJSONSource.prototype && !GeoJSONSource.prototype.__amapWgs84SetDataPatched) {
      const origSetData = GeoJSONSource.prototype.setData;
      GeoJSONSource.prototype.setData = function (data) {
        if (!cfg.wgs84_mode) return origSetData.call(this, data);
        return origSetData.call(this, transformGeoJson(data));
      };
      GeoJSONSource.prototype.__amapWgs84SetDataPatched = true;
    }
    const origAddSource = map.addSource.bind(map);
    map.addSource = function (id, def) {
      const convert = cfg.wgs84_mode && def && def.type === 'geojson' && def.data && typeof def.data !== 'string';
      if (convert) {
        def = Object.assign({}, def, { data: transformGeoJson(def.data) });
      }
      const r = origAddSource(id, def);
      // 标志「数据已由本包装转换」，重放函数据此跳过，避免双重转换
      if (r && convert) r.__amapWgs84Converted = true;
      return r;
    };
    // 重放存量（幂等，可多次调用）：
    // zone 圈等 source 在本包装挂上前就已创建（HA 渲染早于本脚本发现地图），
    // 且之后可能长期无更新——不重放会一直保持未转换坐标（偏移约 500 米）。
    // 注意时序：本函数可能早于 cfg.wgs84_mode 就绪被调用（此时直通跳过），
    // 启动段在 cfg 就绪后会统一再调一次。__amapWgs84Replayed 标志防双转。
    replayExistingSources(map);

    // ③ 视野：fitBounds 入方向转换（bounds 的 4 个坐标）
    const origFitBounds = map.fitBounds.bind(map);
    map.fitBounds = function (bounds, options) {
      if (!cfg.wgs84_mode) return origFitBounds(bounds, options);
      let b = bounds;
      if (Array.isArray(b) && b.length === 2 && Array.isArray(b[0]) && Array.isArray(b[1])) {
        const p0 = parseLngLat(b[0]);
        const p1 = parseLngLat(b[1]);
        if (p0 && p1) {
          const g0 = wgs84ToGcj02(p0.lon, p0.lat);
          const g1 = wgs84ToGcj02(p1.lon, p1.lat);
          b = [[g0[0], g0[1]], [g1[0], g1[1]]];
        }
      }
      return origFitBounds(b, options);
    };

    // ④ 点击事件：lngLat 出方向反转换（保持 HA 侧认知坐标系 = WGS-84）
    const origOn = map.on.bind(map);
    map.on = function (type, listener) {
      if (typeof listener === 'function') {
        const wrapped = function (ev) {
          if (!cfg.wgs84_mode) return listener.call(this, ev);
          if (ev && ev.lngLat && !ev.__amapWgs84Converted) {
            const w = gcj02ToWgs84(ev.lngLat.lng, ev.lngLat.lat);
            ev = Object.assign({}, ev, {
              lngLat: new maplibre.LngLat(w[0], w[1]),
              __amapWgs84Converted: true,
            });
          }
          return listener.call(this, ev);
        };
        return origOn(type, wrapped);
      }
      return origOn(type, listener);
    };
  }

  // ============ 第 3 步：挂载高德栅格图层（raw GCJ-02，零纠偏） ============
  function mount(map, haMap) {
    try {
      if (map.getLayer('amap-gl-layer')) map.removeLayer('amap-gl-layer');
      if (map.getSource('amap-gl')) map.removeSource('amap-gl');
      map.addSource('amap-gl', {
        type: 'raster',
        tiles: [tileUrl()],
        tileSize: 256,
        minzoom: cfg.minzoom,
        maxzoom: cfg.maxzoom,
      });
      map.addLayer({ id: 'amap-gl-layer', type: 'raster', source: 'amap-gl' });
      applyDarkFilter(map, haMap);
      console.log('[' + PLUGIN + '] 高德底图已挂载，瓦片源: ' + tileUrl() +
        (cfg.wgs84_mode ? '（wgs84 纠正模式）' : ''));
    } catch (e) {
      console.warn('[' + PLUGIN + '] 挂载失败:', e);
    }
  }

  // 处理单个 ha-map 元素：取 _engine._map，绑定 style 重载
  function handleHaMap(haMap) {
    const engine = haMap._engine;
    if (!engine || !engine._map) return;  // 引擎尚未创建（异步），下轮扫描再试
    const map = engine._map;
    if (handledMaps.has(map)) return;
    handledMaps.add(map);
    registered.push({ map: map, haMap: haMap });

    // 坐标注入点包装（常驻）：cfg.wgs84_mode 开=逐点转换，关=直通
    // （Marker/GeoJSON 入方向转换，click/getLngLat 出方向反转换）
    applyWgs84Mode(engine, map);
    // wgs84_mode 开启时强制重画实体：marker（zone 图标/person 等）创建可能早于
    // 本脚本挂包装（初始 setLngLat 直通未转换）。ha-map 的 _drawEntities 是
    // marker 全量重建方法——update 仅在 _loaded/entities 变化时调用它，
    // 普通 requestUpdate() 不带属性变化不触发重画。直接调用即全部走已挂上的
    // setLngLat/setData patch 完成转换（幂等，重复重画不累积偏移）。
    // 注意：_drawEntities 需 _states/_formatters 就绪（晚于 engine._map 创建），
    // 首次调用可能提前 return，故延迟重试直到就绪。
    if (cfg.wgs84_mode) {
      const redrawOnce = function () {
        try {
          if (haMap._states && typeof haMap._drawEntities === 'function') {
            haMap._drawEntities();
            return true;
          }
        } catch (e) { /* 忽略 */ }
        return false;
      };
      if (!redrawOnce()) {
        let retries = 16;  // 最多等 16 × 500ms = 8 秒
        const redrawTimer = setInterval(function () {
          if (redrawOnce() || --retries <= 0) clearInterval(redrawTimer);
        }, 500);
      }
    }
    // 地图右下角「WGS-84 纠偏」开关：点击切换并刷新，状态存 localStorage
    injectToggleCss();  // 注入到全部已收集 shadowRoot（含本 map 所在处）
    try {
      map.addControl(new Wgs84ToggleControl(), 'bottom-right');
    } catch (e) { /* 控件加不上不影响底图主体功能 */ }

    // style.load：每次 style 加载完成都触发（含 HA 主题切换 setStyle 时）
    // 空 style 加载后 source/layer 会被清空，需要每次重挂
    map.on('style.load', function () { mount(map, haMap); });
    map.on('load', function () { mount(map, haMap); });
    // 地图可能在我们拿到实例前已加载完（脚本晚于地图创建执行）
    if (map.loaded() || map.isStyleLoaded()) mount(map, haMap);
  }

  // ============ 第 4 步：深色模式反色 ============
  // 高德栅格底图只有浅色配色；深色模式下用 CSS filter 反色，
  // 与 HA 原生深色底图观感一致
  const DARK_FILTER = 'invert(.9) hue-rotate(170deg) brightness(1.5) contrast(1.2) saturate(.3)';

  // 解析 rgb/rgba/hex 颜色字符串为相对亮度（0~1），解析失败返回 null
  // 注意：HA 主题变量 --primary-background-color 通常是 hex（如 #111111），
  // 而非 rgb 格式，故必须支持 hex，否则深色判定失效
  function toLuminance(cssColor) {
    const s = String(cssColor || '').trim();
    // hex：#rgb / #rrggbb / #rrggbbaa
    const hex = s.match(/^#([0-9a-f]{3,8})$/i);
    if (hex) {
      let h = hex[1];
      if (h.length === 3 || h.length === 4) {
        h = h.split('').map(function (c) { return c + c; }).join('');
      }
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
    const m = s.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const parts = m[1].split(',').map(function (x) { return parseFloat(x); });
    if (parts.length < 3 || parts.slice(0, 3).some(function (n) { return Number.isNaN(n); })) return null;
    return (0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]) / 255;
  }

  // 判定当前是否深色主题：读取 ha-map 元素的主题变量（多信号兜底）。
  // 注意必须用传入的 haMap 引用，不能 document.querySelector('ha-map')——
  // HA 的 <ha-map> 在 home-assistant 的 shadow DOM 深处，顶层查询不到。
  function isDarkTheme(haMap) {
    if (!haMap) return false;
    const cs = getComputedStyle(haMap);
    // 信号 1：--primary-background-color
    const primary = cs.getPropertyValue('--primary-background-color').trim();
    if (primary && !primary.startsWith('var(')) {
      const lum = toLuminance(primary);
      if (lum !== null) return lum < 0.4;
    }
    // 信号 2：--card-background-color（深色模式下同样为深色）
    const card = cs.getPropertyValue('--card-background-color').trim();
    if (card && !card.startsWith('var(')) {
      const lum = toLuminance(card);
      if (lum !== null) return lum < 0.4;
    }
    // 信号 3：ha-map 自身背景色
    const bg = cs.backgroundColor;
    if (bg && bg !== 'rgba(0, 0, 0, 0)') {
      const lum = toLuminance(bg);
      if (lum !== null) return lum < 0.4;
    }
    return false;
  }

  // 把反色 filter 应用到地图 canvas（MapLibre 复用 canvas，setStyle 不重建）
  function applyDarkFilter(map, haMap) {
    const canvas = map.getCanvas();
    if (!canvas) return;
    canvas.style.filter = isDarkTheme(haMap) ? DARK_FILTER : '';
  }

  // ============ 第 5 步：扫描触发机制 ============
  // ① light DOM 变化即时触发（防抖 200ms）——地图视图懒加载、卡片出现等
  let scanTimer = null;
  const domObserver = new MutationObserver(function () {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 200);
  });
  domObserver.observe(document.documentElement, { childList: true, subtree: true });

  // ② 定时轮询兜底（2 秒）：shadow DOM 内部变化、_engine 异步创建等
  //   MutationObserver 观察不到的场景由轮询保证；同时每次重判深色，
  //   覆盖「HA 切主题只改 CSS 变量、ha-map 属性不变」的场景
  setInterval(function () {
    scan();
    for (let i = 0; i < registered.length; i++) {
      applyDarkFilter(registered[i].map, registered[i].haMap);
    }
  }, 2000);

  // ============ 启动：先同步应用 UI 开关，再读配置、首扫 ============
  // localStorage 读取是同步的，必须赶在首次 scan 之前覆盖 cfg.wgs84_mode，
  // 否则首次 scan 挂上的包装/重放会以默认值（false）运行而失效
  //（MutationObserver/轮询在 fetch 完成前就可能触发 scan）。
  const storedInit = readStoredWgs84();
  if (storedInit !== null) cfg.wgs84_mode = storedInit;

  fetch(CONFIG_URL)
    .then(function (r) { return r.ok ? r.json() : null; })
    .catch(function () { return null; })
    .then(function (userCfg) {
      if (userCfg && typeof userCfg === 'object') {
        cfg = Object.assign({}, DEFAULT_CONFIG, userCfg);
      }
      // 地图上的 UI 开关（localStorage）优先于 config.json
      const stored = readStoredWgs84();
      if (stored !== null) cfg.wgs84_mode = stored;
      console.log('[' + PLUGIN + '] 配置: ', cfg);
      scan();
      // cfg 就绪后补重放存量 source（首次 scan 若早于 cfg 就绪则当时被跳过），
      // 并强制重画实体（_drawEntities 全量重建 marker 走 patch 完成转换）
      for (let i = 0; i < registered.length; i++) {
        replayExistingSources(registered[i].map);
        try {
          const hmEl = registered[i].haMap;
          if (typeof hmEl._drawEntities === 'function') hmEl._drawEntities();
          else hmEl.requestUpdate();
        } catch (e) { /* 忽略 */ }
      }
    });
})();
