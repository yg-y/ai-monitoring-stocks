/**
 * A-share radar — Host half.
 *
 * Mounts two things:
 *  - read-only HTTP routes under `/ashare-radar/api/*` that the Web panel polls;
 *  - the `ashare_radar` Tool so the Agent can read the same tape in chat.
 *
 * Every route is a GET over public quote data; nothing mutates, nothing is
 * persisted, and no credential is read.
 */

import { ANALYSIS_QUESTION, BOARD_QUESTION, BOARD_SYSTEM_PROMPT, SYSTEM_PROMPT, buildBoardBrief, buildBrief, parseAnalysis, parseForecast } from './analysis.js'
import { listDates, mergeDay, readDay } from './sector-store.js'
import {
  DEFAULT_WATCH,
  PERIODS,
  STRATEGIES,
  fetchBoardStocks,
  fetchBoards,
  fetchKline,
  fetchAnnouncements,
  fetchMoneyFlow,
  fetchNews,
  fetchSpark,
  fetchStockBoards,
  fetchBoardTrends,
  fetchBoardHeat,
  fetchPools,
  fetchNewsFlash,
  scoreHotspots,
  recordHeat,
  heatDelta,
  fetchTrend,
  mapLimit,
  clockNow,
  klineFallbackAge,
  volumeStateOf,
  indicatorsOf,
  marketPhase,
  quoteBySecid,
  normalizeCode,
  quotes,
  secidOf,
  snapshot,
  summarize,
  TAG_TEXT,
} from './engine.js'

const API = '/ashare-radar/api'
const TOOL = 'ashare_radar'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  response.end(body)
}

function queryCodes(url) {
  const raw = url.searchParams.get('codes')
  if (raw === null || raw.trim() === '') return DEFAULT_WATCH
  return raw
    .split(',')
    .map(normalizeCode)
    .filter(code => code !== null)
    .slice(0, 30)
}

function routeHandler(handle) {
  return async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    try {
      const url = new URL(request.url || '/', 'http://localhost')
      const value = await handle(url)
      if (value === undefined) {
        sendJson(response, 404, { error: 'not found' })
        return
      }
      sendJson(response, 200, value)
    } catch (error) {
      sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
    }
  }
}

/** Eastmoney's suggest endpoint, filtered to A-shares. */
async function searchStocks(keyword) {
  const query = new URLSearchParams({
    input: keyword,
    type: '14',
    token: 'D43BF722C8E33BDC906FB84D85E326E8',
    count: '8',
  })
  const response = await fetch(`https://searchapi.eastmoney.com/api/suggest/get?${query}`, {
    headers: { 'User-Agent': UA, Referer: 'https://quote.eastmoney.com/' },
    signal: AbortSignal.timeout(6000),
  })
  if (!response.ok) throw new Error(`搜索接口 HTTP ${response.status}`)
  const body = await response.json()
  const rows = body && body.QuotationCodeTable && Array.isArray(body.QuotationCodeTable.Data) ? body.QuotationCodeTable.Data : []
  return rows
    .filter(row => row && row.Classify === 'AStock' && typeof row.Code === 'string')
    .slice(0, 8)
    .map(row => ({ code: row.Code, name: row.Name, market: row.MarketType }))
}

function describeStrategies() {
  return STRATEGIES.map(strategy => ({
    id: strategy.id,
    name: strategy.name,
    family: strategy.family,
    desc: strategy.desc,
  }))
}

/**
 * Daily price limits for the A-share board this code belongs to.
 * @returns {{`pct`: number, up: number|null, down: number|null}}
 */
function priceLimits(code, quote, prevClose) {
  const name = quote !== null && typeof quote.name === 'string' ? quote.name : ''
  let pct = 0.1
  if (/^[48]/.test(code)) pct = 0.3
  else if (/^(30|68)/.test(code)) pct = 0.2
  if (name.indexOf('ST') !== -1) pct = 0.05
  if (prevClose === null || prevClose === undefined) return { pct, up: null, down: null }
  return { pct, up: Math.round(prevClose * (1 + pct) * 100) / 100, down: Math.round(prevClose * (1 - pct) * 100) / 100 }
}

/** Gather the brief, resolve the model, and assemble one analysis call. */
async function prepareAnalysis(hostCtx, body) {
  const code = normalizeCode(body && body.code ? body.code : '')
  if (code === null) {
    return { status: 400, error: '缺少有效的 6 位证券代码' }
  }
  const llm = hostCtx.get('llm')
  if (llm === undefined || typeof llm.stream !== 'function') return { status: 503, error: '当前环境没有可用的大模型服务' }
  let selection = null
  try {
    const modelService = hostCtx.get('agentDefaultModel')
    selection = modelService !== undefined && typeof modelService.currentSelection === 'function' ? modelService.currentSelection() : null
  } catch {
    selection = null
  }
  if (selection === null || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    return { status: 503, error: '还没有设置默认模型，请先在设置里选择一个模型' }
  }

  const secid = secidOf(code)
  const requestedName = typeof body.name === 'string' ? body.name.trim().slice(0, 16) : ''
  const [marketSnapshot, flow, boards, news, announcements, daily] = await Promise.all([
    snapshot({ codes: [code], mode: 'light' }).catch(() => null),
    fetchMoneyFlow(secid).catch(() => null),
    fetchStockBoards(secid).catch(() => []),
    requestedName === '' ? Promise.resolve([]) : fetchNews(requestedName, 6).catch(() => []),
    fetchAnnouncements(code, 5).catch(() => []),
    fetchKline(secid, 160, 'day').catch(() => []),
  ])
  const quote = marketSnapshot && Array.isArray(marketSnapshot.watchlist) && marketSnapshot.watchlist.length > 0 ? marketSnapshot.watchlist[0] : null
  const stats = Array.isArray(daily) && daily.length > 0 ? indicatorsOf(daily) : null
  const limits = quote !== null ? priceLimits(code, quote, quote.prevClose) : null
  const volumeState = quote !== null ? volumeStateOf({ quote, stats, clock: clockNow(), limits }) : null
  const brief = buildBrief({
    quote,
    stats,
    flow,
    boards,
    sentiment: marketSnapshot !== null ? marketSnapshot.sentiment : null,
    market: marketSnapshot !== null ? marketSnapshot.market : marketPhase(),
    news,
    announcements,
    limits,
    volumeState,
    phase: marketPhase().label,
  })

  const question = typeof body.question === 'string' && body.question.trim() !== '' ? body.question.trim().slice(0, 800) : ANALYSIS_QUESTION
  const history = Array.isArray(body.history)
    ? body.history
        .filter(message => message !== null && typeof message === 'object' && (message.role === 'user' || message.role === 'assistant') && typeof message.content === 'string')
        .slice(-8)
        .map(message => ({ role: message.role, content: [{ type: 'text', text: String(message.content).slice(0, 6000) }] }))
    : []
  const messages = [{ role: 'user', content: [{ type: 'text', text: brief }] }].concat(history).concat([
    { role: 'user', content: [{ type: 'text', text: question }] },
  ])

  return {
    llm,
    selection,
    question,
    basePrompt: {
      system: SYSTEM_PROMPT,
      messages,
      temperature: 0.4,
      maxTokens: 3200,
    },
    candidates: await candidateRoutes(llm, selection),
  }
}

