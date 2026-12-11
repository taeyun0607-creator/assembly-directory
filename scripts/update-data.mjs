import fs from 'node:fs';
import path from 'node:path';

const apiKey = process.env.ASSEMBLY_API_KEY;
if (!apiKey) {
  console.error('오류: ASSEMBLY_API_KEY 시크릿이 설정되지 않았습니다.');
  process.exit(1);
}

const baseUrl = 'https://open.assembly.go.kr/portal/openapi/';
const params = `?KEY=${encodeURIComponent(apiKey)}&Type=json&pIndex=1&pSize=500`;

// 네트워크 일시 오류(타임아웃 등)에 대비한 재시도 설정
const REQUEST_TIMEOUT_MS = 30_000; // 요청 1회당 제한 시간 (응답 본문 수신 포함)
const MAX_ATTEMPTS = 4; // 최초 1회 + 재시도 3회
const BASE_DELAY_MS = 5_000; // 5초 → 10초 → 20초 (지터 포함)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * API를 호출하고 JSON까지 읽어 { ok, status, json }을 돌려준다.
 * 네트워크 오류·타임아웃·5xx/429 응답이면 지수 백오프로 재시도한다.
 * 재시도할 수 없는 HTTP 오류(4xx)나 재시도 소진 후의 HTTP 오류는 그대로 반환해
 * 호출하는 쪽이 기존처럼 ok 여부로 처리하게 한다. 네트워크 오류가 끝까지 계속되면 throw.
 */
async function fetchJsonWithRetry(url, label) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!res.ok) {
        if (isRetryableStatus(res.status) && attempt < MAX_ATTEMPTS) {
          throw new Error(`HTTP ${res.status}`);
        }
        return { ok: false, status: res.status, json: null };
      }
      let json;
      try {
        json = await res.json();
      } catch (err) {
        // 본문이 잘리거나 JSON이 아니면 재시도하되, 끝까지 실패하면 HTTP 오류처럼 반환
        if (attempt < MAX_ATTEMPTS) throw err;
        return { ok: false, status: res.status, json: null };
      }
      return { ok: true, status: res.status, json };
    } catch (err) {
      lastError = err;
      if (attempt === MAX_ATTEMPTS) break;
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 1000);
      const reason = err?.cause?.code || err?.message;
      console.warn(`${label} 호출 실패 (${attempt}/${MAX_ATTEMPTS}회차: ${reason}). ${Math.round(delay / 1000)}초 후 재시도합니다.`);
      await sleep(delay);
    }
  }
  throw new Error(`${label} 호출이 ${MAX_ATTEMPTS}회 모두 실패했습니다: ${lastError?.message}`, { cause: lastError });
}

function normalizeUrl(url) {
  if (!url) return '';
  const trimmed = String(url).trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed === '-') return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

// ---------- 의정활동 (대표발의 법안 · 위원회 직책) ----------
const BILL_AGE = '22'; // 제22대 국회
const RECENT_BILLS = 5; // 의원 1명당 시트에 넣는 최근 대표발의 법안 수
const PAGE_SIZE = 1000; // 열린국회정보 API 한 번에 받을 수 있는 최대 행 수
const MAX_PAGES = 60; // 안전장치 (최대 6만 건)
const PASSED = new Set(['원안가결', '수정가결']);

// 여러 쪽으로 나뉜 API 결과를 모두 받아 행 배열로 돌려준다
async function fetchAllRows(code, label, extra = '') {
  const rows = [];
  let total = Infinity;
  for (let page = 1; page <= MAX_PAGES && rows.length < total; page++) {
    const url = `${baseUrl}${code}?KEY=${encodeURIComponent(apiKey)}&Type=json&pIndex=${page}&pSize=${PAGE_SIZE}${extra}`;
    const res = await fetchJsonWithRetry(url, `${label} ${page}쪽`);
    if (!res.ok) throw new Error(`${label} 호출 실패 (HTTP ${res.status})`);
    const body = res.json?.[code];
    if (!body) {
      // 결과가 없으면 { RESULT: { CODE: 'INFO-200', MESSAGE: '해당하는 데이터가 없습니다.' } } 형태로 온다
      const result = res.json?.RESULT;
      if (result?.CODE === 'INFO-200') break;
      throw new Error(`${label} 응답 형식이 예상과 다릅니다: ${result?.MESSAGE || JSON.stringify(res.json).slice(0, 200)}`);
    }
    total = Number(body[0]?.head?.[0]?.list_total_count) || 0;
    const pageRows = body[1]?.row || [];
    rows.push(...pageRows);
    if (pageRows.length < PAGE_SIZE) break;
  }
  return rows;
}

