// data.json과 index.html을 구글 시트에 써 넣는다.
// 구글 Apps Script 웹앱은 이 시트만 읽어서 화면을 보여주므로, 외부 API를 직접 호출하지 않는다.
//
// 필요한 환경 변수 (GitHub Secrets)
//   GOOGLE_SERVICE_ACCOUNT_KEY : 서비스 계정 JSON 키 전체 내용
//   GOOGLE_SHEET_ID            : 시트 주소의 /d/ 와 /edit 사이 문자열
// 둘 중 하나라도 없으면 경고만 남기고 정상 종료한다 (설정 전에도 워크플로가 실패하지 않도록).
//
// 시트 구성 (없으면 자동으로 만든다)
//   members : 1행 머리글 + 의원 1명당 1행 (bills·billStats·roles 칸은 JSON 글자)
//   meta    : A열 키 / B열 값 (updatedAt, syncedAt, memberCount)
//   html    : A1부터 index.html을 조각내어 저장 (셀 1개 최대 5만 자 제한 때문)
//
// 연락처 탭 (사람이 시트에서 직접 고치는 탭. 이 스크립트는 절대 덮어쓰지 않는다)
//   의원 연락처      : 내선, 본관 호실·전화 등 (의원 1명당 1행)
//   기관·정당 연락처 : 정당·국회 소속기관·위원회 연락처
//   - 탭이 없을 때만 저장소의 contacts.json 내용으로 새로 만든다.
//   - 탭이 있으면 그 내용을 읽어 contacts.json에 저장한다 (GitHub 페이지도 같은 연락처를 쓰도록).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MEMBER_FIELDS = [
  'monaCd', 'name', 'party', 'committee', 'office', 'tel', 'email',
  'staff', 'secretary', 'secretary2', 'facebook', 'youtube', 'district', 'electType',
  // 의정활동 (배열·객체는 JSON 글자로 한 칸에 넣는다. 화면에서 다시 풀어 쓴다)
  'bills', 'billStats', 'roles'
];
const cellValue = v => (v !== null && typeof v === 'object') ? JSON.stringify(v) : String(v ?? '');
const CONTACT_TABS = [
  {
    title: '의원 연락처',
    key: '의원',
    fields: ['이름', '의원회관 호실', '내선', '본관 호실', '본관 전화', '확인', '메모']
  },
  {
    title: '기관·정당 연락처',
    key: '기관·정당',
    fields: ['구분', '이름', '위치', '전화', '직통전화', '메모', '유튜브', '확인']
  }
];
const HTML_CHUNK_SIZE = 40_000;
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const keyJson = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
const sheetId = (process.env.GOOGLE_SHEET_ID || '').trim();

if (!keyJson || !sheetId) {
  console.warn('GOOGLE_SERVICE_ACCOUNT_KEY 또는 GOOGLE_SHEET_ID 시크릿이 없어 구글 시트 동기화를 건너뜁니다.');
  process.exit(0);
}

const base64url = input => Buffer.from(input).toString('base64url');

async function getAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
    iss: key.client_email,
    scope: SCOPE,
    aud: key.token_uri || TOKEN_URL,
    iat: now,
    exp: now + 3600
  }));
  const signature = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${claims}`), key.private_key)
    .toString('base64url');

  const res = await fetch(key.token_uri || TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${header}.${claims}.${signature}`
    })
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`구글 인증 실패 (HTTP ${res.status}): ${json.error_description || json.error || '알 수 없음'}`);
  }
  return json.access_token;
}

async function sheetsApi(token, method, urlPath, body) {
  const res = await fetch(`${SHEETS_API}/${encodeURIComponent(sheetId)}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000)
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || res.statusText;
    if (res.status === 403 || res.status === 404) {
      throw new Error(`시트 접근 실패 (HTTP ${res.status}): ${msg}\n→ 시트 ID가 맞는지, 시트를 서비스 계정 이메일(${clientEmail})에 '편집자'로 공유했는지 확인하세요.`);
    }
    throw new Error(`Sheets API 오류 (HTTP ${res.status}): ${msg}`);
  }
  return json;
}

let clientEmail = '';

const quoteTab = title => `'${title.replace(/'/g, "''")}'`;

