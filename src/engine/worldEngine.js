// worldEngine.js — 基于真实数据(世界银行最新年份)的全球人口实时推演引擎
// 数据来源: World Bank SP.POP.TOTL / SP.DYN.CBRT.IN / SP.DYN.CDRT.IN (各国最新值)
import WB from '../data/worldBankData.json'

const SEC_PER_YEAR = 31557600 // 365.25 天
const MS_PER_DAY = 86400000

// 世界银行 SP.POP.TOTL 为年中估计: 基数对应数据年份的 7 月 1 日。
// 用 UTC, 各时区访客同一时刻看到同一个世界人口。
const midYear = (year) => Date.UTC(year, 6, 1)

// 未注明年份的兜底地区按数据集最新年份处理
const LATEST_POP_YEAR = Math.max(...Object.values(WB).map((d) => d.populationYear))

// 出生/死亡率的最新年份(世界银行通常比人口晚发布), 供界面文案标注
export const RATE_YEAR = Math.max(...Object.values(WB).map((d) => d.rateYear || 0))

// Natural Earth 代码 -> 世界银行代码
const ISO3_ALIAS = { KOS: 'XKX' }

// 中文显示名覆盖(Natural Earth 的 NAME_ZH 为官方全称,过长)
const NAME_OVERRIDES = {
  CHN: { zh: '中国' },
  KOR: { zh: '韩国' },
  PRK: { zh: '朝鲜' },
}

// 兜底名单排除: 无常住人口的地区, 不参与出生/死亡推演
const FALLBACK_EXCLUDE = new Set(['ATA'])

// 已发布的权威年度估计(用于死亡原因与参考事实, 见 README 数据来源)
// WHO Global Health Estimates / UN IGME / UNAIDS / UNODC 等
export const DEATH_CAUSES = [
  { key: 'cardio', annual: 17900000, zh: '心血管疾病', en: 'Cardiovascular diseases', ja: '心血管疾患' },
  { key: 'cancer', annual: 9700000, zh: '癌症', en: 'Cancer', ja: 'がん' },
  { key: 'smoking', annual: 8700000, zh: '烟草相关疾病', en: 'Tobacco-related', ja: 'タバコ関連疾患' },
  { key: 'resp', annual: 4100000, zh: '慢性呼吸系统疾病', en: 'Chronic respiratory', ja: '慢性呼吸器疾患' },
  { key: 'under5', annual: 4900000, zh: '5岁以下儿童死亡', en: 'Children under 5', ja: '5歳未満児の死亡' },
  { key: 'alcohol', annual: 2600000, zh: '酒精相关疾病', en: 'Alcohol-related', ja: 'アルコール関連' },
  { key: 'road', annual: 1190000, zh: '道路交通事故', en: 'Road traffic accidents', ja: '道路交通事故' },
  { key: 'suicide', annual: 720000, zh: '自杀', en: 'Suicide', ja: '自殺' },
  { key: 'hiv', annual: 630000, zh: '艾滋病', en: 'HIV/AIDS', ja: 'エイズ' },
  { key: 'malaria', annual: 620000, zh: '疟疾', en: 'Malaria', ja: 'マラリア' },
  { key: 'maternal', annual: 260000, zh: '分娩期母亲死亡', en: 'Maternal deaths', ja: '妊産婦死亡' },
  { key: 'flu', annual: 400000, zh: '季节性流感', en: 'Seasonal influenza', ja: '季節性インフルエンザ' },
]

export const REFERENCE_FACTS = {
  cigarettesPerYear: 5700000000000, // ≈5.7万亿支/年(行业估计)
  illegalDrugsUSDPerYear: 500000000000, // ≈$5000亿/年(UNODC 估算)
}

function buildCountries() {
  const map = {}
  for (const [iso3, d] of Object.entries(WB)) {
    map[iso3] = {
      iso3,
      nameZh: null,
      nameEn: null,
      nameJa: null,
      population: d.population,
      populationYear: d.populationYear,
      birthRate: d.birthRate, // ‰/年
      deathRate: d.deathRate, // ‰/年
      rateYear: d.rateYear,
      birthsPerSec: (d.population * (d.birthRate || 0) / 1000) / SEC_PER_YEAR,
      deathsPerSec: (d.population * (d.deathRate || 0) / 1000) / SEC_PER_YEAR,
    }
  }
  return map
}

