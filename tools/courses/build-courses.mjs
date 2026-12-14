// GolfJG 골프장 자료 만들기 (jiwongeum 앱과 같은 방식: 인증키는 PC의 key.txt · GitHub Secrets 에만, 앱에는 넣지 않음)
//
// 출처
//  1. 행정안전부 「생활_골프장 조회서비스」(공공데이터포털, 매일 갱신 · 2일 전 기준): 이름 · 주소 · 영업 상태 · 좌표
//  2. 문화체육관광부 「전국 골프장 현황」(2024.12.31, source/mcst-20241231.json): 홀 수 · 회원제/대중제 · 공식 사이트
//  3. OpenStreetMap (© OpenStreetMap 기여자, ODbL): 홀별 파 · 홀(티·그린) 위치 · 좌표가 없는 곳의 위치
//
// 만드는 것
//  - app/src/main/assets/golf_courses.json · golf_pars_osm.json · golf_geo_osm.json  (앱에 함께 넣는 기본 자료)
//  - tools/courses/dist/courses.json.gz · manifest.json  (데이터 저장소 Releases 에 올려 앱이 최신으로 받는 자료)
//
// 사용법 (node 18+, 처음 한 번 npm ci)
//   node build-courses.mjs            # cache/ 에 받아 둔 자료로 (없는 것만 받음)
//   node build-courses.mjs --refresh  # 전부 새로 받아서
// 인증키: 환경변수 DATA_GO_KR_KEY → 없으면 저장소 맨 위의 key.txt. 둘 다 없으면 공공데이터 없이 (문체부 목록만으로) 만듦

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import proj4 from 'proj4'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..', '..')
const cacheDir = path.join(here, 'cache')
const distDir = path.join(here, 'dist')
const assets = path.join(root, 'app', 'src', 'main', 'assets')
const refresh = process.argv.includes('--refresh')

/** 앱이 읽는 배포 자료 형식. 바꾸면 앱의 CourseDataUpdater.SCHEMA_VERSION 도 함께 올림 */
const SCHEMA_VERSION = 1

// ---------- 받기 ----------

function serviceKey() {
  const env = process.env.DATA_GO_KR_KEY?.trim()
  if (env) return env
  const file = path.join(root, 'key.txt')
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : ''
}

function cached(name) {
  const file = path.join(cacheDir, `${name}.json`)
  return !refresh && fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null
}

function save(name, data) {
  fs.mkdirSync(cacheDir, { recursive: true })
  fs.writeFileSync(path.join(cacheDir, `${name}.json`), typeof data === 'string' ? data : JSON.stringify(data))
}

/** 행정안전부 생활_골프장: 100건씩 모든 쪽 */
async function loadMois() {
  const hit = cached('mois')
  if (hit) return hit
  const key = serviceKey()
  if (!key) {
    console.warn('공공데이터포털 인증키가 없어 행정안전부 자료 없이 만듭니다 (DATA_GO_KR_KEY 또는 key.txt)')
    return null
  }
  const items = []
  for (let page = 1; page < 50; page++) {
    const url = `https://apis.data.go.kr/1741000/golf_courses/info?serviceKey=${encodeURIComponent(key)}&pageNo=${page}&numOfRows=100&returnType=json`
    let body = null
    for (let attempt = 1; attempt <= 3 && !body; attempt++) {
      try {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = await res.json()
        const code = json?.response?.header?.resultCode
        if (code !== '0' && code !== '00') throw new Error(`결과 코드 ${code} ${json?.response?.header?.resultMsg ?? ''}`)
        body = json.response.body
      } catch (e) {
        // 인증키가 주소에 들어 있으므로 주소는 찍지 않음
        console.warn(`행정안전부 ${page}쪽 실패 (${attempt}/3): ${e.message}`)
        if (attempt === 3) throw new Error('행정안전부 골프장 자료를 받지 못했습니다')
        await new Promise((r) => setTimeout(r, 2000 * attempt))
      }
    }
    const list = body.items?.item ?? []
    items.push(...(Array.isArray(list) ? list : [list]))
    if (items.length >= body.totalCount || list.length === 0) break
  }
  save('mois', items)
  return items
}

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
]
const KR = 'area["ISO3166-1"="KR"][admin_level=2]->.kr;'
const OSM_QUERIES = {
  courses: `[out:json][timeout:300];${KR}(way["leisure"="golf_course"](area.kr);relation["leisure"="golf_course"](area.kr););out tags center;`,
  holes: `[out:json][timeout:300];${KR}(way["golf"~"^(hole|green|tee)$"](area.kr);node["golf"="pin"](area.kr););out tags geom;`,
}