// 연락처 탭: 없으면 contacts.json으로 만들고, 있으면 시트 내용을 contacts.json으로 가져온다
async function syncContacts(token, existing, members, root) {
  const contactsPath = path.join(root, 'contacts.json');
  const seed = JSON.parse(fs.readFileSync(contactsPath, 'utf8'));
  const mirror = { ...seed };
  let mirrorChanged = false;

  for (const tab of CONTACT_TABS) {
    if (!existing.has(tab.title)) {
      const rows = (seed[tab.key] || []).map(r => tab.fields.map(f => String(r[f] ?? '')));
      const added = await sheetsApi(token, 'POST', ':batchUpdate', {
        requests: [{
          addSheet: { properties: { title: tab.title, gridProperties: { frozenRowCount: 1 } } }
        }]
      });
      const tabId = added.replies[0].addSheet.properties.sheetId;
      await sheetsApi(token, 'POST', ':batchUpdate', {
        requests: [
          // 전화번호·내선이 숫자로 바뀌지 않도록 탭 전체를 "글자" 형식으로
          {
            repeatCell: {
              range: { sheetId: tabId },
              cell: { userEnteredFormat: { numberFormat: { type: 'TEXT' } } },
              fields: 'userEnteredFormat.numberFormat'
            }
          },
          {
            repeatCell: {
              range: { sheetId: tabId, startRowIndex: 0, endRowIndex: 1 },
              cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.91, green: 0.94, blue: 1 } } },
              fields: 'userEnteredFormat(textFormat,backgroundColor)'
            }
          }
        ]
      });
      await sheetsApi(token, 'PUT', `/values/${encodeURIComponent(`${quoteTab(tab.title)}!A1`)}?valueInputOption=RAW`, {
        values: [tab.fields, ...rows]
      });
      console.log(`연락처 탭 생성: ${tab.title} (${rows.length}행, contacts.json 기준)`);
      continue;
    }

    const got = await sheetsApi(token, 'GET', `/values/${encodeURIComponent(quoteTab(tab.title))}`);
    const values = got.values || [];
    const header = (values[0] || []).map(h => String(h).trim());
    const rows = values.slice(1)
      .filter(row => row.join('') !== '')
      .map(row => Object.fromEntries(header.filter(Boolean).map(h => [h, String(row[header.indexOf(h)] ?? '')])));
    if (rows.length === 0) {
      console.warn(`::warning::'${tab.title}' 탭이 비어 있어 contacts.json을 그대로 둡니다.`);
      continue;
    }
    mirror[tab.key] = rows;
    mirrorChanged = true;
    console.log(`연락처 탭 읽음: ${tab.title} (${rows.length}행)`);

    if (tab.key === '의원') {
      const memberNames = new Set(members.map(m => m.name));
      const stale = [...new Set(rows.map(r => (r['이름'] || '').trim()).filter(n => n && !memberNames.has(n)))];
      if (stale.length) {
        console.warn(`::warning::'의원 연락처' 탭에 현재 의원 명단에 없는 이름이 있습니다 (의원직 변동 확인 필요): ${stale.join(', ')}`);
      }
      const listed = new Set(rows.map(r => (r['이름'] || '').trim()));
      const absent = [...memberNames].filter(n => !listed.has(n));
      if (absent.length) {
        console.warn(`::warning::'의원 연락처' 탭에 없는 의원이 있습니다 (새로 들어온 의원일 수 있음): ${absent.join(', ')}`);
      }
    }
  }

  if (mirrorChanged) {
    fs.writeFileSync(contactsPath, JSON.stringify(mirror, null, 1) + '\n');
  }
}

async function main() {
  let key;
  try {
    key = JSON.parse(keyJson);
  } catch {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY가 올바른 JSON이 아닙니다. 다운로드한 키 파일 내용을 통째로 붙여 넣었는지 확인하세요.');
  }
  if (!key.client_email || !key.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY에 client_email 또는 private_key가 없습니다.');
  }
  clientEmail = key.client_email;

  const root = process.cwd();
  const data = JSON.parse(fs.readFileSync(path.join(root, 'data.json'), 'utf8'));
  let html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const members = Array.isArray(data.members) ? data.members : [];
  if (members.length === 0) {
    throw new Error('data.json에 의원 데이터가 없어 시트를 덮어쓰지 않습니다.');
  }

  const memberRows = [
    MEMBER_FIELDS,
    ...members.map(m => MEMBER_FIELDS.map(f => cellValue(m[f])))
  ];
  const metaRows = [
    ['updatedAt', data.updatedAt || ''],
    ['syncedAt', new Date().toISOString()],
    ['memberCount', String(members.length)]
  ];

  const token = await getAccessToken(key);

  // 필요한 탭이 없으면 만든다
  const info = await sheetsApi(token, 'GET', '?fields=sheets.properties(sheetId,title)');
  const existing = new Set((info.sheets || []).map(s => s.properties.title));
  const missing = ['members', 'meta', 'html'].filter(t => !existing.has(t));
  if (missing.length) {
    await sheetsApi(token, 'POST', ':batchUpdate', {
      requests: missing.map(title => ({ addSheet: { properties: { title } } }))
    });
    console.log(`시트 탭 생성: ${missing.join(', ')}`);
  }

  await syncContacts(token, existing, members, root);

  // 웹앱 Code.gs가 예전 버전이어도 연락처가 보이도록, 최신 연락처를 html 안에도 넣어 둔다
  const contactsJson = fs.readFileSync(path.join(root, 'contacts.json'), 'utf8').trim()
    .replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  const fallback = `<script>window.__CONTACTS_FALLBACK__ = ${contactsJson};</script>`;
  html = html.includes('</head>') ? html.replace('</head>', () => fallback + '</head>') : fallback + html;
  const htmlRows = [];
  for (let i = 0; i < html.length; i += HTML_CHUNK_SIZE) {
    htmlRows.push([html.slice(i, i + HTML_CHUNK_SIZE)]);
  }

  // 먼저 새 값을 덮어쓰고, 그 다음에 남는 옛 행만 지운다 (중간에 실패해도 시트가 비지 않도록)
  await sheetsApi(token, 'POST', '/values:batchUpdate', {
    valueInputOption: 'RAW',
    data: [
      { range: `members!A1`, values: memberRows },
      { range: `html!A1`, values: htmlRows },
      { range: `meta!A1`, values: metaRows }
    ]
  });
  await sheetsApi(token, 'POST', '/values:batchClear', {
    ranges: [
      `members!A${memberRows.length + 1}:Z`,
      `members!${String.fromCharCode(65 + MEMBER_FIELDS.length)}1:Z`,
      `html!A${htmlRows.length + 1}:Z`,
      `html!B1:Z`,
      `meta!A${metaRows.length + 1}:Z`
    ]
  });

  console.log(`구글 시트 동기화 완료 (의원 ${members.length}명, HTML ${htmlRows.length}조각)`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