// 이름 → monaCd (동명이인이 있는 이름은 넣지 않는다)
function uniqueNameIndex(members) {
  const count = new Map();
  for (const m of members) count.set(m.name, (count.get(m.name) || 0) + 1);
  return new Map(members.filter(m => count.get(m.name) === 1).map(m => [m.name, m.monaCd]));
}

const splitList = v => String(v || '').split(/[,·]/).map(s => s.trim()).filter(Boolean);

// 법안이 지금 어디까지 갔는지 한 단어로
function billStatus(b) {
  if (b.PROC_RESULT) return b.PROC_RESULT;
  if (b.LAW_PROC_DT) return '법사위 통과';
  if (b.CMT_PROC_DT) return b.CMT_PROC_RESULT_CD ? `소관위 ${b.CMT_PROC_RESULT_CD}` : '소관위 처리';
  if (b.CMT_PRESENT_DT) return '소관위 심사 중';
  return '소관위 접수';
}

// 제22대 대표발의 법률안 전체를 받아 의원별로 { bills: 최근 N건, billStats: 건수 } 를 만든다
async function fetchBillsByMember(members) {
  const rows = await fetchAllRows('nzmimeepazxkubdpn', '대표발의 법률안 API', `&AGE=${BILL_AGE}`);
  if (rows.length === 0) throw new Error('대표발의 법률안 API 응답에 법안이 없습니다.');

  const byName = uniqueNameIndex(members);
  const known = new Set(members.map(m => m.monaCd));
  const grouped = new Map();
  let unmatched = 0;
  for (const b of rows) {
    // 공동 대표발의면 코드·이름이 쉼표로 여러 개 들어 있다
    let codes = splitList(b.RST_MONA_CD).filter(c => known.has(c));
    if (codes.length === 0) codes = splitList(b.RST_PROPOSER).map(n => byName.get(n)).filter(Boolean);
    if (codes.length === 0) { unmatched++; continue; }
    for (const code of codes) {
      if (!grouped.has(code)) grouped.set(code, []);
      grouped.get(code).push(b);
    }
  }

  const result = new Map();
  for (const [code, list] of grouped) {
    list.sort((a, b) => String(b.PROPOSE_DT).localeCompare(String(a.PROPOSE_DT)) || String(b.BILL_NO).localeCompare(String(a.BILL_NO)));
    const stats = { total: list.length, passed: 0, merged: 0, pending: 0, other: 0 };
    for (const b of list) {
      const r = b.PROC_RESULT || '';
      if (!r) stats.pending++;
      else if (PASSED.has(r)) stats.passed++;
      else if (r.includes('대안반영') || r.includes('수정안반영')) stats.merged++;
      else stats.other++;
    }
    result.set(code, {
      billStats: stats,
      bills: list.slice(0, RECENT_BILLS).map(b => ({
        id: b.BILL_ID || '',
        no: String(b.BILL_NO || ''),
        name: b.BILL_NAME || '',
        committee: b.COMMITTEE || '',
        date: String(b.PROPOSE_DT || '').slice(0, 10),
        status: billStatus(b)
      }))
    });
  }
  console.log(`대표발의 법률안 ${rows.length}건 → 의원 ${result.size}명에 연결 (연결 못 한 법안 ${unmatched}건)`);
  return result;
}

// 위원회 위원 명단에서 위원장·간사 같은 직책을 의원별로 모은다 ("위원"은 이미 committee 칸에 있으므로 뺀다)
async function fetchRolesByMember(members) {
  const rows = await fetchAllRows('nktulghcadyhmiqxi', '위원회 위원 명단 API');
  if (rows.length === 0) throw new Error('위원회 위원 명단 API 응답이 비어 있습니다.');
  const byName = uniqueNameIndex(members);
  const known = new Set(members.map(m => m.monaCd));
  const result = new Map();
  for (const r of rows) {
    const role = String(r.JOB_RES_NM || '').trim();
    const committee = String(r.DEPT_NM || '').trim();
    if (!role || !committee || role === '위원') continue;
    const code = known.has(r.MONA_CD) ? r.MONA_CD : byName.get(String(r.HG_NM || '').trim());
    if (!code) continue;
    if (!result.has(code)) result.set(code, []);
    const list = result.get(code);
    if (!list.some(x => x.committee === committee && x.role === role)) list.push({ committee, role });
  }
  console.log(`위원회 직책 ${[...result.values()].flat().length}건 (의원 ${result.size}명)`);
  return result;
}

// API가 실패하면 기존 data.json 값을 그대로 쓰기 위해 읽어 둔다
function readPrevious(outPath) {
  try {
    const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    return new Map((prev.members || []).map(m => [m.monaCd, m]));
  } catch {
    return new Map();
  }
}

