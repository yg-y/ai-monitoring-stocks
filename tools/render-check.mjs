/**
 * Render harness for the panel half.
 *
 * No browser here, so this runs the same client bundle through a fake module
 * loader and a small hook runtime, with a proxy canvas standing in for the DOM.
 * It opens a stock, drives the chart (crosshair, zoom, pan, reset), switches
 * periods, and trades — any render or chart crash shows up as a throw.
 */
import fs from 'node:fs'
import path from 'node:path'
import { snapshot, fetchTrend, fetchKline, fetchBoardStocks, fetchMoneyFlow, fetchSpark, fetchStockBoards, indicatorsOf, quotes, volumeStateOf, clockNow } from '../engine.js'

const here = path.dirname(new URL(import.meta.url).pathname)
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

/* ---------------------------------------------------------------- *
 * Minimal React
 * ---------------------------------------------------------------- */

let frames = new Map()
let currentFrame = { hooks: [] }
let cursor = 0
let dirty = false
let usedFrames = new Set()

function frameFor(type) {
  const key = type.name || 'anonymous'
  let frame = frames.get(key)
  if (frame === undefined) {
    frame = { hooks: [] }
    frames.set(key, frame)
  }
  usedFrames.add(key)
  return frame
}

function createElement(type, props, ...children) {
  const flat = children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false && child !== true)
  return { type, props: Object.assign({}, props || {}, flat.length === 0 ? {} : { children: flat.length === 1 ? flat[0] : flat }) }
}

const React = {
  createElement,
  useState(initial) {
    const store = currentFrame.hooks
    const index = cursor++
    if (!(index in store)) store[index] = typeof initial === 'function' ? initial() : initial
    const set = next => {
      const value = typeof next === 'function' ? next(store[index]) : next
      if (!Object.is(value, store[index])) {
        store[index] = value
        dirty = true
      }
    }
    return [store[index], set]
  },
  useEffect(effect, deps) {
    const store = currentFrame.hooks
    const index = cursor++
    const key = 'effect:' + index
    const slot = store[key]
    const changed =
      slot === undefined ||
      deps === undefined ||
      slot.deps === undefined ||
      deps.length !== slot.deps.length ||
      deps.some((dep, position) => !Object.is(dep, slot.deps[position]))
    if (!changed) return
    if (slot !== undefined && typeof slot.cleanup === 'function') slot.cleanup()
    const cleanup = effect()
    store[key] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
  },
  useRef(initial) {
    const store = currentFrame.hooks
    const index = cursor++
    const key = 'ref:' + index
    if (!(key in store)) store[key] = { current: initial }
    return store[key]
  },
  useCallback(fn) {
    cursor++
    return fn
  },
  useMemo(fn) {
    cursor++
    return fn()
  },
}

/* ---------------------------------------------------------------- *
 * Fake browser
 * ---------------------------------------------------------------- */

let ctxCalls = 0
const mockContext = new Proxy(
  {},
  {
    get(target, key) {
      if (key === 'measureText') return () => ({ width: 42 })
      if (key === 'createLinearGradient') return () => ({ addColorStop() {} })
      if (key in target) return target[key]
      return () => {
        ctxCalls += 1
      }
    },
    set(target, key, value) {
      target[key] = value
      return true
    },
  },
)

function makeNode(type, props) {
  const height = props && props.style && typeof props.style.height === 'string' ? parseInt(props.style.height, 10) : 430
  const node = {
    tag: type,
    props: props || {},
    clientWidth: 900,
    clientHeight: Number.isFinite(height) ? height : 430,
    width: 0,
    height: 0,
    listeners: new Map(),
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }
    },
    addEventListener(name, handler) {
      if (!this.listeners.has(name)) this.listeners.set(name, [])
      this.listeners.get(name).push(handler)
    },
    removeEventListener(name, handler) {
      const list = this.listeners.get(name) || []
      const index = list.indexOf(handler)
      if (index !== -1) list.splice(index, 1)
    },
    setPointerCapture() {},
    releasePointerCapture() {},
    dispatch(name, event) {
      const list = (this.listeners.get(name) || []).slice()
      for (const handler of list) handler(event)
      return list.length
    },
  }
  if (type === 'canvas') node.getContext = () => mockContext
  return node
}

let payload = null
let loaded = null
const detailCache = {}
const requests = []
const sparkRequests = []

globalThis.ResizeObserver = class ResizeObserver {
  constructor(callback) {
    this.callback = callback
  }
  observe() {}
  disconnect() {}
}

globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      loaded = module
    },
  },
  devicePixelRatio: 2,
  innerHeight: 900,
  localStorage: {
    store: new Map(),
    getItem(key) {
      return this.store.has(key) ? this.store.get(key) : null
    },
    setItem(key, value) {
      this.store.set(key, String(value))
    },
  },
  getComputedStyle() {
    return { getPropertyValue: () => '' }
  },
  requestAnimationFrame(callback) {
    return setTimeout(() => callback(Date.now()), 0)
  },
  cancelAnimationFrame(id) {
    clearTimeout(id)
  },
  setInterval(callback, delay) {
    return delay
  },
  clearInterval() {},
  addEventListener() {},
  removeEventListener() {},
}

globalThis.document = {
  hidden: false,
  baseURI: 'http://127.0.0.1:52690/',
  body: makeNode('body', {}),
  documentElement: makeNode('html', {}),
  addEventListener() {},
  removeEventListener() {},
}

const realFetch = globalThis.fetch.bind(globalThis)

