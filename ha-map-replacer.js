const PLUGIN_PREFIX = 'ha-map-replacer'; // 插件前缀标识
const PLUGIN_DIR_NAME = 'amap_ha';       // 插件路径名
const CONFIG_FILENAME = 'config.json';
const TILE_PATH = '/amap';
const EMPTY_TILE = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";

const DEFAULT_CONFIG = {
  proxy_url: 'http://localhost:8280',
  max_zoom: 18,
  tile_size: 256
};

let CONFIG = { ...DEFAULT_CONFIG };
let configLoaded = false;
const seenTiles = new Set();

// carto voyager 瓦片 URL 模式（模块级：setter 拦截与 DOM 兜底共用）
const VOYAGER_PATTERN = /rastertiles\/voyager\/(\d+)\/(\d+)\/(\d+)(?:@2x)?\.png/;

// 配置验证（改进版本）
function validateConfig(config) {
  const result = { ...config };


  if (typeof result.proxy_url !== 'string' || !/^https?:\/\//.test(result.proxy_url)) {
    result.proxy_url = DEFAULT_CONFIG.proxy_url;
  }

  if (typeof result.max_zoom !== 'number' || result.max_zoom < 1 || result.max_zoom > 20) {
    result.max_zoom = DEFAULT_CONFIG.max_zoom;
  }

  if (typeof result.tile_size !== 'number' || result.tile_size < 64 || result.tile_size > 1024) {
    result.tile_size = DEFAULT_CONFIG.tile_size;
  }

  return result;
}

// URL 参数配置
function getConfigFromUrl() {
  const urlParams = new URLSearchParams(window.location.search);
  const config = {};
  const proxyUrl = urlParams.get('amap_proxy');
  if (proxyUrl) {
    config.proxy_url = proxyUrl;
  }
  const maxZoom = urlParams.get('amap_max_zoom');
  if (maxZoom && !isNaN(maxZoom)) {
    config.max_zoom = parseInt(maxZoom);
  }
  const tileSize = urlParams.get('amap_tile_size');
  if (tileSize && !isNaN(tileSize)) {
    config.tile_size = parseInt(tileSize);
  }
  return config;
}

// 加载配置（带缓存）
async function loadConfig() {
  if (configLoaded) {
    return;
  }

  try {
    // 注意：/hacsfiles/ 只 serve HACS 下载清单内跟踪的文件（config.json 会 404）；
    // /local/ 直接映射 <config>/www/ 目录，手动放置的 config.json 可达
    const configUrl = `/local/community/${PLUGIN_DIR_NAME}/${CONFIG_FILENAME}`;
    console.log(`[${PLUGIN_PREFIX}] 尝试加载配置文件: ${configUrl}`);

    const response = await fetch(configUrl);
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);

    const externalConfig = await response.json();

    CONFIG = validateConfig({
      ...DEFAULT_CONFIG,
      ...externalConfig,
      ...getConfigFromUrl()
    });

    console.log(`[${PLUGIN_PREFIX}] 配置文件加载成功`, CONFIG);
  } catch (error) {
    console.warn(`[${PLUGIN_PREFIX}] 配置文件加载失败:`, error);

    CONFIG = validateConfig({
      ...DEFAULT_CONFIG,
      ...getConfigFromUrl()
    });

    console.warn(`[${PLUGIN_PREFIX}] 使用回退配置:`, CONFIG);
  } finally {
    configLoaded = true;
  }
}

// 替换 URL
function generateAmapUrl(x, y, z) {
  const url = `${CONFIG.proxy_url}${TILE_PATH}/${z}/${x}/${y}.jpg`;
  return url;
}

// 降级算法
function downgradeTile(x, y, z, maxZoom = CONFIG.max_zoom) {
  if (z <= maxZoom) {
    return { srcX: x, srcY: y, srcZ: z, scale: 1, dx: 0, dy: 0 };
  }
  const scale = 2 ** (z - maxZoom);
  const srcX = Math.floor(x / scale);
  const srcY = Math.floor(y / scale);
  const srcZ = maxZoom;
  const offsetX = (x % scale) * CONFIG.tile_size / scale;
  const offsetY = (y % scale) * CONFIG.tile_size / scale;
  return {
    srcX, srcY, srcZ, scale,
    dx: -offsetX * scale, dy: -offsetY * scale
  };
}

// 瓦片 URL 转换纯函数：非 carto 瓦片返回 null；命中返回 { url, downgrade|null, origZ }
function convertTileUrl(src) {
  const match = typeof src === 'string' ? src.match(VOYAGER_PATTERN) : null;
  if (!match) return null;

  const z = parseInt(match[1]), x = parseInt(match[2]), y = parseInt(match[3]);

  if (z <= CONFIG.max_zoom) {
    return { url: generateAmapUrl(x, y, z), downgrade: null, origZ: z };
  }

  const d = downgradeTile(x, y, z);
  return { url: generateAmapUrl(d.srcX, d.srcY, d.srcZ), downgrade: d, origZ: z };
}