async function main() {
  const [memberRes, snsRes] = await Promise.all([
    fetchJsonWithRetry(`${baseUrl}nwvrqwxyaytdsfvhu${params}`, '인적사항 API'),
    fetchJsonWithRetry(`${baseUrl}negnlnyvatsjwocar${params}`, 'SNS API')
  ]);

  if (!memberRes.ok) {
    throw new Error(`인적사항 API 호출 실패 (HTTP ${memberRes.status})`);
  }

  const memberJson = memberRes.json;
  const memberRows = memberJson?.nwvrqwxyaytdsfvhu?.[1]?.row;
  if (!Array.isArray(memberRows) || memberRows.length === 0) {
    throw new Error('인적사항 API 응답에 의원 데이터가 없습니다. API 키를 확인하세요.');
  }

  // SNS API 파싱 (일시 오류가 나더라도 기본 의원 목록은 유지)
  // F_URL: 페이스북, Y_URL: 유튜브
  const snsByMonaCd = new Map();
  const snsByName = new Map();
  try {
    if (snsRes.ok) {
      const snsJson = snsRes.json;
      const snsRows = snsJson?.negnlnyvatsjwocar?.[1]?.row;
      if (Array.isArray(snsRows)) {
        for (const s of snsRows) {
          const sns = { facebook: normalizeUrl(s.F_URL), youtube: normalizeUrl(s.Y_URL) };
          if (!sns.facebook && !sns.youtube) continue;
          if (s.MONA_CD) snsByMonaCd.set(s.MONA_CD, sns);
          if (s.HG_NM && !snsByName.has(s.HG_NM)) snsByName.set(s.HG_NM, sns);
        }
      }
    }
  } catch (err) {
    console.warn('SNS API 파싱 경고:', err.message);
  }

  const members = memberRows
    .map(m => {
      const monaCd = m.MONA_CD || '';
      const name = m.HG_NM || '';
      const sns = (monaCd && snsByMonaCd.get(monaCd)) || snsByName.get(name) || {};

      return {
        monaCd,
        name,
        party: m.POLY_NM || '',
        committee: m.CMITS || '',
        district: m.ORIG_NM || '', // 선거구 (예: "서울 종로구", 비례대표는 "비례대표")
        electType: m.ELECT_GBN_NM || '', // 지역구 / 비례대표
        office: m.ASSEM_ADDR || '정보 없음',
        tel: m.TEL_NO || '',
        email: m.E_MAIL || '',
        staff: m.STAFF || '',
        secretary: m.SECRETARY || '',
        secretary2: m.SECRETARY2 || '',
        facebook: sns.facebook || '',
        youtube: sns.youtube || ''
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ko') || a.monaCd.localeCompare(b.monaCd));

  const outPath = path.resolve(process.cwd(), 'data.json');
  const previous = readPrevious(outPath);

  // 의정활동: 실패해도 연락처 갱신은 막지 않고, 어제 값을 그대로 둔다
  const [billsRes, rolesRes] = await Promise.allSettled([
    fetchBillsByMember(members),
    fetchRolesByMember(members)
  ]);
  if (billsRes.status === 'rejected') {
    console.warn(`::warning::대표발의 법안을 못 받아 기존 값을 유지합니다: ${billsRes.reason?.message || billsRes.reason}`);
  }
  if (rolesRes.status === 'rejected') {
    console.warn(`::warning::위원회 직책을 못 받아 기존 값을 유지합니다: ${rolesRes.reason?.message || rolesRes.reason}`);
  }
  for (const m of members) {
    const prev = previous.get(m.monaCd) || {};
    const bill = billsRes.status === 'fulfilled'
      ? (billsRes.value.get(m.monaCd) || { bills: [], billStats: { total: 0, passed: 0, merged: 0, pending: 0, other: 0 } })
      : { bills: prev.bills || [], billStats: prev.billStats || null };
    m.bills = bill.bills;
    m.billStats = bill.billStats;
    m.roles = rolesRes.status === 'fulfilled' ? (rolesRes.value.get(m.monaCd) || []) : (prev.roles || []);
  }

  // 기존 데이터와 완전히 동일하면 불필요한 커밋 방지
  if (fs.existsSync(outPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      if (JSON.stringify(prev.members) === JSON.stringify(members)) {
        console.log(`의원 ${members.length}명 데이터 변경 없음.`);
        return;
      }
    } catch {
      // 기존 파일 파싱 실패 시 새로 덮어쓰기
    }
  }

  const output = {
    updatedAt: new Date().toISOString(),
    members
  };

  fs.writeFileSync(outPath, JSON.stringify(output, null, 2), 'utf8');
  console.log(`data.json 생성 완료 (의원 ${members.length}명)`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