async function buildDetail(code, period, adjust) {
  const secid = /^[569]/.test(code) ? '1.' + code : '0.' + code
  const quoteRows = await quotes([code]).catch(() => [])
  const quote = quoteRows[0] || null
  if (period === 'trend' || period === 'trend5') {
    const trend = await fetchTrend(secid, period === 'trend5' ? 5 : 1)
    const prevClose = trend.prevClose
    const stats = indicatorsOf(await fetchKline(secid, 160, 'day', 1))
    return {
      code,
      period,
      adjust,
      stats,
      quote,
      trend,
      bars: [],
      limits: { pct: 0.1, up: prevClose ? Math.round(prevClose * 1.1 * 100) / 100 : null, down: prevClose ? Math.round(prevClose * 0.9 * 100) / 100 : null },
      market: { trading: true },
    }
  }
  const bars = await fetchKline(secid, period.indexOf('m') === 0 ? 240 : 160, period, adjust)
  const stats = indicatorsOf(await fetchKline(secid, 160, 'day', 1))
  const volumeState = quote === null ? null : volumeStateOf({ quote, stats, clock: clockNow(), limits: { pct: 0.1 } })
  const boards = await fetchStockBoards(secid).catch(() => [])
  return {
    code,
    period,
    adjust,
    stats,
    volumeState,
    boards,
    quote,
    trend: null,
    bars: bars.map(bar => ({ d: bar.date, o: bar.open, h: bar.high, l: bar.low, c: bar.close, v: bar.volume, a: bar.amount, p: bar.pct })),
    limits: null,
    market: { trading: true },
  }
}

