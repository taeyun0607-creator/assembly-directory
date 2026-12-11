/**
 * @OnlyCurrentDoc
 *
 * 국회 통합 검색기 - 구글 Apps Script 웹앱
 *
 * 이 스크립트는 외부 API를 전혀 호출하지 않는다.
 * GitHub Actions가 매일 국회 API 데이터와 index.html을 이 시트에 써 넣고,
 * 웹앱은 이 시트(members / meta / html 탭)만 읽어서 화면을 보여준다.
 * 연락처는 사람이 직접 고치는 "의원 연락처" / "기관·정당 연락처" 탭에서 매번 새로 읽으므로,
 * 시트에서 고치면 웹앱을 새로고침하는 즉시 반영된다.
 *
 * 반드시 "데이터가 들어가는 구글 시트"의 [확장 프로그램 > Apps Script]에서 만든
 * 스크립트(시트에 묶인 스크립트)에 붙여 넣어야 한다. 그래야 getActiveSpreadsheet()가 동작하고,
 * 권한도 "이 시트 하나"로만 좁혀진다.
 */

function doGet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var html = readHtml_(ss);
  if (!html) {
    return HtmlService.createHtmlOutput(
      '<p style="font-family:sans-serif;padding:16px">아직 시트에 데이터가 없습니다. ' +
      'GitHub Actions의 "Update Assembly Data"를 한 번 실행해 주세요.</p>'
    ).setTitle('국회 통합 검색기');
  }

  var payload = JSON.stringify(readData_(ss))
    // <script> 안에 안전하게 넣기 위한 이스케이프
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');

  var inject =
    '<base target="_top">' +
    '<script>window.__ASSEMBLY_DATA__ = ' + payload + ';</script>';

  // 문자열 치환 대신 함수를 써서 데이터 안의 "$" 같은 특수문자가 깨지지 않게 한다
  html = html.indexOf('</head>') >= 0
    ? html.replace('</head>', function () { return inject + '</head>'; })
    : inject + html;

  return HtmlService.createHtmlOutput(html)
    .setTitle('국회 통합 검색기')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0');
}

function readHtml_(ss) {
  var sheet = ss.getSheetByName('html');
  if (!sheet || sheet.getLastRow() === 0) return '';
  return sheet.getRange(1, 1, sheet.getLastRow(), 1).getValues()
    .map(function (row) { return String(row[0]); })
    .join('');
}

function readData_(ss) {
  var result = { updatedAt: '', members: [] };

  var meta = ss.getSheetByName('meta');
  if (meta && meta.getLastRow() > 0) {
    meta.getRange(1, 1, meta.getLastRow(), 2).getDisplayValues().forEach(function (row) {
      if (row[0] === 'updatedAt') result.updatedAt = row[1];
    });
  }

  result.members = readTable_(ss, 'members');

  // 연락처 탭이 아직 없으면 contacts를 넣지 않는다 (화면이 GitHub의 contacts.json을 대신 읽음)
  var memberContacts = ss.getSheetByName('의원 연락처');
  var otherContacts = ss.getSheetByName('기관·정당 연락처');
  if (memberContacts || otherContacts) {
    result.contacts = {
      '의원': readTable_(ss, '의원 연락처'),
      '기관·정당': readTable_(ss, '기관·정당 연락처')
    };
  }
  return result;
}

// 1행 머리글 + 데이터 행으로 된 탭을 [{머리글: 값}, ...]으로 읽는다
function readTable_(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet || sheet.getLastRow() < 2) return [];
  // getDisplayValues: 전화번호 등이 숫자/날짜로 바뀌지 않고 시트에 보이는 글자 그대로 읽는다
  var rows = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getDisplayValues();
  var header = rows.shift().map(function (key) { return String(key).trim(); });
  return rows
    .filter(function (row) { return row.join('') !== ''; })
    .map(function (row) {
      var m = {};
      header.forEach(function (key, i) { if (key) m[key] = row[i]; });
      return m;
    });
}
