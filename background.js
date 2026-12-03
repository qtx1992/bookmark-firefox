/* Bookmark - 后台脚本
 * 职责：
 *  1. 点击工具栏图标 → 打开（或聚焦）独立窗口
 *  2. 记住并复用独立窗口的尺寸
 *
 * 说明：本扩展只以「独立窗口」形态工作，不再使用工具栏弹窗。
 * manifest 里没有 default_popup，所以点击图标一定会触发 browserAction.onClicked。
 */
'use strict';

const WINDOW_PAGE = 'popup.html?surface=window';
const DEFAULT_WINDOW_SIZE = { width: 960, height: 720 };
const MIN_WINDOW = { width: 480, height: 360 };
const MAX_WINDOW = { width: 1600, height: 1200 };

/* ---------- 查找已存在的窗口 ---------- */

async function getOurWindows() {
  const wins = await browser.windows.getAll({ populate: true });
  const target = browser.runtime.getURL(WINDOW_PAGE);
  const base = browser.runtime.getURL('popup.html');
  return wins.filter((win) =>
    (win.tabs || []).some((tab) => tab.url && (tab.url === target || tab.url.startsWith(base + '?surface=window')))
  );
}

/* ---------- 尺寸 ---------- */

function clampSize(size) {
  const width = Math.min(MAX_WINDOW.width, Math.max(MIN_WINDOW.width, Math.round(Number(size.width) || 0)));
  const height = Math.min(MAX_WINDOW.height, Math.max(MIN_WINDOW.height, Math.round(Number(size.height) || 0)));
  return { width, height };
}

async function resolveSize(requested) {
  if (requested && Number(requested.width) > 0 && Number(requested.height) > 0) {
    return clampSize(requested);
  }
  try {
    const stored = await browser.storage.local.get('windowSize');
    const saved = stored.windowSize;
    if (saved && Number(saved.width) > 0 && Number(saved.height) > 0) return clampSize(saved);
  } catch (error) {
    console.error('[Bookmark] 读取窗口尺寸失败:', error);
  }
  return DEFAULT_WINDOW_SIZE;
}

/* ---------- 打开 / 复用窗口 ---------- */

async function openWindow(requested) {
  const size = await resolveSize(requested);
  const existing = await getOurWindows();

  if (existing.length > 0) {
    const win = existing[0];
    const updates = { focused: true };
    // 明确指定了尺寸才调整现有窗口，否则只聚焦，保留用户手动拖过的大小
    if (requested) {
      updates.width = size.width;
      updates.height = size.height;
      updates.state = 'normal';
    }
    await browser.windows.update(win.id, updates);
    startBoundsWatch();
    return win.id;
  }

  const created = await browser.windows.create({
    url: browser.runtime.getURL(WINDOW_PAGE),
    type: 'popup',
    width: size.width,
    height: size.height,
    allowScriptsToClose: true
  });
  startBoundsWatch();
  return created.id;
}

/* ---------- 记住浏览器主窗口的几何 ----------
 * Firefox 在每个 browser.xhtml 窗口卸载时都会把它的几何写进 xulstore.json 的
 * main-window 条目，后写覆盖先写。书签窗口是最后关的那个，于是下次启动主窗口
 * 会变成书签窗口的大小。关闭书签窗口前先把它摆回主窗口的位置和尺寸，
 * 写进去的就是主窗口的值。
 *
 * Firefox 没有 windows.onBoundsChanged，靠「切换焦点时补记」加「书签窗口存在
 * 期间低频轮询」两路来跟上主窗口的最新几何；按窗口 ID 存，最后关掉的那个窗口
 * 的几何才是要写回去的值。
 */
const normalBounds = new Map();
let lastClosedNormal = null;
let boundsTimer = null;

function rememberWindows(wins) {
  for (const win of wins) {
    if (!win || win.type !== 'normal' || win.state === 'minimized') continue;
    if (!(win.width > 0 && win.height > 0)) continue;
    normalBounds.set(win.id, {
      left: win.left,
      top: win.top,
      width: win.width,
      height: win.height
    });
  }
}