globalThis.fetch = async (url, options) => {
  const target = String(url)
  if (!target.startsWith('/') && !target.startsWith('http://127.0.0.1')) return realFetch(url, options)
  requests.push(target)
  if (target.indexOf('/api/detail') !== -1) {
    const code = /code=(\d{6})/.exec(target)?.[1] || '600519'
    const period = /period=([a-z0-9]+)/.exec(target)?.[1] || 'day'
    const adjust = Number(/adjust=(\d)/.exec(target)?.[1] || 1)
    const key = code + ':' + period + ':' + adjust
    if (detailCache[key] === undefined) detailCache[key] = await buildDetail(code, period, adjust)
    return { ok: true, status: 200, async json() { return detailCache[key] } }
  }
  if (target.indexOf('/api/snapshot') !== -1) {
    const held = decodeURIComponent((/holdings=([^&]*)/.exec(target) || [])[1] || '')
    const body = Object.assign({}, payload)
    if (held !== '') body.holdings = await quotes(held.split(',').filter(Boolean)).catch(() => [])
    return { ok: true, status: 200, async json() { return body } }
  }
  if (target.indexOf('/api/spark') !== -1) {
    const codes = decodeURIComponent((/codes=([^&]*)/.exec(target) || [])[1] || '').split(',').filter(Boolean)
    sparkRequests.push(codes.length)
    // Synthetic shapes keep the harness fast; the live route is checked by curl.
    const sparks = {}
    for (const code of codes) {
      let seed = 0
      for (const char of code) seed = (seed * 31 + char.charCodeAt(0)) % 997
      const base = 10 + (seed % 200) / 10
      const points = []
      for (let index = 0; index < 41; index += 1) points.push(Math.round((base + Math.sin(index / 5 + seed) * base * 0.01) * 100) / 100)
      sparks[code] = { prevClose: base, points, pace: 0.1, run: 0.3, runAge: 20 }
    }
    // Force one recent spike so the surge badge is covered even after the close.
    if (codes.length > 0) sparks[codes[0]] = { prevClose: 10, points: [10, 10.04, 10.22, 10.45, 10.61, 10.58], pace: 1.2, run: 2.9, runAge: 3 }
    return { ok: true, status: 200, async json() { return { asOf: Date.now(), sparks } } }
  }
  if (target.indexOf('/api/hotspot') !== -1) {
    const names = ['工业气体', '氦气概念', 'PVDF概念', '氟化工概念', '民爆概念', '电子化学品Ⅱ', '无机盐', '半导体']
    const quadrants = ['core', 'core', 'core', 'core', 'fading', 'fading', 'next', 'idle']
    const boards = names.map((name, index) => ({
      code: 'BK' + String(2000 + index),
      name,
      kind: index % 3 === 0 ? '行业' : '概念',
      pct: 5.5 - index * 0.6,
      mainNet: (17 - index) * 1e8,
      flowRatio: 10 - index * 0.7,
      volumeRatio: 2.3 - index * 0.1,
      limitUp: 7 - index,
      ratio: 0.8 - index * 0.05,
      position20: 0.15 + index * 0.08,
      messages: 3 - Math.min(3, index),
      current: 74 - index * 6,
      forward: 66 - index * 5,
      quadrant: quadrants[index],
      heatDelta: index % 3 === 0 ? 6 - index : index % 3 === 1 ? -4 : null,
    }))
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          asOf: Date.now(),
          stats: { limitUp: 75, limitDown: 2, brokenRate: 0.148 },
          boards,
          watchHits: [{ at: Date.now(), time: '12:13', title: '中石油联合宇树科技布局雄安', url: null, code: '600519', name: '贵州茅台' }],
          flash: [
            { at: 1, time: '12:13', title: '中石油联合宇树科技布局雄安 将协同开展工业具身智能机器人研发应用', url: null, source: '东财', stocks: [{ code: '600519', name: '贵州茅台' }], boards: [{ code: 'BK2000', name: '工业气体' }], tags: [{ label: '技术', tone: 'idle' }] },
            { at: 2, time: '12:07', title: '摩根大通将法国兴业银行目标价上调至85欧元', url: null, source: '新浪', stocks: [], boards: [], tags: [] },
          ],
        }
      },
    }
  }
  if (target.indexOf('/api/sector-trend') !== -1) {
    const requestedDate = (/date=([\d-]+)/.exec(target) || [])[1] || ''
    const dateSeed = requestedDate === '' ? 0 : requestedDate.split('-').reduce((total, part) => total + Number(part), 0) % 9
    const names = ['文字媒体', '影视动漫', '智能音箱', '元件', '煤炭', '白酒', '银行', '券商', '半导体', '军工', '医药', '地产']
    const series = names.map((name, index) => {
      const points = []
      for (let minute = 570; minute <= 900; minute += 3) {
        const value = (index + 1) * 0.6 + dateSeed * 0.4 + Math.sin((minute + index * 7) / 45) * 0.9
        points.push([minute, Math.round(value * 100) / 100])
      }
      return { code: 'BK' + String(1000 + index), name, points }
    })
    return {
      ok: true,
      status: 200,
      async json() {
        return { asOf: Date.now(), date: requestedDate || '2026-11-11', today: '2026-11-11', dates: ['2026-11-11', '2026-11-10', '2026-11-09'], stored: true, series }
      },
    }
  }
  if (target.indexOf('/api/sector-list') !== -1) {
    const kind = (/kind=(\w+)/.exec(target) || [])[1] || 'industry'
    let real = []
    try {
      const fixture = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'payload.fixture.json'), 'utf8'))
      real = (fixture.sectors && fixture.sectors[kind]) || []
    } catch {
      real = []
    }
    if (real.length > 0) {
      return { ok: true, status: 200, async json() {
        return { asOf: Date.now(), kind, boards: real.map(board => ({ ...board, label: board.label || board.name })) }
      } }
    }
    const names = ['印制电路板', '元件', '工业气体', '氦气概念', '民爆概念', '光伏设备', '半导体', '白酒', '银行', '券商', '煤炭', '医药']
    return { ok: true, status: 200, async json() {
      return {
        asOf: Date.now(),
        kind,
        boards: names.map((name, index) => ({
          code: 'BK' + String(3000 + index),
          name,
          label: name,
          pct: 6 - index * 0.4,
          mainNet: (12 - index) * 1e8,
          ratio: 0.9 - index * 0.05,
          up: 40 - index * 2,
          down: 10 + index,
          leader: name + '龙头',
          leaderPct: 9.9,
          volumeRatio: 1.6,
        })),
      }
    } }
  }
  if (target.indexOf('/api/board-forecast') !== -1) {
    const parsed = {
      summary: '急涨后缩量整理，宽度尚可，短线偏多但空间有限',
      confidence: '中',
      direction: { up: 52, flat: 28, down: 20 },
      expected: { low: -1.8, high: 3.2 },
      horizons: [
        { label: '1日', bias: '偏多', prob: 58 },
        { label: '3日', bias: '中性', prob: 50 },
        { label: '5日', bias: '偏空', prob: 46 },
      ],
      dimensions: [
        { id: 'trend', label: '趋势结构', score: 68, verdict: '偏多', reason: 'MA5 上穿 MA10，20 日位置 72%', risk: '接近前高' },
        { id: 'flow', label: '资金', score: 55, verdict: '中性', reason: '主力净额占成交 3.1%', risk: '近两日转负' },
        { id: 'volume', label: '量能', score: 61, verdict: '偏多', reason: '量比 1.6 温和放量', risk: '未突破前量' },
        { id: 'position', label: '位置空间', score: 42, verdict: '偏空', reason: '60 日位置 76%', risk: '上方套牢盘' },
        { id: 'breadth', label: '板块宽度', score: 70, verdict: '偏多', reason: '上涨占比 74%，涨停 3 家', risk: '领涨单一' },
        { id: 'news', label: '消息催化', score: 50, verdict: '中性', reason: '近 24 小时无该板块快讯', risk: '缺催化' },
      ],
      levels: { support: -2, resistance: 3, trigger: '放量站上前高', invalidate: -4 },
      quant: [
        { name: '动量', value: '20日 +9.8%', read: '中强' },
        { name: '超买', value: 'RSI6 71', read: '偏高' },
      ],
      playbook: '回踩 MA10 不破可跟，跌破则观望',
    }
    const events = [
      { type: 'meta', provider: 'test', model: 'test-model' },
      { type: 'delta', text: JSON.stringify(parsed) },
      { type: 'done', truncated: false, parsed },
    ]
    const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event)).join('\n') + '\n')
    let offset = 0
    return {
      ok: true,
      status: 200,
      async json() { return {} },
      body: {
        getReader() {
          return {
            async read() {
              if (offset >= bytes.length) return { done: true, value: undefined }
              const slice = bytes.slice(offset, offset + 41)
              offset += 41
              return { done: false, value: slice }
            },
          }
        },
      },
    }
  }
  if (target.indexOf('/api/analyze') !== -1) {
    const events = [
      { type: 'meta', provider: 'test', model: 'test-model' },
      { type: 'delta', text: '{"summary":"量价配合尚可，但资金流出压制弹性","verdict":"中性",' },
      { type: 'delta', text: '"confidence":"中","dimensions":[{"id":"technical","label":"技术面","score":72,"verdict":"偏多","reason":"MA20 上翘且价格处 60 日区间 85% 分位","risk":"距 20 日高点仅 2%"},' },
      { type: 'delta', text: '{"id":"capital","label":"资金面","score":38,"verdict":"偏空","reason":"主力连续三日净流出 12.4 亿","risk":"流出未止"}],' },
      { type: 'delta', text: '"levels":{"support":1400,"resistance":1480,"target":"1480-1520"},"risks":["大盘情绪偏弱"],"disclaimer":"不构成投资建议"}' },
      {
        type: 'done',
        truncated: false,
        parsed: {
          summary: '量价配合尚可，但资金流出压制弹性',
          verdict: '中性',
          confidence: '中',
          dimensions: [
            { id: 'technical', label: '技术面', score: 72, verdict: '偏多', reason: 'MA20 上翘且处 60 日区间 85% 分位', risk: '距 20 日高点仅 2%' },
            { id: 'capital', label: '资金面', score: 38, verdict: '偏空', reason: '主力连续三日净流出 12.4 亿', risk: '流出未止' },
          ],
          levels: { support: 1400, resistance: 1480, target: '1480-1520' },
          risks: ['大盘情绪偏弱'],
        },
      },
    ]
    const bytes = new TextEncoder().encode(events.map(event => JSON.stringify(event)).join('\n') + '\n')
    let offset = 0
    return {
      ok: true,
      status: 200,
      async json() { return {} },
      body: {
        getReader() {
          return {
            async read() {
              if (offset >= bytes.length) return { done: true, value: undefined }
              const slice = bytes.slice(offset, offset + 37)
              offset += 37
              return { done: false, value: slice }
            },
          }
        },
      },
    }
  }
  if (target.indexOf('/api/news') !== -1) {
    return { ok: true, status: 200, async json() {
      return {
        asOf: Date.now(),
        code: (/code=(\d{6})/.exec(target) || [])[1] || '',
        news: [
          { date: '2026-11-05 18:07', title: '测试新闻：白酒股集体走强', url: 'https://example.com/1', source: '测试媒体' },
          { date: '2026-11-04 09:12', title: '测试新闻：机构上调评级', url: 'https://example.com/2', source: '测试媒体' },
        ],
        announcements: [{ date: '2026-11-03', title: '测试公告：三季度业绩说明会', url: 'https://example.com/3' }],
      }
    } }
  }
  if (target.indexOf('/api/flow') !== -1) {
    const code = (/code=(\d{6})/.exec(target) || [])[1] || '600519'
    if (detailCache['flow:' + code] === undefined) {
      const secid = /^[569]/.test(code) ? '1.' + code : '0.' + code
      detailCache['flow:' + code] = { asOf: Date.now(), code, flow: await fetchMoneyFlow(secid) }
    }
    return { ok: true, status: 200, async json() { return detailCache['flow:' + code] } }
  }
  if (target.indexOf('/api/board') !== -1) {
    const code = (/code=(BK\d{4})/.exec(target) || [])[1] || 'BK0459'
    const sort = (/sort=(f\d+)/.exec(target) || [])[1] || 'f3'
    if (detailCache['board:' + code + ':' + sort] === undefined) {
      let stocks = []
      let total = 0
      try {
        const result = await fetchBoardStocks(code, 50, sort)
        stocks = result.stocks
        total = result.total
      } catch {
        /* the quote host flaps; fall back to a synthetic list below */
      }
      if (stocks.length === 0) {
        stocks = ['云煤能源', '安泰集团', '郑州煤电', '山西焦煤', '平煤股份', '兖矿能源'].map((name, index) => ({
          code: String(600792 + index),
          name,
          price: 3 + index,
          pct: 9.9 - index,
          volRatio: 1 + index * 0.1,
          mainNet: (6 - index) * 1e8,
          turnover: 4 + index,
        }))
        total = stocks.length
      }
      detailCache['board:' + code + ':' + sort] = { asOf: Date.now(), code, sort, total, stocks }
    }
    return { ok: true, status: 200, async json() { return detailCache['board:' + code + ':' + sort] } }
  }
  return { ok: false, status: 404, async json() { return { error: 'not found' } } }
}