/** Last route that actually produced tokens, reused for ten minutes. */
let workingRoute = { provider: '', model: '', at: 0 }

/**
 * Ordered provider/model routes to try.
 *
 * The configured default is tried first; if it is unreachable (the desktop build
 * ships a `magpie` route that can fail with a transport error while the DeepSeek
 * routes stay healthy) the other registered providers are offered as fallbacks,
 * DeepSeek ones first.
 */
async function candidateRoutes(llm, selection) {
  const routes = []
  const seen = new Set()
  const push = (provider, model, source) => {
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return
    const key = provider + '|' + model
    if (seen.has(key)) return
    seen.add(key)
    routes.push({ provider, model, source })
  }
  if (Date.now() - workingRoute.at < 600_000) push(workingRoute.provider, workingRoute.model, 'cached')
  push(selection.provider, selection.model, 'default')

  let providers = []
  try {
    const listed = typeof llm.listProviders === 'function' ? llm.listProviders() : []
    providers = Array.isArray(listed) ? listed.map(item => item.id).filter(id => typeof id === 'string') : []
  } catch {
    providers = []
  }
  const ordered = providers.filter(id => /^deepseek/.test(id)).concat(providers.filter(id => !/^deepseek/.test(id) && !/magpie/.test(id)))
  const wanted = typeof selection.model === 'string' ? selection.model.split('/').pop() : ''
  for (const provider of ordered) {
    let models = []
    try {
      const listed = typeof llm.listModels === 'function' ? await llm.listModels(provider) : []
      models = Array.isArray(listed) ? listed : []
    } catch {
      models = []
    }
    if (models.length === 0) continue
    const match = models.find(item => item.id === wanted || item.id.endsWith('/' + wanted)) || models[0]
    push(provider, match.id, 'fallback')
    if (routes.length >= 4) break
  }
  return routes
}

/**
 * Stream one analysis, moving to the next route when a provider fails before it
 * produced any token — a half-written answer from two models is worse than an
 * error, so a failure after the first delta is reported as-is.
 */
async function streamAnalysis(llm, candidates, basePrompt, hooks) {
  let lastFailure = null
  let truncated = false
  for (const route of candidates) {
    let text = ''
    let failure = null
    if (hooks.onRoute) hooks.onRoute(route)
    try {
      const stream = llm.stream(Object.assign({}, basePrompt, { provider: route.provider, model: route.model, signal: hooks.signal }))
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') {
          text += chunk.text
          if (hooks.onDelta) hooks.onDelta(chunk.text)
        } else if (chunk.type === 'finish' && chunk.reason !== undefined && chunk.reason !== null) {
          if (chunk.reason.kind === 'error') {
            const detail = chunk.reason.failure !== undefined && chunk.reason.failure !== null ? chunk.reason.failure : {}
            failure = { message: detail.message || '模型调用失败', code: detail.code || '', status: detail.status }
          } else if (chunk.reason.kind === 'max-tokens') {
            truncated = true
          }
        }
      }
    } catch (error) {
      failure = { message: error instanceof Error ? error.message : String(error), code: 'THROW', status: undefined }
    }
    if (failure === null) {
      workingRoute = { provider: route.provider, model: route.model, at: Date.now() }
      return { text, truncated, route, failure: null }
    }
    lastFailure = failure
    if (text !== '') return { text, truncated, route, failure }
  }
  return { text: '', truncated, route: null, failure: lastFailure }
}

/** Flash tape tagged with the boards and stocks it actually mentions. */
async function composeHotspot(limit, watchCodes) {
  const [heat, flash] = await Promise.all([fetchBoardHeat(limit), fetchNewsFlash(40)])
  const boards = heat.rows.map(row => ({ code: row.code, name: row.name }))
  const mentions = new Map()
  const tagged = flash.map(item => {
    const matched = []
    for (const board of boards) {
      if (board.name.length < 2) continue
      if (item.title.indexOf(board.name) !== -1) matched.push(board)
    }
    for (const board of matched) mentions.set(board.code, (mentions.get(board.code) || 0) + 1)
    return { ...item, boards: matched.slice(0, 3) }
  })
  const codes = [...new Set(tagged.flatMap(item => item.stocks))]
  const names = new Map()
  if (codes.length > 0) {
    const rows = await quotes(codes.slice(0, 20)).catch(() => [])
    for (const row of rows) names.set(row.code, row.name)
  }
  const withStocks = tagged.map(item => ({
    ...item,
    stocks: item.stocks.map(code => ({ code, name: names.get(code) || code })),
  }))
  const scored = scoreHotspots(heat.rows, mentions)
  recordHeat(scored)
  const ranked = scored.map(row => ({ ...row, heatDelta: heatDelta(row.code, row.current) }))

  // A headline that names a watched stock is worth an alert even if no sector
  // matched; the panel merges these into the intraday feed.
  const watch = new Set((watchCodes || []).filter(code => /^\d{6}$/.test(code)))
  let watchHits = []
  if (watch.size > 0) {
    const watchRows = await quotes([...watch].slice(0, 30)).catch(() => [])
    const byCode = new Map(watchRows.map(row => [row.code, row]))
    const named = watchRows.filter(row => typeof row.name === 'string' && row.name.length >= 2)
    watchHits = withStocks
      .filter(item => {
        if (item.stocks.some(stock => watch.has(stock.code))) return true
        return named.some(row => item.title.indexOf(row.name) !== -1)
      })
      .map(item => {
        const hit = item.stocks.find(stock => watch.has(stock.code))
        const matched = hit !== undefined ? byCode.get(hit.code) : named.find(row => item.title.indexOf(row.name) !== -1)
        return {
          at: item.at,
          time: item.time,
          title: item.title.slice(0, 80),
          url: item.url,
          code: matched !== undefined ? matched.code : '',
          name: matched !== undefined ? matched.name : '',
        }
      })
      .slice(0, 6)
  }
  return { asOf: Date.now(), stats: heat.stats, boards: ranked, flash: withStocks, watchHits }
}

