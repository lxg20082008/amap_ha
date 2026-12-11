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
 *   "maxzoom": 18      // 高德底图最高层级
 * }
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
  };
  let cfg = Object.assign({}, DEFAULT_CONFIG);

  // 实际使用的瓦片 URL 模板（proxy_url 非空时优先走代理）
  function tileUrl() {
    return cfg.proxy_url || cfg.tile_url;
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
      if (sr && sr !== root) collectHaMaps(sr, out);
    }
  }

  // 全量扫描：document + 全部已收集 shadow root
  function scan() {
    const maps = [];
    collectHaMaps(document.documentElement, maps);
    shadowRoots.forEach(function (sr) { collectHaMaps(sr, maps); });
    maps.forEach(handleHaMap);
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
      console.log('[' + PLUGIN + '] 高德底图已挂载，瓦片源: ' + tileUrl());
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

  // ============ 启动：先读配置，再首扫 ============
  fetch(CONFIG_URL)
    .then(function (r) { return r.ok ? r.json() : null; })
    .catch(function () { return null; })
    .then(function (userCfg) {
      if (userCfg && typeof userCfg === 'object') {
        cfg = Object.assign({}, DEFAULT_CONFIG, userCfg);
      }
      console.log('[' + PLUGIN + '] 配置: ', cfg);
      scan();
    });
})();