/* ---------------------------------------------------------------- *
 * Load the bundle
 * ---------------------------------------------------------------- */

const run = new Function('window', 'document', source)
run(globalThis.window, globalThis.document)
if (loaded === null) throw new Error('client module never called __ModuleLoader__.load')

const registered = []
const fakeCtx = {
  get: () => null,
  effect(callback) {
    const cleanup = callback()
    return typeof cleanup === 'function' ? cleanup : () => {}
  },
  slots: {
    inject(key, callback) {
      callback()
      return () => {}
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  },
}

loaded.factory(name => {
  if (name === 'react') return React
  if (name === 'react-dom') return { createPortal: node => node }
  throw new Error('unexpected require: ' + name)
}).apply(fakeCtx)

const panelEntry = registered.find(entry => entry.options.name === 'main')
console.log('registrations:', registered.map(entry => entry.options.name).join(', '))

const FIXTURE = path.join(here, 'payload.fixture.json')

async function loadPayload() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const candidate = await snapshot({ codes: ['600519', '300750', '000001'], mode: 'full', limit: 6 }).catch(() => null)
    if (candidate !== null && Array.isArray(candidate.watchlist) && candidate.watchlist.length > 0 && Array.isArray(candidate.sectors.industry) && candidate.sectors.industry.length > 0) {
      try {
        fs.writeFileSync(FIXTURE, JSON.stringify(candidate))
      } catch {
        /* the fixture is a convenience, not a requirement */
      }
      return candidate
    }
    await new Promise(resolve => setTimeout(resolve, 3000))
  }
  // The quote feed flaps around the open; a captured payload keeps the render
  // assertions meaningful instead of failing on the network.
  if (fs.existsSync(FIXTURE)) {
    console.log('! live feed unavailable, rendering the captured fixture')
    return JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
  }
  throw new Error('quote feed unavailable and no fixture captured yet')
}