export function bboxOf(geometry) {
  let minX = 180, minY = 90, maxX = -180, maxY = -90
  const walk = (arr) => {
    if (typeof arr[0] === 'number') {
      if (arr[0] < minX) minX = arr[0]
      if (arr[0] > maxX) maxX = arr[0]
      if (arr[1] < minY) minY = arr[1]
      if (arr[1] > maxY) maxY = arr[1]
      return
    }
    for (const a of arr) walk(a)
  }
  walk(geometry.coordinates)
  return [minX, minY, maxX, maxY]
}

export function pointInRing(ring, x, y) {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1]
    const xj = ring[j][0], yj = ring[j][1]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside
    }
  }
  return inside
}

export function pointInGeometry(geometry, x, y) {
  const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
  for (const poly of polys) {
    if (!pointInRing(poly[0], x, y)) continue
    let inHole = false
    for (let h = 1; h < poly.length; h++) {
      if (pointInRing(poly[h], x, y)) { inHole = true; break }
    }
    if (!inHole) return true
  }
  return false
}

// Box-Muller 高斯噪声
function gauss(sigma) {
  const u = 1 - Math.random()
  const v = Math.random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * sigma
}

export class WorldEngine {
  constructor() {
    this.countries = buildCountries()
    this.features = []
    this.featureByIso = new Map()
    this._timer = null
    this._listeners = new Set()
    this._pulseHandlers = new Set()
    this._lastNotify = 0
    this._accB = 0
    this._accD = 0
    this._lastBInt = 0
    this._lastDInt = 0
    this._lastT = 0
    this._cur = null
    this._placesByIso = new Map()
    this._series = null
    this._viewYear = null
    this._worldPopOverride = null
    const n = new Date()
    this.yearStart = new Date(n.getFullYear(), 0, 1).getTime()
    this.dayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()
    this._recomputeWorld()
    this._liveBPS = this.birthsPerSec
    this._liveDPS = this.deathsPerSec
  }

  _recomputeWorld() {
    let pop = 0, bps = 0, dps = 0, popAtRef = 0
    const refTime = midYear(LATEST_POP_YEAR)
    const list = []
    for (const c of Object.values(this.countries)) {
      pop += c.population
      bps += c.birthsPerSec
      dps += c.deathsPerSec
      // 各国基数年份可能不同, 先按净增速率统一推到同一参考时刻
      popAtRef += c.population
        + (c.birthsPerSec - c.deathsPerSec) * (refTime - midYear(c.populationYear ?? LATEST_POP_YEAR)) / 1000
      list.push(c)
    }
    this.worldPopulation = pop // 各国基数之和(未推演), 用于占比
    this._popRefTime = refTime
    this._popAtRef = popAtRef
    this.birthsPerSec = bps
    this.deathsPerSec = dps
    this.netPerSec = bps - dps
    this.avgBirthRate = (bps * SEC_PER_YEAR / pop) * 1000
    this.avgDeathRate = (dps * SEC_PER_YEAR / pop) * 1000
    list.sort((a, b) => b.population - a.population)
    list.forEach((c, i) => { c.rank = i + 1 })
    this._isoList = list.map((c) => c.iso3)
    this._cumB = []
    this._cumD = []
    let ab = 0, ad = 0
    for (const c of list) {
      ab += c.birthsPerSec
      this._cumB.push(ab)
      ad += c.deathsPerSec
      this._cumD.push(ad)
    }
    this._totalB = ab
    this._totalD = ad
  }

