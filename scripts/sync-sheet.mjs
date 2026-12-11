// data.json과 index.html을 구글 시트에 써 넣는다.
// 구글 Apps Script 웹앱은 이 시트만 읽어서 화면을 보여주므로, 외부 API를 직접 호출하지 않는다.
//
// 필요한 환경 변수 (GitHub Secrets)
//   GOOGLE_SERVICE_ACCOUNT_KEY : 서비스 계정 JSON 키 전체 내용
//   GOOGLE_SHEET_ID            : 시트 주소의 /d/ 와 /edit 사이 문자열
// 둘 중 하나라도 없으면 경고만 남기고 정상 종료한다 (설정 전에도 워크플로가 실패하지 않도록).
//
// 시트 구성 (없으면 자동으로 만든다)
//   members : 1행 머리글 + 의원 1명당 1행
//   meta    : A열 키 / B열 값 (updatedAt, syncedAt, memberCount)
//   html    : A1부터 index.html을 조각내어 저장 (셀 1개 최대 5만 자 제한 때문)

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MEMBER_FIELDS = [
  'monaCd', 'name', 'party', 'committee', 'office', 'tel', 'email',
  'staff', 'secretary', 'secretary2', 'facebook', 'youtube'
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
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const members = Array.isArray(data.members) ? data.members : [];
  if (members.length === 0) {
    throw new Error('data.json에 의원 데이터가 없어 시트를 덮어쓰지 않습니다.');
  }

  const memberRows = [
    MEMBER_FIELDS,
    ...members.map(m => MEMBER_FIELDS.map(f => String(m[f] ?? '')))
  ];
  const htmlRows = [];
  for (let i = 0; i < html.length; i += HTML_CHUNK_SIZE) {
    htmlRows.push([html.slice(i, i + HTML_CHUNK_SIZE)]);
  }
  const metaRows = [
    ['updatedAt', data.updatedAt || ''],
    ['syncedAt', new Date().toISOString()],
    ['memberCount', String(members.length)]
  ];

  const token = await getAccessToken(key);

  // 필요한 탭이 없으면 만든다
  const info = await sheetsApi(token, 'GET', '?fields=sheets.properties.title');
  const existing = new Set((info.sheets || []).map(s => s.properties.title));
  const missing = ['members', 'meta', 'html'].filter(t => !existing.has(t));
  if (missing.length) {
    await sheetsApi(token, 'POST', ':batchUpdate', {
      requests: missing.map(title => ({ addSheet: { properties: { title } } }))
    });
    console.log(`시트 탭 생성: ${missing.join(', ')}`);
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