payload = await loadPayload()

/* ---------------------------------------------------------------- *
 * Render + walk
 * ---------------------------------------------------------------- */

function renderComponent(node) {
  const frame = frameFor(node.type)
  const previous = currentFrame
  const previousCursor = cursor
  currentFrame = frame
  cursor = 0
  try {
    return node.type(node.props)
  } finally {
    currentFrame = previous
    cursor = previousCursor
  }
}

function renderTree(node) {
  if (node === null || node === undefined || node === false || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(renderTree)
  if (typeof node.type === 'function') return renderTree(renderComponent(node))
  const props = Object.assign({}, node.props)
  if (props.ref !== undefined && props.ref !== null) {
    // One DOM stand-in per ref object, exactly like a live React tree.
    if (props.ref.__dom === undefined) props.ref.__dom = makeNode(node.type, props)
    const dom = props.ref.__dom
    dom.props = props
    if (props.style && typeof props.style.height === 'string') dom.clientHeight = parseInt(props.style.height, 10) || dom.clientHeight
    props.ref.current = dom
    node.dom = dom
  }
  if (props.children !== undefined) props.children = renderTree(props.children)
  return { type: node.type, props, dom: node.dom }
}

async function pump(rounds) {
  let tree = null
  for (let round = 0; round < rounds; round += 1) {
    usedFrames = new Set()
    dirty = false
    tree = renderTree(panelEntry.component({}))
    for (const key of [...frames.keys()]) if (!usedFrames.has(key)) frames.delete(key)
    await new Promise(resolve => setTimeout(resolve, 420))
    if (!dirty && round >= 3) break
  }
  return tree
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && node.props.children !== undefined) findAll(node.props.children, predicate, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  if (node.type === 'style') return ''
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return node.props && node.props.children !== undefined ? textOf(node.props.children) : ''
}

const flat = text => text.replace(/\s+/g, ' ').trim()

async function fresh() {
  frames = new Map()
  dirty = false
  return pump(6)
}

const clickableByClass = (tree, className) =>
  findAll(tree, node => typeof node.props.onClick === 'function' && String(node.props.className || '').indexOf(className) !== -1)

/* ---------- 1. dashboard ---------- */
let tree = await fresh()
let text = flat(textOf(tree))
console.log('\n=== dashboard ===')
console.log(text.slice(0, 180))
const miniTrends = findAll(tree, node => String(node.props.className || '') === 'ar-mini')
const miniPaths = findAll(tree, node => node.type === 'path' && String(node.props.d).indexOf('L') !== -1)
const surgeBadges = findAll(tree, node => String(node.props.className || '').indexOf('ar-flag') === 0 || String(node.props.className || '').indexOf('ar-flag ') === 0)
console.log('surge badge:', flat(textOf(tree)).indexOf('急拉') !== -1 || flat(textOf(tree)).indexOf('急跌') !== -1)
const volumeText = flat(textOf(tree))
const volumeHit = ['缩量', '正常', '温和放量', '明显放量', '天量', '开盘初期', '无成交', '涨停封板', '放量滞涨', '放量下跌', '缩量上涨'].filter(label => volumeText.indexOf(label) !== -1)
const trendSvg = findAll(tree, node => String(node.props.className || '') === 'ar-trend-chart')[0]
const trendText = flat(textOf(tree))
const trendReveal = trendSvg === undefined ? [] : findAll(trendSvg, node => String(node.props.className || '') === 'ar-trend-reveal')
const trendClip = trendSvg === undefined ? [] : findAll(trendSvg, node => node.type === 'clipPath')
console.log('entry animation:', trendReveal.length, 'clipPath:', trendClip.length)
const trendPaths = trendSvg === undefined ? [] : findAll(trendSvg, node => node.type === 'path')
const trendTexts = trendSvg === undefined ? [] : findAll(trendSvg, node => node.type === 'text').map(node => textOf(node))
const animated = trendSvg === undefined ? [] : findAll(trendSvg, node => typeof node.props.className === 'string' && node.props.className === 'ar-trend-lines')
const legendNames = ['文字媒体', '影视动漫', '智能音箱', '元件', '煤炭', '白酒', '银行', '券商', '半导体', '军工', '医药', '地产'].filter(name => trendText.indexOf(name) !== -1)
console.log('sector trend card:', trendSvg !== undefined, '| lines:', trendPaths.length, '| animated group:', animated.length, '| end labels:', trendTexts.filter(text => ['文字媒体', '影视动漫', '智能音箱'].indexOf(text) !== -1).length, '| title:', trendText.indexOf('板块走势') !== -1, '| legend names:', legendNames.length)
const hotSvg = findAll(tree, node => String(node.props.className || '') === 'ar-scatter')[0]
const hotRows = findAll(tree, node => String(node.props.className || '') === 'ar-hot-row').length
const flashRows = findAll(tree, node => String(node.props.className || '') === 'ar-flash-row').length
console.log('hotspot card:', hotSvg !== undefined, '| bubbles', hotSvg === undefined ? 0 : findAll(hotSvg, node => node.type === 'circle').length, '| board rows', hotRows, '| flash rows', flashRows, '| quadrant labels', flat(textOf(tree)).indexOf('接棒候选') !== -1)
const deltaChips = findAll(tree, node => String(node.props.className || '').indexOf('ar-hot-delta') === 0)
const catTags = findAll(tree, node => /^ar-tag ar-tag-(up|down|warn|idle)$/.test(String(node.props.className || '')))
const newsAlerts = findAll(tree, node => String(node.props.className || '') === 'ar-alert').filter(node => flat(textOf(node)).indexOf('快讯') !== -1)
console.log('hot extras: delta chips', deltaChips.length, '| category tags', catTags.length, '| news alerts', newsAlerts.length)
const listedSectors = findAll(tree, node => String(node.props.className || '') === 'ar-sector ar-sector-row')
const sectorSearch = findAll(tree, node => String(node.props.className || '') === 'ar-sector-search')[0]
console.log('sector list: rows', listedSectors.length, '| search input', sectorSearch !== undefined, '| first', listedSectors.length > 0 ? flat(textOf(listedSectors[0])) : '-')
const dateChips = findAll(tree, node => node.type === 'button' && String(node.props.className || '').indexOf('ar-period') !== -1)
const pathBefore = findAll(trendSvg, node => node.type === 'path').map(node => node.props.d)[0]
const previousRequests = requests.length
if (dateChips.length > 1) {
  dateChips[1].props.onClick()
  tree = await pump(6)
  const chipSvg = findAll(tree, node => String(node.props.className || '') === 'ar-trend-chart')[0]
  const pathAfter = findAll(chipSvg, node => node.type === 'path').map(node => node.props.d)[0]
  const newRequests = requests.slice(previousRequests).filter(url => url.indexOf('/api/sector-trend') !== -1)
  const switchedUrl = newRequests[0] ? decodeURIComponent(newRequests[0]) : ''
const noteText = flat(textOf(tree))
console.log('date switch: chips', dateChips.length, '| refetch', newRequests.length, '| hasDate', /date=2026-11-\d\d/.test(switchedUrl), '| curve changed', pathBefore !== pathAfter, '| note shows day', /2026-11-\d\d · \d+ 个板块/.test(noteText))
}

const trendMove = findAll(tree, node => typeof node.props.onMouseMove === 'function' && String(node.props.className || '') === 'ar-trend-chart')[0]
if (trendMove === undefined) throw new Error('trend chart has no hover handler')
// Path 1: a real browser element answers with its screen matrix (2x scale here),
// so a pointer at the middle has to map back to viewBox y=100.
const ctmElement = {
  getScreenCTM: () => ({ inverse: () => ({ a: 0.5, d: 0.5, e: 0, f: 0 }) }),
  createSVGPoint: () => ({
    x: 0,
    y: 0,
    matrixTransform(matrix) {
      return { x: this.x * matrix.a + matrix.e, y: this.y * matrix.d + matrix.f }
    },
  }),
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 1520, height: 424 }),
}
trendMove.props.onMouseMove({ clientX: 760, clientY: 200, currentTarget: ctmElement })
tree = await pump(4)
const hovered = findAll(tree, node => String(node.props.className || '') === 'ar-trend-chart')[0]
const crossLines = findAll(hovered, node => node.type === 'line' && String(node.props.strokeDasharray || '').indexOf('3 3') !== -1)
const crossTexts = findAll(hovered, node => node.type === 'text').map(node => textOf(node)).filter(text => /[+-]\d+\.\d+%/.test(text))
const horizontal = crossLines.filter(line => Math.abs(line.props.y1 - line.props.y2) < 0.01)[0]
const vertical = crossLines.filter(line => Math.abs(line.props.x1 - line.props.x2) < 0.01)[0]
const horizontalY = horizontal === undefined ? null : Math.round(horizontal.props.y1)
const verticalX = vertical === undefined ? null : Math.round(vertical.props.x1)
if (horizontalY === null || Math.abs(horizontalY - 100) > 2) throw new Error('horizontal crosshair does not follow the pointer through the CTM')
if (verticalX === null || Math.abs(verticalX - 380) > 6) throw new Error('vertical crosshair does not follow the pointer through the CTM')
console.log('crosshair (CTM path): dashed lines', crossLines.length, '| horizontal y', horizontalY, '(expect 100)', '| vertical x', verticalX, '(expect 380)', '| pct labels', crossTexts.length)
if (horizontalY === null || Math.abs(horizontalY - 100) > 2) throw new Error('horizontal crosshair does not follow the pointer in a scaled box')