  // 注入 GeoJSON 要素: 建 ISO3 映射 / 包围盒 / 标注点 / 中文名
  setFeatures(features) {
    this.features = features
    for (const f of features) {
      const p = f.properties || {}
      let iso3 = p.ISO_A3_EH && p.ISO_A3_EH !== '-99' ? p.ISO_A3_EH : p.ADM0_A3
      iso3 = ISO3_ALIAS[iso3] || iso3
      f.__iso3 = iso3
      f.__bbox = bboxOf(f.geometry)
      f.__labelLat = typeof p.LABEL_Y === 'number' ? p.LABEL_Y : (f.__bbox[1] + f.__bbox[3]) / 2
      f.__labelLng = typeof p.LABEL_X === 'number' ? p.LABEL_X : (f.__bbox[0] + f.__bbox[2]) / 2
      const ov = NAME_OVERRIDES[iso3]
      const zh = ov?.zh || p.NAME_ZH || p.NAME
      const en = p.NAME || p.ADMIN
      const ja = p.NAME_JA || p.NAME
      const c = this.countries[iso3]
      if (!c) {
        if (FALLBACK_EXCLUDE.has(iso3)) continue
        // 世界银行未覆盖的地区(如台湾地区/索马里兰等): 用 NE 人口估计 + 世界平均率
        const pop = p.POP_EST || 500000
        this.countries[iso3] = {
          iso3, nameZh: zh, nameEn: en, nameJa: ja,
          population: pop,
          populationYear: null,
          birthRate: this.avgBirthRate, deathRate: this.avgDeathRate,
          rateYear: null,
          birthsPerSec: (pop / 1000) * this.avgBirthRate / SEC_PER_YEAR,
          deathsPerSec: (pop / 1000) * this.avgDeathRate / SEC_PER_YEAR,
        }
      } else {
        c.nameZh = zh
        c.nameEn = en
        c.nameJa = ja
      }
    }
    this._recomputeWorld()
    this.featureByIso = new Map(features.map((f) => [f.__iso3, f]))
  }

  countryName(iso3, lang = 'zh') {
    const c = this.countries[iso3]
    if (!c) return iso3
    if (lang === 'zh') return c.nameZh || c.nameEn || iso3
    if (lang === 'ja') return c.nameJa || c.nameEn || iso3
    return c.nameEn || c.nameZh || iso3
  }

  // 注入城市点位([iso3, lng, lat, pop]): 脉冲落点向真实人口聚拢
  setPlaces(list) {
    const byIso = new Map()
    for (const [iso, lng, lat, pop] of list || []) {
      let bucket = byIso.get(iso)
      if (!bucket) {
        bucket = { items: [], cum: [], total: 0 }
        byIso.set(iso, bucket)
      }
      bucket.items.push([lng, lat, pop])
      bucket.total += pop
      bucket.cum.push(bucket.total)
    }
    this._placesByIso = byIso
  }

  // 注入 UN 历史序列({ISO3: {p|b|d: [[year, val]...]}}): 时间轴回放数据
  setSeries(data) {
    this._series = data || null
  }

  seriesRange() {
    let lo = Infinity
    let hi = -Infinity
    for (const rec of Object.values(this._series || {})) {
      for (const kind of ['p', 'b', 'd']) {
        const arr = rec[kind]
        if (arr && arr.length) {
          lo = Math.min(lo, arr[0][0])
          hi = Math.max(hi, arr[arr.length - 1][0])
        }
      }
    }
    return lo === Infinity ? null : [lo, hi]
  }

  _seriesAt(iso3, kind, year) {
    const arr = this._series?.[iso3]?.[kind]
    if (!arr || !arr.length) return null
    if (year <= arr[0][0]) return arr[0][1]
    const last = arr[arr.length - 1]
    if (year >= last[0]) return last[1]
    for (let i = 1; i < arr.length; i++) {
      const y1 = arr[i][0]
      if (y1 >= year) {
        const y0 = arr[i - 1][0]
        const v0 = arr[i - 1][1]
        return v0 + (arr[i][1] - v0) * ((year - y0) / (y1 - y0 || 1))
      }
    }
    return last[1]
  }

  // null = 实时推演; 数字 = 回放指定年份(需先 setSeries 注入序列)
  setViewYear(year) {
    const y = year == null || !this._series ? null : Math.round(year)
    if (y === this._viewYear) return
    this._viewYear = y
    this._applyModeRates()
  }

