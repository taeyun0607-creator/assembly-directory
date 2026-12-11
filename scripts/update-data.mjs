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