const ratioElement = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 1520, height: 424 }) }
trendMove.props.onMouseMove({ clientX: 760, clientY: 200, currentTarget: ratioElement })
tree = await pump(4)
const fallbackSvg = findAll(tree, node => String(node.props.className || '') === 'ar-trend-chart')[0]
const fallbackLines = findAll(fallbackSvg, node => node.type === 'line' && String(node.props.strokeDasharray || '').indexOf('3 3') !== -1)
const fallbackHorizontal = fallbackLines.filter(line => Math.abs(line.props.y1 - line.props.y2) < 0.01)[0]
console.log('crosshair (ratio fallback): horizontal y', fallbackHorizontal === undefined ? 'none' : Math.round(fallbackHorizontal.props.y1), '(expect 100)')

const expandButton = findAll(tree, node => node.type === 'button' && flat(textOf(node)) === '全屏')[0]
if (expandButton === undefined) throw new Error('fullscreen button missing')
expandButton.props.onClick()
tree = await pump(6)
const overlays = findAll(tree, node => String(node.props.className || '') === 'ar-modal-backdrop')
const bigCharts = findAll(tree, node => String(node.props.className || '') === 'ar-trend-chart')
console.log('fullscreen: overlay', overlays.length, '| charts', bigCharts.length, '| big viewBox', bigCharts.length > 1 ? bigCharts[1].props.viewBox : 'n/a')
const bigReveal = bigCharts.length > 1 ? findAll(bigCharts[1], node => String(node.props.className || '') === 'ar-trend-reveal').length : 0
console.log('fullscreen animation restarted:', bigReveal)
const closeButton = findAll(tree, node => node.type === 'button' && String(node.props.className || '') === 'ar-close')[0]
closeButton.props.onClick()
tree = await pump(4)
console.log('closed:', findAll(tree, node => String(node.props.className || '') === 'ar-modal-backdrop').length === 0)
console.log('volume state chips on dashboard:', volumeHit.join(',') || 'none')
console.log('sparklines:', miniTrends.length, '| spark paths:', miniPaths.length, '| spark requests:', requests.filter(url => url.indexOf('/api/spark') !== -1).length)
const tapeCards = clickableByClass(tree, 'ar-tape-card')
if (tapeCards.length === 0) {
  console.log('! index tape empty in this payload — skipping the index scenario')
}
const sectorRows = clickableByClass(tree, 'ar-sector')
console.log('clickable: index cards', tapeCards.length, '| sector rows', sectorRows.length)