/** Gather one sector's data and assemble the forecast call. */
async function prepareBoardForecast(hostCtx, body) {
  const llm = hostCtx.get('llm')
  if (llm === undefined || typeof llm.stream !== 'function') return { status: 503, error: '当前环境没有可用的大模型服务' }
  let selection = null
  try {
    const service = hostCtx.get('agentDefaultModel')
    selection = service !== undefined && typeof service.currentSelection === 'function' ? service.currentSelection() : null
  } catch {
    selection = null
  }
  if (selection === null || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
    return { status: 503, error: '还没有设置默认模型，请先在设置里选择一个模型' }
  }
  const code = String(body && body.code ? body.code : '').trim().toUpperCase()
  if (!/^BK\d{4}$/.test(code)) return { status: 400, error: '缺少有效的板块代码（BKxxxx）' }

  const [industry, concept, pools, flash, daily] = await Promise.all([
    fetchBoards('industry').catch(() => []),
    fetchBoards('concept').catch(() => []),
    fetchPools().catch(() => ({ upCodes: [], industryCounts: {}, industryMax: {}, upBoards: {} })),
    fetchNewsFlash(40).catch(() => []),
    fetchKline(`90.${code}`, 60, 'day').catch(() => []),
  ])
  const industryHit = industry.find(board => board.code === code)
  const conceptHit = concept.find(board => board.code === code)
  const row = industryHit || conceptHit
  if (row === undefined) return { status: 404, error: '没有找到该板块，可能已更名或下线' }
  const kind = industryHit !== undefined ? '行业' : '概念'
  const upCodes = new Set(pools.upCodes || [])
  let limitUp = null
  let boardMax = null
  if (kind === '行业') {
    limitUp = (pools.industryCounts || {})[row.name] === undefined ? 0 : pools.industryCounts[row.name]
    boardMax = (pools.industryMax || {})[row.name] === undefined ? null : pools.industryMax[row.name]
  } else {
    const members = await fetchBoardStocks(code, 200, 'f3').catch(() => ({ stocks: [] }))
    if (Array.isArray(members.stocks) && members.stocks.length > 0) {
      limitUp = members.stocks.filter(stock => upCodes.has(stock.code)).length
      let top = 0
      for (const stock of members.stocks) {
        const ladder = (pools.upBoards || {})[stock.code]
        if (typeof ladder === 'number' && ladder > top) top = ladder
      }
      boardMax = top > 0 ? top : null
    }
  }
  const stats = Array.isArray(daily) && daily.length >= 20 ? indicatorsOf(daily) : null
  let volatility = null
  if (stats !== null && Array.isArray(stats.bars) && stats.bars.length >= 21) {
    const closes = stats.bars.map(bar => bar.close).filter(value => Number.isFinite(value))
    if (closes.length >= 21) {
      const returns = []
      for (let index = closes.length - 20; index < closes.length; index += 1) {
        if (closes[index - 1] > 0) returns.push((closes[index] / closes[index - 1] - 1) * 100)
      }
      if (returns.length > 0) {
        const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length
        const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / returns.length
        volatility = Math.sqrt(variance)
      }
    }
  }
  const flow = await fetchMoneyFlow(`90.${code}`).catch(() => null)
  const flashHits = flash.filter(item => row.name !== '' && String(item.title || '').indexOf(row.name) !== -1).slice(0, 5)
  const board = { ...row, kind, limitUp, boardMax }
  const brief = buildBoardBrief({ board, stats, flow, flash: flashHits, market: marketPhase(), volatility })

  const question = typeof body.question === 'string' && body.question.trim() !== '' ? body.question.trim().slice(0, 400) : BOARD_QUESTION
  const history = Array.isArray(body.history)
    ? body.history
        .filter(item => item !== null && typeof item === 'object' && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string')
        .slice(-6)
        .map(item => ({ role: item.role, content: [{ type: 'text', text: String(item.content).slice(0, 3000) }] }))
    : []
  const messages = [{ role: 'user', content: [{ type: 'text', text: brief }] }].concat(history).concat([
    { role: 'user', content: [{ type: 'text', text: question }] },
  ])
  return {
    llm,
    selection,
    board: { code, name: row.name, kind },
    question,
    basePrompt: { system: BOARD_SYSTEM_PROMPT, messages, temperature: 0.35, maxTokens: 4800 },
    candidates: await candidateRoutes(llm, selection),
  }
}

function mountRoutes(hostCtx) {
  const routes = [
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/snapshot`,
      handler: routeHandler(async url => {
        const mode = url.searchParams.get('mode') === 'light' ? 'light' : 'full'
        const limit = Number(url.searchParams.get('limit')) || 8
        const rawHoldings = url.searchParams.get('holdings')
        const holdings =
          rawHoldings === null || rawHoldings.trim() === ''
            ? []
            : rawHoldings
                .split(',')
                .map(normalizeCode)
                .filter(code => code !== null)
                .slice(0, 30)
        return snapshot({ codes: queryCodes(url), holdings, mode, limit })
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/quote`,
      handler: routeHandler(async url => {
        const codes = queryCodes(url)
        const rows = await quotes(codes)
        return { asOf: Date.now(), market: marketPhase(), quotes: rows }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/sector`,
      handler: routeHandler(async url => {
        const kind = url.searchParams.get('kind') === 'concept' ? 'concept' : 'industry'
        const boards = await fetchBoards(kind)
        return { asOf: Date.now(), kind, boards: boards.slice(0, 30) }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/search`,
      handler: routeHandler(async url => {
        const keyword = (url.searchParams.get('q') || '').trim()
        if (keyword === '') return { asOf: Date.now(), items: [] }
        if (keyword.length > 30) return { asOf: Date.now(), items: [], error: '关键词过长' }
        return { asOf: Date.now(), items: await searchStocks(keyword) }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/detail`,
      handler: routeHandler(async url => {
        const rawSecid = (url.searchParams.get('secid') || '').trim()
        const indexSecid = /^\d\.\d{6}$/.test(rawSecid) ? rawSecid : null
        const code = normalizeCode(url.searchParams.get('code') || '') || (indexSecid === null ? null : indexSecid.slice(2))
        if (code === null) return { error: '缺少有效的 6 位证券代码' }
        const requested = url.searchParams.get('period') || 'day'
        const period = requested === 'trend' || requested === 'trend5' ? requested : PERIODS[requested] === undefined ? 'day' : requested
        const rawAdjust = url.searchParams.get('adjust')
        const adjustValue = rawAdjust === null || rawAdjust === '' ? 1 : Number(rawAdjust)
        const adjust = adjustValue === 0 || adjustValue === 2 ? adjustValue : 1
        const fresh = url.searchParams.get('fresh') === '1'
        const trading = marketPhase().trading
        const isTrend = period.startsWith('trend')
        const isIndex = url.searchParams.get('kind') === 'index'
        const limit = Math.min(400, Math.max(40, Number(url.searchParams.get('limit')) || (isTrend ? 0 : period.startsWith('m') ? 240 : 160)))
        const secid = indexSecid === null ? secidOf(code) : indexSecid
        const [quote, trend, bars] = await Promise.all([
          (isIndex ? quoteBySecid(secid) : quotes([code]).then(rows => rows.find(row => row.code === code) || null)).catch(() => null),
          isTrend ? fetchTrend(secid, period === 'trend5' ? 5 : 1).catch(() => null) : Promise.resolve(null),
          isTrend ? Promise.resolve([]) : fetchKline(secid, limit, period, adjust, fresh && trading).catch(() => []),
        ])
        const prevClose = trend !== null ? trend.prevClose : quote !== null && quote.prevClose !== null ? quote.prevClose : null
        const [stats, boards] = await Promise.all([
          fetchKline(secid, 160, 'day', 1, false)
            .then(daily => indicatorsOf(daily))
            .catch(() => null),
          isIndex ? Promise.resolve([]) : fetchStockBoards(secid).catch(() => []),
        ])
        return {
          asOf: Date.now(),
          code,
          secid,
          kind: isIndex ? 'index' : 'stock',
          period,
          adjust,
          fresh: fresh && trading,
          market: marketPhase(),
          quote,
          trend,
          limits: isTrend && !isIndex ? priceLimits(code, quote, prevClose) : null,
          volumeState:
            isIndex || quote === null
              ? null
              : volumeStateOf({ quote, stats, clock: clockNow(), limits: priceLimits(code, quote, prevClose) }),
          stats,
          barsStale: klineFallbackAge() < 3000,
          boards,
          bars: bars.map(bar => ({
            d: bar.date,
            o: bar.open,
            h: bar.high,
            l: bar.low,
            c: bar.close,
            v: bar.volume,
            a: bar.amount,
            p: bar.pct,
          })),
        }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/spark`,
      handler: routeHandler(async url => {
        const raw = url.searchParams.get('codes') || ''
        const codes = [...new Set(raw.split(',').map(normalizeCode).filter(code => code !== null))].slice(0, 60)
        if (codes.length === 0) return { asOf: Date.now(), sparks: {} }
        // A board page can ask for fifty shapes; four at a time keeps the quote
        // host happy and the cache still absorbs repeats.
        const pairs = await mapLimit(codes, 4, async code => [code, await fetchSpark(secidOf(code)).catch(() => null)])
        const sparks = {}
        for (const [code, spark] of pairs) if (spark !== null) sparks[code] = spark
        return { asOf: Date.now(), sparks }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/sector-trend`,
      handler: routeHandler(async url => {
        const today = clockNow().day
        const requested = (url.searchParams.get('date') || '').trim()
        const date = /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : today
        const codes = [...new Set(
          (url.searchParams.get('codes') || '')
            .split(',')
            .map(item => item.trim().toUpperCase())
            .filter(item => /^BK\d{4}$/.test(item)),
        )].slice(0, 60)
        // Today is fetched live and persisted; the same call backfills the four
        // sessions before it, so the store fills up the first time it is used.
        let fetchDays = 0
        if (date === today) {
          let targets = codes
          if (targets.length === 0) {
            // Rank of the day across both board families, so the chart can draw
            // the fifty strongest sectors in one pass.
            const [industry, concept] = await Promise.all([
              fetchBoards('industry').catch(() => []),
              fetchBoards('concept').catch(() => []),
            ])
            targets = industry
              .concat(concept)
              .filter(board => board.pct !== null && board.pct !== undefined && board.name !== '')
              .sort((a, b) => b.pct - a.pct)
              .slice(0, 50)
              .map(board => board.code)
          }
          // Backfill five sessions only when this board has no history yet; on a
          // normal refresh one session is enough and the payload is 5x smaller.
          const storedDates = listDates()
          const previousDate = storedDates.find(value => value < today)
          const previous = previousDate === undefined ? null : readDay(previousDate)
          const needsBackfill = previous === null || targets.some(code => previous.series[code] === undefined)
          fetchDays = needsBackfill ? 5 : 1
          const fetched = await mapLimit(targets, 6, async code => [code, await fetchBoardTrends(`90.${code}`, fetchDays).catch(() => null)])
          for (const [code, days] of fetched) {
            if (days === null) continue
            for (const day of days) mergeDay(day.date, [{ code, name: day.name, points: day.points }])
          }
        }
        const stored = readDay(date)
        const series = stored === null ? [] : Object.values(stored.series).map(entry => ({ code: entry.code, name: entry.name, points: entry.points }))
        return { asOf: Date.now(), date, today, dates: listDates(), series, stored: stored !== null, fetchDays }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/sector-list`,
      handler: routeHandler(async url => {
        const kind = url.searchParams.get('kind') === 'concept' ? 'concept' : 'industry'
        const boards = await fetchBoards(kind)
        return {
          asOf: Date.now(),
          kind,
          boards: boards
            .filter(board => board.name !== '')
            .map(board => ({
              code: board.code,
              name: board.name,
              label: board.name.replace(/[ⅠⅡⅢ]+$/, ''),
              pct: board.pct,
              mainNet: board.mainNet,
              ratio: board.ratio,
              up: board.up,
              down: board.down,
              leader: board.leader,
              leaderPct: board.leaderPct,
              volumeRatio: board.volumeRatio,
            })),
        }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/hotspot`,
      handler: routeHandler(async url => {
        const limit = Math.min(30, Math.max(8, Number(url.searchParams.get('limit')) || 20))
        const codes = (url.searchParams.get('codes') || '')
          .split(',')
          .map(item => item.trim())
          .filter(item => /^\d{6}$/.test(item))
          .slice(0, 30)
        return composeHotspot(limit, codes)
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/board-forecast`,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        try {
          const connection = hostCtx.get('connection')
          if (connection !== undefined && typeof connection.requestRejection === 'function') {
            const rejection = connection.requestRejection(request)
            if (rejection !== undefined && rejection !== null) {
              sendJson(response, 403, { error: '请求被主机拒绝' })
              return
            }
          }
        } catch {
          /* an older host without the gate keeps working */
        }
        let body = {}
        try {
          const chunks = []
          let size = 0
          for await (const chunk of request) {
            size += chunk.length
            if (size > 128 * 1024) {
              sendJson(response, 413, { error: '请求体过大' })
              return
            }
            chunks.push(chunk)
          }
          const raw = Buffer.concat(chunks).toString('utf8').trim()
          body = raw === '' ? {} : JSON.parse(raw)
        } catch {
          sendJson(response, 400, { error: '请求体不是合法 JSON' })
          return
        }
        let prepared = null
        try {
          prepared = await prepareBoardForecast(hostCtx, body)
        } catch (error) {
          sendJson(response, 500, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        if (prepared.error !== undefined) {
          sendJson(response, prepared.status || 400, { error: prepared.error })
          return
        }
        response.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        })
        const send = payload => {
          try {
            response.write(JSON.stringify(payload) + '\n')
          } catch {
            /* the client may be gone */
          }
        }
        const controller = new AbortController()
        const deadline = setTimeout(() => controller.abort(), 120_000)
        request.on('close', () => controller.abort())
        let announced = ''
        try {
          const result = await streamAnalysis(prepared.llm, prepared.candidates, prepared.basePrompt, {
            signal: controller.signal,
            onRoute: route => {
              const key = route.provider + '|' + route.model
              if (key === announced) return
              announced = key
              send({ type: 'meta', provider: route.provider, model: route.model, fallback: route.source !== 'default', board: prepared.board })
            },
            onDelta: text => send({ type: 'delta', text }),
          })
          if (result.text === '' && result.failure !== null) {
            send({
              type: 'error',
              message: '模型服务不可用：' + result.failure.message + '（已尝试 ' + prepared.candidates.length + ' 个路由，可在设置里更换默认模型）',
              code: result.failure.code,
            })
          } else if (result.text.trim() === '') {
            send({ type: 'error', message: '模型没有返回正文（可能推理占用过多 token），请重试一次。' })
          } else {
            const isFollowUp = prepared.question !== BOARD_QUESTION
            send({ type: 'done', truncated: result.truncated, parsed: isFollowUp ? null : parseForecast(result.text) })
          }
        } catch (error) {
          send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        } finally {
          clearTimeout(deadline)
          response.end()
        }
      },
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/analyze`,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        // Same gate the host puts in front of its own API; spending model tokens
        // should not be open to anything that can reach the port.
        try {
          const connection = hostCtx.get('connection')
          if (connection !== undefined && typeof connection.requestRejection === 'function') {
            const rejection = connection.requestRejection(request)
            if (rejection !== undefined && rejection !== null) {
              sendJson(response, 403, { error: '请求被主机拒绝' })
              return
            }
          }
        } catch {
          /* an older host without the gate keeps working */
        }

        let body = {}
        try {
          const chunks = []
          let size = 0
          for await (const chunk of request) {
            size += chunk.length
            if (size > 256 * 1024) {
              sendJson(response, 413, { error: '请求体过大' })
              return
            }
            chunks.push(chunk)
          }
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        } catch {
          sendJson(response, 400, { error: '请求体不是合法 JSON' })
          return
        }

        const prepared = await prepareAnalysis(hostCtx, body)
        if (prepared.error !== undefined) {
          sendJson(response, prepared.status || 400, { error: prepared.error })
          return
        }
        const { llm, selection, question, basePrompt, candidates } = prepared

        response.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        })
        const send = payload => {
          try {
            response.write(JSON.stringify(payload) + '\n')
          } catch {
            /* the client may be gone */
          }
        }
        const controller = new AbortController()
        const deadline = setTimeout(() => controller.abort(), 120_000)
        request.on('close', () => controller.abort())
        let announced = ''
        try {
          const result = await streamAnalysis(llm, candidates, basePrompt, {
            signal: controller.signal,
            onRoute: route => {
              const key = route.provider + '|' + route.model
              if (key === announced) return
              announced = key
              send({ type: 'meta', provider: route.provider, model: route.model, fallback: route.source !== 'default' })
            },
            onDelta: text => send({ type: 'delta', text }),
          })
          if (result.text === '' && result.failure !== null) {
            send({
              type: 'error',
              message: '模型服务不可用：' + result.failure.message + '（已尝试 ' + candidates.length + ' 个路由，可在设置里更换默认模型）',
              code: result.failure.code,
            })
          } else {
            const isFollowUp = question !== ANALYSIS_QUESTION
            send({
              type: 'done',
              truncated: result.truncated,
              parsed: isFollowUp ? null : parseAnalysis(result.text),
            })
          }
        } catch (error) {
          send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        } finally {
          clearTimeout(deadline)
          response.end()
        }
      },
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/news`,
      handler: routeHandler(async url => {
        const code = normalizeCode(url.searchParams.get('code') || '')
        if (code === null) return { error: '缺少有效的 6 位证券代码' }
        const name = (url.searchParams.get('name') || '').trim().slice(0, 16)
        const [news, announcements] = await Promise.all([
          name === '' ? Promise.resolve([]) : fetchNews(name, 8).catch(() => []),
          fetchAnnouncements(code, 6).catch(() => []),
        ])
        return { asOf: Date.now(), code, news, announcements }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/flow`,
      handler: routeHandler(async url => {
        const rawSecid = (url.searchParams.get('secid') || '').trim()
        const indexSecid = /^\d\.\d{6}$/.test(rawSecid) ? rawSecid : null
        const code = normalizeCode(url.searchParams.get('code') || '')
        if (code === null && indexSecid === null) return { error: '缺少证券代码' }
        const secid = indexSecid === null ? secidOf(code) : indexSecid
        const flow = await fetchMoneyFlow(secid)
        return { asOf: Date.now(), code: code || secid.slice(2), secid, flow }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/board`,
      handler: routeHandler(async url => {
        const code = (url.searchParams.get('code') || '').trim().toUpperCase()
        if (!/^BK\d{4}$/.test(code)) return { error: '缺少有效的板块代码' }
        const requestedSort = url.searchParams.get('sort') || 'f3'
        const sort = ['f3', 'f62', 'f10', 'f8', 'f22', 'f20'].indexOf(requestedSort) === -1 ? 'f3' : requestedSort
        const limit = Math.min(100, Math.max(10, Number(url.searchParams.get('limit')) || 50))
        const result = await fetchBoardStocks(code, limit, sort)
        return {
          asOf: Date.now(),
          code,
          sort,
          total: result.total,
          stocks: result.stocks,
          note: result.stocks.length === 0 ? 'no-constituents' : 'ok',
        }
      }),
    }),
    hostCtx.webServer.register({
      kind: 'exact',
      path: `${API}/strategies`,
      handler: routeHandler(async () => ({ asOf: Date.now(), strategies: describeStrategies() })),
    }),
  ]
  return () => {
    for (const dispose of routes) dispose()
  }
}

function toolText(action, payload) {
  if (action === 'strategy') {
    const lines = ['A股多策略信号库（每个标签由实时行情计算）：']
    for (const strategy of STRATEGIES) {
      lines.push(`- ${strategy.name}（${strategy.family}）：${strategy.desc}`)
    }
    lines.push('提示：标签只说明规则命中，不构成投资建议。')
    return lines.join('\n')
  }
  return summarize(payload)
}

function mountTool(hostCtx) {
  return hostCtx.tools.register({
    name: TOOL,
    description:
      'A股实时盯盘与多策略选股。抓取公开行情计算指数、涨跌家数、涨停/炸板情绪、行业与概念板块轮动，并按均线趋势、放量突破、动量、主力资金、超跌反弹、涨停接力、低估值等策略给个股打分与推荐。返回中文摘要。params: action=overview|quote|recommend|strategy|board|analyze, codes=6位股票代码数组, code=个股代码(analyze), board=板块代码或名称, limit=推荐数量。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['overview', 'quote', 'recommend', 'strategy', 'board', 'analyze', 'diagnose', 'hotspot', 'forecast'],
          description: 'overview=全市场概览, quote=指定代码行情, recommend=板块与个股推荐, strategy=策略说明, board=某板块成分股, analyze=AI 多维上涨空间分析, diagnose=检查当前模型是否可用（AI 面板报错时用）, hotspot=当前市场热点与板块前瞻, forecast=用 AI 推演某个板块未来 1/3/5 日走势（需 board）',
        },
        code: {
          type: 'string',
          description: '6 位股票代码，仅 action=analyze 时使用',
        },
        name: {
          type: 'string',
          description: '股票名称，仅 action=analyze 时用于检索新闻',
        },
        board: {
          type: 'string',
          description: '板块代码（如 BK0459）或板块名称（如 印制电路板），仅 action=board 时使用',
        },
        codes: {
          type: 'array',
          items: { type: 'string' },
          description: '6 位 A 股代码，例如 ["600519","300750"]；省略则用默认自选',
        },
        limit: { type: 'integer', description: '推荐个股数量，3-20，默认 8' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const text = value && typeof value === 'object' && typeof value.summary === 'string' ? value.summary : JSON.stringify(value)
        return [{ type: 'text', text }]
      },
    },
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const action = typeof input.action === 'string' ? input.action : 'overview'
      if (action === 'strategy') {
        return { summary: toolText('strategy'), strategies: describeStrategies() }
      }
      if (action === 'hotspot') {
        const watch = Array.isArray(input.codes) ? input.codes.filter(code => /^\d{6}$/.test(String(code))).slice(0, 30) : []
        const spot = await composeHotspot(20, watch)
        const label = { core: '核心热点', next: '接棒候选', fading: '高位退潮', idle: '蛰伏' }
        const hot = spot.boards.slice(0, 6)
        const next = spot.boards
          .filter(row => row.quadrant === 'next' || row.quadrant === 'core')
          .sort((a, b) => b.forward - a.forward)
          .slice(0, 5)
        const lines = [
          '【' + clockNow().time + ' 热点雷达】涨停 ' + spot.stats.limitUp + ' / 跌停 ' + spot.stats.limitDown + ' / 炸板率 ' + Math.round(spot.stats.brokenRate * 1000) / 10 + '%',
          '当前最热：',
        ]
        for (const row of hot) {
          lines.push(
            '- ' + row.name + '（' + row.kind + '）' + (row.pct === null ? '—' : row.pct.toFixed(2) + '%') +
              ' 涨停' + (row.limitUp === null ? '—' : row.limitUp) +
              ' 主力' + (row.mainNet === null ? '—' : (row.mainNet / 1e8).toFixed(1) + '亿') +
              ' 热度' + row.current + ' 前瞻' + row.forward + ' · ' + label[row.quadrant],
          )
        }
        lines.push('接下来有空间：')
        for (const row of next) {
          lines.push(
            '- ' + row.name + ' 前瞻' + row.forward + '（资金占比' + (row.flowRatio === null ? '—' : row.flowRatio.toFixed(1) + '%') +
              ' 量比' + (row.volumeRatio === null ? '—' : row.volumeRatio) +
              ' 20日位置' + (row.position20 === null ? '—' : Math.round(row.position20 * 100) + '%') + '）',
          )
        }
        if (spot.watchHits.length > 0) {
          lines.push('命中自选：')
          for (const hit of spot.watchHits.slice(0, 4)) lines.push('- ' + hit.time + ' ' + (hit.name || '') + '｜' + hit.title.slice(0, 40))
        }
        const flash = spot.flash.slice(0, 4)
        if (flash.length > 0) {
          lines.push('消息面：')
          for (const item of flash) {
            const tags = item.boards.map(board => '[' + board.name + ']').join('')
            lines.push('- ' + item.time + ' ' + item.title.slice(0, 42) + (tags === '' ? '' : ' ' + tags))
          }
        }
        lines.push('热度=已发生的涨幅/资金/涨停/宽度/消息；前瞻=资金领先、量能抬升、消息加速、低位与五日拐头。仅为规则计算，不构成投资建议。')
        return { summary: lines.join('\n'), hotspot: spot }
      }
      if (action === 'diagnose') {
        const llm = hostCtx.get('llm')
        let selection = null
        try {
          const service = hostCtx.get('agentDefaultModel')
          selection = service !== undefined && typeof service.currentSelection === 'function' ? service.currentSelection() : null
        } catch {
          selection = null
        }
        const lines = ['模型：' + (selection !== null && selection !== undefined ? selection.provider + ' / ' + selection.model : '未设置默认模型')]
        if (llm === undefined || typeof llm.stream !== 'function') {
          lines.push('llm 服务不可用')
          return { summary: lines.join('\n') }
        }
        if (selection === null || selection === undefined) return { summary: lines.join('\n') }
        const seen = []
        try {
          const stream = llm.stream({
            provider: selection.provider,
            model: selection.model,
            messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字母：OK' }] }],
            maxTokens: 32,
            temperature: 0,
          })
          for await (const chunk of stream) {
            if (chunk.type === 'text-delta') {
              seen.push('text:' + String(chunk.text).slice(0, 20))
            } else if (chunk.type === 'finish') {
              const reason = chunk.reason !== undefined && chunk.reason !== null ? chunk.reason : {}
              if (reason.kind === 'error') {
                const failure = reason.failure !== undefined && reason.failure !== null ? reason.failure : {}
                seen.push('error[' + (failure.code || '?') + '/' + (failure.status === undefined ? '-' : failure.status) + ']: ' + (failure.message || '?'))
              } else {
                seen.push('finish:' + reason.kind)
              }
            } else {
              seen.push(chunk.type)
            }
          }
        } catch (error) {
          seen.push('throw: ' + (error instanceof Error ? error.message : String(error)))
        }
        lines.push('chunks：' + (seen.length === 0 ? '（空）' : seen.join(' / ')))
        let providers = []
        try {
          const listed = typeof llm.listProviders === 'function' ? llm.listProviders() : []
          providers = Array.isArray(listed) ? listed.map(item => item.id) : []
          lines.push('providers：' + (providers.length === 0 ? '不可枚举' : providers.join(', ')))
        } catch (error) {
          lines.push('providers 枚举失败：' + (error instanceof Error ? error.message : String(error)))
        }
        for (const provider of providers) {
          let modelId = ''
          try {
            const models = typeof llm.listModels === 'function' ? await llm.listModels(provider) : []
            modelId = Array.isArray(models) && models.length > 0 ? models[0].id : ''
          } catch (error) {
            lines.push('· ' + provider + '：listModels 失败（' + (error instanceof Error ? error.message : String(error)) + '）')
            continue
          }
          if (modelId === '') {
            lines.push('· ' + provider + '：没有可用模型')
            continue
          }
          const probe = []
          try {
            for await (const chunk of llm.stream({
              provider,
              model: modelId,
              messages: [{ role: 'user', content: [{ type: 'text', text: '回复两个字母：OK' }] }],
              maxTokens: 16,
              temperature: 0,
            })) {
              if (chunk.type === 'text-delta') probe.push('text')
              else if (chunk.type === 'finish') {
                const reason = chunk.reason !== undefined && chunk.reason !== null ? chunk.reason : {}
                if (reason.kind === 'error') {
                  const failure = reason.failure !== undefined && reason.failure !== null ? reason.failure : {}
                  probe.push('error[' + (failure.code || '?') + '] ' + (failure.message || '?'))
                } else {
                  probe.push(reason.kind)
                }
              }
            }
          } catch (error) {
            probe.push('throw ' + (error instanceof Error ? error.message : String(error)))
          }
          lines.push('· ' + provider + ' / ' + modelId + '：' + (probe.length === 0 ? '（空）' : probe.filter(item => item !== 'text').join(', ') || 'ok'))
        }
        return { summary: lines.join('\n') }
      }
      if (action === 'analyze') {
        const prepared = await prepareAnalysis(hostCtx, {
          code: typeof input.code === 'string' ? input.code : Array.isArray(input.codes) && input.codes.length > 0 ? input.codes[0] : '',
          name: typeof input.name === 'string' ? input.name : '',
        })
        if (prepared.error !== undefined) return { summary: prepared.error }
        const result = await streamAnalysis(prepared.llm, prepared.candidates, prepared.basePrompt, {})
        if (result.text === '' && result.failure !== null) {
          return { summary: '分析失败：' + result.failure.message + (result.failure.code ? '（' + result.failure.code + '）' : '') + '。可用 diagnose 检查模型连通性。' }
        }
        const text = result.text
        const parsed = parseAnalysis(text)
        if (parsed === null) return { summary: text, analysis: null }
        const lines = [
          (parsed.summary || '') + '（' + (parsed.verdict || '—') + '，置信度 ' + (parsed.confidence || '—') + '）',
        ]
        for (const dimension of Array.isArray(parsed.dimensions) ? parsed.dimensions : []) {
          lines.push('- ' + (dimension.label || dimension.id || '') + ' ' + (dimension.score === undefined ? '—' : dimension.score) + ' 分 · ' + (dimension.verdict || '') + '：' + (dimension.reason || '') + (dimension.risk ? '（风险：' + dimension.risk + '）' : ''))
        }
        if (parsed.levels !== undefined && parsed.levels !== null) {
          lines.push('支撑 ' + (parsed.levels.support === null || parsed.levels.support === undefined ? '—' : parsed.levels.support) + ' / 压力 ' + (parsed.levels.resistance === null || parsed.levels.resistance === undefined ? '—' : parsed.levels.resistance) + ' / 目标 ' + (parsed.levels.target || '—'))
        }
        lines.push('以上为模型基于公开行情数据的推演，不构成投资建议。')
        return { summary: lines.join('\n'), analysis: parsed }
      }
      if (action === 'forecast') {
        const target = typeof input.board === 'string' ? input.board.trim() : ''
        if (target === '') return { summary: '请提供板块代码（BK0459）或板块名称。' }
        let code = /^BK\d{4}$/i.test(target) ? target.toUpperCase() : null
        if (code === null) {
          const boards = [...(await fetchBoards('industry')), ...(await fetchBoards('concept'))]
          const hit = boards.find(board => board.name === target || board.label === target)
          if (hit !== undefined) code = hit.code
        }
        if (code === null) return { summary: '没有找到板块「' + target + '」。' }
        const prepared = await prepareBoardForecast(hostCtx, { code, question: typeof input.question === 'string' ? input.question : '' })
        if (prepared.error !== undefined) return { summary: prepared.error }
        const result = await streamAnalysis(prepared.llm, prepared.candidates, prepared.basePrompt, {})
        if (result.text === '' && result.failure !== null) {
          return { summary: '推演失败：' + result.failure.message + (result.failure.code ? '（' + result.failure.code + '）' : '') }
        }
        if (result.text.trim() === '') {
          return { summary: '模型没有返回正文（可能推理占用过多 token），请重试一次。' }
        }
        const parsed = parseForecast(result.text)
        if (parsed === null) return { summary: result.text }
        const lines = ['【板块推演】' + prepared.board.name + '（' + prepared.board.code + '，' + prepared.board.kind + '）']
        lines.push((parsed.summary || '') + '（' + (parsed.verdict || parsed.confidence || '—') + '）')
        const direction = parsed.direction || {}
        lines.push('方向概率：涨 ' + (direction.up === undefined ? '—' : direction.up) + ' / 平 ' + (direction.flat === undefined ? '—' : direction.flat) + ' / 跌 ' + (direction.down === undefined ? '—' : direction.down))
        const expected = parsed.expected || {}
        lines.push('3 日区间：' + (expected.low === undefined ? '—' : expected.low) + '% ~ ' + (expected.high === undefined ? '—' : expected.high) + '%' + (parsed.confidence ? '　置信度 ' + parsed.confidence : ''))
        for (const item of Array.isArray(parsed.horizons) ? parsed.horizons : []) {
          lines.push('· ' + (item.label || '') + ' ' + (item.bias || '') + ' ' + (item.prob === undefined ? '—' : item.prob) + '%')
        }
        for (const dimension of Array.isArray(parsed.dimensions) ? parsed.dimensions : []) {
          lines.push('- ' + (dimension.label || dimension.id || '') + ' ' + (dimension.score === undefined ? '—' : dimension.score) + ' 分 · ' + (dimension.verdict || '') + '：' + (dimension.reason || '') + (dimension.risk ? '（风险：' + dimension.risk + '）' : ''))
        }
        const levels = parsed.levels || {}
        lines.push('支撑 ' + (levels.support === undefined ? '—' : levels.support) + ' / 压力 ' + (levels.resistance === undefined ? '—' : levels.resistance) + (levels.trigger ? '　触发：' + levels.trigger : '') + (levels.invalidate === undefined ? '' : '　失效 ' + levels.invalidate))
        for (const item of Array.isArray(parsed.quant) ? parsed.quant : []) {
          lines.push('· 量化口径 ' + (item.name || '') + ' ' + (item.value || '') + ' ' + (item.read || ''))
        }
        if (parsed.playbook) lines.push('打法：' + parsed.playbook)
        lines.push('以上为模型基于公开行情与规则的推演，不构成投资建议。')
        return { summary: lines.join('\n'), forecast: parsed }
      }
      if (action === 'board') {
        const target = typeof input.board === 'string' ? input.board.trim() : ''
        if (target === '') return { summary: '请提供板块代码（BK0459）或板块名称。' }
        let code = /^BK\d{4}$/i.test(target) ? target.toUpperCase() : null
        let title = target
        if (code === null) {
          const boards = [...(await fetchBoards('industry')), ...(await fetchBoards('concept'))]
          const hit = boards.find(board => board.name === target || board.label === target)
          if (hit !== undefined) {
            code = hit.code
            title = hit.label || hit.name
          }
        }
        if (code === null) return { summary: '没有找到板块「' + target + '」，可先用 overview 查看板块榜。' }
        const result = await fetchBoardStocks(code, 20, 'f3')
        const lines = ['板块 ' + title + '（' + code + '）成分股 ' + result.total + ' 只，按涨幅前 20：']
        for (const stock of result.stocks) {
          lines.push(
            '- ' + stock.code + ' ' + stock.name + ' ' + (stock.price === null ? '—' : stock.price) + ' (' + (stock.pct === null ? '—' : stock.pct + '%') + ') 量比' + (stock.volRatio === null ? '—' : stock.volRatio) + ' 主力' + (stock.mainNet === null ? '—' : (stock.mainNet / 1e8).toFixed(2) + '亿'),
          )
        }
        lines.push('提示：仅为行情与规则计算结果，不构成投资建议。')
        return { summary: lines.join('\n'), board: { code, name: title, total: result.total }, stocks: result.stocks }
      }
      const codes = Array.isArray(input.codes) ? input.codes.filter(code => typeof code === 'string') : DEFAULT_WATCH
      const limit = typeof input.limit === 'number' ? input.limit : 8
      if (action === 'quote') {
        const payload = await snapshot({ codes, mode: 'light', limit })
        return { summary: payload.watchlist.length === 0 ? '未取到行情，请确认股票代码。' : summarize({ ...payload, indices: [] }), quotes: payload.watchlist }
      }
      if (action === 'recommend') {
        const payload = await snapshot({ codes, mode: 'full', limit })
        return { summary: summarize(payload), picks: payload.picks, sectors: payload.sectors, sentiment: payload.sentiment }
      }
      const payload = await snapshot({ codes, mode: 'full', limit })
      return { summary: summarize(payload), market: payload.market, sentiment: payload.sentiment, picks: payload.picks }
    },
  })
}

export function apply(ctx) {
  ctx.inject(['webServer'], hostCtx => {
    hostCtx.effect(() => mountRoutes(hostCtx), 'ashare-radar: http routes')
  })
  ctx.inject(['tools'], hostCtx => {
    hostCtx.effect(() => mountTool(hostCtx), 'ashare-radar: tool')
  })
}

export { TAG_TEXT }