  _applyModeRates() {
    const live = this._viewYear == null
    let popSum = 0
    for (const c of Object.values(this.countries)) {
      if (live) {
        c.birthsPerSec = (c.population * (c.birthRate || 0) / 1000) / SEC_PER_YEAR
        c.deathsPerSec = (c.population * (c.deathRate || 0) / 1000) / SEC_PER_YEAR
        popSum += c.population
      } else {
        const p = this._seriesAt(c.iso3, 'p', this._viewYear)
        if (p != null) {
          popSum += p
          const cbr = this._seriesAt(c.iso3, 'b', this._viewYear)
          const cdr = this._seriesAt(c.iso3, 'd', this._viewYear)
          c.birthsPerSec = p * (cbr ?? 0) / 1000 / SEC_PER_YEAR
          c.deathsPerSec = p * (cdr ?? 0) / 1000 / SEC_PER_YEAR
        }
        // 序列未覆盖的地区: 保留实时速率, 不计入回放总人口
      }
    }
    this._worldPopOverride = live ? null : Math.round(popSum)
    this._recomputeWorld()
    if (live) {
      // 会话计数始终基于实时速率
      this._liveBPS = this.birthsPerSec
      this._liveDPS = this.deathsPerSec
    }
    this._tick()
    for (const fn of this._listeners) {
      try { fn(this._cur) } catch { /* listener error ignored */ }
    }
  }