/* ---------- 2. index chart ---------- */
if (tapeCards.length > 0) {
tapeCards[0].props.onClick()
tree = await pump(8)
text = flat(textOf(tree))
const indexRequests = requests.filter(url => url.indexOf('secid=1.000001') !== -1).length
const indexCanvas = findAll(tree, node => node.type === 'canvas').length
console.log('\n=== index detail ===')
const indexFlow = requests.filter(url => url.indexOf('/api/flow') !== -1).length
const indexWatchButtons = findAll(tree, node => String(node.props.className || '').indexOf('ar-watch-toggle') !== -1).length
console.log('secid requests:', indexRequests, '| canvas:', indexCanvas, '| no-trade note:', text.indexOf('指数不支持模拟交易') !== -1, '| buy buttons:', findAll(tree, node => String(node.props.className || '').indexOf('ar-buy') !== -1).length, '| flow requests:', indexFlow, '| watch buttons:', indexWatchButtons)
if (indexRequests === 0) throw new Error('index chart did not request its secid')

/* close the modal */
findAll(tree, node => node.type === 'button' && String(node.props.className || '').indexOf('ar-close') !== -1)[0].props.onClick()
await pump(4)
}

/* ---------- 3. board -> constituents -> stock ---------- */
tree = await fresh()
const firstSector = clickableByClass(tree, 'ar-sector')[0]
if (firstSector === undefined) throw new Error('no sector rows in the payload')
firstSector.props.onClick()
tree = await pump(8)
text = flat(textOf(tree))
const boardRequests = requests.filter(url => url.indexOf('/api/board') !== -1).length
const boardRows = clickableByClass(tree, 'ar-board-row')
console.log('\n=== board ===')
console.log('board requests:', boardRequests, '| constituent rows:', boardRows.length, '| spark codes requested:', sparkRequests.join(','))
console.log('board row sample:', boardRows.slice(0, 2).map(row => flat(textOf(row))).join(' / '))
const forecastButton = findAll(tree, node => node.type === 'button' && flat(textOf(node)).trim() === 'AI 走势推演')[0]
if (forecastButton === undefined) throw new Error('board forecast button missing')
forecastButton.props.onClick()
tree = await pump(6)
const startForecast = findAll(tree, node => node.type === 'button' && flat(textOf(node)).indexOf('开始分析') !== -1)[0]
if (startForecast === undefined) throw new Error('forecast start button missing')
startForecast.props.onClick()
await new Promise(resolve => setTimeout(resolve, 120))
tree = await pump(10)
const dirBars = findAll(tree, node => String(node.props.className || '') === 'ar-dir-bar').length
const dimCards = findAll(tree, node => String(node.props.className || '') === 'ar-ai-dim').length
const quantRows = findAll(tree, node => String(node.props.className || '') === 'ar-quant-row').length
console.log('board forecast: dir bar', dirBars, '| dimension cards', dimCards, '| quant rows', quantRows)
if (dirBars === 0 || dimCards < 6) throw new Error('board forecast did not render')

if (boardRows.length < 1) throw new Error('board did not list constituents')

boardRows[1].props.onClick()
tree = await pump(8)
text = flat(textOf(tree))
const canvasNode = findAll(tree, node => node.type === 'canvas')[0]
if (canvasNode === undefined) throw new Error('stock chart missing after board click')
const canvas = canvasNode.dom
console.log('\n=== stock chart ===')
console.log('canvas:', canvas.clientWidth + 'x' + canvas.clientHeight, '| ctx ops:', ctxCalls, '| listeners:', [...canvas.listeners.keys()].join(',') || 'none')
const panelsText = flat(textOf(tree))
const panelChecks = ['盘口', '成交量', '资金流向', '超大单', '大单', '技术面', '20 日区间', '5日均量']
console.log('panels:', panelChecks.map(label => label + ':' + (panelsText.indexOf(label) !== -1)).join(' '))
const bookVolume = ['缩量', '正常', '温和放量', '明显放量', '天量', '开盘初期', '无成交', '涨停封板', '放量滞涨', '放量下跌', '缩量上涨'].filter(label => panelsText.indexOf(label) !== -1)
console.log('volume state in book:', bookVolume.join(',') || 'none')
console.log('book sample:', (panelsText.match(/今开[^一-鿿]{0,40}/) || [''])[0])