function refreshNormalBounds() {
  browser.windows.getAll({ windowTypes: ['normal'] }).then(rememberWindows).catch(() => {});
}

function startBoundsWatch() {
  if (boundsTimer !== null) return;
  refreshNormalBounds();
  boundsTimer = setInterval(refreshNormalBounds, 300);
}

function stopBoundsWatch() {
  if (boundsTimer === null) return;
  clearInterval(boundsTimer);
  boundsTimer = null;
}

browser.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === browser.windows.WINDOW_ID_NONE || windowId < 0) return;
  refreshNormalBounds();
});

function boundsToRestore() {
  if (lastClosedNormal) return lastClosedNormal;
  let latest = null;
  for (const bounds of normalBounds.values()) latest = bounds;
  return latest;
}

async function restoreBoundsBeforeClose(windowId) {
  const bounds = boundsToRestore();
  if (!bounds) return;
  try {
    // 独立窗口是 popup 类型，拿不到 maximized 状态；主窗口原本最大化时用它的
    // 屏幕尺寸和位置顶替，重启后主窗口仍铺满屏幕，只是不再是最大化状态。
    await browser.windows.update(windowId, {
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
      state: 'normal'
    });
  } catch (error) {
    console.error('[Bookmark] 还原窗口几何失败:', error);
  }
}

/* ---------- 跟随浏览器主窗口关闭 ----------
 * 独立窗口算一个普通窗口，关掉浏览器主窗口后 Firefox 认为还有窗口存在，
 * 于是进程不退出、书签窗口孤零零留着。这里在任意窗口移除后检查是否还有
 * 浏览器主窗口（normal），没有就一并关掉我们的窗口，让 Firefox 正常退出。
 */
async function syncWindowState() {
  let ours;
  try {
    ours = await getOurWindows();
  } catch (error) {
    return;
  }
  if (ours.length === 0) {
    stopBoundsWatch();
    return;
  }

  let normalWindows;
  try {
    normalWindows = await browser.windows.getAll({ windowTypes: ['normal'] });
  } catch (error) {
    return;
  }
  if (normalWindows.length > 0) {
    rememberWindows(normalWindows);
    startBoundsWatch();
    return;
  }

  for (const win of ours) {
    await restoreBoundsBeforeClose(win.id);
    try {
      await browser.windows.remove(win.id);
    } catch (error) {
      console.error('[Bookmark] 关闭书签窗口失败:', error);
    }
  }
  stopBoundsWatch();
}

browser.windows.onRemoved.addListener((windowId) => {
  if (normalBounds.has(windowId)) {
    lastClosedNormal = normalBounds.get(windowId);
    normalBounds.delete(windowId);
  }
  // 等窗口列表落定再判断，避免读到移除前的快照
  setTimeout(() => {
    syncWindowState().catch(() => {});
  }, 120);
});

syncWindowState().catch(() => {});

/* ---------- 点击工具栏图标 ---------- */

browser.browserAction.onClicked.addListener(() => {
  openWindow().catch((error) => console.error('[Bookmark] 打开独立窗口失败:', error));
});

/* ---------- 消息 ---------- */

browser.runtime.onMessage.addListener((message) => {
  if (!message || message.type !== 'open-window') return undefined;
  return openWindow(message.size);
});

/* ---------- 安装时把可能残留的 popup 清掉 ----------
 * 旧版本用过 browserAction.setPopup 切换行为，可能留有 popup.html 的设置。
 * 这里显式置空，保证点击一定走 onclicked。
 */
async function ensureNoPopup() {
  try {
    await browser.browserAction.setPopup({ popup: '' });
  } catch (error) {
    console.error('[Bookmark] 清除工具栏弹窗失败:', error);
  }
}

browser.runtime.onInstalled.addListener(() => {
  ensureNoPopup();
});

browser.runtime.onStartup.addListener(() => {
  ensureNoPopup();
});

ensureNoPopup();