  _pick(list, cum, total) {
    const r = Math.random() * total
    let lo = 0, hi = cum.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cum[mid] < r) lo = mid + 1
      else hi = mid
    }
    return list[lo]
  }

  pickBirthCountry() { return this._pick(this._isoList, this._cumB, this._totalB) }
  pickDeathCountry() { return this._pick(this._isoList, this._cumD, this._totalD) }

  // 在某国真实国境内随机取点。
  // 有城市点位时: 80% 按城市人口加权 + 高斯散布(溢出国界则缩小半径重试),
  // 20% 保留均匀采样代表乡村人口。
  samplePoint(iso3) {
    const f = this.featureByIso.get(iso3)
    if (!f) return { lat: 0, lng: 0 }
    const cl = this._placesByIso.get(iso3)
    if (cl && cl.total > 0 && Math.random() < 0.8) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const [lng, lat, pop] = this._pick(cl.items, cl.cum, cl.total)
        const sigma = (0.12 + 1.5 * Math.sqrt(pop / 1e7)) * Math.pow(0.55, attempt)
        const x = lng + gauss(sigma)
        const y = lat + gauss(sigma)
        if (pointInGeometry(f.geometry, x, y)) return { lat: y, lng: x }
      }
      return { lat: cl.items[0][1], lng: cl.items[0][0] }
    }
    const [minX, minY, maxX, maxY] = f.__bbox
    for (let i = 0; i < 24; i++) {
      const x = minX + Math.random() * (maxX - minX)
      const y = minY + Math.random() * (maxY - minY)
      if (pointInGeometry(f.geometry, x, y)) return { lat: y, lng: x }
    }
    return { lat: f.__labelLat, lng: f.__labelLng }
  }

  snapshot() {
    if (!this._cur) this._tick()
    return this._cur
  }

  _tick() {
    const now = Date.now()
    if (now >= this.dayStart + MS_PER_DAY) {
      const n = new Date(now)
      this.dayStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()
      this.yearStart = new Date(n.getFullYear(), 0, 1).getTime()
    }
    const yearSec = Math.max(0, (now - this.yearStart) / 1000)
    const daySec = Math.max(0, (now - this.dayStart) / 1000)
    if (this._viewYear != null && this._worldPopOverride != null) {
      // 回放模式: "今年"=该年全年真实估计, "今日"=该年按当日时钟比例
      const by = this.birthsPerSec * SEC_PER_YEAR
      const dy = this.deathsPerSec * SEC_PER_YEAR
      this._cur = {
        at: now,
        worldPopulation: this._worldPopOverride,
        birthsYear: Math.floor(by),
        deathsYear: Math.floor(dy),
        birthsToday: Math.floor(daySec * this.birthsPerSec),
        deathsToday: Math.floor(daySec * this.deathsPerSec),
        birthsPerSec: this.birthsPerSec,
        deathsPerSec: this.deathsPerSec,
        netPerSec: this.birthsPerSec - this.deathsPerSec,
        liveBirthsPerSec: this._liveBPS,
        liveDeathsPerSec: this._liveDPS,
        yearSec,
        daySec,
      }
      return this._cur
    }
    this._cur = {
      at: now,
      // 从数据年份起连续累加, 不随 yearStart 归零, 否则每年元旦会丢掉一整年的净增
      worldPopulation: Math.floor(this._popAtRef + ((now - this._popRefTime) / 1000) * this.netPerSec),
      birthsYear: Math.floor(yearSec * this.birthsPerSec),
      deathsYear: Math.floor(yearSec * this.deathsPerSec),
      birthsToday: Math.floor(daySec * this.birthsPerSec),
      deathsToday: Math.floor(daySec * this.deathsPerSec),
      birthsPerSec: this.birthsPerSec,
      deathsPerSec: this.deathsPerSec,
      netPerSec: this.netPerSec,
      liveBirthsPerSec: this._liveBPS || this.birthsPerSec,
      liveDeathsPerSec: this._liveDPS || this.deathsPerSec,
      yearSec,
      daySec,
    }
    return this._cur
  }

  countryDetail(iso3) {
    const c = this.countries[iso3]
    if (!c) return null
    const s = this._cur || this._tick()
    return {
      iso3,
      name: { zh: c.nameZh, en: c.nameEn, ja: c.nameJa },
      population: c.population,
      populationYear: c.populationYear,
      rateYear: c.rateYear,
      birthRate: c.birthRate,
      deathRate: c.deathRate,
      rank: c.rank,
      birthsToday: Math.floor(s.daySec * c.birthsPerSec),
      deathsToday: Math.floor(s.daySec * c.deathsPerSec),
      birthsYear: Math.floor(s.yearSec * c.birthsPerSec),
      deathsYear: Math.floor(s.yearSec * c.deathsPerSec),
      birthsPerSec: c.birthsPerSec,
      deathsPerSec: c.deathsPerSec,
      worldBirthShare: this._totalB ? c.birthsPerSec / this._totalB : 0,
      worldPopShare: this.worldPopulation ? c.population / this.worldPopulation : 0,
    }
  }

  topByBirths(n = 5) {
    const s = this._cur || this._tick()
    return Object.values(this.countries)
      .sort((a, b) => b.birthsPerSec - a.birthsPerSec)
      .slice(0, n)
      .map((c) => ({
        iso3: c.iso3,
        birthsToday: Math.floor(s.daySec * c.birthsPerSec),
        birthsPerSec: c.birthsPerSec,
      }))
  }

  subscribe(fn) {
    this._listeners.add(fn)
    return () => this._listeners.delete(fn)
  }

  onPulse(fn) {
    this._pulseHandlers.add(fn)
    return () => this._pulseHandlers.delete(fn)
  }

  start() {
    if (this._timer) return
    this._lastT = Date.now()
    this._accB = 0
    this._accD = 0
    this._lastBInt = 0
    this._lastDInt = 0
    this._tick()
    this._timer = setInterval(() => this._loop(), 100)
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null }
  }

  _loop() {
    const now = Date.now()
    const dt = Math.min(2, (now - this._lastT) / 1000)
    this._lastT = now
    this._accB += dt * this.birthsPerSec
    this._accD += dt * this.deathsPerSec
    const bInt = Math.floor(this._accB)
    const dInt = Math.floor(this._accD)
    const nB = Math.min(12, bInt - this._lastBInt)
    const nD = Math.min(12, dInt - this._lastDInt)
    if (nB > 0) this._lastBInt = bInt
    if (nD > 0) this._lastDInt = dInt
    for (let i = 0; i < nB; i++) {
      const iso3 = this.pickBirthCountry()
      const pt = this.samplePoint(iso3)
      this._emit({ type: 'birth', iso3, lat: pt.lat, lng: pt.lng })
    }
    for (let i = 0; i < nD; i++) {
      const iso3 = this.pickDeathCountry()
      const pt = this.samplePoint(iso3)
      this._emit({ type: 'death', iso3, lat: pt.lat, lng: pt.lng })
    }
    this._tick()
    if (now - this._lastNotify >= 250) {
      this._lastNotify = now
      for (const fn of this._listeners) {
        try { fn(this._cur) } catch { /* listener error ignored */ }
      }
    }
  }

  _emit(pulse) {
    for (const fn of this._pulseHandlers) {
      try { fn(pulse) } catch { /* listener error ignored */ }
    }
  }
}

export const worldEngine = new WorldEngine()