/* watchlist toggle */
const watchButton = findAll(tree, node => String(node.props.className || '').indexOf('ar-watch-toggle') !== -1)[0]
if (watchButton === undefined) throw new Error('watch toggle missing')
const beforeLabel = flat(textOf(watchButton))
watchButton.props.onClick()
tree = await pump(8)
const afterAdd = flat(textOf(findAll(tree, node => String(node.props.className || '').indexOf('ar-watch-toggle') !== -1)[0]))
const codesAfterAdd = (requests.filter(url => url.indexOf('/api/snapshot') !== -1).pop() || '')
console.log('watch toggle:', beforeLabel, '->', afterAdd, '| code in snapshot request:', /600408/.test(codesAfterAdd))
const removeButton = findAll(tree, node => String(node.props.className || '').indexOf('ar-watch-toggle') !== -1)[0]
removeButton.props.onClick()
tree = await pump(8)
const afterRemove = flat(textOf(findAll(tree, node => String(node.props.className || '').indexOf('ar-watch-toggle') !== -1)[0]))
console.log('watch toggle back:', afterRemove)

/* crosshair + zoom */
const crossBefore = ctxCalls
canvasNode.props.onPointerDown({ pointerId: 1, clientX: 320, clientY: 120 })
canvasNode.props.onPointerMove({ pointerId: 1, clientX: 340, clientY: 130 })
canvasNode.props.onPointerUp({ pointerId: 1 })
canvas.dispatch('wheel', { clientX: 300, deltaY: -120, preventDefault() {} })
await new Promise(resolve => setTimeout(resolve, 80))
console.log('interaction paint delta:', ctxCalls - crossBefore)

/* period switch */
const dailyTab = findAll(tree, node => node.type === 'button' && flat(textOf(node)) === '日K')[0]
dailyTab.props.onClick()
tree = await pump(8)
console.log('detail payloads:', Object.keys(detailCache).filter(key => key.indexOf(':') === 5 || key.indexOf('600519') === 0).join(','))

/* ---------- 4. trade + positions ---------- */
const buy = findAll(tree, node => String(node.props.className || '').indexOf('ar-buy') !== -1)[0]
if (buy === undefined) throw new Error('no buy button')
buy.props.onClick()
tree = await pump(8)
text = flat(textOf(tree))
console.log('\n=== trade ===')
console.log('cash:', (/可用 ¥(\d+)/.exec(text) || [])[1], '| holding:', (/持仓 (\d+)/.exec(text) || [])[0])
console.log('positions card:', text.indexOf('我的持仓') !== -1, '| holdings payload:', requests.filter(url => url.indexOf('holdings=') !== -1).length)

const sell = findAll(tree, node => String(node.props.className || '').indexOf('ar-sell') !== -1)[0]
sell.props.onClick()
tree = await pump(8)
text = flat(textOf(tree))
console.log('after sell cash:', (/可用 ¥(\d+)/.exec(text) || [])[1])
const newsText = flat(textOf(tree))
console.log('news panel:', newsText.indexOf('消息面') !== -1, '| headlines:', newsText.indexOf('最新新闻') !== -1, '| filings:', newsText.indexOf('公司公告') !== -1)
console.log('sector chips:', newsText.indexOf('所属板块') !== -1, '| industry chip:', findAll(tree, node => String(node.props.className || '').indexOf('ar-industry') !== -1).length)

// Re-open a stock deterministically: the trade phase above mutates the account
// and the tree, so the AI panel is checked on a clean detail view.
tree = await fresh()
const reopenRow = clickableByClass(tree, 'ar-watch-row')[0]
if (reopenRow === undefined) throw new Error('no watch row to reopen')
reopenRow.props.onClick()
tree = await pump(12)
const aiButton = findAll(tree, node => node.type === 'button' && flat(textOf(node)) === '开始分析')[0]
if (aiButton === undefined) throw new Error('AI panel missing')
aiButton.props.onClick()
tree = await pump(8)
const aiText = flat(textOf(tree))
console.log('AI verdict:', (aiText.match(/中性|偏多|偏空/) || ['none'])[0], '| dims:', (aiText.match(/技术面|资金面/g) || []).length, '| score 72:', aiText.indexOf('72') !== -1, '| support:', aiText.indexOf('支撑') !== -1, '| model:', aiText.indexOf('test-model') !== -1)

const industryChip = findAll(tree, node => String(node.props.className || '').indexOf('ar-industry') !== -1)[0]
if (industryChip !== undefined) console.log('industry chip text:', flat(textOf(industryChip)), '| has pct:', /[+-]\d+\.\d+%/.test(flat(textOf(industryChip))))
if (industryChip !== undefined) {
  const boardBefore = requests.filter(url => url.indexOf('/api/board') !== -1).length
  industryChip.props.onClick()
  tree = await pump(8)
  const boardAfter = requests.filter(url => url.indexOf('/api/board') !== -1).length
  console.log('industry chip opens board:', boardAfter > boardBefore, '| constituents visible:', flat(textOf(tree)).indexOf('成分股') !== -1)
}

console.log('\nrequests:', requests.map(url => url.replace(/^https?:\/\/[^/]+/, '')).join('\n           '))
console.log('harness ok')