async function loadOsm(name) {
  const hit = cached(name)
  if (hit) return hit
  // 서버가 자주 바쁘므로 여러 서버를 3바퀴까지 돌아가며 시도
  for (let round = 1; round <= 3; round++) for (const server of OVERPASS) {
    try {
      const res = await fetch(server, {
        method: 'POST',
        headers: { 'User-Agent': 'GolfJG-course-builder/1.0', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(OSM_QUERIES[name]),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const text = await res.text()
      const json = JSON.parse(text) // 오류 쪽(XML)이 오면 여기서 걸러 저장하지 않음
      if (!Array.isArray(json.elements) || json.elements.length === 0) throw new Error('빈 결과')
      save(name, text)
      return json
    } catch (e) {
      console.warn(`OSM ${name}: ${server} 실패 ${round}/3 (${e.message.slice(0, 80)})`)
      await new Promise((r) => setTimeout(r, 5000 * round))
    }
  }
  throw new Error(`OSM ${name} 자료를 받지 못했습니다`)
}

// ---------- 도우미 ----------

/** 보정계수 없는 Bessel 중부원점TM (EPSG:5174) → 위도·경도 */
const EPSG5174 =
  '+proj=tmerc +lat_0=38 +lon_0=127.0028902777778 +k=1 +x_0=200000 +y_0=500000 +ellps=bessel +units=m +no_defs +towgs84=-115.80,474.99,674.11,1.16,-2.31,-1.63,6.43'
function toLatLon(x, y) {
  const fx = parseFloat(x)
  const fy = parseFloat(y)
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || fx === 0 || fy === 0) return null
  const [lon, lat] = proj4(EPSG5174, 'WGS84', [fx, fy])
  // 한국 밖으로 나가면 잘못된 좌표
  if (lat < 32 || lat > 39.5 || lon < 124 || lon > 132) return null
  return { lat, lon }
}

function meters(a, b) {
  const R = 6371000
  const toRad = (d) => (d * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLon = toRad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

const centroid = (pts) => ({ lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length, lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length })
const round5 = (x) => Math.round(x * 1e5) / 1e5
const intOr0 = (v) => {
  const n = parseInt(String(v ?? '').trim(), 10)
  return Number.isFinite(n) ? n : 0
}

/** 골프장이 아닌 것 (파크골프·연습장·스크린 등) */
const NOT_COURSE = /(파크\s*골프|연습장|스크린|드라이빙|미니\s*골프|그라운드\s*골프|park\s*golf|driving\s*range|mini\s*golf)/i

/** 앱의 CourseSearch.normalize 와 같게 + 괄호(대중제·회원제·9홀 등) 제거 */
function normalizeName(name) {
  return String(name)
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/[\s()·.\-_/&]/g, '')
    .replace(/컨트리클럽/g, 'cc')
    .replace(/컨트리/g, 'cc')
    .replace(/골프클럽/g, 'gc')
    .replace(/골프장/g, '')
    .replace(/골프앤리조트|골프리조트|리조트/g, '')
}

/** 시·도 이름 → 목록의 두 글자 표기 ("경기도" → "경기", "충청북도" → "충북") */
function shortRegion(name) {
  if (!name) return ''
  const map = { 충청북도: '충북', 충청남도: '충남', 전라북도: '전북', 전라남도: '전남', 경상북도: '경북', 경상남도: '경남' }
  if (map[name]) return map[name]
  return name.replace(/(특별자치도|특별자치시|특별시|광역시|도)$/, '').slice(0, 2)
}

/** 주소 비교용: 시·도와 괄호를 빼고 공백 없이 */
function normalizeAddress(addr) {
  return String(addr ?? '')
    .replace(/\(.*?\)/g, '')
    .replace(/^\S+(도|시)\s+/, '')
    .replace(/\s+/g, '')
    .replace(/-0$/, '')
}

/**
 * 주소 비교 열쇠: 도로명+건물번호("풀무골로106번길244") 또는 리·동+번지("월송리산171").
 * 시·군·구 표기(새로 생긴 구, 청원군→청주시 등)가 달라도 같은 곳으로 봄
 */
function addressKey(address) {
  const a = String(address ?? '').replace(/\(.*?\)/g, ' ')
  const road = a.match(/([가-힣A-Za-z0-9.]+(?:로|길))\s*(\d+(?:-\d+)?)/)
  if (road) return (road[1] + road[2]).replace(/-0$/, '')
  const lot = a.match(/([가-힣0-9]+(?:리|동|가))\s*(산\s*)?(\d+(?:-\d+)?)/)
  if (lot) return (lot[1] + (lot[2] ? '산' : '') + lot[3]).replace(/-0$/, '')
  return ''
}

/** 인허가 자료의 회사명·허가 구분을 떼고 골프장 이름만: "(주)관악 리베라컨트리클럽" → "리베라컨트리클럽" */
function cleanCompanyName(name) {
  let n = String(name).trim()
  n = n.replace(/\((비?회원제[^)]*|대중제[^)]*|정규[^)]*|\d+\s*홀)\)/g, '')
  n = n.replace(/^(\(주\)|㈜|주식회사)\s*\S*?\s+/, (m) => (/(cc|골프|컨트리|클럽)/i.test(m) ? m : ''))
  n = n.replace(/\(주\)|㈜|주식회사/g, '')
  return n.replace(/\s+/g, ' ').trim()
}