// 拦截 HTMLImageElement.src 赋值：leaflet 先设 src 再把瓦片插入 DOM，
// MutationObserver 回调赶不上首个请求；且实测对 .leaflet-layer 的 appendChild hook
// 拦不到瓦片容器（leaflet 内部走 insertBefore 等路径）。
// 在 setter 内改写可在浏览器发起请求前完成替换，与 DOM 插入方式、时序完全解耦。
// 幂等：改写后的高德 URL 不再匹配 VOYAGER_PATTERN，双实例并存时第二次拦截直接透传。
function installImgSrcHook() {
  const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (!desc || !desc.set) return;

  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true,
    enumerable: true,
    get() {
      return desc.get.call(this);
    },
    set(value) {
      // configLoaded 前不动作：避免误用回退配置（localhost:8280）改写请求
      if (configLoaded && typeof value === 'string') {
        const r = convertTileUrl(value);
        if (r) {
          if (!r.downgrade) {
            value = r.url;
          } else {
            const key = `${r.downgrade.srcX},${r.downgrade.srcY},${r.downgrade.srcZ},${r.origZ}`;
            if (seenTiles.has(key)) {
              // 降级重复块：显空图，样式由 transformCartoImg 在插入后补
              value = EMPTY_TILE;
              this.dataset.amapEmpty = '1';
            } else {
              seenTiles.add(key);
              this.downgradeKey = key;
              // 降级样式参数暂存 dataset：此时 leaflet 尚未设置 transform，插入后补正
              this.dataset.amapDg = JSON.stringify({ scale: r.downgrade.scale, dx: r.downgrade.dx, dy: r.downgrade.dy });
              value = r.url;
            }
          }
        }
      }
      desc.set.call(this, value);
    }
  });
  console.log(`[${PLUGIN_PREFIX}] img.src 拦截器已安装`);
}

// 瓦片样式补正（降级瓦片的偏移/缩放；重复块隐藏）。
// URL 替换已在 src setter 完成，这里只处理依赖 img 元素的样式部分；
// 对存量 img（src 已是高德 URL）只做样式补正，幂等。
function transformCartoImg(img) {
  if (!img || !img.tagName || img.tagName !== 'IMG') return;

  if (img.dataset.amapEmpty) {
    img.style.display = 'none';
    return;
  }

  if (!img.dataset.amapDg) return;

  let dg;
  try {
    dg = JSON.parse(img.dataset.amapDg);
  } catch (e) {
    return;
  }
  const { scale, dx, dy } = dg;

  const TRANSLATE_PATTERN = /translate3d\(([^,]+),\s*([^,]+),\s*([^)]+)\)/;
  if (img.style.transform?.includes('translate3d(')) {
    const match = img.style.transform.match(TRANSLATE_PATTERN);
    if (match) {
      const [_, tx, ty] = match;
      const newTx = parseFloat(tx) + dx;
      const newTy = parseFloat(ty) + dy;
      img.style.transform = img.style.transform.replace(/translate3d\([^)]+\)/, `translate3d(${newTx}px, ${newTy}px, 0px)`);
    }
  }

  if (!img.style.transform.includes('scale(')) {
    img.style.transform = (img.style.transform || '') + ` scale(${scale})`;
  }

  img.style.width = CONFIG.tile_size + 'px';
  img.style.height = CONFIG.tile_size + 'px';
  img.style.transformOrigin = 'top left';
}

function handleRemovedNode(node) {
  if (node.tagName === 'IMG' && node.downgradeKey) {
    seenTiles.delete(node.downgradeKey);
  }
}

function observeShadowRoots(root) {
  const queue = [root];
  let i = 0; // 用索引指针代替 shift()，避免 O(n²) 队列头部删除导致主线程长时间冻结
  while (i < queue.length) {
    const el = queue[i++];
    if (el.shadowRoot) {
      observer.observe(el.shadowRoot, { childList: true, subtree: true });
      queue.push(...el.shadowRoot.querySelectorAll('*'));
    }
    if (el.children) queue.push(...el.children);
  }
}

const observer = new MutationObserver(mutations => {
  for (const mutation of mutations) {
    // 直接处理 IMG 节点（含批量插入容器的子孙扫描），补降级样式；
    // URL 替换由 src setter 完成，不依赖任何 appendChild hook
    mutation.addedNodes.forEach(node => {
      if (!(node instanceof Element)) return;
      if (node.tagName === 'IMG') {
        transformCartoImg(node);
      } else if (node.querySelectorAll) {
        node.querySelectorAll('img').forEach(transformCartoImg);
      }
    });
    mutation.removedNodes.forEach(handleRemovedNode);
  }
});

// 初始化插件（确保配置加载后再启动观察器）
function initDomObserver() {

  loadConfig().then(() => {

    const images = document.querySelectorAll('img');
    console.log(`[${PLUGIN_PREFIX}] 发现 ${images.length} 个图像元素（存量兜底样式扫描）`);

    images.forEach(transformCartoImg);
    observer.observe(document, { childList: true, subtree: true });
    observeShadowRoots(document.body);

    const originalAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init) {
      const shadow = originalAttachShadow.call(this, init);
      observer.observe(shadow, { childList: true, subtree: true });
      return shadow;
    };

    console.log(`[${PLUGIN_PREFIX}] ✅ DOM观察器启动完成，当前配置:`, CONFIG);
  }).catch(error => {
  });
}

// 启动插件
// src 拦截立即安装（不依赖 DOM 就绪），configLoaded 守卫保证配置就绪前不改写任何 URL
installImgSrcHook();
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDomObserver);
} else {
  initDomObserver();
}
