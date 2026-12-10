import fs from 'node:fs';
import path from 'node:path';

const apiKey = process.env.ASSEMBLY_API_KEY;
if (!apiKey) {
  console.error('오류: ASSEMBLY_API_KEY 시크릿이 설정되지 않았습니다.');
  process.exit(1);
}

const baseUrl = 'https://open.assembly.go.kr/portal/openapi/';
const params = `?KEY=${encodeURIComponent(apiKey)}&Type=json&pIndex=1&pSize=500`;

function normalizeUrl(url) {
  if (!url) return '';
  const trimmed = String(url).trim();
  if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed === '-') return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

async function main() {
  const [memberRes, snsRes] = await Promise.all([
    fetch(`${baseUrl}nwvrqwxyaytdsfvhu${params}`),
    fetch(`${baseUrl}negnlnyvatsjwocar${params}`)
  ]);

  if (!memberRes.ok) {
    throw new Error(`인적사항 API 호출 실패 (HTTP ${memberRes.status})`);
  }

  const memberJson = await memberRes.json();
  const memberRows = memberJson?.nwvrqwxyaytdsfvhu?.[1]?.row;
  if (!Array.isArray(memberRows) || memberRows.length === 0) {
    throw new Error('인적사항 API 응답에 의원 데이터가 없습니다. API 키를 확인하세요.');
  }

  // SNS API 파싱 (일시 오류가 나더라도 기본 의원 목록은 유지)
  const snsByMonaCd = new Map();
  const snsByName = new Map();
  try {
    if (snsRes.ok) {
      const snsJson = await snsRes.json();
      const snsRows = snsJson?.negnlnyvatsjwocar?.[1]?.row;
      if (Array.isArray(snsRows)) {
        for (const s of snsRows) {
          const fb = normalizeUrl(s.F_URL);
          if (!fb) continue;
          if (s.MONA_CD) snsByMonaCd.set(s.MONA_CD, fb);
          if (s.HG_NM && !snsByName.has(s.HG_NM)) snsByName.set(s.HG_NM, fb);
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
      const facebook = (monaCd && snsByMonaCd.get(monaCd)) || snsByName.get(name) || '';

      return {
        monaCd,
        name,
        party: m.POLY_NM || '',
        committee: m.CMITS || '',
        office: m.ASSEM_ADDR || '정보 없음',
        tel: m.TEL_NO || '',
        email: m.E_MAIL || '',
        staff: m.STAFF || '',
        secretary: m.SECRETARY || '',
        secretary2: m.SECRETARY2 || '',
        facebook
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