// ---------- 만들기 ----------

/** 지난번에 올린 배포 자료 (인증키 없을 때 이어 붙이기용) */
async function loadPrevious() {
  const url = process.env.PREV_DATA_URL || 'https://github.com/rhzn4400-dotcom/golfjg-data/releases/latest/download/courses.json.gz'
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return JSON.parse(zlib.gunzipSync(Buffer.from(await res.arrayBuffer())).toString('utf8'))
  } catch (e) {
    console.warn(`지난 자료를 못 받음 (${e.message}) — 새로 받은 것만으로 만듭니다`)
    return null
  }
}

async function main() {
  const mcst = JSON.parse(fs.readFileSync(path.join(here, 'source', 'mcst-20241231.json'), 'utf8'))
  const baseLayouts = JSON.parse(fs.readFileSync(path.join(here, 'source', 'pars-osm-base.json'), 'utf8'))
  const mois = await loadMois()
  const osmCourses = await loadOsm('courses')
  const osmHoles = await loadOsm('holes')

  // 1) 행정안전부: 영업·휴업 중인 골프장 (폐업·취소는 목록에서 뺄 때 씀)
  const moisRows = (mois ?? [])
    .filter((m) => m.BPLC_NM && !NOT_COURSE.test(m.BPLC_NM))
    .map((m) => {
      const road = (m.ROAD_NM_ADDR ?? '').trim()
      const lot = (m.LOTNO_ADDR ?? '').trim()
      const address = road || lot
      const status = `${m.SALS_STTS_NM ?? ''}/${m.DTL_SALS_STTS_NM ?? ''}`
      const tokens = address.split(/\s+/)
      return {
        name: m.BPLC_NM.trim(),
        clean: cleanCompanyName(m.BPLC_NM),
        address,
        addresses: [road, lot].filter(Boolean).map(normalizeAddress),
        keys: [addressKey(road), addressKey(lot)].filter(Boolean),
        region: shortRegion(tokens[0]),
        city: tokens[1] ?? '',
        open: /영업|정상|휴업/.test(status) && !/폐업|취소|말소/.test(status),
        kind: (m.DTIL_TPBIZ_NM ?? '').trim(),
        point: toLatLon(m.CRD_INFO_X, m.CRD_INFO_Y),
        updated: m.DAT_UPDT_PNT ?? '',
      }
    })

  // 2) 문체부 목록과 짝짓기 (문체부 한 곳 → 가장 잘 맞는 행정안전부 한 건)
  //    주소가 같으면 가장 확실, 다음은 이름(회사명 뗀 것)이 같고 지역이 같은 것, 다음은 같은 시·군에서 이름 일부가 겹치는 것
  const scoreOf = (c, row) => {
    const key = addressKey(c.a)
    if (key && row.keys.includes(key)) return 0
    const addr = normalizeAddress(c.a)
    if (addr.length >= 6 && row.addresses.some((a) => a.includes(addr.slice(0, 14)) || addr.includes(a.slice(0, 14)))) return 0
    const cn = normalizeName(c.n)
    const rn = normalizeName(row.clean)
    const sameRegion = !row.region || c.r === row.region
    if (cn === rn && sameRegion) return 1
    // 같은 시·도에서 이름 일부가 겹침 ("떼제베운영" ↔ "떼제베CC"): 앞 3글자 이상이 같으면
    const head = (s) => s.replace(/cc|gc|골프|컨트리|클럽|운영|대중|회원제?/g, '')
    const ch = head(cn)
    const rh = head(rn)
    if (sameRegion && Math.min(ch.length, rh.length) >= 3 && (ch.includes(rh) || rh.includes(ch))) return 2
    return null
  }
  const assigned = new Map() // 문체부 이름 → 행정안전부 줄
  for (const c of mcst) {
    let best = null
    for (const row of moisRows) {
      const s = scoreOf(c, row)
      if (s != null && (!best || s < best.s || (s === best.s && row.open && !best.row.open))) best = { s, row }
    }
    if (best) assigned.set(c.n, best.row)
  }

  const courses = [] // { info: CourseInfo, point }
  let dropped = 0
  for (const c of mcst) {
    const row = assigned.get(c.n)
    if (row && !row.open) {
      dropped++ // 폐업·취소
      continue
    }
    courses.push({ info: c, point: row?.point ?? null })
  }
  // 문체부에 없는 행정안전부 골프장 = 새로 생긴 곳. 이미 있는 골프장 1.2km 안이면 같은 곳(회원제·대중제 따로 허가 등)
  const usedRows = new Set(assigned.values())
  // 문체부 목록의 주소도 넣어 둠: 같은 주소의 두 번째 허가(회원제·대중제)는 새 골프장이 아님
  const newKeys = new Set(mcst.map((c) => addressKey(c.a)).filter(Boolean))
  const GOLF_WORD = /(cc|gc|c\.c|g\.c|골프|컨트리|클럽|링크스|퍼블릭|club|golf|country)/i
  for (const row of moisRows) {
    if (!row.open || usedRows.has(row)) continue
    if (!GOLF_WORD.test(row.clean) || /^미사용$/.test(row.clean)) continue
    const near = row.point && courses.some((c) => c.point && meters(c.point, row.point) < 1200)
    // 같은 주소로 회원제·대중제를 따로 허가받은 곳은 한 번만
    const sameAddress = row.keys.some((k) => newKeys.has(k))
    row.keys.forEach((k) => newKeys.add(k))
    if (sameAddress) continue
    const sameName = courses.some((c) => normalizeName(c.info.n) === normalizeName(row.clean))
    if (near || sameName) continue
    const holes = intOr0(row.name.match(/(\d+)\s*홀/)?.[1]) || 18
    const type = /회원/.test(row.kind) && !/비회원/.test(row.kind) ? '회원제' : /대중|비회원/.test(row.kind) ? '대중제' : '골프장'
    // 회사명을 떼고 나니 "골프장"만 남으면 원래 이름
    const display = normalizeName(row.clean).length >= 2 ? row.clean : row.name
    courses.push({
      info: { n: display, r: row.region, a: row.address.split(/\s+/).slice(1).join(' ').replace(/-0(?=\s|$)/g, '').trim(), h: holes, t: type },
      point: row.point,
    })
  }
  // 3) OSM 골프장 + 홀
  const osm = []
  for (const e of osmCourses.elements) {
    const name = e.tags?.['name:ko'] || e.tags?.name
    if (!name || !e.center || name === '골프장' || NOT_COURSE.test(name)) continue
    const t = e.tags ?? {}
    osm.push({ id: `${e.type}/${e.id}`, name: name.trim(), center: e.center, holes: [], en: t['name:en'], ja: t['name:ja'], zh: t['name:zh'] })
  }
  const greens = []
  for (const e of osmHoles.elements) {
    if (e.tags?.golf === 'green' && e.geometry?.length) greens.push(centroid(e.geometry))
    if (e.tags?.golf === 'pin' && e.lat) greens.push({ lat: e.lat, lon: e.lon })
  }
  for (const e of osmHoles.elements) {
    if (e.tags?.golf !== 'hole' || !e.geometry || e.geometry.length < 2) continue
    const number = intOr0(e.tags.ref)
    if (number < 1 || number > 18) continue
    const tee = e.geometry[0]
    let green = e.geometry[e.geometry.length - 1]
    let best = null
    for (const g of greens) {
      const d = meters(green, g)
      if (d < 40 && (!best || d < best.d)) best = { g, d }
    }
    if (best) green = best.g
    const mid = centroid(e.geometry)
    let owner = null
    for (const c of osm) {
      const d = meters(mid, c.center)
      if (d < 3000 && (!owner || d < owner.d)) owner = { c, d }
    }
    if (!owner) continue
    const label = (e.tags['name:ko'] || e.tags.name || e.tags['golf:course'] || '').replace(/\d+\s*(번\s*)?(홀|hole)?/gi, '').replace(/\s+/g, ' ').trim()
    const par = intOr0(e.tags.par)
    owner.c.holes.push({ number, label, par: par >= 3 && par <= 6 ? par : 0, spot: [round5(tee.lat), round5(tee.lon), round5(green.lat), round5(green.lon)] })
  }
  for (const c of osm) {
    const numbers = c.holes.map((h) => h.number)
    let groups
    if (new Set(numbers).size === numbers.length) groups = [['', c.holes]]
    else {
      const byLabel = new Map()
      for (const h of c.holes) {
        if (!byLabel.has(h.label)) byLabel.set(h.label, [])
        byLabel.get(h.label).push(h)
      }
      groups = [...byLabel.entries()].filter(([label]) => label)
    }
    c.subs = groups
      .map(([label, holes]) => {
        const sorted = holes.slice().sort((a, b) => a.number - b.number)
        const complete = (sorted.length === 9 || sorted.length === 18) && sorted.every((h, i) => h.number === i + 1)
        // 홀 평균 길이(티~그린)가 100m도 안 되면 파3 연습장 등이라 홀 찾기에 쓰지 않음
        const avg = sorted.reduce((s, h) => s + meters({ lat: h.spot[0], lon: h.spot[1] }, { lat: h.spot[2], lon: h.spot[3] }), 0) / sorted.length
        return complete && avg >= 100 ? { label, holes: sorted } : null
      })
      .filter(Boolean)
  }

  // 4) 목록 골프장 ↔ OSM 골프장: 좌표가 있으면 1.5km 안 가장 가까운 곳, 없으면 이름
  const osmFor = (course) => {
    if (course.point) {
      let best = null
      for (const c of osm) {
        const d = meters(course.point, c.center)
        if (d < 1500 && (!best || d < best.d)) best = { c, d }
      }
      if (best) return best.c
    }
    const n = normalizeName(course.info.n)
    return osm.find((c) => normalizeName(c.name) === n) ??
      osm.find((c) => {
        const cn = normalizeName(c.name)
        return Math.min(cn.length, n.length) >= 3 && (cn.includes(n) || n.includes(cn))
      })
  }

  const geo = []
  const layouts = []
  const osmUsed = new Set()
  // 다른 언어 이름 (OpenStreetMap name:en · name:ja · name:zh). 없는 곳은 앱이 한글을 로마자로 바꿔 보여 줌
  const names = []
  const addNames = (n, o) => {
    if (!o) return
    const e = { n }
    for (const k of ['en', 'ja', 'zh']) if (o[k] && /[A-Za-z\u3040-\u30ff\u4e00-\u9fff]/.test(o[k]) && !/[가-힣]/.test(o[k])) e[k] = o[k].trim()
    if (Object.keys(e).length > 1) names.push(e)
  }
  const baseLayoutByName = new Map(baseLayouts.map((l) => [l.n, l]))
  for (const course of courses) {
    const o = osmFor(course)
    if (o) osmUsed.add(o)
    addNames(course.info.n, o)
    const point = course.point ?? o?.center
    if (!point) continue
    const entry = { n: course.info.n, la: round5(point.lat), lo: round5(point.lon) }
    if (o?.subs?.length) entry.s = o.subs.map((s) => ({ c: s.label, g: s.holes.map((h) => h.spot) }))
    geo.push(entry)
    // 홀별 파: 모든 홀의 파를 아는 코스만. 없으면 예전 자료(pars-osm-base) 그대로
    const parSubs = (o?.subs ?? []).filter((s) => s.holes.every((h) => h.par > 0)).map((s) => ({ c: s.label, p: s.holes.map((h) => h.par) }))
    if (parSubs.length) layouts.push({ n: course.info.n, osm: o.id, s: parSubs })
    else if (baseLayoutByName.has(course.info.n)) layouts.push(baseLayoutByName.get(course.info.n))
  }
  // 목록에 없는 OSM 골프장도 위치로는 찾을 수 있게 (이름은 OSM 이름)
  const listed = new Set(courses.map((c) => normalizeName(c.info.n)))
  for (const c of osm) {
    if (osmUsed.has(c) || listed.has(normalizeName(c.name))) continue
    listed.add(normalizeName(c.name))
    addNames(c.name, c)
    const entry = { n: c.name, x: 1, la: round5(c.center.lat), lo: round5(c.center.lon) }
    if (c.subs.length) entry.s = c.subs.map((s) => ({ c: s.label, g: s.holes.map((h) => h.spot) }))
    geo.push(entry)
  }

  const list = courses.map((c) => c.info)

  // 인증키가 없어 행정안전부 자료를 못 받았으면, 지난번에 올린 자료에서 빠진 골프장 · 위치 · 홀별 파를 이어 붙여 줄어들지 않게 함
  if (moisRows.length === 0) {
    const prev = await loadPrevious()
    if (prev) {
      const courseKeys = new Set(list.map((c) => normalizeName(c.n)))
      const geoNames = new Set(geo.map((g) => normalizeName(g.n)))
      const layoutNames = new Set(layouts.map((l) => normalizeName(l.n)))
      let addC = 0, addG = 0, addL = 0
      for (const c of prev.courses ?? []) if (!courseKeys.has(normalizeName(c.n))) { courseKeys.add(normalizeName(c.n)); list.push(c); addC++ }
      for (const g of prev.geo ?? []) {
        const k = normalizeName(g.n)
        if (geoNames.has(k)) {
          // 새 자료엔 위치만 OSM 이름(x)으로 있고 지난 자료엔 목록 위치가 있으면 지난 것으로 바꿈
          const i = geo.findIndex((e) => normalizeName(e.n) === k)
          if (i >= 0 && geo[i].x && !g.x) { geo[i] = { ...g, ...(geo[i].s ? { s: geo[i].s } : {}) }; addG++ }
          continue
        }
        geoNames.add(k); geo.push(g); addG++
      }
      const nameKeys = new Set(names.map((x) => normalizeName(x.n)))
      for (const x of prev.names ?? []) if (!nameKeys.has(normalizeName(x.n))) { nameKeys.add(normalizeName(x.n)); names.push(x) }
      for (const l of prev.layouts ?? []) if (!layoutNames.has(normalizeName(l.n))) { layoutNames.add(normalizeName(l.n)); layouts.push(l); addL++ }
      console.log(`지난 자료에서 이어 붙임: 골프장 ${addC} · 위치 ${addG} · 홀별 파 ${addL}`)
    }
  }
  list.sort((a, b) => a.r.localeCompare(b.r, 'ko') || a.n.localeCompare(b.n, 'ko'))

  // 5) 쓰기: 앱에 넣는 기본 자료 + 배포 자료
  fs.writeFileSync(path.join(assets, 'golf_courses.json'), JSON.stringify(list))
  fs.writeFileSync(path.join(assets, 'golf_pars_osm.json'), JSON.stringify(layouts))
  fs.writeFileSync(path.join(assets, 'golf_geo_osm.json'), JSON.stringify(geo))
  fs.writeFileSync(path.join(assets, 'golf_names_i18n.json'), JSON.stringify(names))

  const now = new Date()
  const kst = new Date(now.getTime() + 9 * 3600 * 1000)
  const version = Number(kst.toISOString().slice(0, 13).replace(/[-T]/g, '')) // YYYYMMDDHH (한국 시각)
  const moisUpdated = moisRows.map((r) => r.updated).sort().at(-1) ?? ''
  const payload = { v: SCHEMA_VERSION, version, courses: list, layouts, geo, names }
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload)), { level: 9 })
  fs.mkdirSync(distDir, { recursive: true })
  fs.writeFileSync(path.join(distDir, 'courses.json.gz'), gz)
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    version,
    generatedAt: now.toISOString(),
    sourceUpdatedAt: moisUpdated,
    courseCount: list.length,
    locatedCount: geo.filter((g) => !g.x).length,
    holeMapCount: geo.filter((g) => g.s).length,
    layoutCount: layouts.length,
    nameCount: names.length,
    file: { path: 'courses.json.gz', size: gz.length, sha256: crypto.createHash('sha256').update(gz).digest('hex') },
    attribution:
      '행정안전부 「생활_골프장 조회서비스」 · 문화체육관광부 「전국 골프장 현황」(공공데이터포털) · 골프장 위치·홀 정보 © OpenStreetMap 기여자 (ODbL)',
  }
  fs.writeFileSync(path.join(distDir, 'manifest.json'), JSON.stringify(manifest, null, 2))

  const newOnes = list.filter((c) => !mcst.some((m) => m.n === c.n)).length
  console.log(`행정안전부 ${moisRows.length}건 (영업 ${moisRows.filter((r) => r.open).length}) · 문체부 ${mcst.length}곳 중 폐업으로 뺀 곳 ${dropped}`)
  console.log(`골프장 ${list.length}곳 (새로 생긴 곳 ${newOnes}) · 위치 있는 곳 ${manifest.locatedCount} · 홀 위치 ${manifest.holeMapCount} · 홀별 파 ${layouts.length} · 목록에 없는 OSM ${geo.filter((g) => g.x).length}`)
  console.log(`배포 자료: dist/courses.json.gz ${(gz.length / 1024).toFixed(0)} KB · 버전 ${version}`)
}

main().catch((e) => {
  console.error(e.message ?? e)
  process.exit(1)
})
