// ============================================================
//  LIME FIT 目標・実績データ取得スクリプト（メインGAS）
//  【スクリプトプロパティに設定するもの】
//  SS_MASTER : 店舗一覧スプシID
//  SS_KAMEL  : 加盟店目標スプシID
//  SS_DIRECT : 直営店目標スプシID
//  SS_SALON  : サロンボードCSVスプシID
//  SS_BM     : BMCSVスプシID
//  GITHUB_TOKEN / GITHUB_OWNER / GITHUB_REPO
// ============================================================

const EXCLUDE_SHEETS = ['店舗リスト', '雛形', 'HPB_URL', 'HPB_Cache'];

// HPBスクレイピング設定
const HPB_FETCH_DELAY_MS  = 1500;   // 店舗間スリープ（HPB負荷対策）
const HPB_FETCH_TIMEOUT_S = 270;    // 約4.5分でカットオフ（GAS制限対策）
const HPB_CACHE_SHEET     = 'HPB_Cache';
const HPB_CACHE_HEADERS   = [
  '略称','取得日時','キャッチコピー','評価','口コミ件数',
  '写真枚数','最新口コミ日','クーポン枚数','クーポンJSON','エラー'
];

// 読みにいく月の一覧。
//   スプシのタブ名（'202610_実績' / '202610_実績_BM' / 直営店目標の '202610'）を
//   組み立てるのに使う。無いタブは飛ばすので、多めに並べても害はない。
//
//   以前は '202501'〜'202612' を手で並べていた。2027年1月になると
//   どのタブも一覧に無くなり、実績も目標も丸ごと読めなくなるところだった。
//   （2026-11-02 キム兄さん指摘）そこで実行時に作るようにした。
//
//   中身は「今月から過去 TARGET_MONTHS_BACK か月」＋「今年の残りの月」。
//   先の月を足しているのは、直営店目標を前もって入れることがあるため
//   （手で並べていた頃も12月まで入っていた）。
const TARGET_MONTHS_BACK = 24;

/**
 * 月を「日曜〜土曜」の週に切る。月末の端数は最後の週にまとめる。
 *   例）2026年11月（1日が日曜・30日まで）
 *       第1週 1〜7／第2週 8〜14／第3週 15〜21／第4週 22〜30
 *   例）2026年10月（1日が木曜・31日まで）
 *       第1週 1〜3／第2週 4〜10／第3週 11〜17／第4週 18〜24／第5週 25〜31
 * 戻り値: [{ no:1, from:'2026-11-01', to:'2026-11-07', d1:1, d2:7 }, ...]
 */
// ============================================================
//  再アポ（育成）の判定に使う設定とヘルパー（2026-11-12 依頼45b）
//    これまでの判定は「サービス行に消化/継続/追加/終了の目印が無い再来」だった。
//    目印を入れていない店が多いため、回数券を使いに来ただけの人が分母に大量に入り、
//    再アポ契約率が実際の3分の1くらいに見えていた（10月は 195/1,986 = 9.8%）。
//    お客様名で履歴を追い、「新規で来て、まだ契約していない人の再来」だけを数える。
// ============================================================
const REAPPO_DAYS = 90;          // 新規から何日以内の再来を「再アポ」とみなすか

/**
 * 会計日・来店日を [年, 月, 日] にする。読めなければ null。
 * ★BMの来店日は「2026/8/1」のようにゼロ埋めされていない。
 *   区切りを消してから8桁で読もうとすると 202681 になって読めないので、
 *   区切りがある形と8桁の形を別々に見る。
 */
function accYmd_(v) {
  if (!v) return null;
  if (v instanceof Date) return [v.getFullYear(), v.getMonth() + 1, v.getDate()];
  const t = v.toString().trim();
  let m = t.match(/^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/);
  if (m) return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  m = t.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  return null;
}

/** 会計日を Date にする。読めなければ null */
function accDateOf_(v) {
  const a = accYmd_(v);
  return a ? new Date(a[0], a[1] - 1, a[2]) : null;
}

/** 日数の差（b - a） */
function dayDiff_(a, b) {
  if (!a || !b) return 1e9;
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

/**
 * お客様を見分けるキー。名前（空白を取る）→ 無ければフリガナ。両方空なら ''。
 * ★名前そのものは data.json に出さない（個人情報）。突き合わせに使うだけ。
 */
function custKeyOf_(name, kana) {
  const n = (name || '').toString().replace(/[\s\u3000]/g, '');
  if (n) return n;
  const k = (kana || '').toString().replace(/[\s\u3000]/g, '');
  return k || '';
}

/** 実績がある月の週の区切りをまとめて返す（画面が週をそのまま使えるように） */
function buildWeeksMap_(actual) {
  const out = {};
  Object.keys(actual || {}).forEach(function (ym) {
    out[ym] = monthWeeks_(ym);
  });
  return out;
}

/** 同じ長さに揃えて配列を足す（週ごとの数の合算） */
function addArrays_(a, b) {
  const x = a || [], y = b || [];
  const n = Math.max(x.length, y.length);
  const out = [];
  for (let i = 0; i < n; i++) out.push((x[i] || 0) + (y[i] || 0));
  return out;
}

/** 会計日を yyyymmdd の数にする。読めなければ 0 */
function accDayNum_(v) {
  const a = accYmd_(v);
  return a ? a[0] * 10000 + a[1] * 100 + a[2] : 0;
}

function monthWeeks_(ym) {
  const y = parseInt(String(ym).slice(0, 4), 10);
  const m = parseInt(String(ym).slice(4, 6), 10);
  if (!y || !m) return [];
  const last = new Date(y, m, 0).getDate();
  const cuts = [1];
  for (let d = 2; d <= last; d++) {
    if (new Date(y, m - 1, d).getDay() === 0) cuts.push(d);   // 日曜から新しい週
  }
  const weeks = [];
  for (let i = 0; i < cuts.length; i++) {
    weeks.push({ d1: cuts[i], d2: (i + 1 < cuts.length) ? cuts[i + 1] - 1 : last });
  }
  // 月末の端数（7日未満）は最後の週にまとめる
  if (weeks.length > 1) {
    const tail = weeks[weeks.length - 1];
    if (tail.d2 - tail.d1 + 1 < 7) {
      weeks[weeks.length - 2].d2 = tail.d2;
      weeks.pop();
    }
  }
  const pad = function (n) { return ('0' + n).slice(-2); };
  return weeks.map(function (w, i) {
    return { no: i + 1, d1: w.d1, d2: w.d2,
             from: y + '-' + pad(m) + '-' + pad(w.d1),
             to:   y + '-' + pad(m) + '-' + pad(w.d2) };
  });
}

/** 日（1〜31）が何週目か。monthWeeks_ の並びに合わせる（0始まり） */
function weekIndexOf_(weeks, day) {
  for (let i = 0; i < weeks.length; i++) {
    if (day >= weeks[i].d1 && day <= weeks[i].d2) return i;
  }
  return -1;
}

function buildTargetMonths_(back, today) {
  const t = today || new Date();
  const y = t.getFullYear();
  const m = t.getMonth() + 1;          // 1〜12
  const n = (back && back > 0) ? back : 24;
  const out = [];
  const push = function (yy, mm) {
    out.push(String(yy) + ('0' + mm).slice(-2));
  };
  // 今月から過去 n か月（古い順）
  for (let i = n - 1; i >= 0; i--) {
    let yy = y, mm = m - i;
    while (mm <= 0) { mm += 12; yy -= 1; }
    push(yy, mm);
  }
  // 今年の残りの月（来月〜12月）
  for (let mm = m + 1; mm <= 12; mm++) push(y, mm);
  return out;
}

const TARGET_MONTHS = buildTargetMonths_(TARGET_MONTHS_BACK);

// ============================================================
//  過去分（2025年以前）の取り込み（2026-11-19 依頼：11/18の回答①②）
//
//  毎日の更新は今までどおり「今月から過去24か月」だけを読む。
//  GASは1回6分までなので、ここを36か月に広げると毎日の更新が落ちるおそれがある。
//  そこで過去分は、手で1回だけ bakeLegacyActual('202507','202512') のように走らせ、
//  結果をドライブの legacy_actual.json に置いておく。
//  毎日の更新（exportToGitHub → buildData）は、その結果を読んで足すだけなので重くならない。
//
//  2026年1月より前は、当時の会計の入れ方が今と違う（「継続購入なし」の文言や
//  都度払いの入れ方）。売上・施術数・新規数はそのまま使い、
//  契約率・再アポ・継続は画面で「参考値」と出す。
// ============================================================

// 読みにいく月を、実行中だけ差し替える箱（普段は null）。
//   TARGET_MONTHS そのものは変えない。焼き込みのときだけ入れて、必ず戻す。
let MONTHS_OVERRIDE = null;

/** いま読みにいく月の一覧（古い順） */
function targetMonths_() { return MONTHS_OVERRIDE || TARGET_MONTHS; }

const LEGACY_ACTUAL_FILE = 'legacy_actual.json';   // ドライブに置く焼き込み結果
const REFERENCE_UNTIL_YM = '202512';               // この月までは参考値として出す

/** fromYm〜toYm（YYYYMM）を古い順に並べる。読めなければ空 */
function monthsBetween_(fromYm, toYm) {
  const a = String(fromYm || '').replace(/[^0-9]/g, '');
  const b = String(toYm || fromYm || '').replace(/[^0-9]/g, '');
  if (a.length !== 6 || b.length !== 6) return [];
  const from = (a <= b) ? a : b;
  const to   = (a <= b) ? b : a;
  const out = [];
  let y = parseInt(from.slice(0, 4), 10);
  let m = parseInt(from.slice(4, 6), 10);
  for (let guard = 0; guard < 240; guard++) {
    const ym = String(y) + ('0' + m).slice(-2);
    out.push(ym);
    if (ym >= to) break;
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return out;
}

/** 焼き込んである過去分（月→店→数字）。無ければ {} */
function readLegacyActual_() {
  try {
    const txt = webappReadFile_(LEGACY_ACTUAL_FILE);
    if (!txt) return {};
    const obj = JSON.parse(txt);
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    Logger.log('⚠️ 過去分（' + LEGACY_ACTUAL_FILE + '）を読めません: ' + e);
    return {};
  }
}

function writeLegacyActual_(obj) {
  return webappSaveFile_(LEGACY_ACTUAL_FILE, JSON.stringify(obj));
}

/**
 * 毎日の更新で読まない古い月を、焼き込んだ結果から足す。
 *   normalized_actual は書き換えず、足したものを返す。
 *   すでに中身がある月（スプシから読めた月）は上書きしない。
 * 戻り値: { data: 月→店→数字, months: 足した月の一覧 }
 */
function mergeLegacyActual_(normalized) {
  const out = {};
  Object.keys(normalized || {}).forEach(function (m) { out[m] = normalized[m]; });
  const added = [];
  const legacy = readLegacyActual_();
  Object.keys(legacy).forEach(function (m) {
    const have = out[m] && Object.keys(out[m]).length;
    if (have) return;
    if (!legacy[m] || !Object.keys(legacy[m]).length) return;
    out[m] = legacy[m];
    added.push(m);
  });
  added.sort();
  return { data: out, months: added };
}

/**
 * 過去分を集計して焼き込む（手で1回ずつ走らせる）。
 *   例）bakeLegacyActual('202507', '202512')
 *
 *   ★6分の制限があるので、一度に6か月までにしてください。
 *     走らせる前に、その月のタブ（YYYYMM_実績 / YYYYMM_実績_BM）が
 *     スプシに入っていること（backfill.py で取り込み済み）を確かめてください。
 */
function bakeLegacyActual(fromYm, toYm) {
  const months = monthsBetween_(fromYm, toYm);
  if (!months.length) {
    Logger.log('❌ 月の指定が読めません（例：bakeLegacyActual("202507","202512")）');
    return;
  }
  if (months.length > 12) {
    Logger.log('❌ 一度に多すぎます（' + months.length + 'か月）。6か月ずつにしてください');
    return;
  }
  const t0 = Date.now();
  Logger.log('📦 過去分を集計します: ' + months.join(', '));
  MONTHS_OVERRIDE = months;
  let built = null;
  try {
    built = buildData(null, false);
  } finally {
    MONTHS_OVERRIDE = null;     // 失敗しても必ず戻す（戻さないと毎日の更新が狂う）
  }
  const store = readLegacyActual_();
  let got = 0;
  months.forEach(function (m) {
    const rec = built && built.actual_data ? built.actual_data[m] : null;
    if (rec && Object.keys(rec).length) {
      store[m] = rec;
      got++;
      Logger.log('  ' + m + ' … ' + Object.keys(rec).length + '店');
    } else {
      delete store[m];
      Logger.log('  ' + m + ' … 中身がありません（タブが無いか空）');
    }
  });
  writeLegacyActual_(store);
  Logger.log('✅ 焼き込みました（' + got + 'か月 / ' + Math.round((Date.now() - t0) / 1000) + '秒）'
             + ' いま入っている月: ' + Object.keys(store).sort().join(', '));
}

/** いま何が焼き込まれているか見る */
function legacyActualStatus() {
  const store = readLegacyActual_();
  const ms = Object.keys(store).sort();
  if (!ms.length) { Logger.log('焼き込みはまだありません'); return; }
  ms.forEach(function (m) {
    Logger.log(m + ' … ' + Object.keys(store[m]).length + '店');
  });
  Logger.log('合計 ' + ms.length + 'か月（' + ms[0] + '〜' + ms[ms.length - 1] + '）');
}

/** 焼き込みを消す（やり直したいとき） */
function clearLegacyActual() {
  writeLegacyActual_({});
  Logger.log('焼き込みを空にしました');
}

// ============================================================
//  回数券の価格表（2026-11-27 依頼57の1章）
//
//  「店舗の課題（今月の達成プラン）」の提案に使う回数券の名前と価格。
//  正はキム兄さんのスプシ1か所だけ。ドライブのチラシ（PDF・画像）は読まない。
//
//    スプシ … 「回数券価格表（ダッシュボード用）」／シート「回数券価格表」
//    列     … ブランド／区分／コース／回数／価格（税込・円）／1回あたり（円）／
//             達成プランに使う／メモ
//
//  ・列の位置で決め打ちしない。「ブランド」と書いてある見出しの行を探して、
//    見出しの名前で列を決める（列が増えても並びが変わっても動く）
//  ・「達成プランに使う」が TRUE の行だけを data.json に入れる
//    （キム兄さんが TRUE/FALSE を変えれば、次の更新から提案も変わる）
//  ・空の行（ブランドの区切り）、最後の「使い方：…」の行、価格が数字でない行は飛ばす
//  ・読めなかったときは、前回ドライブに控えた表を使い、読めなかったことを画面に出す
// ============================================================
const SS_KAISUKEN_PRICE_FALLBACK_ID = '12S_LysojyEwsjzuJdcK_T1yD2lkmoEz0TXj3izZMdOk';
const KAISUKEN_PRICE_TAB  = '回数券価格表';
const KAISUKEN_PRICE_FILE = 'kaisuken_price.json';   // 読めなかったとき用の控え
// 区分がこれなら、回数券の名前に区分を付けない（レディースが既定の商品）
const KAISUKEN_PLAIN_KUBUN = 'レディース';

/** 価格表のスプシを開く。プロパティ SS_KAISUKEN_PRICE があればそちらを使う */
function getKaisukenPriceSS_() {
  const id = PropertiesService.getScriptProperties().getProperty('SS_KAISUKEN_PRICE');
  return SpreadsheetApp.openById(id || SS_KAISUKEN_PRICE_FALLBACK_ID);
}

/** 「134,400」「¥134,400」「134400」→ 134400。数字にならなければ null */
function kaisukenNum_(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const t = String(v).replace(/[,，\s¥円]/g, '');
  if (!/^-?[0-9]+(\.[0-9]+)?$/.test(t)) return null;
  const n = parseFloat(t);
  return isFinite(n) ? n : null;
}

/** 「達成プランに使う」の判定。チェックボックス（true）でも文字（TRUE/○）でもOK */
function kaisukenIsTrue_(v) {
  if (v === true) return true;
  if (v === false || v == null || v === '') return false;
  const t = String(v).trim().toUpperCase();
  return t === 'TRUE' || t === '1' || t === 'YES' || t === '○' || t === 'はい';
}

/**
 * 回数券の名前を作る（依頼57 1-7）。
 *   「コース＋回数＋回券」。区分がレディース以外なら（区分）を付ける。
 *   メモに「物販付き」とあれば（物販付き）を付ける。
 *   コース名にもう回数が入っているもの（LABOの「2回コース」など）はそのまま。
 */
function kaisukenName_(course, times, kubun, memo) {
  const c = String(course || '').trim();
  let name = /[0-9０-９]\s*回/.test(c) ? c : (c + String(times) + '回券');
  const k = String(kubun || '').trim();
  if (k && k !== KAISUKEN_PLAIN_KUBUN) name += '（' + k + '）';
  if (String(memo || '').indexOf('物販付き') >= 0) name += '（物販付き）';
  return name;
}

/**
 * 価格表を読む。読めたら { ok:true, by_brand:{...}, rows_total, rows_used }。
 * 読めなければ { ok:false, error:'...' }。
 */
function readKaisukenPrices_() {
  let rows;
  try {
    const sh = getKaisukenPriceSS_().getSheetByName(KAISUKEN_PRICE_TAB);
    if (!sh) return { ok: false, error: 'シート「' + KAISUKEN_PRICE_TAB + '」がありません' };
    rows = sh.getDataRange().getValues();
  } catch (e) {
    return { ok: false, error: 'スプシを開けません: ' + e };
  }
  if (!rows || rows.length < 2) return { ok: false, error: '中身がありません' };

  // ── 見出しの行を探す（「ブランド」と「コース」が同じ行にあるところ）──
  let hrow = -1;
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const line = rows[i].map(function (v) { return String(v == null ? '' : v); });
    const hasB = line.some(function (t) { return t.indexOf('ブランド') >= 0; });
    const hasC = line.some(function (t) { return t.indexOf('コース') >= 0; });
    if (hasB && hasC) { hrow = i; break; }
  }
  if (hrow < 0) return { ok: false, error: '見出しの行（ブランド／コース）が見つかりません' };

  // ── 見出しの名前で列を決める（位置は決め打ちしない）──
  const col = { brand: -1, kubun: -1, course: -1, times: -1, price: -1, per: -1, use: -1, memo: -1 };
  rows[hrow].forEach(function (v, idx) {
    const t = String(v == null ? '' : v).trim();
    if (!t) return;
    if (col.brand  < 0 && t.indexOf('ブランド') >= 0) col.brand  = idx;
    else if (col.kubun  < 0 && t.indexOf('区分')   >= 0) col.kubun  = idx;
    else if (col.course < 0 && t.indexOf('コース') >= 0) col.course = idx;
    else if (col.times  < 0 && t.indexOf('回数')   >= 0) col.times  = idx;
    else if (col.use    < 0 && t.indexOf('達成プラン') >= 0) col.use = idx;
    else if (col.per    < 0 && t.indexOf('1回あたり') >= 0) col.per = idx;
    else if (col.per    < 0 && t.indexOf('１回あたり') >= 0) col.per = idx;
    else if (col.price  < 0 && t.indexOf('価格')   >= 0) col.price  = idx;
    else if (col.memo   < 0 && t.indexOf('メモ')   >= 0) col.memo   = idx;
  });
  if (col.brand < 0 || col.course < 0 || col.price < 0 || col.times < 0) {
    return { ok: false, error: '列（ブランド／コース／回数／価格）が見つかりません' };
  }

  const by_brand = {};
  let total = 0, used = 0;
  const seen = {};
  for (let i = hrow + 1; i < rows.length; i++) {
    const r = rows[i];
    const brand = String(r[col.brand] == null ? '' : r[col.brand]).trim();
    if (!brand) continue;                                  // ブランドの区切りの空行
    if (brand.indexOf('使い方') >= 0) continue;            // 最後の説明の行
    const price = kaisukenNum_(r[col.price]);
    if (price == null || price <= 0) continue;             // 価格が数字でない行
    total++;
    if (col.use >= 0 && !kaisukenIsTrue_(r[col.use])) continue;   // TRUEの行だけ使う
    const times  = kaisukenNum_(r[col.times]) || 0;
    const course = String(r[col.course] == null ? '' : r[col.course]).trim();
    const kubun  = col.kubun >= 0 ? String(r[col.kubun] == null ? '' : r[col.kubun]).trim() : '';
    const memo   = col.memo  >= 0 ? String(r[col.memo]  == null ? '' : r[col.memo]).trim()  : '';
    const name   = kaisukenName_(course, times, kubun, memo);
    const key    = brand + '|' + name + '|' + price;
    if (seen[key]) continue;                               // 同じものが2行あっても1つにする
    seen[key] = true;
    if (!by_brand[brand]) by_brand[brand] = [];
    by_brand[brand].push({
      name:   name,
      price:  Math.round(price),
      times:  Math.round(times),
      course: course,
      kubun:  kubun,
      buppan: memo.indexOf('物販付き') >= 0
    });
    used++;
  }
  // 安い順にそろえておく（画面での並べ替えを減らす）
  Object.keys(by_brand).forEach(function (b) {
    by_brand[b].sort(function (x, y) { return x.price - y.price; });
  });
  if (!used) return { ok: false, error: '「達成プランに使う」がTRUEの行がありません' };
  return { ok: true, by_brand: by_brand, rows_total: total, rows_used: used };
}

/**
 * 画面に渡す形にして返す。読めなかったときは前回の控えを使う。
 *   { by_brand, read_at:'YYYY-MM-DD', rows_total, rows_used, brands:[], fallback:bool, error:'' }
 */
function buildKaisukenPrices_() {
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
  const got = readKaisukenPrices_();
  if (got.ok) {
    const out = {
      by_brand:   got.by_brand,
      brands:     Object.keys(got.by_brand).sort(),
      read_at:    today,
      rows_total: got.rows_total,
      rows_used:  got.rows_used,
      fallback:   false,
      error:      ''
    };
    webappSaveFile_(KAISUKEN_PRICE_FILE, JSON.stringify(out));
    Logger.log('💳 回数券価格表: ' + out.rows_used + '行／' + out.rows_total + '行（'
               + out.brands.join('・') + '）');
    return out;
  }
  Logger.log('⚠️ 回数券価格表を読めません: ' + got.error);
  // 前回の控えを使う（いつの表かを画面に出す）
  try {
    const txt = webappReadFile_(KAISUKEN_PRICE_FILE);
    if (txt) {
      const old = JSON.parse(txt);
      if (old && old.by_brand && Object.keys(old.by_brand).length) {
        old.fallback = true;
        old.error = got.error;
        Logger.log('　→ ' + old.read_at + 'の控えを使います');
        return old;
      }
    }
  } catch (e) {
    Logger.log('⚠️ 控えも読めません: ' + e);
  }
  return { by_brand: {}, brands: [], read_at: '', rows_total: 0, rows_used: 0,
           fallback: true, error: got.error };
}

/** 手で中身を確かめるもの（GASエディタから実行する） */
function kaisukenPriceStatus() {
  const p = buildKaisukenPrices_();
  if (p.fallback) Logger.log('⚠️ 今は読めていません（' + p.error + '）／控え: ' + (p.read_at || 'なし'));
  Object.keys(p.by_brand).sort().forEach(function (b) {
    Logger.log('── ' + b + '（' + p.by_brand[b].length + '件）');
    p.by_brand[b].forEach(function (t) {
      Logger.log('   ' + t.name + '  ' + t.price.toLocaleString() + '円');
    });
  });
  Logger.log('合計 ' + p.rows_used + '件 / 価格のある行 ' + p.rows_total + '行（読んだ日 ' + p.read_at + '）');
}

// ============================================================
//  今週の進捗（理想との比較・原因・対策）  2026-12-10 依頼64
//  ------------------------------------------------------------
//  毎週チームで見る資料。今までCoworkが手で数えてスライドにしていたものを、
//  毎日の更新で自動に作る。
//
//  ★設定はこのブロックの定数だけ。画面（index.html）には数字を直書きしない。
//    画面は data.json の weekly_progress.config を読んで描く。
//
//  対象：加盟店だけ。直営と、1店に複数ブランドが入っている店（梅田・浦和）は入れない。
//        その月に売上がある店だけ。撤退月を過ぎた店は入れない。
// ============================================================

/** ★全画面で使う目標（1店あたり・1か月）。2026-12-18 依頼66で投資回収の前提にそろえた。
 *   ここを直すと、今週の進捗・今月の達成プラン・⑤判定の基準・週次進捗の記録が全部そろう。
 *
 *   売上100万円の中身：
 *     クーポン   6,500円 ×（新規30名＋再アポ6名）＝ 約23万円
 *     新規契約   8件 × 6.5万円 ＝ 52万円
 *     再アポ契約 3件 × 6.5万円 ＝ 約20万円
 *     オプション・物販          ＝ 約5万円
 *                                 合計 約100万円
 *   継続は売上目標に入れない（入れると目標が高くなりすぎるため）。
 *   継続率は「目標50%と実績」を並べて見せるだけ。
 */
const TARGET = {
  new:           30,       // 月の新規数
  rate:          26,       // 新規契約率（%）→ 新規契約数 8件
  newContract:    8,       // 月の新規契約数
  price:      65000,       // 新規契約単価（回数券9万円の一括と頭金4万円が半々）
  reappo:         6,       // 月の再アポ数
  reappoContract: 3,       // 月の再アポ契約数
  couponPrice: 6500,       // クーポン単価
  optionBuppan: 50000,     // オプション・物販（月）
  sales:      1000000,     // 月の売上目標
  keizokuRate:   50        // 継続率（目標として出すだけ。売上目標には入れない）
};

/** 売上100万円の内訳（⑤判定の基準のページにそのまま出す） */
function targetBreakdown_() {
  const coupon = TARGET.couponPrice * (TARGET.new + TARGET.reappo);
  const nc     = TARGET.newContract * TARGET.price;
  const rc     = TARGET.reappoContract * TARGET.price;
  return {
    coupon: coupon, new_contract: nc, reappo_contract: rc,
    option_buppan: TARGET.optionBuppan,
    total: coupon + nc + rc + TARGET.optionBuppan
  };
}

/** グループ（あとから足せる） */
const WEEKLY_GROUPS = [
  { key: 'BelleLIME', label: 'Belle・LIME・LABO', brands: ['Belle', 'LIME', 'LABO'] },
  { key: 'Lift',      label: 'Lift',              brands: ['Lift'] }
];

/** 週次の進捗に入れない店（1店に複数ブランドが入っている店）。
 *  index.html の PLAN_BRAND_MIX と同じ店を書く。 */
const WEEKLY_EXCLUDE_STORES = ['梅田', '浦和'];

/** ★いま集計から外している店（理由つき）。画面の店数の下に出る。
 *  直したら1行消すだけで戻る。 */
const WEEKLY_SKIP_STORES = [
  { store: 'LIME下北沢', why: 'BM会計の整理中' }
];

/** 分布の区切り */
const WEEKLY_CUTS = {
  // 2026-12-18：TARGET（単価6.5万円・率26%）に合わせた区切りに直した
  price:   [90000, 65000, 40000],    // 単価：9万以上／6.5〜9万／4〜6.5万／4万未満
  rate:    [26, 20, 10],             // 率：26%以上／20〜26%／10〜20%／10%未満
  new_low: 0.6                       // 新規：目標以上／目標の60%以上／60%未満
};

/** 原因の判定 */
const WEEKLY_CAUSE = {
  min_new:   5,       // B・D の「新規が○人以上」
  low_price: 40000,   // C の「単価が○円未満」
  low_rate:  20,      // D の「契約率が○%未満」
  new_ratio: 0.6      // A の「理想の新規 × ○」
};

/** 判定と対策の文言（ここを直せば画面も変わる）。
 *  team:'new' の判定は**対策カードを出さない**（新規は別チームが対応するため、
 *  店数だけ「参考：新規担当チーム」として一番下に小さく出す。2026-12-18 依頼66）。 */
const WEEKLY_ACTIONS = [
  { key: 'B', label: '新規はいるのに契約0件', short: '契約0件', team: 'sv',
    cond: '新規 5人以上 かつ 新規契約 0件',
    todo: '今週ロープレを優先して入れ、トーク動画マニュアルの最初の対象にする' },
  { key: 'C', label: '単価が低い（会計を確認）', short: '単価が低い', team: 'sv',
    cond: '新規契約あり かつ 単価 4万円未満',
    todo: '単価4万円未満＝頭金の最低4万円を下回っている。'
        + '支払方法のルール（一括9万円・頭金は最低4万円）を守れているか、会計を確認' },
  { key: 'D', label: '契約率が低い', short: '契約率が低い', team: 'sv',
    cond: '新規 5人以上 かつ 0% < 契約率 < 20%',
    todo: '施術説明動画を優先して入れ、カウンセリングとクロージングを見直す' },
  { key: 'A', label: '新規が来ていない', short: '新規が少ない', team: 'new',
    cond: '新規 < 目標の新規 × 0.6',
    todo: '' }
];

/** ヒアリングシートを先に入れる店の条件（契約が弱い店） */
const WEEKLY_HEARING = {
  min_new:  5,    // 新規がこの人数以上
  max_rate: 20    // 新規契約率がこの%未満
};

/** 入力データのタブ名と列（毎日1行ずつ残す） */
const WEEKLY_SNAP_SHEET = '週次進捗の記録';
const WEEKLY_SNAP_COLS = [
  '日付', '月', 'グループ', '店数',
  '新規/店', '新規契約数/店', '新規契約率', '新規契約単価', '再アポ契約数/店', '継続率', '売上/店',
  '目標新規', '目標契約数', '目標再アポ契約数', '目標売上',
  '契約0件', '契約1件', '契約2件', '契約理想以上',
  '単価13万以上', '単価7-13万', '単価4-7万', '単価4万未満',
  '率35%以上', '率25-35%', '率20-25%', '率20%未満', 'うち率0%',
  '新規理想以上', '新規60%以上', '新規60%未満',
  'A新規が少ない', 'B契約0件', 'C単価が低い', 'D契約率が低い', '理想どおり',
  '更新日時'
];

/** 店の略称 → ブランド（画面の detectBrand と同じ考え方） */
function weeklyBrandOf_(name) {
  const raw = String(name == null ? '' : name).trim();
  // 先頭の【…】［…］（…）を取る
  const norm = raw.replace(/^\s*[\[［【（(][^\]］】）)]*[\]］】）)]\s*/g, '').trim().toLowerCase();
  const brands = [];
  WEEKLY_GROUPS.forEach(function (g) {
    g.brands.forEach(function (b) { if (brands.indexOf(b) < 0) brands.push(b); });
  });
  for (let i = 0; i < brands.length; i++) {
    if (norm.indexOf(brands[i].toLowerCase()) === 0) return brands[i];
  }
  return '';
}

/** 円 → 万円の表示（6.5 のように小数も出す） */
function weeklyMan_(v) {
  const m = (v || 0) / 10000;
  return (Math.abs(m - Math.round(m)) < 0.005) ? String(Math.round(m)) : String(Math.round(m * 10) / 10);
}

function weeklyRound_(v, d) {
  const k = Math.pow(10, d || 0);
  return Math.round((v || 0) * k) / k;
}

/**
 * 今週の進捗を作る。
 *   actual … 月→店→数字（normalized_actual）
 * 戻り値は data.json の weekly_progress に入れるもの。作れなければ null。
 */
/**
 * 新規が来ていない店を「見られていない」「予約されない」に分ける（依頼67の1章）。
 *   HPBレポートの PV と CVR を、同じプラン・同じエリアの平均と比べる。
 *   平均の○割を下回っていたらその原因とみなす。新規担当チームの参考用。
 */
const WEEKLY_HPB_LOW = 0.8;
function weeklyHpbReason_(bb, month, store) {
  const per = bb && bb[month] && bb[month][store];
  if (!per) return '';
  let pv = 0, pvA = 0, cvr = 0, cvrA = 0, n = 0;
  Object.keys(per).forEach(function (brand) {
    const b = per[brand];
    if (b.pv != null) pv += b.pv;
    if (b.pv_avg != null) pvA += b.pv_avg;
    if (b.cvr != null) { cvr = Math.max(cvr, b.cvr); n++; }
    if (b.cvr_avg != null) cvrA = Math.max(cvrA, b.cvr_avg);
  });
  if (pvA > 0 && pv < pvA * WEEKLY_HPB_LOW) return 'pv';      // 見られていない
  if (n && cvrA > 0 && cvr < cvrA * WEEKLY_HPB_LOW) return 'cvr';  // 見られてはいるが予約されない
  if (pvA > 0 || cvrA > 0) return 'ok';                        // HPBは平均なみ
  return '';                                                   // HPBの数字が無い
}

function buildWeeklyProgress_(actual, store_type, store_person, store_closed_month, brand_breakdown) {
  const months = Object.keys(actual || {}).sort();
  if (!months.length) return null;
  const month = months[months.length - 1];
  const rows = actual[month] || {};
  if (!Object.keys(rows).length) return null;

  // ── 時点（その月の last_date の全店の最大）──
  let last = '';
  Object.keys(rows).forEach(function (s) {
    const d = rows[s] && rows[s].last_date;
    if (d && String(d) > last) last = String(d);
  });
  const y = parseInt(month.slice(0, 4), 10);
  const m = parseInt(month.slice(4, 6), 10);
  const daysInMonth = new Date(y, m, 0).getDate();
  let day = 0;
  if (last && last.slice(0, 4) + last.slice(5, 7) === month) day = parseInt(last.slice(8, 10), 10);
  if (!day) day = Math.min(daysInMonth, (new Date()).getDate());
  day = Math.max(1, Math.min(daysInMonth, day));
  const part = day / daysInMonth;

  const ideal = {
    new:             TARGET.new * part,
    contract:        TARGET.newContract * part,
    reappo_contract: TARGET.reappoContract * part,
    rate:            TARGET.rate,            // 率はそのまま
    price:           TARGET.price,           // 単価もそのまま
    keizoku_rate:    TARGET.keizokuRate,     // 継続率は「並べるだけ」（達成率は出さない）
    sales:           TARGET.sales * part
  };

  // ── 対象の店 ──
  const exclude = {};
  WEEKLY_EXCLUDE_STORES.forEach(function (s) { exclude[s] = true; });
  const skipped = [];      // 集計から外した店（理由つき。画面に出す）
  const skipMap = {};
  WEEKLY_SKIP_STORES.forEach(function (x) { skipMap[x.store] = x.why; });
  const groupOf = {};
  WEEKLY_GROUPS.forEach(function (g) {
    g.brands.forEach(function (b) { groupOf[b] = g.key; });
  });

  const stores = [];
  Object.keys(rows).forEach(function (s) {
    if ((store_type || {})[s] !== '加盟') return;                 // 加盟店だけ
    if (exclude[s]) return;                                       // 梅田・浦和
    const closed = (store_closed_month || {})[s];
    if (closed && String(month) > String(closed)) return;         // 撤退した店
    const r = rows[s] || {};
    if ((r.total_sales || 0) <= 0) return;                        // その月に売上がある店
    const g = groupOf[weeklyBrandOf_(s)];
    if (!g) return;                                               // Areum・LINOなどは今は入れない
    if (skipMap[s]) { skipped.push({ store: s, g: g, why: skipMap[s] }); return; }
    const nNew = r.new_count || 0;
    const nCon = r.new_contract_count || 0;
    const amt  = r.new_contract_sales || 0;
    const kzEnd = r.keizoku_end_count || 0;
    stores.push({
      s: s, g: g,
      p: (store_person || {})[s] || '',
      n: nNew, c: nCon,
      r: nNew > 0 ? weeklyRound_(nCon / nNew * 100, 1) : null,
      u: nCon > 0 ? Math.round(amt / nCon) : null,
      amt: amt,
      // 再アポ契約（目標に入っている）と継続（目標外・並べるだけ）
      rc: r.reappo_contract_count || 0,
      kz_end: kzEnd,
      kz_cont: r.keizoku_continue_count || 0,
      op: (r.option_sales || 0) + (r.buppan_sales || 0),
      sales: r.total_sales || 0,
      last: r.last_date || '',
      bm: !!r.has_bm,
      // HPBから見た「新規が来ていない」の内訳（pv=見られていない / cvr=予約されない / ok=平均なみ）
      hpb: weeklyHpbReason_(brand_breakdown, month, s),
      f: []        // 判定（B/C/D/A）。下で入れる
    });
  });
  if (!stores.length) return null;

  // ── 店ごとの判定（表の順＝B・C・A・D）──
  stores.forEach(function (x) {
    if (x.n >= WEEKLY_CAUSE.min_new && x.c === 0) x.f.push('B');
    if (x.c > 0 && x.u != null && x.u < WEEKLY_CAUSE.low_price) x.f.push('C');
    if (x.n >= WEEKLY_CAUSE.min_new && x.r != null && x.r > 0 && x.r < WEEKLY_CAUSE.low_rate) x.f.push('D');
    if (x.n < ideal.new * WEEKLY_CAUSE.new_ratio) x.f.push('A');
    x.ok = (x.f.length === 0 && x.c >= ideal.contract);
  });

  // ── 前月の新規ペース（参考値）──
  const prevYm = (function () {
    const py = (m === 1) ? y - 1 : y;
    const pm = (m === 1) ? 12 : m - 1;
    return String(py) + ('0' + pm).slice(-2);
  })();
  const prevRows = actual[prevYm] || {};
  const prevDays = new Date(parseInt(prevYm.slice(0, 4), 10), parseInt(prevYm.slice(4, 6), 10), 0).getDate();

  // ── グループごとに集計 ──
  const groups = WEEKLY_GROUPS.map(function (g) {
    const list = stores.filter(function (x) { return x.g === g.key; });
    const n = list.length;
    const sum = function (f) { let t = 0; list.forEach(function (x) { t += f(x) || 0; }); return t; };
    const sNew = sum(function (x) { return x.n; });
    const sCon = sum(function (x) { return x.c; });
    const sAmt = sum(function (x) { return x.amt; });
    const sSal = sum(function (x) { return x.sales; });
    const sRc  = sum(function (x) { return x.rc; });
    const sKe  = sum(function (x) { return x.kz_end; });
    const sKc  = sum(function (x) { return x.kz_cont; });
    const sOp  = sum(function (x) { return x.op; });
    const kpi = {
      new:             n > 0 ? sNew / n : 0,
      contract:        n > 0 ? sCon / n : 0,
      rate:            sNew > 0 ? sCon / sNew * 100 : 0,
      price:           sCon > 0 ? sAmt / sCon : 0,
      reappo_contract: n > 0 ? sRc / n : 0,
      keizoku_rate:    sKe > 0 ? sKc / sKe * 100 : 0,   // 目標外（並べるだけ）
      option_buppan:   n > 0 ? sOp / n : 0,
      sales:           n > 0 ? sSal / n : 0
    };
    const ratio = {};
    ['new', 'contract', 'rate', 'price', 'reappo_contract', 'sales'].forEach(function (k) {
      ratio[k] = ideal[k] > 0 ? kpi[k] / ideal[k] : 0;
    });

    // 分布：新規契約数（理想の件数で区切りを変える）
    //   目標以上／2〜(目標-1)件／1件／0件。目標の件数で区切りが変わる。
    //   （2026-12-18 依頼66で目標が8件になり、目標が5件以上のときに
    //     3件・4件がどの区切りにも入らない穴ができていたので、真ん中をまとめた）
    const thr = Math.max(1, Math.ceil(ideal.contract));
    const distContract = [];
    if (thr >= 2) {
      distContract.push({ label: thr + '件以上', min: thr });
      if (thr >= 4)      distContract.push({ label: '2〜' + (thr - 1) + '件', min: 2, max: thr });
      else if (thr === 3) distContract.push({ label: '2件', eq: 2 });
      distContract.push({ label: '1件', eq: 1 });
    } else {
      distContract.push({ label: '1件以上', min: 1 });
    }
    distContract.push({ label: '0件', eq: 0 });
    const dc = distContract.map(function (b) {
      const hit = list.filter(function (x) {
        if (b.min != null) return x.c >= b.min && (b.max == null || x.c < b.max);
        return x.c === b.eq;
      });
      return { label: b.label, n: hit.length, stores: hit.map(function (x) { return x.s; }) };
    });

    // 分布：単価（契約がある店）
    const pc = WEEKLY_CUTS.price;
    const withC = list.filter(function (x) { return x.c > 0 && x.u != null; });
    const dp = [
      { label: weeklyMan_(pc[0]) + '万円以上', lo: pc[0], hi: null },
      { label: weeklyMan_(pc[1]) + '〜' + weeklyMan_(pc[0]) + '万円', lo: pc[1], hi: pc[0] },
      { label: weeklyMan_(pc[2]) + '〜' + weeklyMan_(pc[1]) + '万円', lo: pc[2], hi: pc[1] },
      { label: weeklyMan_(pc[2]) + '万円未満', lo: null, hi: pc[2] }
    ].map(function (b) {
      const hit = withC.filter(function (x) {
        return (b.lo == null || x.u >= b.lo) && (b.hi == null || x.u < b.hi);
      });
      return { label: b.label, n: hit.length, stores: hit.map(function (x) { return x.s; }) };
    });

    // 分布：契約率（新規がいる店）
    const rc = WEEKLY_CUTS.rate;
    const withN = list.filter(function (x) { return x.n > 0 && x.r != null; });
    const dr = [
      { label: rc[0] + '%以上', lo: rc[0], hi: null },
      { label: rc[1] + '〜' + rc[0] + '%', lo: rc[1], hi: rc[0] },
      { label: rc[2] + '〜' + rc[1] + '%', lo: rc[2], hi: rc[1] },
      { label: rc[2] + '%未満', lo: null, hi: rc[2] }
    ].map(function (b) {
      const hit = withN.filter(function (x) {
        return (b.lo == null || x.r >= b.lo) && (b.hi == null || x.r < b.hi);
      });
      return { label: b.label, n: hit.length, stores: hit.map(function (x) { return x.s; }) };
    });
    const zero = withN.filter(function (x) { return x.r === 0; });

    // 分布：新規数
    const dn = [
      { label: '理想以上', lo: ideal.new, hi: null },
      { label: '理想の' + Math.round(WEEKLY_CUTS.new_low * 100) + '%以上', lo: ideal.new * WEEKLY_CUTS.new_low, hi: ideal.new },
      { label: Math.round(WEEKLY_CUTS.new_low * 100) + '%未満', lo: null, hi: ideal.new * WEEKLY_CUTS.new_low }
    ].map(function (b) {
      const hit = list.filter(function (x) {
        return (b.lo == null || x.n >= b.lo) && (b.hi == null || x.n < b.hi);
      });
      return { label: b.label, n: hit.length, stores: hit.map(function (x) { return x.s; }) };
    });

    // 新規が来ていない店の内訳（HPBのPV・CVRで分ける。依頼67）
    const aList = list.filter(function (x) { return x.f.indexOf('A') >= 0; });
    const hpbSplit = {
      pv:  aList.filter(function (x) { return x.hpb === 'pv'; }).map(function (x) { return x.s; }),
      cvr: aList.filter(function (x) { return x.hpb === 'cvr'; }).map(function (x) { return x.s; }),
      ok:  aList.filter(function (x) { return x.hpb === 'ok'; }).map(function (x) { return x.s; }),
      none: aList.filter(function (x) { return !x.hpb; }).map(function (x) { return x.s; })
    };

    // 原因ごとの店数
    const causes = WEEKLY_ACTIONS.map(function (a) {
      const hit = list.filter(function (x) { return x.f.indexOf(a.key) >= 0; });
      return { key: a.key, n: hit.length, stores: hit.map(function (x) { return x.s; }) };
    });
    const okList = list.filter(function (x) { return x.ok; });
    // いちばんの原因＝店数がいちばん多いもの。同じ数なら表の順（B・C・D）が先。
    //   新規不足（A）は別チームの担当なので、いちばんの原因には選ばない（依頼66）
    const svKeys = {};
    WEEKLY_ACTIONS.forEach(function (a) { if (a.team !== 'new') svKeys[a.key] = true; });
    let top = '', topN = 0;
    causes.forEach(function (c) { if (svKeys[c.key] && c.n > topN) { topN = c.n; top = c.key; } });

    // 参考値
    const zeroC = list.filter(function (x) { return x.c === 0; });
    const zeroFew = zeroC.filter(function (x) { return x.n < WEEKLY_CAUSE.min_new; });
    const overP = list.filter(function (x) { return x.c > 0 && x.u != null && x.u >= WEEKLY_CAUSE.low_price; });
    let opAmt = 0, opCon = 0;
    overP.forEach(function (x) { opAmt += x.amt; opCon += x.c; });
    // 前月の新規ペース（同じ条件の店で、前月の1店あたり新規 ÷ 前月の日数 × 時点の日）
    let pN = 0, pCnt = 0;
    list.forEach(function (x) {
      const pr = prevRows[x.s];
      if (pr && (pr.total_sales || 0) > 0) { pN += pr.new_count || 0; pCnt++; }
    });

    // ヒアリングシートを先に入れる店（新規5人以上 かつ 契約率20%未満）
    const hearing = list.filter(function (x) {
      return x.n >= WEEKLY_HEARING.min_new && x.r != null && x.r < WEEKLY_HEARING.max_rate;
    }).sort(function (a, b) { return b.n - a.n; })      // 新規の多い順
      .map(function (x) { return x.s; });

    return {
      key: g.key, label: g.label, stores: n,
      hpb_split: hpbSplit,
      hearing: hearing,
      skipped: skipped.filter(function (x) { return x.g === g.key; })
                      .map(function (x) { return { store: x.store, why: x.why }; }),
      kpi: {
        new:             weeklyRound_(kpi.new, 2),
        contract:        weeklyRound_(kpi.contract, 2),
        rate:            weeklyRound_(kpi.rate, 1),
        price:           Math.round(kpi.price),
        reappo_contract: weeklyRound_(kpi.reappo_contract, 2),
        keizoku_rate:    weeklyRound_(kpi.keizoku_rate, 1),
        option_buppan:   Math.round(kpi.option_buppan),
        sales:           Math.round(kpi.sales)
      },
      ratio: {
        new:             weeklyRound_(ratio.new, 3),
        contract:        weeklyRound_(ratio.contract, 3),
        rate:            weeklyRound_(ratio.rate, 3),
        price:           weeklyRound_(ratio.price, 3),
        reappo_contract: weeklyRound_(ratio.reappo_contract, 3),
        sales:           weeklyRound_(ratio.sales, 3)
      },
      sums: { new: sNew, contract: sCon, amount: sAmt, sales: sSal,
              reappo_contract: sRc, keizoku_end: sKe, keizoku_continue: sKc },
      dist: { contract: dc, price: dp, rate: dr, new: dn, rate_zero: zero.length,
              rate_zero_stores: zero.map(function (x) { return x.s; }) },
      causes: causes,
      ok: { n: okList.length, stores: okList.map(function (x) { return x.s; }) },
      top_cause: top,
      ref: {
        zero_contract: zeroC.length,
        zero_contract_few_new: zeroFew.length,
        prev_month_new_pace: pCnt > 0 ? weeklyRound_(pN / pCnt / prevDays * day, 2) : null,
        prev_month_stores: pCnt,
        price_over_cut: opCon > 0 ? Math.round(opAmt / opCon) : null,
        price_over_cut_stores: overP.length
      }
    };
  });

  return {
    month: month,
    asof: last,
    day: day,
    days_in_month: daysInMonth,
    ideal: {
      new:             weeklyRound_(ideal.new, 2),
      contract:        weeklyRound_(ideal.contract, 2),
      reappo_contract: weeklyRound_(ideal.reappo_contract, 2),
      rate:            ideal.rate,
      price:           ideal.price,
      keizoku_rate:    ideal.keizoku_rate,
      sales:           Math.round(ideal.sales)
    },
    config: {
      ideal_month: TARGET,
      target: TARGET,
      breakdown: targetBreakdown_(),
      hearing: WEEKLY_HEARING,
      skip_stores: WEEKLY_SKIP_STORES,
      groups: WEEKLY_GROUPS,
      exclude_stores: WEEKLY_EXCLUDE_STORES,
      cuts: WEEKLY_CUTS,
      cause: WEEKLY_CAUSE,
      actions: WEEKLY_ACTIONS,
      snap_sheet: WEEKLY_SNAP_SHEET
    },
    groups: groups,
    skipped: skipped,
    stores: stores.map(function (x) {
      return { s: x.s, g: x.g, p: x.p, n: x.n, c: x.c, r: x.r, u: x.u,
               rc: x.rc, kz_end: x.kz_end, kz_cont: x.kz_cont, op: x.op,
               sales: x.sales, last: x.last, bm: x.bm, f: x.f, ok: x.ok };
    }),
    prev: null      // 先週の同じ曜日。下で入れる
  };
}

// ------------------------------------------------------------
//  毎週の記録（スナップショット）
// ------------------------------------------------------------

/** 1グループぶんの記録の行を作る */
function weeklySnapRow_(wp, g, now) {
  const d = function (list, i) { return (list && list[i]) ? list[i].n : 0; };
  const cause = function (k) {
    const c = (g.causes || []).filter(function (x) { return x.key === k; })[0];
    return c ? c.n : 0;
  };
  // 契約数の分布は「理想以上／2件／1件／0件」の順。短いときは後ろから合わせる
  const dc = g.dist.contract;
  const over = dc[0] ? dc[0].n : 0;
  const two  = (dc.filter(function (x) { return x.label.indexOf('2') === 0; })[0] || {}).n || 0;
  const one  = (dc.filter(function (x) { return x.label === '1件'; })[0] || {}).n || 0;
  const zero = (dc.filter(function (x) { return x.label === '0件'; })[0] || {}).n || 0;
  return [
    wp.asof, wp.month, g.label, g.stores,
    g.kpi.new, g.kpi.contract, g.kpi.rate, g.kpi.price, g.kpi.reappo_contract,
    g.kpi.keizoku_rate, g.kpi.sales,
    wp.ideal.new, wp.ideal.contract, wp.ideal.reappo_contract, wp.ideal.sales,
    zero, one, two, over,
    d(g.dist.price, 0), d(g.dist.price, 1), d(g.dist.price, 2), d(g.dist.price, 3),
    d(g.dist.rate, 0), d(g.dist.rate, 1), d(g.dist.rate, 2), d(g.dist.rate, 3), g.dist.rate_zero,
    d(g.dist.new, 0), d(g.dist.new, 1), d(g.dist.new, 2),
    cause('A'), cause('B'), cause('C'), cause('D'), g.ok.n,
    now
  ];
}

/**
 * 記録を「ダッシュボード入力データ」に残す（同じ日・同じグループは上書き）。
 * あわせて、先週の同じ曜日の行を読んで wp.prev に入れる。
 */
function weeklySnapshot_(wp) {
  if (!wp || !wp.groups || !wp.groups.length) return;
  let ss, sh;
  try {
    ss = udGetSS_();
    sh = udSheet_(ss, WEEKLY_SNAP_SHEET, WEEKLY_SNAP_COLS);
  } catch (e) {
    Logger.log('⚠️ 週次進捗の記録を開けません: ' + e);
    return;
  }
  const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
  let values = [];
  try {
    values = sh.getDataRange().getValues();
  } catch (e) {
    Logger.log('⚠️ 週次進捗の記録を読めません: ' + e);
    return;
  }
  const head = values[0] || WEEKLY_SNAP_COLS;
  const iDate = head.indexOf('日付');
  const iGrp  = head.indexOf('グループ');
  const keyOf = function (dateCell, grp) {
    let dv = dateCell;
    if (Object.prototype.toString.call(dv) === '[object Date]') {
      dv = Utilities.formatDate(dv, 'Asia/Tokyo', 'yyyy-MM-dd');
    }
    return String(dv == null ? '' : dv).trim() + '|' + String(grp == null ? '' : grp).trim();
  };
  const rowNo = {};
  for (let i = 1; i < values.length; i++) {
    rowNo[keyOf(values[i][iDate], values[i][iGrp])] = i + 1;
  }

  // 先週の同じ曜日
  const prevDate = (function () {
    const p = String(wp.asof || '').split('-');
    if (p.length < 3) return '';
    const dt = new Date(parseInt(p[0], 10), parseInt(p[1], 10) - 1, parseInt(p[2], 10));
    dt.setDate(dt.getDate() - 7);
    return Utilities.formatDate(dt, 'Asia/Tokyo', 'yyyy-MM-dd');
  })();
  const prev = {};
  if (prevDate) {
    wp.groups.forEach(function (g) {
      const at = rowNo[prevDate + '|' + g.label];
      if (!at) return;
      const r = values[at - 1];
      const get = function (name) {
        const i = head.indexOf(name);
        const v = (i >= 0 && i < r.length) ? r[i] : null;
        const num = parseFloat(v);
        return isFinite(num) ? num : null;
      };
      prev[g.key] = {
        date: prevDate,
        new: get('新規/店'), contract: get('新規契約数/店'), rate: get('新規契約率'),
        price: get('新規契約単価'), sales: get('売上/店')
      };
    });
  }
  wp.prev = Object.keys(prev).length ? prev : null;

  // 今日の行を書く（同じ日・同じグループは上書き）
  const add = [], upd = [];
  wp.groups.forEach(function (g) {
    const row = weeklySnapRow_(wp, g, now);
    const at = rowNo[wp.asof + '|' + g.label];
    if (at) upd.push([at, row]);
    else add.push(row);
  });
  try {
    upd.forEach(function (x) {
      sh.getRange(x[0], 1, 1, WEEKLY_SNAP_COLS.length).setValues([x[1]]);
    });
    if (add.length) {
      sh.getRange(sh.getLastRow() + 1, 1, add.length, WEEKLY_SNAP_COLS.length).setValues(add);
    }
    Logger.log('📈 週次進捗の記録: ' + wp.asof + ' 入れ替え' + upd.length + '行 / 追記' + add.length + '行'
               + (wp.prev ? '（先週 ' + prevDate + ' と比べます）' : '（先週の記録はまだありません）'));
  } catch (e) {
    Logger.log('⚠️ 週次進捗の記録を書けません: ' + e);
  }
}

/** 手で中身を見るもの（GASエディタから実行する） */
function weeklyProgressStatus() {
  const built = buildData(null, false);
  const wp = built.weekly_progress;
  if (!wp) { Logger.log('作れませんでした'); return; }
  Logger.log('%s 時点（%d日 / %d日）', wp.asof, wp.day, wp.days_in_month);
  Logger.log('理想: 新規%s人 / 契約%s件 / 率%s%% / 単価%s円 / 売上%s円',
             wp.ideal.new, wp.ideal.contract, wp.ideal.rate, wp.ideal.price, wp.ideal.sales);
  wp.groups.forEach(function (g) {
    Logger.log('── %s（%d店）', g.label, g.stores);
    Logger.log('   新規%s / 契約%s / 率%s%% / 単価%s円 / 売上%s円',
               g.kpi.new, g.kpi.contract, g.kpi.rate, g.kpi.price, g.kpi.sales);
    Logger.log('   いちばんの原因: %s', g.top_cause);
    g.causes.forEach(function (c) { Logger.log('     %s … %d店', c.key, c.n); });
  });
}

// ============================================================
//  クーポンと契約（2026-12-22 依頼67の2章）
//  ------------------------------------------------------------
//  予約時のクーポンが契約につながっているかを、全体でも店ごとでも見られるようにする。
//
//  数え方（2つの元データを、クーポンの「名前」でつなぐ）
//    ① 売上明細（会計）… 新規のお客様の会計ごとに、
//         クーポン行（カテゴリ＝メニュー付クーポン）の名前と金額、
//         その会計に契約の印があるか、契約行の金額
//       → クーポンごとの 新規数・契約数・契約率・契約単価
//    ② 予約情報（予約CSV）… 予約時のクーポン名とステータス
//       → クーポンごとの 予約数・来店数・来店率
//
//  ★お客様名は使わない（名前で突き合わせない）。クーポンの名前だけでつなぐので、
//    data.json に個人情報は入らない。
//
//  クーポン名は表記ゆれが多いので、価格帯と「中身の種類」でもまとめられるようにする。
//  種類を決める言葉は COUPON_KINDS の1か所だけ。
// ============================================================

/** 何か月ぶん持つか（今月・先月・先々月） */
const COUPON_MONTHS_BACK = 3;

/** getActualData が集めたクーポンの入れ物（buildData が読む） */
let LAST_COUPON_AGG = null;

/** 価格帯の区切り（円）。上から順に当てはめる */
const COUPON_PRICE_BANDS = [
  { key: 'p8',  label: '8,000円以上',      min: 8000, max: null },
  { key: 'p58', label: '5,000〜8,000円',   min: 5000, max: 8000 },
  { key: 'p35', label: '3,000〜5,000円',   min: 3000, max: 5000 },
  { key: 'p0',  label: '3,000円未満',      min: null, max: 3000 }
];

/** 中身の種類（クーポン名に入っている言葉で決める。上から順に当てはめる） */
const COUPON_KINDS = [
  { key: 'herb',   label: 'ハーブピーリング', words: ['ハーブピーリング', 'ハーブ'] },
  { key: 'pore',   label: '毛穴',             words: ['毛穴', 'いちご鼻', '黒ずみ', '角栓'] },
  { key: 'acne',   label: 'ニキビ',           words: ['ニキビ', 'にきび'] },
  { key: 'lift',   label: 'リフト・小顔',     words: ['リフト', '小顔', 'たるみ', 'ハイフ', 'HIFU'] },
  { key: 'derma',  label: 'ダーマ・針',       words: ['ダーマ', 'ポテンツァ', '針'] },
  { key: 'ldm',    label: 'LDM・水光',       words: ['LDM', '水光', '陶器肌', '白玉'] },
  { key: 'body',   label: '痩身・ボディ',     words: ['痩身', 'ボディ', 'キャビ', '脂肪'] },
  { key: 'hair',   label: '脱毛',             words: ['脱毛'] },
  { key: 'counse', label: 'カウンセリング',   words: ['カウンセリング', '肌質診断', '診断'] },
  { key: 'other',  label: 'その他',           words: [] }
];

/** クーポン名から種類を決める */
function couponKindOf_(name) {
  const n = String(name || '');
  for (let i = 0; i < COUPON_KINDS.length; i++) {
    const k = COUPON_KINDS[i];
    for (let j = 0; j < k.words.length; j++) {
      if (n.indexOf(k.words[j]) >= 0) return k.key;
    }
  }
  return 'other';
}

/** 金額から価格帯を決める */
function couponBandOf_(price) {
  const p = Number(price) || 0;
  for (let i = 0; i < COUPON_PRICE_BANDS.length; i++) {
    const b = COUPON_PRICE_BANDS[i];
    if ((b.min == null || p >= b.min) && (b.max == null || p < b.max)) return b.key;
  }
  return 'p0';
}

/** クーポン名の掃除（前後の空白・全角空白をそろえる。名前そのものは変えない） */
function couponNormName_(s) {
  return String(s == null ? '' : s).replace(/[　\s]+/g, ' ').trim();
}

/**
 * 予約情報から、クーポンごとの 予約数・来店数 を数える。
 *   戻り値: { 'YYYYMM': { 'クーポン名': { b: 予約数, v: 来店数 } } }
 *   予約スプシが無い・読めないときは {}（画面は会計ぶんだけ出す）
 */
function couponBookingCounts_(months) {
  const out = {};
  let ss, alias;
  try {
    ss = getReserveSS_();
    alias = loadReserveAlias_(ss);
  } catch (e) {
    Logger.log('⚠️ 予約スプシを開けません（クーポンの予約数は出しません）: ' + e);
    return out;
  }
  let tabs = [];
  try { tabs = listReserveMonthSheets_(ss); } catch (e) { return out; }
  // 新しいタブから順に、必要な月ぶんだけ読む（重いので最大3タブ）
  const use = tabs.slice(-COUPON_MONTHS_BACK);
  use.forEach(function (tab) {
    let res;
    try { res = readReservationRows_(ss, tab, alias); } catch (e) { return; }
    (res.rows || []).forEach(function (r) {
      const ym = String(r.visitDate || '').slice(0, 6);
      if (!ym || months.indexOf(ym) < 0) return;
      const name = couponNormName_(r.rsvCoupon);
      if (!name) return;
      if (!out[ym]) out[ym] = {};
      if (!out[ym][name]) out[ym][name] = { b: 0, v: 0 };
      out[ym][name].b++;
      if (resvIsVisited_(r.status)) out[ym][name].v++;
    });
  });
  return out;
}

/**
 * クーポンと契約のまとめを作る。
 *   couponAgg … getActualData が集めた { 月: { 店: { クーポン名: {n,c,amt,cp} } } }
 *   戻り値は data.json の coupon_contract に入れるもの。
 */
function buildCouponContract_(couponAgg, store_type, store_person) {
  if (!couponAgg || !Object.keys(couponAgg).length) return null;
  const months = Object.keys(couponAgg).sort().slice(-COUPON_MONTHS_BACK);
  if (!months.length) return null;

  // 予約数・来店数（クーポン名でつなぐ）
  const booked = couponBookingCounts_(months);

  // クーポン名の辞書（番号で参照して data.json を小さくする）
  const nameIdx = {}, names = [], kinds = [];
  const idOf = function (name) {
    if (nameIdx[name] == null) {
      nameIdx[name] = names.length;
      names.push(name);
      kinds.push(couponKindOf_(name));
    }
    return nameIdx[name];
  };

  const groupOf = {};
  WEEKLY_GROUPS.forEach(function (g) {
    g.brands.forEach(function (b) { groupOf[b] = g.key; });
  });

  const by_month = {};
  months.forEach(function (ym) {
    const perStore = {};     // 店 → [[id, n, c, amt, cp], ...]
    const perCoupon = {};    // id → { n, c, amt, cp, g: {グループ: {n,c,amt}} }
    const src = couponAgg[ym] || {};
    Object.keys(src).forEach(function (store) {
      const g = groupOf[weeklyBrandOf_(store)] || '';
      const rows = [];
      Object.keys(src[store]).forEach(function (name) {
        const a = src[store][name];
        if (!a || !a.n) return;
        const id = idOf(name);
        rows.push([id, a.n, a.c, Math.round(a.amt), Math.round(a.cp)]);
        if (!perCoupon[id]) perCoupon[id] = { n: 0, c: 0, amt: 0, cp: 0, g: {} };
        const t = perCoupon[id];
        t.n += a.n; t.c += a.c; t.amt += a.amt; t.cp += a.cp;
        if (g) {
          if (!t.g[g]) t.g[g] = { n: 0, c: 0, amt: 0 };
          t.g[g].n += a.n; t.g[g].c += a.c; t.g[g].amt += a.amt;
        }
      });
      if (rows.length) {
        rows.sort(function (x, y) { return y[1] - x[1]; });   // 新規の多い順
        perStore[store] = rows;
      }
    });
    Object.keys(perCoupon).forEach(function (id) {
      perCoupon[id].amt = Math.round(perCoupon[id].amt);
      perCoupon[id].cp  = Math.round(perCoupon[id].cp);
    });
    // 予約数・来店数を名前でつなぐ
    const bk = {};
    Object.keys(booked[ym] || {}).forEach(function (name) {
      const id = nameIdx[name];
      if (id == null) return;     // 会計に出てこなかったクーポンは出さない
      bk[id] = booked[ym][name];
    });
    by_month[ym] = { stores: perStore, coupons: perCoupon, booked: bk };
  });

  return {
    months: months,
    names: names,
    kinds: kinds,
    by_month: by_month,
    config: {
      bands: COUPON_PRICE_BANDS,
      kind_labels: COUPON_KINDS.map(function (k) { return { key: k.key, label: k.label }; }),
      has_booking: Object.keys(booked).length > 0
    }
  };
}

/** 手で中身を見るもの（GASエディタから実行する） */
function couponContractStatus() {
  const built = buildData(null, false);
  const cc = built.coupon_contract;
  if (!cc) { Logger.log('作れませんでした'); return; }
  Logger.log('月: %s / クーポンの種類の数: %s', cc.months.join('・'), cc.names.length);
  const ym = cc.months[cc.months.length - 1];
  const m = cc.by_month[ym];
  const rows = Object.keys(m.coupons).map(function (id) {
    const t = m.coupons[id];
    return { name: cc.names[id], n: t.n, c: t.c,
             rate: t.n > 0 ? Math.round(t.c / t.n * 1000) / 10 : 0,
             unit: t.c > 0 ? Math.round(t.amt / t.c) : 0,
             b: (m.booked[id] || {}).b || 0 };
  }).filter(function (x) { return x.n >= 5; })
    .sort(function (a, b) { return b.rate - a.rate; });
  Logger.log('── %s：新規5人以上のクーポン %d件（契約率の高い順）', ym, rows.length);
  rows.slice(0, 20).forEach(function (x) {
    Logger.log('  %s%%  新規%d 契約%d 単価%s円 予約%d  %s',
               x.rate, x.n, x.c, x.unit.toLocaleString(), x.b, x.name.slice(0, 40));
  });
}

// ============================================================
//  新規顧客ヒアリングシート（2026-12-22 依頼67の3章）
//  ------------------------------------------------------------
//  加盟店はGoogleフォームで回収する。回答はフォームにつながった
//  スプレッドシートに入るので、それを毎日の更新で読む。
//
//  ★スプシのIDは、スクリプトプロパティ SS_HEARING に入れる（コードに書かない）。
//    まだ入っていないときは、何もせず null を返す（画面は「まだ回答がありません」）。
//
//  ★お客様の氏名は data.json に入れない（個人情報）。
//    名前は売上明細との突き合わせにだけ使い、出すのは数だけ。
//
//  フォームの項目（2026-12-18 時点）
//    タイムスタンプ／店舗名／氏名／年齢／性別／職業／エステ経験の有無／
//    美容クリニック経験の有無／お悩み／お悩み（具体的に）／契約・未契約／
//    断り理由・契約理由／その他質問
// ============================================================

const HEARING_PROP   = 'SS_HEARING';     // 回答スプシのID（スクリプトプロパティ）
const HEARING_MONTHS = 3;                // 何か月ぶん持つか

/** 列の見つけ方（見出しに含まれる言葉。並びが変わっても動くように） */
const HEARING_COLS = [
  { key: 'at',       words: ['タイムスタンプ', 'timestamp'] },
  { key: 'store',    words: ['店舗'] },
  { key: 'name',     words: ['氏名', 'お名前'] },
  { key: 'age',      words: ['年齢'] },
  { key: 'gender',   words: ['性別'] },
  { key: 'job',      words: ['職業'] },
  { key: 'este',     words: ['エステ経験'] },
  { key: 'clinic',   words: ['クリニック経験'] },
  { key: 'worry',    words: ['お悩み'] },        // 「お悩み（具体的に）」より先に素の「お悩み」が来る想定
  { key: 'worry_d',  words: ['具体的', '深堀'] },
  { key: 'result',   words: ['契約・未契約', '契約状況'] },
  { key: 'reason',   words: ['断り理由', '契約理由', '理由'] },
  { key: 'other',    words: ['その他'] }
];

/** 年齢（記述）→ 年代 */
function hearingAgeBand_(v) {
  const m = String(v == null ? '' : v).match(/\d{1,3}/);
  if (!m) return '不明';
  const n = parseInt(m[0], 10);
  if (!isFinite(n) || n <= 0 || n > 120) return '不明';
  if (n < 20) return '10代';
  if (n >= 70) return '70代以上';
  return (Math.floor(n / 10) * 10) + '代';
}

/** 「契約」かどうか */
function hearingIsContract_(v) {
  const t = String(v == null ? '' : v).trim();
  return t.indexOf('未契約') < 0 && t.indexOf('契約') >= 0;
}

/**
 * 回答を読む。スプシのIDが無い／読めないときは null。
 *   戻り値: { rows:[{ym,store,band,gender,job,este,clinic,worry,result,reason}], unmapped:[], at:'' }
 *   ★氏名は返さない（画面に出さないため）
 */
function readHearing_(storeAliasSet) {
  const id = PropertiesService.getScriptProperties().getProperty(HEARING_PROP);
  if (!id) return null;
  let sh;
  try {
    const ss = SpreadsheetApp.openById(id);
    sh = ss.getSheets()[0];
  } catch (e) {
    Logger.log('⚠️ ヒアリングの回答スプシを開けません: ' + e);
    return null;
  }
  let v;
  try { v = sh.getDataRange().getValues(); } catch (e) { return null; }
  if (!v || v.length < 2) return { rows: [], unmapped: [], at: '' };

  const head = v[0].map(function (x) { return String(x == null ? '' : x); });
  const col = {};
  HEARING_COLS.forEach(function (c) {
    for (let i = 0; i < head.length; i++) {
      if (col[c.key] != null) break;
      for (let j = 0; j < c.words.length; j++) {
        if (head[i].indexOf(c.words[j]) >= 0) {
          // 同じ言葉を含む列が複数あるときは、まだ使われていない列を使う
          const used = Object.keys(col).some(function (k) { return col[k] === i; });
          if (!used) { col[c.key] = i; break; }
        }
      }
    }
  });

  const g = function (row, key) {
    const i = col[key];
    return (i == null || i >= row.length) ? '' : String(row[i] == null ? '' : row[i]).trim();
  };
  const rows = [];
  const unmapped = {};
  for (let i = 1; i < v.length; i++) {
    const r = v[i];
    if (!r || !r.join('')) continue;
    // 店舗名は自由入力なので、店舗一覧の略称に寄せる
    const raw = g(r, 'store');
    const short = pickByName_(storeAliasSet || {}, raw) || (storeAliasSet && storeAliasSet[raw]) || '';
    if (!short) { if (raw) unmapped[raw] = (unmapped[raw] || 0) + 1; }
    // 日付
    let ym = '';
    const at = col.at != null ? r[col.at] : null;
    if (Object.prototype.toString.call(at) === '[object Date]') {
      ym = Utilities.formatDate(at, 'Asia/Tokyo', 'yyyyMM');
    } else {
      const t = String(at == null ? '' : at).replace(/[^\d]/g, '');
      if (t.length >= 6) ym = t.slice(0, 6);
    }
    rows.push({
      ym: ym, store: short || '',
      band:   hearingAgeBand_(g(r, 'age')),
      gender: g(r, 'gender') || '不明',
      job:    g(r, 'job') || '不明',
      este:   g(r, 'este') || '不明',
      clinic: g(r, 'clinic') || '不明',
      worry:  g(r, 'worry') || '不明',
      result: hearingIsContract_(g(r, 'result')) ? 1 : 0,
      reason: g(r, 'reason').slice(0, 200),
      date:   ym ? (ym.slice(0, 4) + '-' + ym.slice(4, 6)) : ''
    });
  }
  return {
    rows: rows,
    unmapped: Object.keys(unmapped).map(function (k) { return { name: k, n: unmapped[k] }; }),
    at: Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm')
  };
}

/**
 * 画面に出す形にまとめる。氏名は入れない。
 *   { months, total, contract, by:{band:{...},gender:{...},...}, stores:{...}, reasons:[...], unmapped:[] }
 */
function buildHearing_(storeAliasSet) {
  const got = readHearing_(storeAliasSet);
  if (!got) return null;
  const months = {};
  got.rows.forEach(function (r) { if (r.ym) months[r.ym] = 1; });
  const keep = Object.keys(months).sort().slice(-HEARING_MONTHS);
  const rows = got.rows.filter(function (r) { return !r.ym || keep.indexOf(r.ym) >= 0; });

  const bucket = function (key) {
    const o = {};
    rows.forEach(function (r) {
      const k = r[key] || '不明';
      if (!o[k]) o[k] = { n: 0, c: 0 };
      o[k].n++; o[k].c += r.result;
    });
    return o;
  };
  const stores = {};
  rows.forEach(function (r) {
    const k = r.store || '（店名が合いません）';
    if (!stores[k]) stores[k] = { n: 0, c: 0 };
    stores[k].n++; stores[k].c += r.result;
  });
  // 断り理由（未契約のものだけ。氏名は入れない）
  const reasons = rows.filter(function (r) { return !r.result && r.reason; })
    .map(function (r) {
      return { store: r.store, date: r.date, band: r.band, worry: r.worry, reason: r.reason };
    });
  // よく出る言葉
  const words = ['高い', '値段', '予算', '考えたい', '持ち帰', '時間', '通えない', '相談', '検討', '距離', '今日は'];
  const wordN = words.map(function (w) {
    return { word: w, n: reasons.filter(function (x) { return x.reason.indexOf(w) >= 0; }).length };
  }).filter(function (x) { return x.n > 0; }).sort(function (a, b) { return b.n - a.n; });

  let c = 0;
  rows.forEach(function (r) { c += r.result; });
  return {
    months: keep, at: got.at,
    total: rows.length, contract: c,
    by: { band: bucket('band'), gender: bucket('gender'), job: bucket('job'),
          este: bucket('este'), clinic: bucket('clinic'), worry: bucket('worry') },
    stores: stores,
    reasons: reasons.slice(0, 300),
    reason_words: wordN,
    unmapped: got.unmapped
  };
}

/** 手で中身を見るもの（GASエディタから実行する） */
function hearingStatus() {
  const ssMaster = getSS('SS_MASTER');
  const listSheet = ssMaster ? ssMaster.getSheetByName('店舗一覧') : null;
  const alias = {};
  if (listSheet) {
    const v = listSheet.getDataRange().getValues();
    for (let i = 1; i < v.length; i++) {
      const sh = v[i][1] ? v[i][1].toString().trim() : '';
      if (sh) { alias[sh] = sh; alias[normStoreName_(sh)] = sh; }
    }
  }
  const h = buildHearing_(alias);
  if (!h) {
    Logger.log('スクリプトプロパティ %s が未設定です（回答スプシのIDを入れてください）', HEARING_PROP);
    return;
  }
  Logger.log('回答 %d件 / 契約 %d件（%s）', h.total, h.contract, h.months.join('・'));
  Object.keys(h.by.band).sort().forEach(function (k) {
    Logger.log('  %s: %d件 契約%d件', k, h.by.band[k].n, h.by.band[k].c);
  });
  if (h.unmapped.length) {
    Logger.log('店名が合わない回答: %s',
      h.unmapped.map(function (x) { return x.name + '(' + x.n + ')'; }).join('、'));
  }
}

const BLOCK      = 12;
const N_BLOCKS   = 40;
const DATA_START = 4; // 0始まりで行4（Excel行5）

// 加盟店新フォーマット定数
const KAMEL_BLOCK      = 16;
const KAMEL_MAX_STORES = 40;
const KAMEL_DATA_START = 5; // 1始まり

// ============================================================
//  スプレッドシート取得ヘルパー
// ============================================================
function getSS(propKey) {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty(propKey);
  if (id) return SpreadsheetApp.openById(id);
  return SpreadsheetApp.getActiveSpreadsheet();
}

// ============================================================
//  ロイヤリティパターン別計算
// ============================================================
// ============================================================
//  店名のスペースのゆれを吸収する（2026-10-02 追加）
//   店舗一覧スプシのA列と、サロンボード/BMが出すCSVの店名で
//   全角スペース(U+3000)と半角スペース(U+0020)が食い違っていることがある。
//   例）小顔/肌質改善/痩身専門店　LIME 松本   ← CSV（全角）
//       小顔/肌質改善/痩身専門店 LIME 松本   ← 店舗一覧A列（半角）
//   そのままだと略称に変換できず、実績がダッシュボードに出ない。
//   ・normStoreName_()  … 全角/半角スペースと連続スペースをまとめ、前後を削る
//   ・addNormAliases_() … 正規化したキーでも引けるよう別名を登録する
//   ・pickByName_()     … まず完全一致、ダメなら正規化して引く
//  完全一致を優先するので、既存の店舗の挙動は変わらない。
// ============================================================
function normStoreName_(s) {
  return String(s == null ? '' : s).replace(/[　\s]+/g, ' ').trim();
}

function addNormAliases_(map) {
  Object.keys(map).forEach(function(k) {
    var n = normStoreName_(k);
    if (n && n !== k && map[n] === undefined) map[n] = map[k];
  });
  return map;
}

function pickByName_(map, name) {
  if (!map) return undefined;
  if (map[name] !== undefined) return map[name];
  var n = normStoreName_(name);
  if (map[n] !== undefined) return map[n];
  return undefined;
}

// BM（ビューティメリット）上の店名 → 店舗一覧の略称。
//   BMの店名と、サロンボードの掲載名が同じ文字列なのに別の店ということがある。
//   例）BM の「ハーブピーリングLIME立川」は 直営 立川（Belle立川・Lift立川と同じ店）、
//       サロンボード アカウントB の同名ページは 加盟の LIME立川 で別の店。
//   店舗一覧スプシの「BM店名対応」タブ（A:BM上の店名 B:略称 C:メモ）に書けば、
//   BMの数字だけ別の店に付け替えられる。タブが無ければ何もしない（従来どおり）。
function readBmNameMap_() {
  const out = {};
  try {
    const sh = getSS('SS_MASTER').getSheetByName('BM店名対応');
    if (!sh) return out;
    const v = sh.getDataRange().getValues();
    for (let i = 1; i < v.length; i++) {
      const a = v[i][0] ? v[i][0].toString().trim() : '';
      const b = v[i][1] ? v[i][1].toString().trim() : '';
      if (a && b) out[a] = b;
    }
    addNormAliases_(out);   // 全角スペースのゆれも引けるようにする
    Logger.log('BM店名対応: ' + Object.keys(out).length + '件');
  } catch (e) {
    Logger.log('⚠️ BM店名対応タブを読めません: ' + e);
  }
  return out;
}

// その月のロイヤリティ。直営だった月は0にする。
//   直営→加盟の切替がある店舗（例：梅田は2026年8月から加盟）で、
//   切替より前の月に加盟のロイヤリティがかかってしまうのを防ぐ。
//   （2026-10-19 追加）
function royaltyForMonth_(storeName, month, sales, pattern, switchMap) {
  if (switchMap && month) {
    const sw = pickByName_(switchMap, storeName);
    if (sw && String(month) < String(sw)) return 0;
  }
  return calcRoyalty(sales, pattern);
}

function calcRoyalty(sales, pattern) {
  const s = Math.round(sales || 0);
  if (!pattern || pattern === '') return Math.round(s * 0.10 + 44000);
  const p = pattern.toString().trim();
  if (/固定.*8[.．]?8万/.test(p)) return 88000;
  if (/固定.*6[.．]?6万/.test(p)) return 66000;
  if (/固定.*5[.．]?5万/.test(p)) return 55000;
  if (/段階/.test(p) || (/70万/.test(p) && /85万/.test(p))) {
    if (s <  700000) return Math.round(s * 0.08);
    if (s <  850000) return Math.round(s * 0.09);
    if (s <  950000) return Math.round(s * 0.10);
    if (s < 1000000) return Math.round(s * 0.12);
    return Math.round(s * 0.15);
  }
  if (/90万/.test(p)) return s < 900000 ? Math.round(s * 0.08) : Math.round(s * 0.10);
  if (/55万/.test(p)) return s < 550000 ? 44000 : Math.round(s * 0.10 + 44000);
  if (/40万/.test(p) && /8[.．]?8万/.test(p)) return s < 400000 ? 88000 : Math.round(s * 0.10 + 44000);
  if (/40万/.test(p) && /4[.．]?4万/.test(p)) return s < 400000 ? 44000 : Math.round(s * 0.10 + 44000);
  if (/15[%％]/.test(p)) return Math.max(Math.round(s * 0.15), 132000);
  if (/10[%％]/.test(p) && /4[.．]?4万/.test(p)) return Math.round(s * 0.10 + 44000);
  if (/10[%％]/.test(p)) return Math.round(s * 0.10);
  if (/8[%％]/.test(p))  return Math.round(s * 0.08);
  if (/5[%％]/.test(p))  return Math.round(s * 0.05);
  return Math.round(s * 0.10 + 44000);
}

// ============================================================
//  担当者タブを動的に取得
// ============================================================
function getPersons() {
  const ss = getSS('SS_KAMEL');
  return ss.getSheets()
    .map(function(s) { return s.getName(); })
    .filter(function(name) {
      return !EXCLUDE_SHEETS.includes(name) && !name.includes('_実績');
    });
}

// ============================================================
//  略称を自動生成
// ============================================================
// 掲載名から飾りを落として、店名の芯だけにする。
//   「【小顔・痩身・医療提携】小顔専門店Lift(リフト) 立川」→「小顔専門店Lift 立川」
//   HPBの掲載名は頭の【…】やブランドの読み（リフト）がよく変わるので、
//   既存店かどうかを見るときはこの形で突き合わせる。
function stripStoreDeco_(name) {
  return normStoreName_(String(name || '')
    .replace(/[【\[［][^】\]］]*[】\]］]/g, '')   // 【…】［…］を落とす
    .replace(/[（(][ァ-ヶー]+[）)]/g, '')          // (リフト) などの読みを落とす
    .replace(/[|｜/／]/g, ' '));
}

// 略称を自動で作る。
//   以前は、ブランド判定が外れると「先頭10文字で切る」作りだったため、
//   「小顔専門店Lift(」のような途中で切れた略称ができていた。
//   （2026-10-19：Liftの掲載名が変わり、既存店10店舗が新店扱いになった）
//   切らずに、拾えたものをそのまま返す。
function generateAbbr(fullName) {
  const core = stripStoreDeco_(fullName);
  const m = core.match(/(LIME|Belle|Lift|LABO|LINO|Areum)\s*(plus\s*)?([^\s]{1,12})/i);
  if (m && m[3]) {
    const b = m[1];
    const brand = (b.toUpperCase() === 'LIME' || b.toUpperCase() === 'LABO'
                   || b.toUpperCase() === 'LINO')
      ? b.toUpperCase()
      : b.charAt(0).toUpperCase() + b.slice(1).toLowerCase();
    return brand + m[3];
  }
  return core;
}

// ============================================================
//  メインデータ生成
// ============================================================
function buildData(since, targetsOnly) {
  const shortToFull     = {};
  const store_short     = {};
  const store_type      = {};
  const royalty_pattern = {};
  const store_person    = {};
  const targets         = {};
  const store_hpb_url   = {};
  // 直営→加盟に切り替わった月（略称→YYYYMM）。この月より前は直営として扱う。
  //   例：梅田は2026年8月に直営から加盟へ。7月以前はロイヤリティがかからない。
  const store_type_switch = {};
  // 画面に出す一言（略称→テキスト）。実績が無い理由などを書いておく。
  //   例：LIME立川「アカウントB未設定のため実績なし」
  const store_note = {};
  // C列（直営/加盟）が空のまま残っている店舗＝キム兄さんの入力待ち。
  // ダッシュボードの一番上に知らせる。
  const needs_input     = [];
  const store_closed_month = {};   // 略称→撤退月(YYYYMM)。この月までは表示、翌月以降は非表示
  const personOrder     = [];   // 担当者の出現順（店舗一覧D列ベース・ダッシュボードのpersons用）
  const personSeen      = {};

  // 店舗マスターをSS_MASTERの店舗一覧タブから読む
  // A=フル名 B=略称 C=直営加盟 D=担当者 E=ロイヤリティパターン F=HPB_URL
  const ssMaster   = getSS('SS_MASTER');
  const listSheet  = ssMaster ? ssMaster.getSheetByName('店舗一覧') : null;
  // 「入力が必要な新店」のお知らせから、店舗一覧タブへ直接飛べるようにする。
  //   #gid を付けておくと、開いたときに店舗一覧タブが選ばれた状態になる。
  let master_url = '';
  try {
    if (ssMaster) {
      master_url = ssMaster.getUrl();
      if (listSheet) master_url += '#gid=' + listSheet.getSheetId();
    }
  } catch (e) {
    Logger.log('⚠️ 店舗一覧のURLを取れません: ' + e);
  }
  // 店舗一覧の中身は、あとで売上目標の突き合わせにも使うので外に出しておく
  let listData = [];
  if (listSheet) {
    listData = listSheet.getDataRange().getValues();
    // ヘッダーから列位置を名前で特定する（列を挿入されても壊れないように）
    //   2026-10-03 修正：HPB_URL を F列固定(index 5)で読んでいたが、
    //   実際の並びは A:店舗名 B:略称 C:直営/加盟 D:担当者 E:ロイヤリティパターン
    //   F:撤退月 G:HPB_URL になっており、撤退月の日付をURLとして読み込んでいた。
    //   そのため store_hpb_url が壊れ、HPBのスクレイピングが動かなくなっていた。
    const headerRow = listData[0] || [];
    let tcol = -1, ucol = -1, scol = -1, ncol = -1;
    headerRow.forEach(function(h, idx){
      const t = h ? h.toString() : '';
      if (t.indexOf('撤退月') >= 0) tcol = idx;
      if (t.indexOf('切替') >= 0) scol = idx;   // 直営加盟_切替月
      if (t.indexOf('備考') >= 0) ncol = idx;   // 画面に出す一言
      if (t.toUpperCase().indexOf('HPB') >= 0 && t.toUpperCase().indexOf('URL') >= 0) ucol = idx;
    });
    if (ucol < 0) ucol = 6;   // 見つからなければ G列を既定にする
    for (let i = 1; i < listData.length; i++) {
      const full   = listData[i][0] ? listData[i][0].toString().trim() : '';
      const short  = listData[i][1] ? listData[i][1].toString().trim() : '';
      const type   = listData[i][2] ? listData[i][2].toString().trim() : '';
      const person = listData[i][3] ? listData[i][3].toString().trim() : '';
      const royPat = listData[i][4] ? listData[i][4].toString().trim() : '';
      const hpbUrl = (ucol >= 0 && listData[i][ucol]) ? listData[i][ucol].toString().trim() : '';
      // 撤退月（YYYYMMに正規化。日付/「2026/5」/「202605」いずれもOK）
      if (tcol >= 0 && short) {
        const cv = listData[i][tcol];
        let closed = '';
        if (cv !== '' && cv != null) {
          if (Object.prototype.toString.call(cv) === '[object Date]') {
            closed = Utilities.formatDate(cv, 'Asia/Tokyo', 'yyyyMM');
          } else {
            const p = cv.toString().trim().split(/[^\d]+/).filter(function(x){ return x; });
            if (p.length >= 2) closed = p[0] + ('0' + p[1]).slice(-2);
            else if (p.length === 1) closed = p[0].slice(0, 6);
          }
        }
        if (closed) store_closed_month[short] = closed;
      }
      // 直営→加盟の切替月（YYYYMMに正規化）
      if (scol >= 0 && short) {
        const sv = listData[i][scol];
        let sw = '';
        if (sv !== '' && sv != null) {
          if (Object.prototype.toString.call(sv) === '[object Date]') {
            sw = Utilities.formatDate(sv, 'Asia/Tokyo', 'yyyyMM');
          } else {
            const q = sv.toString().trim().split(/[^\d]+/).filter(function(x){ return x; });
            if (q.length >= 2) sw = q[0] + ('0' + q[1]).slice(-2);
            else if (q.length === 1) sw = q[0].slice(0, 6);
          }
        }
        if (sw) store_type_switch[short] = sw;
      }
      if (ncol >= 0 && short) {
        const nv = listData[i][ncol] ? listData[i][ncol].toString().trim() : '';
        if (nv) store_note[short] = nv;
      }
      if (full && short)  shortToFull[short]      = full;
      if (full && short)  store_short[full]        = short;
      if (full && type)   store_type[full]         = type;
      if (full && royPat) royalty_pattern[full]    = royPat;
      if (full && hpbUrl) store_hpb_url[full]      = hpbUrl;
      // 直営/加盟が空＝まだ人が入れていない新店。画面で知らせる。
      //   撤退月が入っている店舗（＝もう見ない店）は対象から外す。
      //   入れても直しようがなく、お知らせが消えないだけになるため。
      if (full && short && !type && !store_closed_month[short]) {
        needs_input.push({
          store: short,
          page: full,
          hpb_url: hpbUrl || '',
          missing: [!type ? '直営/加盟' : null,
                    !person ? '担当者' : null,
                    !royPat ? 'ロイヤリティ' : null].filter(function(x){ return x; })
        });
      }
      // 担当者情報もここから読む（personsの並び順も店舗一覧D列の出現順で確定）
      if (full && person && person !== '担当なし') {
        store_person[full] = person;
        if (!personSeen[person]) { personSeen[person] = true; personOrder.push(person); }
      }
    }
    // 店名のスペースのゆれを吸収するため、正規化したキーも登録しておく
    addNormAliases_(store_short);
    addNormAliases_(store_type);
    addNormAliases_(royalty_pattern);
    addNormAliases_(store_type_switch);
    addNormAliases_(store_note);
    addNormAliases_(store_person);
    addNormAliases_(store_hpb_url);
  }

  // ── 加盟店目標：新「目標」スプシ（V2縦持ち1タブ）から読む ──
  //   旧 SS_KAMEL の担当者タブ読み取りは廃止。新スプシIDは スクリプトプロパティ
  //   SS_KAMEL_V2 に設定する（未設定だと SS_KAMEL にフォールバックするので必ず設定）。
  //   getKamelTargetsV2_() の返り値 { 略称: { "YYYYMM": { tkey: 値 } } } を targets にマージ。
  //   キー(略称=ブランド+店舗名)・KPI名(total_sales/royalty/new_count/new_contract_count/
  //   new_contract_rate/new_contract_unit_price …)は従来の targets 形と互換。
  const kamelTargetsV2 = getKamelTargetsV2_();
  const unmatchedKamel = [];
  Object.keys(kamelTargetsV2).forEach(function(short) {
    // 略称(ブランド+店舗名)が店舗一覧マスターに存在するものだけ取り込む（旧挙動と同等）
    if (!shortToFull[short]) { unmatchedKamel.push(short); return; }
    if (!targets[short]) targets[short] = {};
    const byMonth = kamelTargetsV2[short];
    Object.keys(byMonth).forEach(function(ym) {
      targets[short][ym] = byMonth[ym];
    });
  });
  Logger.log('加盟店目標(V2): 取込 ' + (Object.keys(kamelTargetsV2).length - unmatchedKamel.length) +
             ' 店舗 / マスター未一致 ' + unmatchedKamel.length +
             (unmatchedKamel.length ? ' → ' + unmatchedKamel.join(', ') : ''));

  // ── 加盟店の売上目標は「売上目標【〇月】」タブを正とする（2026-10-19 依頼29）──
  //   「目標」タブの合計売上は入力漏れが多く、10月は60店舗しか入っていなかった。
  //   同じスプシの月別タブの「店舗売上目標」を読むと105店舗まで埋まる。
  //   売上目標（total_sales）だけ上書きし、新規数・契約率などはそのまま。
  const typeByShort = {};
  Object.keys(shortToFull).forEach(function(short) {
    const t = store_type[shortToFull[short]];
    if (t) typeByShort[short] = t;
  });
  const salesTargetTabs  = readSalesTargetTabs_(shortToFull, typeByShort, listData);
  const target_name_issues = salesTargetTabs.issues;
  let stOverwrote = 0, stAdded = 0;
  Object.keys(salesTargetTabs.sales).forEach(function(short) {
    if (!targets[short]) targets[short] = {};
    const byMonth = salesTargetTabs.sales[short];
    Object.keys(byMonth).forEach(function(ym) {
      if (!targets[short][ym]) { targets[short][ym] = {}; stAdded++; }
      else if (targets[short][ym].total_sales) { stOverwrote++; }
      else { stAdded++; }
      targets[short][ym].total_sales = Math.round(byMonth[ym]);
    });
  });
  Logger.log('売上目標タブ: 上書き ' + stOverwrote + ' / 新しく入った ' + stAdded +
             ' / 店名が合わない ' + target_name_issues.length +
             (target_name_issues.length ? ' → ' + target_name_issues.map(function(x) {
               return x.brand + x.name + '(' + x.month + ')';
             }).join(', ') : ''));

  // 実績データ
  const ssSalon = getSS('SS_SALON');
  const actual_data = targetsOnly ? {} : getActualData(ssSalon, new Set(Object.keys(shortToFull)), listSheet, royalty_pattern, since, store_type_switch);

  if (!targetsOnly) {
    const ssBM    = getSS('SS_BM');
    const bm_data = getActualDataBM(ssBM, royalty_pattern, since, store_type_switch);
    // BM上の店名が、サロンボードの掲載名と同じ文字列なのに別の店ということがある。
    //   例）BM の「ハーブピーリングLIME立川」＝ 直営 立川（Belle立川・Lift立川と同じ店）
    //       サロンボード アカウントB の同名ページ   ＝ 加盟の LIME立川（別の店）
    //   店舗一覧の掲載名だけでは区別できないので、BMのときだけ使う対応表で先に置き換える。
    const bmNameMap = readBmNameMap_();
    Object.keys(bm_data).forEach(function(month) {
      if (!actual_data[month]) actual_data[month] = {};
      Object.keys(bm_data[month]).forEach(function(bmStore) {
        const store = pickByName_(bmNameMap, bmStore) || bmStore;
        if (!actual_data[month][store]) {
          actual_data[month][store] = bm_data[month][bmStore];
          // BM会計の店という目印（週次の進捗で「契約が数えられていない可能性」を添えるのに使う）
          actual_data[month][store].has_bm = true;
        } else {
          const sb = actual_data[month][store];
          sb.has_bm = true;
          const bm = bm_data[month][bmStore];
          const total_sales = (sb.total_sales||0) + (bm.total_sales||0);
          const royPat = pickByName_(royalty_pattern, store) || '';
          sb.total_sales             = total_sales;
          sb.royalty                 = royaltyForMonth_(store, month, total_sales, royPat, store_type_switch);
          sb.new_count               = (sb.new_count||0)               + (bm.new_count||0);
          sb.new_contract_count      = (sb.new_contract_count||0)      + (bm.new_contract_count||0);
          sb.total_treatments        = (sb.total_treatments||0)        + (bm.total_treatments||0);
          sb.contract_sales          = (sb.contract_sales||0)          + (bm.contract_sales||0);
          sb.new_contract_sales      = (sb.new_contract_sales||0)      + (bm.new_contract_sales||0);
          sb.new_sales               = (sb.new_sales||0)               + (bm.new_sales||0);
          sb.repeat_sales            = (sb.repeat_sales||0)            + (bm.repeat_sales||0);
          // ▼ 再来系KPI 合算（BMは0だが将来対応のため）
          sb.reappo_count            = (sb.reappo_count||0)            + (bm.reappo_count||0);
          sb.reappo_contract_count   = (sb.reappo_contract_count||0)   + (bm.reappo_contract_count||0);
          sb.reappo_contract_sales   = (sb.reappo_contract_sales||0)   + (bm.reappo_contract_sales||0);
          sb.keizoku_end_count       = (sb.keizoku_end_count||0)       + (bm.keizoku_end_count||0);
          sb.keizoku_continue_count  = (sb.keizoku_continue_count||0)  + (bm.keizoku_continue_count||0);
          sb.keizoku_continue_sales  = (sb.keizoku_continue_sales||0)  + (bm.keizoku_continue_sales||0);
          sb.keizoku_shouka_count    = (sb.keizoku_shouka_count||0)    + (bm.keizoku_shouka_count||0);
          // ▼ 依頼52a
          sb.keizoku_mark_shouka_count = (sb.keizoku_mark_shouka_count||0) + (bm.keizoku_mark_shouka_count||0);
          sb.keizoku_contract_count    = (sb.keizoku_contract_count||0)    + (bm.keizoku_contract_count||0);
          sb.keizoku_contract_sales    = (sb.keizoku_contract_sales||0)    + (bm.keizoku_contract_sales||0);
          sb.keizoku_contract_zero_count = (sb.keizoku_contract_zero_count||0) + (bm.keizoku_contract_zero_count||0);
          sb.new_coupon_sales        = (sb.new_coupon_sales||0)        + (bm.new_coupon_sales||0);
          sb.reappo_coupon_sales     = (sb.reappo_coupon_sales||0)     + (bm.reappo_coupon_sales||0);
          sb.all_contract_line_sales = (sb.all_contract_line_sales||0) + (bm.all_contract_line_sales||0);
          // ▼ 段階2で足した項目
          sb.repeat_count            = (sb.repeat_count||0)            + (bm.repeat_count||0);
          sb.option_count            = (sb.option_count||0)            + (bm.option_count||0);
          sb.keizoku_add_count       = (sb.keizoku_add_count||0)       + (bm.keizoku_add_count||0);
          sb.staff_count             = (sb.staff_count||0)             + (bm.staff_count||0);
          sb.reappo_visit_count      = (sb.reappo_visit_count||0)      + (bm.reappo_visit_count||0);
          sb.reappo_recover_count    = (sb.reappo_recover_count||0)    + (bm.reappo_recover_count||0);
          sb.reappo_nameless_count   = (sb.reappo_nameless_count||0)   + (bm.reappo_nameless_count||0);
          sb.weekly_new              = addArrays_(sb.weekly_new, bm.weekly_new);
          sb.weekly_new_contract     = addArrays_(sb.weekly_new_contract, bm.weekly_new_contract);
          // ▼ 回数券売上（依頼42）
          sb.kaisuken_contract_sales = (sb.kaisuken_contract_sales||0) + (bm.kaisuken_contract_sales||0);
          sb.kaisuken_shouka_sales   = (sb.kaisuken_shouka_sales||0)   + (bm.kaisuken_shouka_sales||0);
          sb.kaisuken_total_sales    = sb.kaisuken_contract_sales + sb.kaisuken_shouka_sales;
          // ▼ 売上内訳（BMは0だが将来対応のため）
          sb.coupon_sales            = (sb.coupon_sales||0)            + (bm.coupon_sales||0);
          sb.option_sales            = (sb.option_sales||0)            + (bm.option_sales||0);
          sb.buppan_sales            = (sb.buppan_sales||0)            + (bm.buppan_sales||0);
          sb.other_sales             = (sb.other_sales||0)             + (bm.other_sales||0);
          // ▼ 日次売上：日付キーごとに加算
          const dmerged = {};
          if (sb.daily_sales) Object.keys(sb.daily_sales).forEach(function(k){ dmerged[k] = (dmerged[k]||0) + sb.daily_sales[k]; });
          if (bm.daily_sales) Object.keys(bm.daily_sales).forEach(function(k){ dmerged[k] = (dmerged[k]||0) + bm.daily_sales[k]; });
          sb.daily_sales             = dmerged;
          const totalContracts = sb.new_contract_count;
          const totalNew       = sb.new_count;
          sb.new_contract_rate       = totalNew > 0 ? Math.round((totalContracts / totalNew) * 1000) / 10 : 0;
          sb.new_contract_unit_price = totalContracts > 0 ? Math.round(sb.new_contract_sales / totalContracts) : 0;
          // ▼ 再来系 派生KPI 再計算
          const _rc  = sb.reappo_count;
          const _rcc = sb.reappo_contract_count;
          const _ke  = sb.keizoku_end_count;
          const _kc  = sb.keizoku_continue_count;
          const _newLost = Math.max(0, totalNew - totalContracts);
          sb.reappo_contract_rate        = _rc > 0  ? Math.round(_rcc/_rc*1000)/10 : 0;
          sb.reappo_contract_unit_price  = _rcc > 0 ? Math.round(sb.reappo_contract_sales/_rcc) : 0;
          sb.keizoku_continue_unit_price = _kc > 0  ? Math.round(sb.keizoku_continue_sales/_kc) : 0;
          sb.total_contract_count        = totalContracts + _rcc;
          sb.total_contract_rate        = (totalNew + _rc) > 0 ? Math.round(sb.total_contract_count/(totalNew + _rc)*1000)/10 : 0;
          sb.keizoku_rate               = _ke > 0 ? Math.round(_kc/_ke*1000)/10 : 0;
          sb.dropout_count              = Math.max(0, _ke - _kc);
          sb.dropout_rate               = _ke > 0 ? Math.round(sb.dropout_count/_ke*1000)/10 : 0;
          sb.reappo_recover_rate        = _newLost > 0 ? Math.round(sb.reappo_recover_count/_newLost*1000)/10 : 0;
          // ▼ 依頼52a：総契約数＝新規契約＋再アポ契約＋継続契約
          const _kcc = sb.keizoku_contract_count || 0;
          sb.kaisuken_contract_count    = totalContracts + _rcc + _kcc;
          sb.keizoku_contract_unit_price = _kcc > 0 ? Math.round(sb.keizoku_contract_sales/_kcc) : 0;
          sb.new_coupon_unit_price       = totalNew > 0 ? Math.round(sb.new_coupon_sales/totalNew) : 0;
          sb.reappo_coupon_unit_price    = _rc > 0 ? Math.round(sb.reappo_coupon_sales/_rc) : 0;
          sb.keiyaku_contract_sales      = (sb.new_contract_sales||0) + (sb.reappo_contract_sales||0) + (sb.keizoku_contract_sales||0);
          sb.reappo_visit_rate          = _newLost > 0 ? Math.round(sb.reappo_visit_count/_newLost*1000)/10 : 0;
          if (bm.staff_data) {
            if (!sb.staff_data) sb.staff_data = {};
            Object.keys(bm.staff_data).forEach(function(staff) {
              if (!sb.staff_data[staff]) {
                sb.staff_data[staff] = bm.staff_data[staff];
              } else {
                const ss2 = sb.staff_data[staff];
                const bms = bm.staff_data[staff];
                ss2.total_sales        = (ss2.total_sales||0)        + (bms.total_sales||0);
                ss2.new_count          = (ss2.new_count||0)          + (bms.new_count||0);
                ss2.new_contract_count = (ss2.new_contract_count||0) + (bms.new_contract_count||0);
                ss2.new_contract_rate  = ss2.new_count > 0 ? Math.round((ss2.new_contract_count / ss2.new_count) * 1000) / 10 : 0;
                // ▼ 継続・回数券売上も合算
                ss2.keizoku_end_count      = (ss2.keizoku_end_count||0)      + (bms.keizoku_end_count||0);
                ss2.keizoku_continue_count = (ss2.keizoku_continue_count||0) + (bms.keizoku_continue_count||0);
                ss2.keizoku_continue_sales = (ss2.keizoku_continue_sales||0) + (bms.keizoku_continue_sales||0);
                ss2.keizoku_rate           = ss2.keizoku_end_count > 0 ? Math.round((ss2.keizoku_continue_count / ss2.keizoku_end_count) * 1000) / 10 : 0;
                ss2.keizoku_continue_unit_price = ss2.keizoku_continue_count > 0 ? Math.round(ss2.keizoku_continue_sales / ss2.keizoku_continue_count) : 0;
                ss2.kaisuken_contract_sales = (ss2.kaisuken_contract_sales||0) + (bms.kaisuken_contract_sales||0);
                ss2.kaisuken_shouka_sales   = (ss2.kaisuken_shouka_sales||0)   + (bms.kaisuken_shouka_sales||0);
                ss2.kaisuken_total_sales    = ss2.kaisuken_contract_sales + ss2.kaisuken_shouka_sales;
              }
            });
          }
        }
      });
    });
  }

  // 直営店目標をマージ（店名のゆらぎ＝末尾「店」を略称に吸収）
  const knownShorts = new Set(Object.values(store_short));
  const direct_targets = getDirectTargets(since);
  Object.keys(direct_targets).forEach(function(storeName) {
    let key = storeName;
    if (!knownShorts.has(key)) {
      const stripped = key.replace(/店$/, '');     // 「直営 大宮店」→「直営 大宮」等
      if (knownShorts.has(stripped)) key = stripped;
    }
    if (!targets[key]) targets[key] = {};
    Object.keys(direct_targets[storeName]).forEach(function(month) {
      targets[key][month] = direct_targets[storeName][month];
    });
  });


  // ── 実績データのキーをフル名→略称に統一（同じ略称は合算）──
  function mergeStoreData(a, b) {
    const numKeys = ['total_sales','new_count','new_contract_count',
      'new_contract_sales','contract_sales','total_treatments','royalty',
      'new_sales','repeat_sales',
      // ▼ 再来系KPI（実数）
      'reappo_count','reappo_contract_count','reappo_contract_sales',
      'keizoku_end_count','keizoku_continue_count','keizoku_continue_sales',
      'keizoku_shouka_count','keizoku_mark_shouka_count',
      'keizoku_contract_count','keizoku_contract_sales','keizoku_contract_zero_count',
      'new_coupon_sales','reappo_coupon_sales','all_contract_line_sales',
      // ▼ 段階2で足した項目
      'repeat_count','option_count','keizoku_add_count','staff_count',
      'reappo_visit_count','reappo_recover_count','reappo_nameless_count',
      // ▼ 回数券売上（依頼42）
      'kaisuken_contract_sales','kaisuken_shouka_sales',
      // ▼ 売上内訳（円グラフ用）
      'coupon_sales','option_sales','buppan_sales','other_sales'];
    const merged = JSON.parse(JSON.stringify(a));
    numKeys.forEach(function(k) { merged[k] = (a[k]||0) + (b[k]||0); });
    // ▼ 日次売上：日付キーごとに加算
    const md = {};
    if (a.daily_sales) Object.keys(a.daily_sales).forEach(function(k){ md[k] = (md[k]||0) + a.daily_sales[k]; });
    if (b.daily_sales) Object.keys(b.daily_sales).forEach(function(k){ md[k] = (md[k]||0) + b.daily_sales[k]; });
    merged.daily_sales = md;
    const nc = merged.new_contract_count;
    const nn = merged.new_count;
    merged.new_contract_rate       = nn > 0 ? Math.round(nc/nn*1000)/10 : 0;
    merged.new_contract_unit_price = nc > 0 ? Math.round(merged.new_contract_sales/nc) : 0;
    // ▼ 再来系 派生KPI 再計算
    const rc   = merged.reappo_count;
    const rcc  = merged.reappo_contract_count;
    const ke   = merged.keizoku_end_count;
    const kc   = merged.keizoku_continue_count;
    const newLost = Math.max(0, nn - nc);
    merged.reappo_contract_rate        = rc > 0  ? Math.round(rcc/rc*1000)/10 : 0;
    merged.reappo_contract_unit_price  = rcc > 0 ? Math.round(merged.reappo_contract_sales/rcc) : 0;
    merged.keizoku_continue_unit_price = kc > 0  ? Math.round(merged.keizoku_continue_sales/kc) : 0;
    merged.kaisuken_total_sales        = (merged.kaisuken_contract_sales||0) + (merged.kaisuken_shouka_sales||0);
    // ▼ 依頼52a
    const kcc = merged.keizoku_contract_count || 0;
    merged.kaisuken_contract_count     = nc + rcc + kcc;
    merged.keizoku_contract_unit_price = kcc > 0 ? Math.round(merged.keizoku_contract_sales/kcc) : 0;
    merged.new_coupon_unit_price       = merged.new_count > 0 ? Math.round((merged.new_coupon_sales||0)/merged.new_count) : 0;
    merged.reappo_coupon_unit_price    = rc > 0 ? Math.round((merged.reappo_coupon_sales||0)/rc) : 0;
    merged.keiyaku_contract_sales      = (merged.new_contract_sales||0) + (merged.reappo_contract_sales||0) + (merged.keizoku_contract_sales||0);
    merged.reappo_visit_rate           = newLost > 0 ? Math.round((merged.reappo_visit_count||0)/newLost*1000)/10 : 0;
    merged.weekly_new                  = addArrays_(a.weekly_new, b.weekly_new);
    merged.weekly_new_contract         = addArrays_(a.weekly_new_contract, b.weekly_new_contract);
    merged.total_contract_count        = nc + rcc;
    merged.total_contract_rate        = (nn + rc) > 0 ? Math.round(merged.total_contract_count/(nn + rc)*1000)/10 : 0;
    merged.keizoku_rate               = ke > 0 ? Math.round(kc/ke*1000)/10 : 0;
    merged.dropout_count              = Math.max(0, ke - kc);
    merged.dropout_rate               = ke > 0 ? Math.round(merged.dropout_count/ke*1000)/10 : 0;
    merged.reappo_recover_rate        = newLost > 0 ? Math.round((merged.reappo_recover_count||0)/newLost*1000)/10 : 0;
    // onda/peelingも合算
    if (a.onda && b.onda) {
      merged.onda = mergeStoreData(a.onda, b.onda);
    }
    if (a.peeling && b.peeling) {
      merged.peeling = mergeStoreData(a.peeling, b.peeling);
    }
    // last_dateは新しい方を使う
    if (b.last_date && (!a.last_date || b.last_date > a.last_date)) {
      merged.last_date = b.last_date;
    }
    return merged;
  }

  const normalized_actual = {};
  Object.keys(actual_data).forEach(function(month) {
    normalized_actual[month] = {};
    Object.keys(actual_data[month]).forEach(function(fullOrShort) {
      // store_shortで略称に変換、なければそのまま
      const short = pickByName_(store_short, fullOrShort) || fullOrShort;
      if (!normalized_actual[month][short]) {
        normalized_actual[month][short] = actual_data[month][fullOrShort];
      } else {
        // 同じ略称のデータは合算
        normalized_actual[month][short] = mergeStoreData(
          normalized_actual[month][short],
          actual_data[month][fullOrShort]
        );
      }
    });
  });

  // store_type・store_person・royalty_pattern・store_hpb_urlを略称キーのみで整理
  // フル名キーは含めず、略称に変換したものだけを格納
  const st_short = {};
  const sp_short = {};
  const rp_short = {};
  const hu_short = {};
  Object.keys(store_short).forEach(function(full) {
    const short = store_short[full];
    if (!short) return;
    if (store_type[full])      st_short[short] = store_type[full];
    if (store_person[full])    sp_short[short] = store_person[full];
    if (royalty_pattern[full]) rp_short[short] = royalty_pattern[full];
    if (store_hpb_url[full])   hu_short[short] = store_hpb_url[full];
  });
  // 直営店目標スプシのtargetsキー（略称）もstore_typeに登録
  Object.keys(direct_targets).forEach(function(short) {
    st_short[short] = '直営';
  });

  // ▼ Limeからの仕入れ（BASE発注管理スプシ。読むだけ）
  //   店舗一覧の略称と突き合わせるので、略称の集合を先に作る。
  const shozaiShorts = new Set();
  Object.keys(store_short).forEach(function(full) {
    if (store_short[full]) shozaiShorts.add(store_short[full]);
  });
  Object.keys(st_short).forEach(function(sh) { shozaiShorts.add(sh); });
  const shozai = targetsOnly
    ? { purchase: {}, name_issues: [], kubun: {} }
    : buildShozai_(since, shozaiShorts);

  // ▼ 毎日の更新で読まない古い月を、焼き込んだ結果から足す（2026-11-19）
  //   焼き込みのとき（MONTHS_OVERRIDE あり）は足さない。自分の結果を読み戻してしまうため。
  const legacyMerged = (MONTHS_OVERRIDE || targetsOnly)
    ? { data: normalized_actual, months: [] }
    : mergeLegacyActual_(normalized_actual);

  // ▼ ヒアリングシートの回答（依頼67の3章）。スプシのIDが未設定なら null
  let hearingData = null;
  if (!targetsOnly && !MONTHS_OVERRIDE) {
    try {
      const aliasForHearing = {};
      Object.keys(st_short || {}).forEach(function (sh) {
        aliasForHearing[sh] = sh;
      });
      addNormAliases_(aliasForHearing);
      hearingData = buildHearing_(aliasForHearing);
    } catch (e) {
      Logger.log('⚠️ ヒアリングシートを読めません: ' + e);
    }
  }

  // ▼ ブランド別の内訳（HPBのPV・CVRもここに入っている）。
  //   今週の進捗の「新規が来ていない」の内訳にも使うので、先に作っておく（依頼67）
  const brandBreakdown = targetsOnly ? {} : buildBrandBreakdown_(since);

  // ▼ HPBの日別推移（依頼67）。タブが無い・読めないときは空で続ける
  let hpbDaily = null;
  if (!targetsOnly && !MONTHS_OVERRIDE) {
    try {
      hpbDaily = buildHpbDaily_();
    } catch (e) {
      Logger.log('⚠️ HPBの日別推移を読めません: ' + e);
    }
  }

  // ▼ クーポンと契約（依頼67）。売上明細を読んだときに集めたものからまとめる
  let couponContract = null;
  if (!targetsOnly && !MONTHS_OVERRIDE) {
    try {
      couponContract = buildCouponContract_(LAST_COUPON_AGG, st_short, sp_short);
    } catch (e) {
      Logger.log('⚠️ クーポンと契約を作れません: ' + e);
    }
  }

  // ▼ 今週の進捗（依頼64）。毎日の更新のたびに記録も1行残す。
  //   焼き込み（MONTHS_OVERRIDE）のときは古い月なので作らない・書かない。
  let weeklyProgress = null;
  if (!targetsOnly && !MONTHS_OVERRIDE) {
    try {
      weeklyProgress = buildWeeklyProgress_(normalized_actual, st_short, sp_short, store_closed_month,
                                            brandBreakdown);
      if (weeklyProgress) weeklySnapshot_(weeklyProgress);
    } catch (e) {
      Logger.log('⚠️ 今週の進捗を作れません: ' + e);
      weeklyProgress = null;
    }
  }

  return {
    updated_at:            new Date().toISOString(),
    persons:               personOrder,   // 店舗一覧D列の担当者（旧SS_KAMELのタブ名は参照しない）
    store_person:          sp_short,
    store_type:            st_short,
    store_short:           store_short,
    store_closed_month:    store_closed_month,
    // 直営→加盟に切り替わった月（略称→YYYYMM）
    store_type_switch:     store_type_switch,
    // 画面に出す一言（実績が無い理由など）
    store_note:            store_note,
    store_royalty_pattern: rp_short,
    store_hpb_url:         hu_short,
    store_hpb_data:        readHpbCache(),
    targets:               targets,
    actual_data:           legacyMerged.data,
    // ▼ 過去分（2025年以前）。当時の会計の入れ方が今と違うので、画面では
    //   契約率・再アポ・継続に「参考値」と添える（売上・施術数・新規数はそのまま使う）
    reference_until_ym:    REFERENCE_UNTIL_YM,
    legacy_months:         legacyMerged.months,
    // 直営/加盟などが未入力の新店。ダッシュボードの一番上に出す
    // 店舗一覧スプシ（店舗一覧タブ）へのリンク。お知らせのボタンから開く
    master_url:            master_url,
    needs_input:           needs_input,
    // 売上目標タブの店名が店舗一覧と合わないもの。needs_input と同じ場所に出す
    target_name_issues:    target_name_issues,
    // 会計の入れ方がおかしそうな店舗（契約メニューが使われていない可能性）
    accounting_alerts:     buildAccountingAlerts_(normalized_actual, store_closed_month),
    // ブランド別の内訳。既存の店舗単位の数字は変えず、別の枝として足している
    brand_breakdown:       brandBreakdown,
    // HPBの日別推移（PV・予約数・予約売上高。自店と同じプラン・同じエリアの平均）
    hpb_daily:             hpbDaily,
    // ▼ Limeからの仕入れ（依頼35）
    shozai_purchase:       shozai.purchase,
    // 商材スプシの店名が店舗一覧と合わないもの。target_name_issues と同じ場所に出す
    shozai_name_issues:    shozai.name_issues,
    // 正式商品名 → 業務用／物販用（店舗一覧スプシの「商材区分」タブ）
    shozai_kubun:          shozai.kubun,
    // 今月まだ仕入れていない加盟店／仕入れが少ない加盟店
    shozai_alerts:         targetsOnly ? { month: '', no_purchase: [], low: [], median_per_treatment: 0 }
                                       : buildShozaiAlerts_(shozai.purchase, normalized_actual, st_short, store_closed_month),
    // ▼ クーポンと契約（依頼67）。新規のクーポン別の契約率
    coupon_contract:       couponContract,
    // ▼ 新規顧客ヒアリングシート（依頼67の3章）。氏名は入れていない
    hearing:               hearingData,
    // ▼ 全画面で使う目標（依頼66）。画面は必ずこれを見る（直書きしない）
    target:                TARGET,
    target_breakdown:      targetBreakdown_(),
    // ▼ 今週の進捗（依頼64）。理想との比較・店数の分布・原因と対策
    weekly_progress:       weeklyProgress,
    // ▼ 回数券の価格表（依頼57）。達成プランの提案に使う。TRUEの行だけ入っている
    kaisuken_prices:       targetsOnly ? { by_brand: {}, brands: [], read_at: '', rows_total: 0,
                                           rows_used: 0, fallback: false, error: '' }
                                       : buildKaisukenPrices_(),
    // ▼ 週の区切り（日曜〜土曜。月末の端数は最後の週）。weekly_new の並びと同じ
    weeks:                 buildWeeksMap_(normalized_actual)
  };
}


// ============================================================
//  ブランド別内訳（brand_breakdown）
//
//  キム兄さんの要望：
//    「お店の合計を出して、その中でブランドごとの数値も全部見られるのが一番いい」
//
//  出せるもの・出せないもの（2026-10-06 調査結果）：
//    ・予約・来店・契約（予約CSV由来）… 全店できる。お店名がHPB掲載ページ単位
//    ・PV / CVR / ACR（HPBレポート） … 全店できる。サロンID単位
//    ・売上 … サロンボード会計の店舗だけ。複数ブランド店舗24件のうち22件はBM会計で、
//             BMは店舗単位の明細しか無いため分けられない → sales を null にする
//
//  既存の店舗単位の数字（actual_data / targets）には一切手を入れない。
// ============================================================

// ページ名からブランドを判定する。
//   LABO・LINO・Areum を Lift より先に見る。
//   「チタニウムリフト」のような施術名に引っかからないようにするため。
const BRAND_PATTERNS = [
  { key: 'LABO',  re: /LABO|毛穴ラボ/i },
  { key: 'LINO',  re: /LINO/i },
  { key: 'Areum', re: /Areum|アルム/i },
  { key: 'Belle', re: /Belle/i },
  { key: 'LIME',  re: /LIME/i },
  { key: 'Lift',  re: /Lift/i }
];

// HPBレポートのスプシを開く（ブランド別内訳用）。
//   hpb.gs にも同名の getHpbSS_() があり、Apps Script は全ファイルが
//   同じスコープなので、同じ名前だと後から読まれたほうに上書きされる。
//   あちらは SS_HPB が未設定だと例外を投げるため、名前を分けておく。
//   （2026-10-13 clasp導入時に衝突に気づいた）
//   getSS() はスクリプトプロパティが無いと「このスプレッドシート」を返すので、
//   SS_HPB が未設定だと黙って別のスプシを見てしまい、PV/CVR/ACR が全部空になる。
//   （2026-10-08 実機で発生）プロパティが無ければ既知のIDで開き、ログで知らせる。
const SS_HPB_FALLBACK_ID = '1SfweHfjedNVK81Q6bAqLC6HozPQj2ESeGLa6v-f6Yzk';
function getHpbSSForBrand_() {
  const id = PropertiesService.getScriptProperties().getProperty('SS_HPB');
  if (!id) {
    Logger.log('⚠️ スクリプトプロパティ SS_HPB が未設定です。'
             + '既定のID（' + SS_HPB_FALLBACK_ID + '）で開きます。'
             + 'プロパティに設定しておくと安全です。');
    return SpreadsheetApp.openById(SS_HPB_FALLBACK_ID);
  }
  return SpreadsheetApp.openById(id);
}

// 会計の入れ方がおかしそうな店舗を拾う。
//   「新規が月10人以上いるのに、2か月続けて新規契約0件」＝
//   契約メニューが使われていない可能性が高い。
//   （例：LIME下北沢。BMでの会計の入れ方が原因とキム兄さん確認済み）
//   当月は途中なので見ない。直近の「終わった」2か月で判断する。
const ACCOUNTING_MIN_NEW = 10;

function buildAccountingAlerts_(actual, store_closed_month) {
  const out = [];
  const months = Object.keys(actual || {}).sort();
  if (months.length < 3) return out;          // 当月を除いて2か月ぶん要る
  const m1 = months[months.length - 3];
  const m2 = months[months.length - 2];
  const a1 = actual[m1] || {}, a2 = actual[m2] || {};
  const seen = {};
  Object.keys(a1).concat(Object.keys(a2)).forEach(function (st) {
    if (seen[st]) return;
    seen[st] = true;
    if (store_closed_month && store_closed_month[st] && store_closed_month[st] < m2) return;
    const r1 = a1[st], r2 = a2[st];
    if (!r1 || !r2) return;
    const n1 = r1.new_count || 0, n2 = r2.new_count || 0;
    const c1 = r1.new_contract_count || 0, c2 = r2.new_contract_count || 0;
    if (n1 >= ACCOUNTING_MIN_NEW && n2 >= ACCOUNTING_MIN_NEW && c1 === 0 && c2 === 0) {
      out.push({ store: st, months: [m1, m2], new_counts: [n1, n2] });
    }
  });
  out.sort(function (a, b) {
    return (b.new_counts[0] + b.new_counts[1]) - (a.new_counts[0] + a.new_counts[1]);
  });
  return out;
}

function brandFromPageName_(name) {
  const s = (name || '').toString();
  for (let i = 0; i < BRAND_PATTERNS.length; i++) {
    if (BRAND_PATTERNS[i].re.test(s)) return BRAND_PATTERNS[i].key;
  }
  return 'その他';
}

// 空予約（サロンコネクトの枠押さえ）かどうか。
//   お名前・電話番号・予約時メニューがすべて空で、予約経路が「電話(自社)」のもの。
//   2026年9月は10,114件あり、93.2%が複数ブランド店舗に集中していた。
//   これを数えるとブランド別の予約数が全ページほぼ同数になってしまうので除く。
function isBlankHoldRow_(name, tel, menu, route) {
  return !name && !tel && !menu && route === '電話(自社)';
}

// ============================================================
//  HPBの日別推移（依頼67）
//    salon-agent の sheet_writer.py が HPBスプシの「日別推移」タブを
//    毎週まるごと書き直す。ここはそれを読んで、店（略称）ごとに並べ直すだけ。
//    グラフに使うので、直近 HPB_DAILY_DAYS 日ぶんだけ data.json に入れる。
// ============================================================
const HPB_DAILY_TAB  = '日別推移';
const HPB_DAILY_DAYS = 62;

/** 店舗一覧の HPB_URL から サロンID → 略称 を作る */
function hpbSalonToShort_() {
  const out = {};
  const ssMaster = getSS('SS_MASTER');
  const listSheet = ssMaster ? ssMaster.getSheetByName('店舗一覧') : null;
  if (!listSheet) return out;
  const v = listSheet.getDataRange().getValues();
  const hdr = v[0] || [];
  let ucol = -1;
  hdr.forEach(function (h, i) {
    const t = h ? h.toString().toUpperCase() : '';
    if (t.indexOf('HPB') >= 0 && t.indexOf('URL') >= 0) ucol = i;
  });
  if (ucol < 0) ucol = 6;
  for (let i = 1; i < v.length; i++) {
    const short = v[i][1] ? v[i][1].toString().trim() : '';
    if (!short) continue;
    const url = v[i][ucol] ? v[i][ucol].toString() : '';
    const m = url.match(/sln(H\d+)/i);
    if (!m) continue;
    // 同じサロンIDが2行あることがある（店舗一覧の重複行）。1回だけ数える
    if (!out[m[1]]) out[m[1]] = short;
  }
  return out;
}

function buildHpbDaily_() {
  const out = { at: '', days: [], stores: {} };
  let hs = null;
  try {
    const ssHpb = getHpbSSForBrand_();
    hs = ssHpb ? ssHpb.getSheetByName(HPB_DAILY_TAB) : null;
  } catch (e) {
    Logger.log('⚠️ HPBスプシを開けません（日別推移）: ' + e);
    return out;
  }
  if (!hs) {
    Logger.log('⚠️ HPBスプシに「%s」タブがありません（週次のあと自動で作られます）', HPB_DAILY_TAB);
    return out;
  }
  const sidToShort = hpbSalonToShort_();
  const v = hs.getDataRange().getValues();
  if (v.length < 2) return out;

  const num_ = function (x) {
    if (x === '' || x === null || x === undefined) return 0;
    const n = parseFloat(x.toString().replace(/,/g, ''));
    return isNaN(n) ? 0 : n;
  };
  // ① 日付を集めて、新しいほうから HPB_DAILY_DAYS 日ぶんだけ使う
  const daySet = {};
  for (let i = 1; i < v.length; i++) {
    const d = v[i][1] ? v[i][1].toString().replace(/[^\d]/g, '') : '';
    if (d.length === 8) daySet[d] = 1;
  }
  const days = Object.keys(daySet).sort().slice(-HPB_DAILY_DAYS);
  const dayAt = {};
  days.forEach(function (d, i) { dayAt[d] = i; });
  if (!days.length) return out;

  // ② 店（略称）ごとに並べる。同じ店にHPBページが2つあるときは足す
  const KEYS = ['pv', 'pv_avg', 'total_pv', 'total_pv_avg', 'rsv', 'rsv_avg', 'sales', 'sales_avg'];
  const zero = function () { return days.map(function () { return 0; }); };
  let at = '';
  for (let i = 1; i < v.length; i++) {
    const sid = v[i][0] ? v[i][0].toString().trim() : '';
    const d = v[i][1] ? v[i][1].toString().replace(/[^\d]/g, '') : '';
    const j = dayAt[d];
    if (!sid || j === undefined) continue;
    const short = sidToShort[sid];
    if (!short) continue;
    if (!out.stores[short]) {
      out.stores[short] = {};
      KEYS.forEach(function (k) { out.stores[short][k] = zero(); });
    }
    const o = out.stores[short];
    // 列：2=PV自店 3=PV平均 4=総PV自店 5=総PV平均 6=予約数自店 7=予約数平均
    //     8=予約売上高自店 9=予約売上高平均 10=取った日
    for (let k = 0; k < KEYS.length; k++) o[KEYS[k]][j] += num_(v[i][2 + k]);
    const got = v[i][10] ? v[i][10].toString().replace(/[^\d]/g, '') : '';
    if (got > at) at = got;
  }
  out.days = days;
  out.at = at ? (at.slice(0, 4) + '-' + at.slice(4, 6) + '-' + at.slice(6, 8)) : '';
  Logger.log('HPB日別推移: %s店 / %s〜%s（取得 %s）',
    Object.keys(out.stores).length, days[0], days[days.length - 1], out.at);
  return out;
}

function buildBrandBreakdown_(since) {
  const out = {};   // out[YYYYMM][略称][ブランド] = {...}

  // ── ① 店舗一覧：ページ名 → 略称 / サロンID ──
  const ssMaster = getSS('SS_MASTER');
  const listSheet = ssMaster ? ssMaster.getSheetByName('店舗一覧') : null;
  if (!listSheet) { Logger.log('⚠️ 店舗一覧なし → brand_breakdown をスキップ'); return out; }
  const listData = listSheet.getDataRange().getValues();
  const hdr = listData[0] || [];
  let ucol = -1;
  hdr.forEach(function (h, i) {
    const t = h ? h.toString().toUpperCase() : '';
    if (t.indexOf('HPB') >= 0 && t.indexOf('URL') >= 0) ucol = i;
  });
  if (ucol < 0) ucol = 6;

  const pageInfo = {};        // ページ名(正規化) → {short, salonId, brand, page}
  const pagesByShort = {};    // 略称 → [ページ名(正規化)]
  for (let i = 1; i < listData.length; i++) {
    const full = listData[i][0] ? listData[i][0].toString().trim() : '';
    const short = listData[i][1] ? listData[i][1].toString().trim() : '';
    if (!full || !short) continue;
    const url = listData[i][ucol] ? listData[i][ucol].toString() : '';
    const m = url.match(/sln(H\d+)/i);
    const key = normStoreName_(full);
    // 店舗一覧に同じ店舗名の行が複数あることがある
    //   （中身は同じで、片方だけ HPB_URL が空、という形が多い）。
    //   そのまま扱うと、同じページの予約を2回数えてしまい、
    //   さらに後の行で salonId が空に上書きされて PV/CVR/ACR が取れなくなる。
    //   そこで「1ページ1回」にし、サロンIDは分かるほうを採る。
    //   （2026-10-08 実機：Belle那覇おもろまち・LIME松本・Belle新大阪・
    //     Belle後楽園・春日 の4店舗で発生）
    const prev = pageInfo[key];
    if (prev) {
      if (!prev.salonId && m) prev.salonId = m[1];
      continue;
    }
    pageInfo[key] = {
      short: short,
      salonId: m ? m[1] : '',
      brand: brandFromPageName_(full),
      page: full
    };
    if (!pagesByShort[short]) pagesByShort[short] = [];
    pagesByShort[short].push(key);
  }

  // ── ② HPBレポート（貼り付けタブ）：サロンID|年月 → PV / CVR / ACR ──
  const hpbMetrics = {};
  const num_ = function (v) {
    if (v === '' || v === null || v === undefined) return null;
    const n = parseFloat(v.toString().replace(/,/g, ''));
    return isNaN(n) ? null : n;
  };
  try {
    const ssHpb = getHpbSSForBrand_();
    const hs = ssHpb ? ssHpb.getSheetByName('貼り付け') : null;
    if (!hs) Logger.log('⚠️ HPBスプシに「貼り付け」タブがありません');
    if (hs) {
      const hv = hs.getDataRange().getValues();
      for (let i = 1; i < hv.length; i++) {
        const sid = hv[i][1] ? hv[i][1].toString().trim() : '';
        const ym = hv[i][2] ? hv[i][2].toString().trim().replace(/[^\d]/g, '').slice(0, 6) : '';
        if (!sid || !ym) continue;
        // 列：3=サロン情報PV(自店) 4=同P同A平均 5=CVR(自店) 6=平均 7=ACR(自店) 8=平均
        //     9=予約数(自店) 10=平均 11=予約売上高(自店) 12=平均 13=総PV(自店) 14=平均
        //     17=ブログPV 19=クーポンメニューPV 21=フォトギャラリーPV
        //   2026-12-22 依頼67：PV・CVR・ACR しか使っていなかったので、
        //   予約数・予約売上高・総PV・クーポンPV と「同じプラン・同じエリアの平均」も持つ
        hpbMetrics[sid + '|' + ym] = {
          pv:  num_(hv[i][3]),  pv_avg:  num_(hv[i][4]),
          cvr: num_(hv[i][5]),  cvr_avg: num_(hv[i][6]),
          acr: num_(hv[i][7]),  acr_avg: num_(hv[i][8]),
          rsv: num_(hv[i][9]),  rsv_avg: num_(hv[i][10]),
          rsv_sales: num_(hv[i][11]), rsv_sales_avg: num_(hv[i][12]),
          total_pv:  num_(hv[i][13]), total_pv_avg:  num_(hv[i][14]),
          blog_pv:   num_(hv[i][17]), coupon_pv: num_(hv[i][19]), photo_pv: num_(hv[i][21])
        };
      }
    }
  } catch (e) {
    Logger.log('⚠️ SS_HPB を読めません: ' + e);
  }

  // ── ③ 予約データ：ページ|年月 → 予約 / HPB経由 / 来店 / 契約 ──
  const resv = {};
  const bump_ = function (k) {
    if (!resv[k]) resv[k] = { reserve: 0, hpb_reserve: 0, visit: 0, contract: 0, blank: 0 };
    return resv[k];
  };
  try {
    const ssR = getReserveSS_();
    // 「2026/09」の形ちょうどのタブだけを見る。
    //   listReserveMonthSheets_() はA1が「お店名」なら何でも返すので、
    //   「TEST_2026/09」のような検証用タブも混ざる。これを数えると
    //   その月の予約・来店・空予約がまるごと二重に計上される。
    //   （2026-10-08 実機：9月の件数がちょうど2倍になっていた）
    const months = listReserveMonthSheets_(ssR).filter(function (t) {
      return /^\d{4}\/\d{2}$/.test(t);
    });
    months.forEach(function (tab) {
      const ym = tab.replace(/[^\d]/g, '');        // 202609
      if (ym.length !== 6) return;
      if (since && ym < since) return;
      const sheet = ssR.getSheetByName(tab);
      if (!sheet) return;
      const v = sheet.getDataRange().getValues();
      const g = function (row, i) {
        return i < row.length && row[i] != null ? row[i].toString().trim() : '';
      };
      for (let i = 1; i < v.length; i++) {
        const page = normStoreName_(g(v[i], RESV_COL.STORE));
        if (!page) continue;
        const status = g(v[i], RESV_COL.STATUS);
        const route = g(v[i], RESV_COL.ROUTE);
        const menu = g(v[i], RESV_COL.RSV_MENU);
        const name = g(v[i], 25) || g(v[i], RESV_COL.NAME_KANJI);
        const tel = g(v[i], 26) || g(v[i], 30);
        const k = page + '|' + ym;
        if (isBlankHoldRow_(name, tel, menu, route)) {
          bump_(k).blank++;
          continue;
        }
        const b = bump_(k);
        b.reserve++;
        if (/HOT\s*PEPPER/i.test(route)) b.hpb_reserve++;
        if (resvIsVisited_(status)) {
          b.visit++;
          if (resvIsContract_(g(v[i], RESV_COL.ACT_MENU))) b.contract++;
        }
      }
    });
  } catch (e) {
    Logger.log('⚠️ 予約データを読めません: ' + e);
  }

  // ── ④ サロンボード売上：ページ|年月 → 売上（BM会計の店舗は出てこない） ──
  //   新規売上・再来売上もここで分ける。新規再来は「会計ID単位」で決まる値なので、
  //   先に会計IDごとの新規再来を拾ってから行を足す（行だけ見ると空欄の行に引っかかる）。
  const sbSales = {};
  const sbNewSales = {};
  const sbRepSales = {};
  try {
    const ssSalon = getSS('SS_SALON');
    targetMonths_().forEach(function (month) {
      if (since && month < since) return;
      const sheet = ssSalon ? ssSalon.getSheetByName(month + '_実績') : null;
      if (!sheet) return;
      const rows = sheet.getDataRange().getValues();
      if (rows.length < 2) return;
      const col = {};
      rows[0].forEach(function (h, i) { col[h.toString().trim()] = i; });
      if (col['お店名'] === undefined || col['金額'] === undefined) return;
      // 会計IDごとの新規再来（最初に見つかった「新規」か「再来」を採る）
      const shinkiByAcc = {};
      if (col['会計ID'] !== undefined && col['新規再来'] !== undefined) {
        for (let r = 1; r < rows.length; r++) {
          const id = (rows[r][col['会計ID']] || '').toString().trim();
          if (!id || shinkiByAcc[id]) continue;
          const v = (rows[r][col['新規再来']] || '').toString().trim();
          if (v === '新規' || v === '再来') shinkiByAcc[id] = v;
        }
      }
      for (let r = 1; r < rows.length; r++) {
        const kubun = col['会計区分'] !== undefined
          ? (rows[r][col['会計区分']] || '').toString().trim() : '会計';
        if (kubun !== '会計' && kubun !== '取り消し会計') continue;
        const page = normStoreName_((rows[r][col['お店名']] || '').toString());
        if (!page) continue;
        let amt = rows[r][col['金額']];
        amt = (amt === '' || amt === null || amt === undefined) ? 0
          : (typeof amt === 'number' ? amt
            : parseFloat(amt.toString().replace(/[¥円, ]/g, '')) || 0);
        const k = page + '|' + month;
        sbSales[k] = (sbSales[k] || 0) + amt;   // 取り消し会計の金額はCSV上すでにマイナス
        const accId = col['会計ID'] !== undefined
          ? (rows[r][col['会計ID']] || '').toString().trim() : '';
        const sk = accId ? shinkiByAcc[accId] : '';
        if (sk === '新規')      sbNewSales[k] = (sbNewSales[k] || 0) + amt;
        else if (sk === '再来') sbRepSales[k] = (sbRepSales[k] || 0) + amt;
      }
    });
  } catch (e) {
    Logger.log('⚠️ SS_SALON を読めません: ' + e);
  }

  // ── ⑤ 組み立て ──
  Object.keys(pagesByShort).forEach(function (short) {
    const pages = pagesByShort[short];
    targetMonths_().forEach(function (month) {
      if (since && month < since) return;
      let any = false;
      const perBrand = {};
      const seenSalon = {};   // サロンIDの重複カウントを防ぐ
      pages.forEach(function (pk) {
        const info = pageInfo[pk];
        const brand = info.brand;
        const r = resv[pk + '|' + month];
        const hm = info.salonId ? hpbMetrics[info.salonId + '|' + month] : null;
        const sales = sbSales[pk + '|' + month];
        const nSales = sbNewSales[pk + '|' + month];
        const rSales = sbRepSales[pk + '|' + month];
        if (!r && !hm && sales === undefined) return;
        any = true;
        if (!perBrand[brand]) {
          perBrand[brand] = {
            pages: [], salon_ids: [],
            reserve: 0, hpb_reserve: 0, visit: 0, contract: 0, blank_hold: 0,
            pv: null, cvr: null, acr: null,
            // ▼ 依頼67で足した（自店とおなじプラン・おなじエリアの平均）
            pv_avg: null, cvr_avg: null, acr_avg: null,
            rsv: null, rsv_avg: null, rsv_sales: null, rsv_sales_avg: null,
            total_pv: null, total_pv_avg: null,
            blog_pv: null, coupon_pv: null, photo_pv: null,
            sales: null, new_sales: null, repeat_sales: null
          };
        }
        const b = perBrand[brand];
        if (b.pages.indexOf(info.page) < 0) b.pages.push(info.page);
        if (info.salonId && b.salon_ids.indexOf(info.salonId) < 0) b.salon_ids.push(info.salonId);
        if (r) {
          b.reserve += r.reserve;
          b.hpb_reserve += r.hpb_reserve;
          b.visit += r.visit;
          b.contract += r.contract;
          b.blank_hold += r.blank;
        }
        if (hm && !seenSalon[info.salonId]) {
          // 同じサロンIDを指すページ（旧名と新名）が複数あることがあるので、
          // PVはサロンIDごとに1回だけ足す。
          // （2026-10-06：Belle柏は「Belle 柏」と「Belle 柏店」の2行が同じ
          //   サロンIDを指しており、二重に足してCVRが109.5%になっていた）
          seenSalon[info.salonId] = true;
          // 数（PV・予約数・売上高）は足す。率（CVR・ACR）と平均はいちばん大きいものを使う
          ['pv', 'rsv', 'rsv_sales', 'total_pv', 'blog_pv', 'coupon_pv', 'photo_pv',
           'pv_avg', 'rsv_avg', 'rsv_sales_avg', 'total_pv_avg'].forEach(function (k) {
            if (hm[k] !== null && hm[k] !== undefined) b[k] = (b[k] === null ? 0 : b[k]) + hm[k];
          });
          ['cvr', 'acr', 'cvr_avg', 'acr_avg'].forEach(function (k) {
            if (hm[k] !== null && hm[k] !== undefined && (b[k] === null || hm[k] > b[k])) b[k] = hm[k];
          });
        }
        if (sales !== undefined) b.sales = (b.sales === null ? 0 : b.sales) + sales;
        if (nSales !== undefined) b.new_sales = (b.new_sales === null ? 0 : b.new_sales) + nSales;
        if (rSales !== undefined) b.repeat_sales = (b.repeat_sales === null ? 0 : b.repeat_sales) + rSales;
      });
      if (!any) return;
      if (!out[month]) out[month] = {};
      out[month][short] = perBrand;
    });
  });

  return out;
}

// ============================================================
//  BM実績データ読み取り
// ============================================================
function getActualDataBM(ss, royalty_pattern, since, typeSwitch) {
  const actual_data = {};

  // ▼ 再アポ判定用の履歴（依頼45b）。SBと同じ考え方。BMは項目名で判定する
  const custStateBM  = {};
  const reappoVisitBM = {};
  const reappoRecoverBM = {};   // 取り返し（依頼51a）

  function isValidStaffName(name) {
    if (!name || name.toString().trim() === '') return false;
    const n = name.toString().trim();
    if (n === 'フリー' || n === '担当者不明') return false;
    if (/^[ァ-ヶー]{1,4}$/.test(n)) return false;
    if (/^\d+$/.test(n)) return false;
    return true;
  }

  function getShinkiFromRow(itemName, shinkiRaiCol) {
    if (itemName) {
      const s = itemName.toString();
      if (s.includes('【カテゴリー】新規')) return '新規';
      if (s.includes('【カテゴリー】再来')) return '再来';
    }
    if (shinkiRaiCol) {
      const v = shinkiRaiCol.toString().trim();
      if (v === '新規' || v === '再来') return v;
    }
    return '';
  }

  // ▼ BMの回数券目印（2026-11-05 追加）
  //   BMの項目名は「回数券（終了）」「回数券（継続）」「回数券（追加）」「回数券（消化）」のように
  //   括弧付きで入っている。括弧で縛らないと、オプションの「〜追加」を拾ってしまう
  //   （例：オプション:【option】プラズマシャワー追加）。
  function bmMark_(itemName, word) {
    if (!itemName) return false;
    const t = itemName.toString();
    if (t.indexOf('来店ステータス') >= 0) return false;   // 来店状況のラベル行。目印ではない
    return new RegExp('回数券\\s*[（(]\\s*' + word + '\\s*[)）]').test(t);
  }
  // ▼ BMで回数券売上の対象外にする行（オプション・来店ステータス）
  function bmSkipKaisuken_(itemName, category) {
    const t = (itemName || '').toString();
    if (category === 'オプション') return true;
    if (t.indexOf('来店ステータス') >= 0) return true;
    return /オプション|option/i.test(t);
  }

  function isContractBM(itemName) {
    if (!itemName) return false;
    const s = itemName.toString();
    return s.includes('●契約') || s.includes('契約');
  }

  function isOnda(accRows, itemIdx) {
    return accRows.some(function(row) {
      const item = row[itemIdx] ? row[itemIdx].toString() : '';
      return item.includes('オンダ') || item.includes('マイクロ');
    });
  }

  function parseAmtBM(v) {
    if (v === null || v === undefined || v === '') return 0;
    if (typeof v === 'number') return v;
    return parseFloat(v.toString().replace(/[¥円, ]/g, '')) || 0;
  }

  targetMonths_().forEach(function(month) {
    if (since && month < since) return;
    const sheet = ss.getSheetByName(month + '_実績_BM');
    if (!sheet) return;
    const rows = sheet.getDataRange().getValues();
    if (rows.length < 2) return;

    const headers = rows[0].map(function(h) { return h.toString().trim(); });
    const col = {};
    headers.forEach(function(h, i) { col[h] = i; });

    const iStore  = col['店舗名']    !== undefined ? col['店舗名']    : 0;
    const iAccId  = col['会計ID']    !== undefined ? col['会計ID']    : 4;
    const iItem   = col['項目名']    !== undefined ? col['項目名']    : 8;
    const iAmt    = col['金額']      !== undefined ? col['金額']      : 12;
    const iStaff  = col['施術担当者'] !== undefined ? col['施術担当者'] : 15;
    const iShinki = col['新規再来']  !== undefined ? col['新規再来']  : 21;
    const iCatBM  = col['カテゴリ']  !== undefined ? col['カテゴリ']  : null;
    const iNameBM = col['お客様名']  !== undefined ? col['お客様名']  : 16;
    const iKanaBM = col['お客様名カナ'] !== undefined ? col['お客様名カナ'] : null;
    const iDateBM = col['来店日']    !== undefined ? col['来店日']    : col['会計日'] !== undefined ? col['会計日'] : 1;

    const byAccId = {};
    const storeLastDateBM = {};

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const accId = row[iAccId] ? row[iAccId].toString().trim() : '';
      if (!accId) continue;
      if (!byAccId[accId]) byAccId[accId] = [];
      byAccId[accId].push(row);

      const storeName = row[iStore] ? row[iStore].toString().trim() : '';
      const dateVal = row[iDateBM];
      if (storeName && dateVal) {
        let d;
        if (dateVal instanceof Date) {
          d = dateVal;
        } else {
          const s = dateVal.toString().trim();
          const m2 = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
          d = m2 ? new Date(parseInt(m2[1]), parseInt(m2[2])-1, parseInt(m2[3])) : new Date(s);
        }
        if (d && !isNaN(d.getTime())) {
          if (!storeLastDateBM[storeName] || d > storeLastDateBM[storeName]) {
            storeLastDateBM[storeName] = d;
          }
        }
      }
    }

    const storeMap = {};
    const weeksBM = monthWeeks_(month);

    // ▼ 会計日の早い順（再アポの履歴判定のため）。日付は先に1回だけ読む
    const accIdsSortedBM = Object.keys(byAccId).map(function(id) {
      return { id: id, day: accDayNum_(byAccId[id][0][iDateBM]) };
    }).sort(function(a, b) { return a.day - b.day; })
      .map(function(x) { return x.id; });

    accIdsSortedBM.forEach(function(accId) {
      const accRows = byAccId[accId];
      const firstRow = accRows[0];
      const storeName = firstRow[iStore] ? firstRow[iStore].toString().trim() : '';
      if (!storeName) return;

      let shinki = '';
      for (let i = 0; i < accRows.length && !shinki; i++) {
        shinki = getShinkiFromRow(accRows[i][iItem], accRows[i][iShinki]);
      }

      let staffName = '';
      for (let i = 0; i < accRows.length; i++) {
        const amt = parseAmtBM(accRows[i][iAmt]);
        const s = accRows[i][iStaff] ? accRows[i][iStaff].toString().trim() : '';
        if (amt > 0 && isValidStaffName(s)) { staffName = s; break; }
      }
      if (!staffName) {
        for (let i = 0; i < accRows.length; i++) {
          const s = accRows[i][iStaff] ? accRows[i][iStaff].toString().trim() : '';
          if (isValidStaffName(s)) { staffName = s; break; }
        }
      }
      if (!staffName) staffName = '担当者不明';

      let totalAmt = 0;
      let isContract = false;
      let contractAmt = 0;
      // ▼ 回数券フェーズ（SBのサービス行と同じ考え方。BMは項目名で判定）
      let bmEnd = false, bmCont = false, bmAdd = false, bmUse = false;
      let bmUseWide = false;        // 広い意味の「消化に来た」（依頼45b。来店ステータスも使う）
      // ▼ 依頼52a：項目名に「消化」を含む行（来店ステータス「回数券消化中」もここに入る）
      let bmShoukaRow = false;
      let bmHasOptionAmt = false;   // オプションの行に金額がある（option追加人数）
      // ▼ 回数券売上（依頼42）
      let kaisukenContAmt = 0, kaisukenUseAmt = 0;
      accRows.forEach(function(row) {
        const amt = parseAmtBM(row[iAmt]);
        const item = row[iItem] ? row[iItem].toString() : '';
        const categoryBM = (iCatBM !== null && row[iCatBM]) ? row[iCatBM].toString().trim() : '';
        totalAmt += amt;
        if (isContractBM(row[iItem])) { isContract = true; contractAmt += amt; }
        if (bmMark_(item, '終了')) bmEnd  = true;
        if (bmMark_(item, '継続')) bmCont = true;
        if (bmMark_(item, '追加')) bmAdd  = true;
        if (bmMark_(item, '消化')) bmUse  = true;
        if (/消化|回数券をお持ち|コースをお持ち|利用/.test(item)) bmUseWide = true;
        if (/消化/.test(item)) bmShoukaRow = true;   // 依頼52a
        if ((categoryBM === 'オプション' || /オプション|option/i.test(item)) && amt !== 0) bmHasOptionAmt = true;
        if (!bmSkipKaisuken_(item, categoryBM)) {
          if (/契約/.test(item))      kaisukenContAmt += amt;
          else if (/消化/.test(item)) kaisukenUseAmt  += amt;
        }
      });
      // 継続対象＝終了/継続/追加の目印、継続成功＝継続/追加
      const bmKeizokuTarget  = bmEnd || bmCont || bmAdd;
      const bmKeizokuSuccess = bmKeizokuTarget && (bmCont || bmAdd);
      const bmKeizokuAdd     = bmKeizokuSuccess && bmAdd;

      // ▼ 依頼52a：SBと同じ3分け。再アポ＝再来で消化が1つも無い会計
      const bmHasShouka52  = bmUse || bmShoukaRow;
      const isShoukaAccBM  = (shinki === '再来') &&  bmHasShouka52;
      const isReappoAccBM  = (shinki === '再来') && !bmHasShouka52;
      // ▼ 継続契約（依頼52a）：回数券消化の会計のうち、契約の印があるもの
      const isKeizokuContractBM  = isShoukaAccBM && (isContract || bmCont || bmAdd);
      const keizokuContractAmtBM = isKeizokuContractBM ? contractAmt : 0;

      // ▼ 再アポ（依頼45b）。SBと同じく、お客様名の履歴で「本当の再アポ」を決める。
      //   これまでBMは再アポを1件も数えていなかった（0固定）。
      const custKeyB = custKeyOf_(firstRow[iNameBM], iKanaBM !== null ? firstRow[iKanaBM] : '');
      const accDateB = accDateOf_(firstRow[iDateBM]);
      const stKeyB   = storeName + '|' + custKeyB;
      const bmShouka = bmUse || bmUseWide;
      let bmIsReappoNamed = false;   // 再アポ来店数・取り返し数だけに使う（依頼52a）
      let bmNameless = false;
      if (!custKeyB || !accDateB) {
        bmNameless = true;   // 名前が分からない会計
      } else {
        const stb = custStateBM[stKeyB];
        if (shinki === '再来' && stb && stb.newDate && !stb.contracted && !bmShouka
            && dayDiff_(stb.newDate, accDateB) >= 0
            && dayDiff_(stb.newDate, accDateB) <= REAPPO_DAYS) {
          bmIsReappoNamed = true;
        }
      }
      const bmIsReappoNamedContract = bmIsReappoNamed && isContract;

      // ▼ 画面に出す再アポ（依頼52a）
      const bmIsReappo         = isReappoAccBM;
      const bmIsReappoContract = bmIsReappo && isContract;
      const bmReappoAmt        = bmIsReappoContract ? contractAmt : 0;

      if (custKeyB && accDateB) {
        if (shinki === '新規') {
          custStateBM[stKeyB] = { newDate: accDateB, newYm: month,
                                  contracted: isContract, counted: false, recovered: false };
        } else {
          const stb = custStateBM[stKeyB];
          if (stb) {
            if (bmIsReappoNamed && !stb.counted) {
              stb.counted = true;
              if (!reappoVisitBM[stb.newYm]) reappoVisitBM[stb.newYm] = {};
              reappoVisitBM[stb.newYm][storeName] = (reappoVisitBM[stb.newYm][storeName] || 0) + 1;
            }
            if (bmIsReappoNamedContract && !stb.recovered) {
              stb.recovered = true;
              if (!reappoRecoverBM[stb.newYm]) reappoRecoverBM[stb.newYm] = {};
              reappoRecoverBM[stb.newYm][storeName] = (reappoRecoverBM[stb.newYm][storeName] || 0) + 1;
            }
            if (isContract || bmCont || bmEnd || bmUse) stb.contracted = true;
          }
        }
      }

      const ondaFlag = isOnda(accRows, iItem);

      if (!storeMap[storeName]) {
        storeMap[storeName] = {
          total_sales: 0, new_count: 0, new_contract_count: 0,
          total_treatments: 0, contract_sales: 0, new_contract_sales: 0,
          new_sales: 0, repeat_sales: 0,
          onda_total_sales: 0, onda_new_count: 0, onda_new_contract_count: 0,
          onda_new_contract_sales: 0,
          // ▼ 継続フェーズ（2026-11-05 追加）
          keizoku_end_count: 0, keizoku_continue_count: 0, keizoku_continue_sales: 0,
          keizoku_shouka_count: 0,
          // ▼ 依頼52a
          keizoku_mark_shouka_count: 0,
          keizoku_contract_count: 0, keizoku_contract_sales: 0, keizoku_contract_zero_count: 0,
          all_contract_line_sales: 0,
          // ▼ 回数券売上（依頼42）
          kaisuken_contract_sales: 0, kaisuken_shouka_sales: 0,
          // ▼ 日ごとの売上（2026-11-13：週次の進捗で使うのでBMも入れるようにした）
          daily_sales: {},
          // ▼ 段階2で足した項目
          keizoku_add_count: 0, option_count: 0,
          reappo_count: 0, reappo_contract_count: 0, reappo_contract_sales: 0,
          reappo_nameless_count: 0,
          weekly_new: [], weekly_new_contract: [],
          staff_data: {}
        };
      }
      const sm = storeMap[storeName];
      sm.total_sales      += totalAmt;
      sm.total_treatments += 1;
      sm.contract_sales   += contractAmt;
      // ▼ 継続フェーズ（BMは取り消し会計が明細に出ないため +1 のみ）
      if (bmKeizokuTarget)  sm.keizoku_end_count    += 1;
      if (isShoukaAccBM)    sm.keizoku_shouka_count += 1;
      if (bmUse)            sm.keizoku_mark_shouka_count += 1;
      if (isKeizokuContractBM) {
        sm.keizoku_contract_count += 1;
        sm.keizoku_contract_sales += keizokuContractAmtBM;
        if (keizokuContractAmtBM === 0) sm.keizoku_contract_zero_count += 1;
      }
      sm.all_contract_line_sales += contractAmt;
      if (bmKeizokuAdd)     sm.keizoku_add_count    += 1;
      if (bmHasOptionAmt)   sm.option_count         += 1;
      if (bmNameless)       sm.reappo_nameless_count += 1;
      if (bmIsReappo) {
        sm.reappo_count += 1;
        if (bmIsReappoContract) {
          sm.reappo_contract_count += 1;
          sm.reappo_contract_sales += bmReappoAmt;
        }
      }
      if (bmKeizokuSuccess) {
        sm.keizoku_continue_count += 1;
        sm.keizoku_continue_sales += contractAmt;
      }
      // ▼ 回数券売上（契約時／消化時）
      sm.kaisuken_contract_sales += kaisukenContAmt;
      sm.kaisuken_shouka_sales   += kaisukenUseAmt;
      // ▼ 日ごとの売上。BMの来店日はゼロ埋めされていないので accYmd_ で読む
      const ymdB = accYmd_(firstRow[iDateBM]);
      if (ymdB) {
        const padB = function (n) { return ('0' + n).slice(-2); };
        const keyB = ymdB[0] + '-' + padB(ymdB[1]) + '-' + padB(ymdB[2]);
        sm.daily_sales[keyB] = (sm.daily_sales[keyB] || 0) + totalAmt;
      }
      // ▼ 新規売上／再来売上（SBと同じ考え方。会計まるごと振り分ける）
      if (shinki === '新規')      sm.new_sales    += totalAmt;
      else if (shinki === '再来') sm.repeat_sales += totalAmt;
      if (shinki === '新規') {
        sm.new_count += 1;
        if (isContract) { sm.new_contract_count += 1; sm.new_contract_sales += contractAmt; }
        const wiB = weekIndexOf_(weeksBM, accDayNum_(firstRow[iDateBM]) % 100);
        if (wiB >= 0) {
          while (sm.weekly_new.length < weeksBM.length) { sm.weekly_new.push(0); sm.weekly_new_contract.push(0); }
          sm.weekly_new[wiB] += 1;
          if (isContract) sm.weekly_new_contract[wiB] += 1;
        }
      }
      if (ondaFlag) {
        sm.onda_total_sales += totalAmt;
        if (shinki === '新規') {
          sm.onda_new_count += 1;
          if (isContract) { sm.onda_new_contract_count += 1; sm.onda_new_contract_sales += contractAmt; }
        }
      }

      if (!sm.staff_data[staffName]) {
        sm.staff_data[staffName] = { total_sales: 0, new_count: 0, new_contract_count: 0, new_contract_rate: 0,
          keizoku_end_count: 0, keizoku_continue_count: 0, keizoku_continue_sales: 0,
          keizoku_shouka_count: 0, keizoku_contract_count: 0, keizoku_contract_sales: 0,
          kaisuken_contract_sales: 0, kaisuken_shouka_sales: 0 };
      }
      const sd = sm.staff_data[staffName];
      sd.total_sales += totalAmt;
      if (shinki === '新規') {
        sd.new_count += 1;
        if (isContract) sd.new_contract_count += 1;
      }
      // ▼ 継続・回数券売上（BMは施術担当者に寄せる）
      if (bmKeizokuTarget) sd.keizoku_end_count += 1;
      if (isShoukaAccBM)   sd.keizoku_shouka_count += 1;
      if (isKeizokuContractBM) {
        sd.keizoku_contract_count += 1;
        sd.keizoku_contract_sales += keizokuContractAmtBM;
      }
      if (bmKeizokuSuccess) {
        sd.keizoku_continue_count += 1;
        sd.keizoku_continue_sales += contractAmt;
      }
      sd.kaisuken_contract_sales += kaisukenContAmt;
      sd.kaisuken_shouka_sales   += kaisukenUseAmt;
    });

    if (!actual_data[month]) actual_data[month] = {};
    Object.keys(storeMap).forEach(function(storeName) {
      const sm = storeMap[storeName];
      Object.keys(sm.staff_data).forEach(function(staff) {
        const sd = sm.staff_data[staff];
        sd.new_contract_rate       = sd.new_count > 0 ? Math.round((sd.new_contract_count / sd.new_count) * 1000) / 10 : 0;
        sd.new_contract_unit_price = sd.new_contract_count > 0 ? Math.round(sd.new_contract_sales / sd.new_contract_count) : 0;
        sd.keizoku_rate            = sd.keizoku_end_count > 0 ? Math.round((sd.keizoku_continue_count / sd.keizoku_end_count) * 1000) / 10 : 0;
        sd.keizoku_continue_unit_price = sd.keizoku_continue_count > 0 ? Math.round(sd.keizoku_continue_sales / sd.keizoku_continue_count) : 0;
        sd.keizoku_contract_sales      = Math.round(sd.keizoku_contract_sales || 0);
        sd.keizoku_contract_unit_price = sd.keizoku_contract_count > 0 ? Math.round(sd.keizoku_contract_sales / sd.keizoku_contract_count) : 0;
        sd.kaisuken_contract_sales = Math.round(sd.kaisuken_contract_sales || 0);
        sd.kaisuken_shouka_sales   = Math.round(sd.kaisuken_shouka_sales || 0);
        sd.kaisuken_total_sales    = sd.kaisuken_contract_sales + sd.kaisuken_shouka_sales;
      });
      // ▼ スタッフ数（売上が立っている人。「担当者不明」は除く）
      let staffCountBM = 0;
      Object.keys(sm.staff_data).forEach(function(nm) {
        if (nm !== '担当者不明' && (sm.staff_data[nm].total_sales || 0) > 0) staffCountBM++;
      });

      const royPat = pickByName_(royalty_pattern, storeName) || '';
      const lastDateBMObj = storeLastDateBM[storeName];
      const lastDateBMStr = lastDateBMObj ? Utilities.formatDate(lastDateBMObj, 'Asia/Tokyo', 'yyyy-MM-dd') : null;

      const peel_total_sales       = Math.round(sm.total_sales)        - Math.round(sm.onda_total_sales);
      const peel_new_count         = sm.new_count           - sm.onda_new_count;
      const peel_new_contract_count= sm.new_contract_count  - sm.onda_new_contract_count;
      const peel_new_contract_sales= Math.round(sm.new_contract_sales) - Math.round(sm.onda_new_contract_sales);

      actual_data[month][storeName] = {
        total_sales:             Math.round(sm.total_sales),
        royalty:                 royaltyForMonth_(storeName, month, Math.round(sm.total_sales), royPat, typeSwitch),
        new_count:               sm.new_count,
        new_contract_count:      sm.new_contract_count,
        new_contract_unit_price: sm.new_contract_count > 0 ? Math.round(sm.new_contract_sales / sm.new_contract_count) : 0,
        new_contract_rate:       sm.new_count > 0 ? Math.round((sm.new_contract_count / sm.new_count) * 1000) / 10 : 0,
        total_treatments:        sm.total_treatments,
        contract_sales:          Math.round(sm.contract_sales),
        new_contract_sales:      Math.round(sm.new_contract_sales),
        // ▼ 誰から入った売上か
        new_sales:               Math.round(sm.new_sales),
        repeat_sales:            Math.round(sm.repeat_sales),
        // ▼ 売上内訳（BMは内訳取得未対応、その他に寄せる）
        coupon_sales:            0,
        option_sales:            0,
        buppan_sales:            0,
        other_sales:             Math.round(sm.total_sales) - Math.round(sm.contract_sales),
        // ▼ 日次売上（2026-11-13：BMも来店日から作るようにした）
        daily_sales:             (function () {
                                   const o = {};
                                   Object.keys(sm.daily_sales).forEach(function (k) {
                                     o[k] = Math.round(sm.daily_sales[k]);
                                   });
                                   return o;
                                 })(),
        // ▼ 再アポ（2026-11-12 依頼45b：BMもお客様名の履歴から数えるようにした）
        reappo_count:                sm.reappo_count,
        reappo_contract_count:       sm.reappo_contract_count,
        reappo_contract_sales:       Math.round(sm.reappo_contract_sales),
        reappo_contract_rate:        sm.reappo_count > 0 ? Math.round((sm.reappo_contract_count / sm.reappo_count) * 1000) / 10 : 0,
        reappo_contract_unit_price:  sm.reappo_contract_count > 0 ? Math.round(sm.reappo_contract_sales / sm.reappo_contract_count) : 0,
        reappo_visit_count:          0,     // あとで reappoVisitBM から入れる
        reappo_visit_rate:           0,
        reappo_recover_count:        0,     // 依頼51a
        reappo_recover_rate:         0,
        reappo_nameless_count:       sm.reappo_nameless_count,
        // ▼ 段階2で足した項目
        repeat_count:                Math.max(0, sm.total_treatments - sm.new_count),
        option_count:                sm.option_count,
        keizoku_add_count:           sm.keizoku_add_count,
        kaisuken_contract_count:     sm.new_contract_count + sm.reappo_contract_count + sm.keizoku_contract_count,  // 総契約数（依頼52a）
        staff_count:                 staffCountBM,
        weekly_new:                  sm.weekly_new.slice(),
        weekly_new_contract:         sm.weekly_new_contract.slice(),
        // ▼ 継続フェーズ（2026-11-05：BMも項目名の目印から算出するようにした）
        keizoku_end_count:           sm.keizoku_end_count,
        keizoku_continue_count:      sm.keizoku_continue_count,
        keizoku_continue_sales:      Math.round(sm.keizoku_continue_sales),
        keizoku_continue_unit_price: sm.keizoku_continue_count > 0 ? Math.round(sm.keizoku_continue_sales / sm.keizoku_continue_count) : 0,
        keizoku_shouka_count:        sm.keizoku_shouka_count,
        keizoku_mark_shouka_count:   sm.keizoku_mark_shouka_count,
        // ▼ 継続契約（依頼52a）
        keizoku_contract_count:      sm.keizoku_contract_count,
        keizoku_contract_sales:      Math.round(sm.keizoku_contract_sales),
        keizoku_contract_unit_price: sm.keizoku_contract_count > 0 ? Math.round(sm.keizoku_contract_sales / sm.keizoku_contract_count) : 0,
        keizoku_contract_zero_count: sm.keizoku_contract_zero_count,
        // ▼ クーポン売上（依頼52a）。BMの明細にはクーポンの区分が無いので0のまま
        new_coupon_sales:            0,
        new_coupon_unit_price:       0,
        reappo_coupon_sales:         0,
        reappo_coupon_unit_price:    0,
        // ▼ 回数券契約時売上＝3フェーズの契約売上の合計（依頼52a）
        keiyaku_contract_sales:      Math.round(sm.new_contract_sales) + Math.round(sm.reappo_contract_sales) + Math.round(sm.keizoku_contract_sales),
        all_contract_line_sales:     Math.round(sm.all_contract_line_sales),
        // ▼ 回数券売上（依頼42）
        kaisuken_contract_sales:     Math.round(sm.kaisuken_contract_sales),
        kaisuken_shouka_sales:       Math.round(sm.kaisuken_shouka_sales),
        kaisuken_total_sales:        Math.round(sm.kaisuken_contract_sales) + Math.round(sm.kaisuken_shouka_sales),
        total_contract_count:        sm.new_contract_count + sm.reappo_contract_count,
        total_contract_rate:         (sm.new_count + sm.reappo_count) > 0 ? Math.round(((sm.new_contract_count + sm.reappo_contract_count) / (sm.new_count + sm.reappo_count)) * 1000) / 10 : 0,
        keizoku_rate:                sm.keizoku_end_count > 0 ? Math.round((sm.keizoku_continue_count / sm.keizoku_end_count) * 1000) / 10 : 0,
        dropout_count:               Math.max(0, sm.keizoku_end_count - sm.keizoku_continue_count),
        dropout_rate:                sm.keizoku_end_count > 0 ? Math.round((Math.max(0, sm.keizoku_end_count - sm.keizoku_continue_count) / sm.keizoku_end_count) * 1000) / 10 : 0,
        last_date:               lastDateBMStr,
        onda: {
          total_sales:             Math.round(sm.onda_total_sales),
          new_count:               sm.onda_new_count,
          new_contract_count:      sm.onda_new_contract_count,
          new_contract_sales:      Math.round(sm.onda_new_contract_sales),
          new_contract_unit_price: sm.onda_new_contract_count > 0 ? Math.round(sm.onda_new_contract_sales / sm.onda_new_contract_count) : 0,
          new_contract_rate:       sm.onda_new_count > 0 ? Math.round((sm.onda_new_contract_count / sm.onda_new_count) * 1000) / 10 : 0
        },
        peeling: {
          total_sales:             peel_total_sales,
          new_count:               peel_new_count,
          new_contract_count:      peel_new_contract_count,
          new_contract_sales:      peel_new_contract_sales,
          new_contract_unit_price: peel_new_contract_count > 0 ? Math.round(peel_new_contract_sales / peel_new_contract_count) : 0,
          new_contract_rate:       peel_new_count > 0 ? Math.round((peel_new_contract_count / peel_new_count) * 1000) / 10 : 0
        },
        staff_data: sm.staff_data
      };
    });
  });

  // ▼ 再アポ来店数・来店率（依頼45b）。新規の月に足す
  Object.keys(reappoVisitBM).forEach(function(ym) {
    if (!actual_data[ym]) return;
    Object.keys(reappoVisitBM[ym]).forEach(function(st) {
      const d = actual_data[ym][st];
      if (!d) return;
      d.reappo_visit_count = reappoVisitBM[ym][st];
      const lost = Math.max(0, (d.new_count || 0) - (d.new_contract_count || 0));
      d.reappo_visit_rate = lost > 0 ? Math.round(d.reappo_visit_count / lost * 1000) / 10 : 0;
    });
  });
  Object.keys(reappoRecoverBM).forEach(function (ym) {
    if (!actual_data[ym]) return;
    Object.keys(reappoRecoverBM[ym]).forEach(function (st) {
      const d = actual_data[ym][st];
      if (!d) return;
      d.reappo_recover_count = reappoRecoverBM[ym][st];
      const lost = Math.max(0, (d.new_count || 0) - (d.new_contract_count || 0));
      d.reappo_recover_rate = lost > 0 ? Math.round(d.reappo_recover_count / lost * 1000) / 10 : 0;
    });
  });

  return actual_data;
}

// ============================================================
//  サロンボード実績データ読み取り（会計IDベース・取り消し差し引き）
//  各数値の計算ルール（2026-07 契約判定を更新）：
//  ・売上         = 会計区分=会計 の金額合計 - 取り消し会計 の金額合計（全行の金額合計）
//  ・総施術数     = 会計 のユニーク会計ID数 - 取り消し のユニーク会計ID数
//  ・新規数       = 新規 のユニーク会計ID数（取消は -1）
//  ・契約シグナル = ①カテゴリ=サービス行のメニュー文言、または ②カテゴリ=F/B/その他 × メニュー「契約」
//                   のどちらか（OR。現場でサービス行の選択忘れが多いためフォールバック併用）
//  ・新規契約数   = 新規 かつ 契約シグナル（サービス「新規/初回/初めて契約/初めて購入」or 契約行）
//  ・再アポ契約数 = 再来 かつ 未契約状態 かつ 契約シグナル（同上）
//  ・継続対象数   = サービス行「終了/継続/追加」を含む会計ID
//  ・継続成功数   = 継続対象 かつ「継続/追加」or 契約行フォールバック
//  ・各契約売上   = カテゴリ=F/B/その他 × メニュー「契約」行の金額合計（会計/取消は売上と同様）
//  ・スタッフ売上 = 行ごとにその行のスタッフへ加算（Σスタッフ=店舗）。取消はマイナスで差引
// ============================================================
function getActualData(ss, fullNamesSet, listSheet, royalty_pattern, since, typeSwitch) {
  const actual_data = {};

  // ▼ 再アポ判定用の履歴（依頼45b）。TARGET_MONTHS は古い月→新しい月の順なので、
  //   会計日の早い順に見ていけば「その時点までの履歴」だけで判定できる。
  const custState  = {};   // 'お店名|お客様キー' -> { newDate, newYm, contracted, counted }
  const reappoVisit = {};  // 新規の月 -> { お店名 -> 90日以内に再来した人数 }
  // ▼ 取り返し（依頼51a）。新規で契約しなかった人のうち、90日以内の再来で契約した人数。
  //   これまでの「再アポ回収率」は、今月の再アポ契約 ÷ 今月の新規未契約 と、
  //   別の人どうしを割っていて意味がはっきりしなかったので作り直した。
  const reappoRecover = {};
  // ▼ クーポンと契約（依頼67の2章）：新規の会計のクーポン名ごとに数える
  //   { 月: { 店: { クーポン名: { n:新規数, c:契約数, amt:契約売上, cp:クーポン売上 } } } }
  const couponAgg = {};

  targetMonths_().forEach(function(month) {
    if (since && month < since) return;
    const sheet = ss.getSheetByName(month + '_実績');
    if (!sheet) return;
    const rows = sheet.getDataRange().getValues();
    if (rows.length < 2) return;

    const headers = rows[0].map(function(h) { return h.toString().trim(); });
    const col = {};
    headers.forEach(function(h, i) { col[h] = i; });

    const g = function(row, colName) {
      return col[colName] !== undefined ? row[col[colName]] : '';
    };
    const gs = function(row, colName) {
      const v = g(row, colName);
      return v ? v.toString().trim() : '';
    };
    const parseAmt = function(v) {
      if (v === null || v === undefined || v === '') return 0;
      if (typeof v === 'number') return v;
      return parseFloat(v.toString().replace(/[¥円, ]/g, '')) || 0;
    };

    // 有効なスタッフ名か（メニュー断片・クーポン文言などの混入を弾く）
    //   ※CSVのメニュー列にカンマが含まれる行で列がズレ、メニュー断片がスタッフ欄に入ることがある
    const isValidStaffName_ = function(name) {
      if (!name) return false;
      const n = name.toString().trim();
      if (n === '' || n === '-' || n === 'フリー' || n === '担当者不明') return false;
      if (/[0-9０-９★☆【】｜|\/#％%]/.test(n)) return false;              // 数字・記号を含む＝メニュー断片
      if (/肌|券|回数|コース|ピーリング|クーポン|消化|契約|パック|サブスク|option|オプション|スタッフ|ケア|洗浄|プラン|幹細胞|ハーブ|痩身|脱毛|リフト|エステ|美容|施術/.test(n)) return false; // メニュー系ワードを含む
      return true;
    };

    // 会計IDごとに行をグループ化
    const byAccId = {};
    const storeLastDate = {};

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      const accId = gs(row, '会計ID');
      if (!accId) continue;
      if (!byAccId[accId]) byAccId[accId] = [];
      byAccId[accId].push(row);

      // 最終来店日（会計区分=会計のみ）
      const kaikeiKubun = gs(row, '会計区分');
      if (kaikeiKubun === '会計') {
        const storeName = gs(row, 'お店名');
        const dateVal = g(row, '会計日');
        if (storeName && dateVal) {
          let d = null;
          if (dateVal instanceof Date) {
            d = dateVal;
          } else {
            const s = dateVal.toString().trim().replace(/[-\/]/g, '');
            if (/^\d{8}$/.test(s)) {
              d = new Date(parseInt(s.slice(0,4)), parseInt(s.slice(4,6))-1, parseInt(s.slice(6,8)));
            }
          }
          if (d && !isNaN(d.getTime())) {
            if (!storeLastDate[storeName] || d > storeLastDate[storeName]) {
              storeLastDate[storeName] = d;
            }
          }
        }
      }
    }

    // 店舗ごとに集計
    const storeMap = {};
    const weeks = monthWeeks_(month);

    // ▼ 会計日の早い順に並べる（再アポの履歴判定は時系列で見る必要がある）
    //   並べ替えのたびに日付を読み直すと遅いので、先に1回だけ読んで持たせる
    const accIdsSorted = Object.keys(byAccId).map(function(id) {
      return { id: id,
               day: accDayNum_(g(byAccId[id][0], '会計日')),
               time: gs(byAccId[id][0], '会計時間') };
    }).sort(function(a, b) {
      if (a.day !== b.day) return a.day - b.day;
      return a.time < b.time ? -1 : a.time > b.time ? 1 : 0;
    }).map(function(x) { return x.id; });

    accIdsSorted.forEach(function(accId) {
      const accRows = byAccId[accId];
      const firstRow = accRows[0];
      const storeName = gs(firstRow, 'お店名');
      if (!storeName) return;

      const kaikeiKubun = gs(firstRow, '会計区分');
      const isCancelled = kaikeiKubun === '取り消し会計';
      const sign = isCancelled ? -1 : 1; // 取り消しは引き算

      // 会計区分=会計 or 取り消し会計 以外はスキップ
      if (kaikeiKubun !== '会計' && kaikeiKubun !== '取り消し会計') return;

      // 新規再来判定（会計ID単位）
      let shinki = '';
      for (let i = 0; i < accRows.length && !shinki; i++) {
        const v = gs(accRows[i], '新規再来');
        if (v === '新規' || v === '再来') shinki = v;
      }

      // 代表スタッフ（件数・契約系の帰属先）：金額>0かつ有効名の最初の行、無ければ有効名の最初の行、それも無ければ担当者不明
      //   ※取消会計も含めて必ず1名を決める（取消をスタッフから差し引くため）
      let repStaff = '';
      for (let i = 0; i < accRows.length; i++) {
        const amt = parseAmt(g(accRows[i], '金額'));
        const s = gs(accRows[i], 'スタッフ');
        if (amt !== 0 && isValidStaffName_(s)) { repStaff = s; break; }
      }
      if (!repStaff) {
        for (let i = 0; i < accRows.length; i++) {
          const s = gs(accRows[i], 'スタッフ');
          if (isValidStaffName_(s)) { repStaff = s; break; }
        }
      }
      if (!repStaff) repStaff = '担当者不明';

      // ▼ 会計ID単位フラグ（新ルール 2026-07）
      //   本来：カテゴリ=サービス行のメニュー文言で回数券フェーズを判定（部分一致・表記ゆれ許容）
      //     ・svcNew  : 新規/初回/初めて契約/初めて購入 → 新規契約・再アポ契約のシグナル
      //     ・svcCont : 継続/再購入/追加               → 継続成功のシグナル
      //     ・svcEnd  : 終了                           → 継続対象（母数）
      //     ・svcUse  : 消化                           → 既に契約状態
      //   現場対応：会計時に「サービス」行の選択を忘れるスタッフが多いため、
      //     フォールバックとして「カテゴリ=フェイシャル/ボディ/その他 かつ メニューに"契約"」を
      //     契約シグナルに併用する（OR判定）。※どちらか一致で契約とみなす
      let svcNew  = false;
      let svcCont = false;
      let svcEnd  = false;
      let svcUse  = false;
      let svcAdd  = false;   // 回数券（追加）＝消化中の買い足し。継続成功の内訳として数える
      let useWide = false;   // 広い意味の「消化に来た」判定（依頼45b。再アポの分母から外す）
      // ▼ 依頼52a：メニュー名に「消化」を含む行があるか（カテゴリは問わない）。
      //   サービス行の目印「消化」と合わせて「回数券を持っている人」の判定に使う。
      let shoukaRow = false;
      let couponAmt = 0;     // この会計のクーポン行の金額（新規／再アポに振り分ける）
      let couponName = '';   // この会計のクーポンの名前（依頼67。金額がいちばん大きい行を代表に）
      let couponNameAmt = 0;
      let hasOptionAmt = false;  // オプションの行に金額がある（option追加人数）
      let facContract = false;   // フェイシャル/ボディ/その他 × 「契約」＝サービス行忘れ対策のフォールバック

      // ▼ 行ごとの集計
      let totalAmt         = 0;     // 会計ID全行の金額合計
      let contractSalesAmt = 0;     // 契約売上（広義: 契約|消化|利用|分割|都度）
      let allContractAmt   = 0;     // 契約行の金額（カテゴリ=F/B/O × メニュー「契約」）＝各フェーズ契約売上の元金
      // ▼ 回数券売上（依頼42）：いつ払われたかで2つに分ける。オプションは入れない
      let kaisukenContAmt  = 0;     // ①契約時の入金（メニューに「契約」）
      let kaisukenUseAmt   = 0;     // ②消化時の入金（メニューに「消化」。「契約」も含む行は①へ）

      accRows.forEach(function(row) {
        const amt      = parseAmt(g(row, '金額'));
        const category = gs(row, 'カテゴリ');
        const menu     = gs(row, 'メニュー・店販・ 割引・サービス・オプション');
        totalAmt += amt;

        // ▼ 契約売上はカテゴリ=フェイシャル/ボディ/その他 から取得（サービスは¥0ラベル行のため除外）
        const isContractCategory = category === 'フェイシャル' || category === 'ボディ' || category === 'その他';
        if (isContractCategory && /契約|消化|利用|分割|都度/.test(menu)) contractSalesAmt += amt;
        // 契約行（厳密「契約」）→ 契約売上の元金 ＆ サービス行忘れ対策のフォールバックシグナル
        if (isContractCategory && /契約/.test(menu)) { allContractAmt += amt; facContract = true; }

        // ▼ 回数券売上（依頼42）：メニュー名だけで判定。オプションは対象外。
        //   「契約」と「消化」の両方を含む行は①契約時に入れる
        if (category !== 'オプション') {
          if (/契約/.test(menu))      kaisukenContAmt += amt;
          else if (/消化/.test(menu)) kaisukenUseAmt  += amt;
        }

        // ▼ option追加人数：オプションの行に金額がある会計を1と数える
        if (category === 'オプション' && amt !== 0) hasOptionAmt = true;

        // ▼ 広い意味の「消化に来た」（依頼45b）。目印を入れていない店でも拾えるようにする
        if (/消化|回数券をお持ち|コースをお持ち|利用/.test(menu)) useWide = true;
        // ▼ 依頼52a：メニュー名に「消化」を含む行（カテゴリ問わず）
        if (/消化/.test(menu)) shoukaRow = true;
        // ▼ 依頼52a：クーポン行の金額（カテゴリ=メニュー付クーポン、契約/消化/回数券/利用を含まない）
        if (category === 'メニュー付クーポン' && !/契約|消化|回数券|利用/.test(menu)) {
          couponAmt += amt;
          if (!couponName || amt > couponNameAmt) { couponName = menu; couponNameAmt = amt; }
        }

        // ▼ サービス行ラベル（回数券フェーズ）
        if (category === 'サービス') {
          // ★2026-11-05 修正：「回数券（終了）※消化して継続購入なし」の“継続購入なし”は
          //   終了の説明文。先に消さないと、終了の目印が /継続/ に当たって継続成功に数えられる。
          //   （それ以前は継続率が約2倍に出ていた。10月 165件 → 92件）
          const menuC = menu.replace(/継続購入\s*(?:なし|無し|無|ナシ)/g, '');
          if (/新規|初回|初めて契約|初めて購入/.test(menu)) svcNew  = true;
          if (/継続|再購入|追加/.test(menuC))              svcCont = true;
          if (/追加/.test(menuC))                           svcAdd  = true;
          if (/終了/.test(menu))                            svcEnd  = true;
          if (/消化/.test(menu))                            svcUse  = true;
        }
      });

      // 既存契約状態（すでに回数券契約中の客）＝ 消化 or 継続/追加 or 終了
      const hasExistingContract = svcUse || svcCont || svcEnd;

      // ▼ 依頼52a：すべての会計を3つに分ける。どの契約も必ずどれか1つに入る。
      //     新規       … 新規再来＝「新規」
      //     再アポ     … 再来で、消化が1つも無い（回数券を持っていない人）
      //     回数券消化 … 再来で、消化がある（回数券を持っている人）
      //   新規再来が空の会計はどれにも入らない（店舗売上と施術数には入る）。
      const hasShouka52 = svcUse || shoukaRow;
      const isShoukaAcc = (shinki === '再来') &&  hasShouka52;
      const isReappoAcc = (shinki === '再来') && !hasShouka52;

      // ▼ 契約シグナル：サービス行ラベル OR フェイシャル契約フォールバック（どちらか一致で契約）
      const newReappoSignal      = svcNew  || facContract;   // 新規契約・再アポ契約
      const keizokuSuccessSignal = svcCont || facContract;   // 継続成功

      // ▼ 新規契約：新規 かつ 契約シグナル
      const isNewContract  = (shinki === '新規') && newReappoSignal;
      const newContractAmt = isNewContract ? allContractAmt : 0;

      // ▼ 再アポ来店数のための「お客様名の履歴で見た再アポ」（依頼45b）。
      //   依頼52aで、画面に出す再アポ数はこの判定を使わなくなった。
      //   名前での突き合わせは、再アポ来店数・取り返し数（投資回収ボード用）だけに残す。
      const custKey  = custKeyOf_(gs(firstRow, 'お客様名'), gs(firstRow, 'お客様名（フリガナ）'));
      const accDate  = accDateOf_(g(firstRow, '会計日'));
      const stKey    = storeName + '|' + custKey;
      const hasShouka = svcUse || useWide;
      let isReappoNamed = false;
      let namelessFallback = false;

      if (!custKey || !accDate) {
        namelessFallback = true;   // 名前が分からない会計（数だけ報告に出す）
      } else {
        const st = custState[stKey];
        if (shinki === '再来' && st && st.newDate && !st.contracted && !hasShouka
            && dayDiff_(st.newDate, accDate) >= 0
            && dayDiff_(st.newDate, accDate) <= REAPPO_DAYS) {
          isReappoNamed = true;
        }
      }
      const isReappoNamedContract = isReappoNamed && newReappoSignal;

      // ▼ 画面に出す再アポ（依頼52a）＝「再来で、消化が1つも無い会計」
      const isReappo          = isReappoAcc;
      const isReappoContract  = isReappo && newReappoSignal;
      const reappoContractAmt = isReappoContract ? allContractAmt : 0;

      // ▼ 履歴の更新（取り消し会計は履歴に残さない）
      if (custKey && accDate && !isCancelled) {
        if (shinki === '新規') {
          custState[stKey] = { newDate: accDate, newYm: month,
                               contracted: isNewContract, counted: false, recovered: false };
        } else {
          const st = custState[stKey];
          if (st) {
            // 再アポ来店数（人数）＝新規で契約しなかった人が90日以内に再来した数。新規の月に足す
            if (isReappoNamed && !st.counted) {
              st.counted = true;
              if (!reappoVisit[st.newYm]) reappoVisit[st.newYm] = {};
              reappoVisit[st.newYm][storeName] = (reappoVisit[st.newYm][storeName] || 0) + 1;
            }
            // ▼ 取り返し：その再来で契約したら、新規の月に1人ぶん足す
            if (isReappoNamedContract && !st.recovered) {
              st.recovered = true;
              if (!reappoRecover[st.newYm]) reappoRecover[st.newYm] = {};
              reappoRecover[st.newYm][storeName] = (reappoRecover[st.newYm][storeName] || 0) + 1;
            }
            if (newReappoSignal || svcCont || svcEnd || svcUse) st.contracted = true;
          }
        }
      }

      // ▼ クーポンと契約（依頼67）：新規の会計を、クーポンの名前ごとに数える。
      //   取り消しの会計は入れない。クーポンの行が無い会計は「クーポンなし」にまとめる。
      if (shinki === '新規' && !isCancelled) {
        const cName = couponName ? String(couponName).replace(/[　\s]+/g, ' ').trim() : '（クーポンなし）';
        if (!couponAgg[month]) couponAgg[month] = {};
        if (!couponAgg[month][storeName]) couponAgg[month][storeName] = {};
        const ca = couponAgg[month][storeName];
        if (!ca[cName]) ca[cName] = { n: 0, c: 0, amt: 0, cp: 0 };
        ca[cName].n++;
        ca[cName].cp += couponAmt;
        if (isNewContract) { ca[cName].c++; ca[cName].amt += newContractAmt; }
      }

      // ▼ 継続：対象母数＝サービス行「終了/継続/追加」。成功＝対象 かつ 継続シグナル（継続/追加 or 契約フォールバック）
      const isKeizokuTarget    = svcCont || svcEnd;
      const isKeizokuSuccess   = isKeizokuTarget && keizokuSuccessSignal;
      const keizokuContinueAmt = isKeizokuSuccess ? allContractAmt : 0;
      // 継続成功の内訳：「追加」の目印がある会計（消化中の買い足し）
      const isKeizokuAdd       = isKeizokuSuccess && svcAdd;

      // ▼ 継続契約（依頼52a）：回数券消化の会計のうち、契約の印があるもの。
      //   目印（終了/継続/追加）が無くても数える。継続契約率（目印ベース）とは数え方が違う。
      const keizokuContractSignal = svcNew || svcCont || facContract;
      const isKeizokuContract  = isShoukaAcc && keizokuContractSignal;
      const keizokuContractAmt = isKeizokuContract ? allContractAmt : 0;

      if (!storeMap[storeName]) {
        storeMap[storeName] = {
          total_sales: 0, new_count: 0, new_contract_count: 0,
          total_treatments: 0, contract_sales: 0, new_contract_sales: 0,
          // ▼ 誰から入った売上か（新規の会計／再来の会計）
          new_sales: 0, repeat_sales: 0,
          // ▼ 再来系KPI
          reappo_count: 0,
          reappo_contract_count: 0,
          reappo_contract_sales: 0,
          keizoku_end_count: 0,
          keizoku_continue_count: 0,
          keizoku_continue_sales: 0,
          // ▼ 回数券消化の会計数（依頼52a。再来で消化がある会計）
          keizoku_shouka_count: 0,
          // ▼ 消化の「目印」がある会計数（目印の入力率アラート用。依頼52aで分けた）
          keizoku_mark_shouka_count: 0,
          // ▼ 継続契約（依頼52a）
          keizoku_contract_count: 0,
          keizoku_contract_sales: 0,
          keizoku_contract_zero_count: 0,
          // ▼ クーポン売上の内訳（依頼52a）
          new_coupon_sales: 0,
          reappo_coupon_sales: 0,
          // ▼ 契約行の金額の合計（検算用。3フェーズの契約売上の合計と合うはず）
          all_contract_line_sales: 0,
          // ▼ 継続成功のうち「追加」（依頼45の段階2）
          keizoku_add_count: 0,
          // ▼ オプションの行に金額がある会計数（option追加人数）
          option_count: 0,
          // ▼ 名前が空で、これまでのルールで判定した会計数（依頼45b）
          reappo_nameless_count: 0,
          // ▼ 週ごとの新規数・新規契約数（週次の進捗用）
          weekly_new: [],
          weekly_new_contract: [],
          // ▼ 回数券売上（依頼42）
          kaisuken_contract_sales: 0,
          kaisuken_shouka_sales: 0,
          // ▼ 売上内訳（円グラフ用）
          coupon_sales: 0,
          option_sales: 0,
          buppan_sales: 0,
          // ▼ 日次売上（折れ線グラフ用）
          daily_sales: {},
          staff_data: {}
        };
      }
      const sm = storeMap[storeName];
      // 取り消し会計のM列はCSV上ですでにマイナス値なのでそのまま加算
      sm.total_sales      += totalAmt;
      sm.total_treatments += isCancelled ? -1 : 1; // 件数だけsignを使う
      sm.contract_sales   += contractSalesAmt;
      // ▼ 回数券売上（契約時／消化時）
      sm.kaisuken_contract_sales += kaisukenContAmt;
      sm.kaisuken_shouka_sales   += kaisukenUseAmt;
      // ▼ 新規売上／再来売上（会計ID単位の新規再来で会計まるごと振り分ける）
      //   取り消し会計の金額はCSV上すでにマイナスなのでそのまま足す。
      //   新規再来が空の会計はどちらにも入れない（店舗売上とのズレとして検算に出る）。
      if (shinki === '新規')      sm.new_sales    += totalAmt;
      else if (shinki === '再来') sm.repeat_sales += totalAmt;

      // ▼ 売上内訳集計（行単位で再走査）
      //   - クーポン売上: H列カテゴリ=「メニュー付クーポン」AND I列メニューに「契約/消化/回数券/利用」を含まない
      //   - オプション売上: H列カテゴリ=「オプション」
      //   - 物販売上: F列区分=「店販」
      //   ※ 取り消し会計は CSV上で金額がマイナスのためそのまま加算でOK
      accRows.forEach(function(row) {
        const amt      = parseAmt(g(row, '金額'));
        const kubun    = gs(row, '区分');
        const category = gs(row, 'カテゴリ');
        const menu     = gs(row, 'メニュー・店販・ 割引・サービス・オプション');
        if (kubun === '店販') {
          sm.buppan_sales += amt;
        } else if (category === 'オプション') {
          sm.option_sales += amt;
        } else if (category === 'メニュー付クーポン' && !/契約|消化|回数券|利用/.test(menu)) {
          sm.coupon_sales += amt;
        }
      });

      // ▼ 日次売上：会計日キーに会計ID単位の金額合計を加算
      const dateVal0 = g(firstRow, '会計日');
      let dayKey = '';
      if (dateVal0) {
        if (dateVal0 instanceof Date) {
          dayKey = Utilities.formatDate(dateVal0, 'Asia/Tokyo', 'yyyy-MM-dd');
        } else {
          const s0 = dateVal0.toString().trim().replace(/[\/]/g, '-');
          const m0 = s0.match(/^(\d{4})-?(\d{1,2})-?(\d{1,2})/);
          if (m0) dayKey = m0[1] + '-' + ('0' + m0[2]).slice(-2) + '-' + ('0' + m0[3]).slice(-2);
        }
      }
      if (dayKey) {
        sm.daily_sales[dayKey] = (sm.daily_sales[dayKey] || 0) + totalAmt;
      }

      if (shinki === '新規') {
        sm.new_count += isCancelled ? -1 : 1;
        if (isNewContract) {
          sm.new_contract_count += isCancelled ? -1 : 1;
          sm.new_contract_sales += newContractAmt;
        }
        // ▼ 週ごと（日曜〜土曜。月末の端数は最後の週）
        const wi = weekIndexOf_(weeks, accDayNum_(g(firstRow, '会計日')) % 100);
        if (wi >= 0) {
          while (sm.weekly_new.length < weeks.length) { sm.weekly_new.push(0); sm.weekly_new_contract.push(0); }
          sm.weekly_new[wi] += isCancelled ? -1 : 1;
          if (isNewContract) sm.weekly_new_contract[wi] += isCancelled ? -1 : 1;
        }
      }

      // ▼ 再アポフェーズ集計（再来 & 未契約状態を対象）
      if (isReappo) {
        sm.reappo_count += isCancelled ? -1 : 1;
        if (isReappoContract) {
          sm.reappo_contract_count += isCancelled ? -1 : 1;
          sm.reappo_contract_sales += reappoContractAmt;
        }
      }

      // ▼ 継続フェーズ集計（会計IDユニーク・shinki不問）
      //   同一会計ID内で hasEnd / hasCont / hasAdd が複数立っても二重計上しない
      if (isKeizokuTarget)  sm.keizoku_end_count      += isCancelled ? -1 : 1;
      if (isShoukaAcc)      sm.keizoku_shouka_count   += isCancelled ? -1 : 1;
      if (svcUse)           sm.keizoku_mark_shouka_count += isCancelled ? -1 : 1;
      if (isKeizokuContract) {
        sm.keizoku_contract_count += isCancelled ? -1 : 1;
        sm.keizoku_contract_sales += keizokuContractAmt;
        if (keizokuContractAmt === 0) sm.keizoku_contract_zero_count += isCancelled ? -1 : 1;
      }
      sm.all_contract_line_sales += allContractAmt;
      if (shinki === '新規')  sm.new_coupon_sales    += couponAmt;
      else if (isReappoAcc)   sm.reappo_coupon_sales += couponAmt;
      if (isKeizokuAdd)     sm.keizoku_add_count      += isCancelled ? -1 : 1;
      if (hasOptionAmt)     sm.option_count           += isCancelled ? -1 : 1;
      if (namelessFallback) sm.reappo_nameless_count  += 1;
      if (isKeizokuSuccess) {
        sm.keizoku_continue_count += isCancelled ? -1 : 1;
        sm.keizoku_continue_sales += keizokuContinueAmt;
      }

      // ▼ スタッフ別集計（新ルール 2026-07）
      //   ・売上は「行ごとに、その行のスタッフ」へ加算（複数スタッフの会計IDを正しく按分）。
      //     有効名でない行は代表スタッフへ寄せる → Σスタッフ売上 ＝ 店舗売上 が必ず成立。
      //   ・取り消し会計は金額がマイナスなので加算するだけで自然に差し引かれる（件数も -1）。
      //   ・契約・件数系は「代表スタッフ」に会計ID単位で帰属（1契約=1イベント）。
      const ensureStaff = function(name) {
        if (!sm.staff_data[name]) {
          sm.staff_data[name] = {
            total_sales: 0, new_count: 0, new_contract_count: 0,
            new_contract_rate: 0, new_contract_sales: 0, new_contract_unit_price: 0,
            reappo_count: 0, reappo_contract_count: 0, reappo_contract_sales: 0,
            keizoku_end_count: 0, keizoku_continue_count: 0, keizoku_continue_sales: 0,
            keizoku_shouka_count: 0, keizoku_contract_count: 0, keizoku_contract_sales: 0,
            kaisuken_contract_sales: 0, kaisuken_shouka_sales: 0
          };
        }
        return sm.staff_data[name];
      };

      // 売上：行ごとにその行のスタッフへ（有効名でなければ代表スタッフへ）
      accRows.forEach(function(row) {
        const amt = parseAmt(g(row, '金額'));
        if (amt === 0) return;
        const s = gs(row, 'スタッフ');
        ensureStaff(isValidStaffName_(s) ? s : repStaff).total_sales += amt;
      });

      // ▼ 回数券売上（依頼42）：売上と同じく「行ごとに、その行のスタッフ」へ
      accRows.forEach(function(row) {
        const amt = parseAmt(g(row, '金額'));
        if (amt === 0) return;
        const category = gs(row, 'カテゴリ');
        if (category === 'オプション') return;         // オプションは回数券売上に入れない
        const menu = gs(row, 'メニュー・店販・ 割引・サービス・オプション');
        const isCont = /契約/.test(menu);
        const isUse  = !isCont && /消化/.test(menu);
        if (!isCont && !isUse) return;
        const st = gs(row, 'スタッフ');
        const sdK = ensureStaff(isValidStaffName_(st) ? st : repStaff);
        if (isCont) sdK.kaisuken_contract_sales += amt;
        else        sdK.kaisuken_shouka_sales   += amt;
      });

      // 件数・契約系：代表スタッフに会計ID単位で帰属（取消は -1／マイナス金額）
      const sdRep = ensureStaff(repStaff);
      if (shinki === '新規') {
        sdRep.new_count += isCancelled ? -1 : 1;
        if (isNewContract) {
          sdRep.new_contract_count += isCancelled ? -1 : 1;
          sdRep.new_contract_sales += newContractAmt;
        }
      }
      if (isReappo) {
        sdRep.reappo_count += isCancelled ? -1 : 1;
        if (isReappoContract) {
          sdRep.reappo_contract_count += isCancelled ? -1 : 1;
          sdRep.reappo_contract_sales += reappoContractAmt;
        }
      }
      if (isKeizokuTarget)  sdRep.keizoku_end_count += isCancelled ? -1 : 1;
      if (isShoukaAcc)      sdRep.keizoku_shouka_count += isCancelled ? -1 : 1;
      if (isKeizokuContract) {
        sdRep.keizoku_contract_count += isCancelled ? -1 : 1;
        sdRep.keizoku_contract_sales += keizokuContractAmt;
      }
      if (isKeizokuSuccess) {
        sdRep.keizoku_continue_count += isCancelled ? -1 : 1;
        sdRep.keizoku_continue_sales += keizokuContinueAmt;
      }
    });

    if (!actual_data[month]) actual_data[month] = {};
    Object.keys(storeMap).forEach(function(storeName) {
      const sm = storeMap[storeName];
      Object.keys(sm.staff_data).forEach(function(staff) {
        const sd = sm.staff_data[staff];
        sd.new_contract_rate       = sd.new_count > 0 ? Math.round((sd.new_contract_count / sd.new_count) * 1000) / 10 : 0;
        sd.new_contract_unit_price = sd.new_contract_count > 0 ? Math.round(sd.new_contract_sales / sd.new_contract_count) : 0;
        // ▼ 再来系 派生KPI（スタッフ別）
        sd.reappo_contract_rate        = sd.reappo_count > 0 ? Math.round((sd.reappo_contract_count / sd.reappo_count) * 1000) / 10 : 0;
        sd.reappo_contract_unit_price  = sd.reappo_contract_count > 0 ? Math.round(sd.reappo_contract_sales / sd.reappo_contract_count) : 0;
        sd.keizoku_continue_unit_price = sd.keizoku_continue_count > 0 ? Math.round(sd.keizoku_continue_sales / sd.keizoku_continue_count) : 0;
        // ▼ 継続契約（依頼52a）
        sd.keizoku_contract_sales      = Math.round(sd.keizoku_contract_sales || 0);
        sd.keizoku_contract_unit_price = sd.keizoku_contract_count > 0 ? Math.round(sd.keizoku_contract_sales / sd.keizoku_contract_count) : 0;
        // ▼ 回数券売上（依頼42）
        sd.kaisuken_contract_sales     = Math.round(sd.kaisuken_contract_sales || 0);
        sd.kaisuken_shouka_sales       = Math.round(sd.kaisuken_shouka_sales || 0);
        sd.kaisuken_total_sales        = sd.kaisuken_contract_sales + sd.kaisuken_shouka_sales;
        sd.total_contract_count        = sd.new_contract_count + sd.reappo_contract_count;
        const totalVisits              = sd.new_count + sd.reappo_count;
        sd.total_contract_rate         = totalVisits > 0 ? Math.round((sd.total_contract_count / totalVisits) * 1000) / 10 : 0;
        sd.keizoku_rate                = sd.keizoku_end_count > 0 ? Math.round((sd.keizoku_continue_count / sd.keizoku_end_count) * 1000) / 10 : 0;
        sd.dropout_count               = Math.max(0, sd.keizoku_end_count - sd.keizoku_continue_count);
        sd.dropout_rate                = sd.keizoku_end_count > 0 ? Math.round((sd.dropout_count / sd.keizoku_end_count) * 1000) / 10 : 0;
      });
      // ▼ スタッフ数：売上が立っている人を数える（「担当者不明」は人ではないので除く）
      let staffCount = 0;
      Object.keys(sm.staff_data).forEach(function(nm) {
        if (nm !== '担当者不明' && (sm.staff_data[nm].total_sales || 0) > 0) staffCount++;
      });

      const royPat = pickByName_(royalty_pattern, storeName) || '';
      const lastDateObj = storeLastDate[storeName];
      const lastDateStr = lastDateObj ? Utilities.formatDate(lastDateObj, 'Asia/Tokyo', 'yyyy-MM-dd') : null;

      // ▼ 派生KPI算出
      const newCount      = Math.max(0, sm.new_count);
      const newContCount  = Math.max(0, sm.new_contract_count);
      const reappoCount   = Math.max(0, sm.reappo_count);
      const reappoContCount = Math.max(0, sm.reappo_contract_count);
      const keizokuEnd    = Math.max(0, sm.keizoku_end_count);
      const keizokuCont   = Math.max(0, sm.keizoku_continue_count);
      const keizokuContract = Math.max(0, sm.keizoku_contract_count);   // 継続契約数（依頼52a）
      const dropoutCount  = Math.max(0, keizokuEnd - keizokuCont);
      const totalContractCount = newContCount + reappoContCount;
      const totalVisits        = newCount + reappoCount;
      const newLost            = Math.max(0, newCount - newContCount); // 初回逃した数

      // ▼ 売上内訳（円グラフ用） — その他は残差
      const couponSalesR = Math.round(sm.coupon_sales);
      const optionSalesR = Math.round(sm.option_sales);
      const buppanSalesR = Math.round(sm.buppan_sales);
      const contractSalesR = Math.round(sm.contract_sales);
      const totalSalesR  = Math.round(sm.total_sales);
      const otherSalesR  = totalSalesR - contractSalesR - couponSalesR - optionSalesR - buppanSalesR;

      // ▼ 日次売上を丸めて出力
      const daily_sales = {};
      Object.keys(sm.daily_sales).forEach(function(k) {
        daily_sales[k] = Math.round(sm.daily_sales[k]);
      });

      actual_data[month][storeName] = {
        total_sales:             totalSalesR,
        royalty:                 royaltyForMonth_(storeName, month, totalSalesR, royPat, typeSwitch),
        new_count:               newCount,
        new_contract_count:      newContCount,
        new_contract_unit_price: sm.new_contract_count > 0 ? Math.round(sm.new_contract_sales / sm.new_contract_count) : 0,
        new_contract_rate:       sm.new_count > 0 ? Math.round((sm.new_contract_count / sm.new_count) * 1000) / 10 : 0,
        total_treatments:        Math.max(0, sm.total_treatments),
        contract_sales:          contractSalesR,
        new_contract_sales:      Math.round(sm.new_contract_sales),
        // ▼ 誰から入った売上か
        new_sales:               Math.round(sm.new_sales),
        repeat_sales:            Math.round(sm.repeat_sales),
        // ▼ 売上内訳（円グラフ用）
        coupon_sales:            couponSalesR,
        option_sales:            optionSalesR,
        buppan_sales:            buppanSalesR,
        other_sales:             otherSalesR,
        // ▼ 日次売上（折れ線グラフ用）
        daily_sales:             daily_sales,
        // ▼ 再来系KPI（実数）
        reappo_count:                reappoCount,
        reappo_contract_count:       reappoContCount,
        reappo_contract_sales:       Math.round(sm.reappo_contract_sales),
        reappo_contract_rate:        reappoCount > 0 ? Math.round((reappoContCount / reappoCount) * 1000) / 10 : 0,
        reappo_contract_unit_price:  reappoContCount > 0 ? Math.round(sm.reappo_contract_sales / reappoContCount) : 0,
        keizoku_end_count:           keizokuEnd,
        keizoku_continue_count:      keizokuCont,
        keizoku_continue_sales:      Math.round(sm.keizoku_continue_sales),
        keizoku_continue_unit_price: keizokuCont > 0 ? Math.round(sm.keizoku_continue_sales / keizokuCont) : 0,
        // ▼ 回数券消化数（依頼52a）と、消化の目印がある会計数（目印の入力率アラート用）
        keizoku_shouka_count:        Math.max(0, sm.keizoku_shouka_count),
        keizoku_mark_shouka_count:   Math.max(0, sm.keizoku_mark_shouka_count),
        // ▼ 継続契約（依頼52a）
        keizoku_contract_count:      keizokuContract,
        keizoku_contract_sales:      Math.round(sm.keizoku_contract_sales),
        keizoku_contract_unit_price: keizokuContract > 0 ? Math.round(sm.keizoku_contract_sales / keizokuContract) : 0,
        keizoku_contract_zero_count: Math.max(0, sm.keizoku_contract_zero_count),
        // ▼ クーポン売上（依頼52a）
        new_coupon_sales:            Math.round(sm.new_coupon_sales),
        new_coupon_unit_price:       newCount > 0 ? Math.round(sm.new_coupon_sales / newCount) : 0,
        reappo_coupon_sales:         Math.round(sm.reappo_coupon_sales),
        reappo_coupon_unit_price:    reappoCount > 0 ? Math.round(sm.reappo_coupon_sales / reappoCount) : 0,
        // ▼ 回数券契約時売上＝3フェーズの契約売上の合計（依頼52a）と、検算用の契約行合計
        keiyaku_contract_sales:      Math.round(sm.new_contract_sales) + Math.round(sm.reappo_contract_sales) + Math.round(sm.keizoku_contract_sales),
        all_contract_line_sales:     Math.round(sm.all_contract_line_sales),
        // ▼ 段階2で足した項目（投資回収ボード・週次の進捗で使う）
        repeat_count:                Math.max(0, Math.max(0, sm.total_treatments) - newCount),
        option_count:                Math.max(0, sm.option_count),
        keizoku_add_count:           Math.max(0, sm.keizoku_add_count),
        kaisuken_contract_count:     newContCount + reappoContCount + keizokuContract,   // 総契約数（依頼52a）
        staff_count:                 staffCount,
        weekly_new:                  sm.weekly_new.slice(),
        weekly_new_contract:         sm.weekly_new_contract.slice(),
        // ▼ 再アポ（依頼45b）
        reappo_visit_count:          0,     // あとで reappoVisit から入れる
        reappo_visit_rate:           0,
        reappo_recover_count:        0,     // あとで reappoRecover から入れる（依頼51a）
        reappo_recover_rate:         0,
        reappo_nameless_count:       sm.reappo_nameless_count,
        // ▼ 回数券売上（依頼42）
        kaisuken_contract_sales:     Math.round(sm.kaisuken_contract_sales),
        kaisuken_shouka_sales:       Math.round(sm.kaisuken_shouka_sales),
        kaisuken_total_sales:        Math.round(sm.kaisuken_contract_sales) + Math.round(sm.kaisuken_shouka_sales),
        // ▼ 派生KPI
        total_contract_count:        totalContractCount,                                                       // ⑥
        total_contract_rate:         totalVisits > 0 ? Math.round((totalContractCount / totalVisits) * 1000) / 10 : 0, // ⑦
        keizoku_rate:                keizokuEnd > 0 ? Math.round((keizokuCont / keizokuEnd) * 1000) / 10 : 0,  // ⑩
        dropout_count:               dropoutCount,                                                              // ⑪
        dropout_rate:                keizokuEnd > 0 ? Math.round((dropoutCount / keizokuEnd) * 1000) / 10 : 0,  // ⑫
        last_date:               lastDateStr,
        staff_data:              sm.staff_data
      };
    });
  });

  // ▼ 再アポ来店数・来店率を入れる（依頼45b）
  //   「新規で来て契約しなかった人のうち、90日以内にまた来た人数」を“新規の月”に足す。
  //   翌月以降に来た分も新規の月に入るので、直近月は後から増える（途中集計）。
  Object.keys(reappoVisit).forEach(function(ym) {
    if (!actual_data[ym]) return;
    Object.keys(reappoVisit[ym]).forEach(function(st) {
      const d = actual_data[ym][st];
      if (!d) return;
      d.reappo_visit_count = reappoVisit[ym][st];
      const lost = Math.max(0, (d.new_count || 0) - (d.new_contract_count || 0));
      d.reappo_visit_rate = lost > 0 ? Math.round(d.reappo_visit_count / lost * 1000) / 10 : 0;
    });
  });
  // ▼ 取り返し率（依頼51a）。分母は「その月の新規で契約しなかった人」
  Object.keys(reappoRecover).forEach(function (ym) {
    if (!actual_data[ym]) return;
    Object.keys(reappoRecover[ym]).forEach(function (st) {
      const d = actual_data[ym][st];
      if (!d) return;
      d.reappo_recover_count = reappoRecover[ym][st];
      const lost = Math.max(0, (d.new_count || 0) - (d.new_contract_count || 0));
      d.reappo_recover_rate = lost > 0 ? Math.round(d.reappo_recover_count / lost * 1000) / 10 : 0;
    });
  });

  // ▼ クーポンと契約（依頼67）。buildData がここから読む
  LAST_COUPON_AGG = couponAgg;

  return actual_data;
}

// ============================================================
//  ★診断：会計CSVの生データから、指定店舗の売上・契約を会計ID単位で検算
//   使い方（GASエディタで関数を選んでRun）：
//     debugStoreSalesV2('松本', '202607')   ← お店名に「松本」を含む行を対象
//   出力：会計ID数・売上合計・契約内訳・スタッフ別売上（Σ＝店舗売上を確認できる）
//   「ダッシュボードの店舗売上が実際と違う」ときの二重計上/計上漏れの切り分けに使う。
// ============================================================
function debugStoreSalesV2(storeKeyword, yyyymm) {
  if (!storeKeyword) { Logger.log('店名キーワードを指定してください 例: debugStoreSalesV2("松本","202607")'); return; }
  const ss = getSS('SS_SALON');
  const sheet = ss.getSheetByName(yyyymm + '_実績');
  if (!sheet) { Logger.log('シートが見つかりません: ' + yyyymm + '_実績'); return; }
  const rows = sheet.getDataRange().getValues();
  const headers = rows[0].map(function(h){ return h.toString().trim(); });
  const col = {}; headers.forEach(function(h, i){ col[h] = i; });
  const g  = function(row, name){ return col[name] !== undefined ? row[col[name]] : ''; };
  const gs = function(row, name){ const v = g(row, name); return v ? v.toString().trim() : ''; };
  const parseAmt = function(v){ if (v==null||v==='') return 0; if (typeof v==='number') return v; return parseFloat(v.toString().replace(/[¥円, ]/g,''))||0; };

  const byAcc = {};
  const storeNamesSeen = {};
  for (let r = 1; r < rows.length; r++) {
    const sn = gs(rows[r], 'お店名');
    if (!sn || sn.indexOf(storeKeyword) < 0) continue;
    storeNamesSeen[sn] = (storeNamesSeen[sn] || 0) + 1;
    const id = gs(rows[r], '会計ID'); if (!id) continue;
    (byAcc[id] = byAcc[id] || []).push(rows[r]);
  }
  const ids = Object.keys(byAcc);
  Logger.log('対象お店名: ' + JSON.stringify(storeNamesSeen));
  Logger.log('会計ID数: ' + ids.length);

  let total = 0, cancelTotal = 0, contractSales = 0, nNew = 0, nNewC = 0;
  const staffSales = {};
  ids.forEach(function(id){
    const lines = byAcc[id];
    const kubun = gs(lines[0], '会計区分');
    if (kubun !== '会計' && kubun !== '取り消し会計') return;
    let idTotal = 0;
    lines.forEach(function(ln){
      const amt = parseAmt(g(ln, '金額'));
      idTotal += amt;
      const cat = gs(ln, 'カテゴリ');
      const menu = gs(ln, 'メニュー・店販・ 割引・サービス・オプション');
      if ((cat==='フェイシャル'||cat==='ボディ'||cat==='その他') && /契約/.test(menu)) contractSales += amt;
      const st = gs(ln, 'スタッフ');
      if (amt !== 0) staffSales[st] = (staffSales[st] || 0) + amt;
    });
    total += idTotal;
    if (kubun === '取り消し会計') cancelTotal += idTotal;
    let shinki = ''; for (let i=0;i<lines.length&&!shinki;i++){ const v=gs(lines[i],'新規再来'); if(v==='新規'||v==='再来') shinki=v; }
    if (shinki === '新規') nNew++;
  });
  Logger.log('売上合計(total_sales相当): ' + Math.round(total) + '  ※うち取消分: ' + Math.round(cancelTotal));
  Logger.log('契約行の金額合計(契約売上): ' + Math.round(contractSales));
  Logger.log('新規会計ID数: ' + nNew);
  Logger.log('▼スタッフ別売上（Σ＝売上合計になるはず）:');
  Object.keys(staffSales).sort(function(a,b){return staffSales[b]-staffSales[a];}).forEach(function(s){
    Logger.log('   ' + Math.round(staffSales[s]) + '  「' + s + '」');
  });
}

// ============================================================
//  直営店目標読み取り（SS_DIRECTの月タブから）
// ============================================================

const DIRECT_ROWS = {
  header:              7,
  total_sales:         8,
  new_contract_sales:  9,
  coupon_sales:        10,
  total_treatments:    11,
  return_count:        12,
  new_count:           13,
  peel_new_count:      14,
  onda_new_count:      15,
  new_contract_count:  16,
  peel_contract_count: 17,
  onda_contract_count: 18,
  contract_rate:       19,
  peel_rate:           20,
  onda_rate:           21,
  contract_unit_price: 22,
  peel_unit_price:     23,
  onda_unit_price:     24,
  keizoku_sales:       25,
  keizoku_unit_price:  26,
  keizoku_count:       27,
  option_sales:        28,
  reappo_sales:        29,
};

function getDirectTargets(since) {
  const ssDirect = getSS('SS_DIRECT');
  const targets = {};
  const r = DIRECT_ROWS;

  targetMonths_().forEach(function(month) {
    if (since && month < since) return;
    const sheet = ssDirect.getSheetByName(month);
    if (!sheet) return;
    const data = sheet.getDataRange().getValues();
    if (data.length < r.reappo_sales) return;

    const headerRow = data[r.header - 1];
    if (!headerRow) return;

    for (let ci = 2; ci < headerRow.length; ci++) {
      const storeName = headerRow[ci] ? headerRow[ci].toString().trim() : '';
      if (!storeName) continue;

      const v = function(row) {
        const rowData = data[row - 1];
        if (!rowData) return 0;
        const val = rowData[ci];
        if (val === null || val === undefined || val === '') return 0;
        if (typeof val === 'number') return val;
        const s = val.toString().replace(/[%¥,\s]/g, '');
        return parseFloat(s) || 0;
      };

      const peelNewCount       = v(r.peel_new_count);
      const ondaNewCount       = v(r.onda_new_count);
      // 契約率：スプシで30%入力→内部値0.3で保存される場合と30で保存される場合の両対応
      const peelRateRaw        = v(r.peel_rate);
      const ondaRateRaw        = v(r.onda_rate);
      const peelRate           = peelRateRaw <= 1 ? peelRateRaw * 100 : peelRateRaw;
      const ondaRate           = ondaRateRaw <= 1 ? ondaRateRaw * 100 : ondaRateRaw;
      const peelUnitPrice      = v(r.peel_unit_price);
      const ondaUnitPrice      = v(r.onda_unit_price);
      const peelContractCount  = Math.round(peelNewCount * peelRate / 100);
      const ondaContractCount  = Math.round(ondaNewCount * ondaRate / 100);
      const totalNewCount      = peelNewCount + ondaNewCount;
      const totalContractCount = peelContractCount + ondaContractCount;
      const newContractSales   = peelContractCount * peelUnitPrice + ondaContractCount * ondaUnitPrice;
      const couponSales        = peelNewCount * 5500 + ondaNewCount * 15000;
      const keizokuUnitPrice   = v(r.keizoku_unit_price);
      const keizokuCount       = v(r.keizoku_count);
      const keizokuSales       = keizokuCount * keizokuUnitPrice;
      const optionSales        = v(r.option_sales);
      const reappoSales        = v(r.reappo_sales);
      const totalSales         = newContractSales + couponSales + keizokuSales + optionSales + reappoSales;

      const peelNewContractSales = peelContractCount * peelUnitPrice;
      const ondaNewContractSales = ondaContractCount * ondaUnitPrice;
      const peelCouponSales      = peelNewCount * 5500;
      const ondaCouponSales      = ondaNewCount * 15000;

      if (!targets[storeName]) targets[storeName] = {};
      targets[storeName][month] = {
        total_sales:             Math.round(totalSales),
        new_count:               totalNewCount,
        new_contract_count:      totalContractCount,
        new_contract_rate:       totalNewCount > 0 ? Math.round(totalContractCount / totalNewCount * 1000) / 10 : 0,
        new_contract_unit_price: totalContractCount > 0 ? Math.round(newContractSales / totalContractCount) : 0,
        royalty:                 0,
        // ピーリング目標
        peeling: {
          total_sales:             Math.round(peelNewContractSales + peelCouponSales),
          new_count:               peelNewCount,
          new_contract_count:      peelContractCount,
          new_contract_rate:       peelNewCount > 0 ? Math.round(peelContractCount / peelNewCount * 1000) / 10 : 0,
          new_contract_unit_price: peelUnitPrice,
          new_contract_sales:      Math.round(peelNewContractSales)
        },
        // オンダリフト目標
        onda: {
          total_sales:             Math.round(ondaNewContractSales + ondaCouponSales),
          new_count:               ondaNewCount,
          new_contract_count:      ondaContractCount,
          new_contract_rate:       ondaNewCount > 0 ? Math.round(ondaContractCount / ondaNewCount * 1000) / 10 : 0,
          new_contract_unit_price: ondaUnitPrice,
          new_contract_sales:      Math.round(ondaNewContractSales)
        },
        direct: {
          peel_new_count:      peelNewCount,
          onda_new_count:      ondaNewCount,
          peel_contract_count: peelContractCount,
          onda_contract_count: ondaContractCount,
          peel_rate:           Math.round(peelRate * 10) / 10,
          onda_rate:           Math.round(ondaRate * 10) / 10,
          peel_unit_price:     peelUnitPrice,
          onda_unit_price:     ondaUnitPrice,
          new_contract_sales:  Math.round(newContractSales),
          coupon_sales:        Math.round(couponSales),
          keizoku_unit_price:  keizokuUnitPrice,
          keizoku_count:       keizokuCount,
          keizoku_sales:       Math.round(keizokuSales),
          option_sales:        Math.round(optionSales),
          reappo_sales:        Math.round(reappoSales)
        }
      };
    }
  });

  return targets;
}

// ============================================================
//  GitHub Pages用 data.json エクスポート
// ============================================================
function exportToGitHub() {
  const props  = PropertiesService.getScriptProperties();
  const token  = props.getProperty('GITHUB_TOKEN');
  const owner  = props.getProperty('GITHUB_OWNER') || 'kimu2-lime';
  const repo   = props.getProperty('GITHUB_REPO')  || 'dashboard-master';
  const path   = props.getProperty('GITHUB_PATH')  || 'data/data.json';

  if (!token) { Logger.log('❌ GITHUB_TOKEN が未設定'); return; }

  Logger.log('📊 データ生成中...');
  Logger.log('SS_KAMEL_V2(加盟店目標): ' + (props.getProperty('SS_KAMEL_V2') || '⚠️未設定→SS_KAMELにフォールバック'));
  Logger.log('SS_SALON: ' + (props.getProperty('SS_SALON') || 'アクティブシート'));
  Logger.log('SS_BM: '    + (props.getProperty('SS_BM')    || 'アクティブシート'));

  // CSVから新店舗を検出して店舗一覧スプシに追記
  try { syncNewStoresToMaster(); } catch(e) { Logger.log('⚠️ syncNewStoresToMaster: ' + e); }

  // HPB取得はここでは行わない（遅いため別関数 refreshHpbCache / refreshHpbThenExport に分離）。
  // ダッシュボードには HPB_Cache シートの内容（前回スクレイプ済み）が readHpbCache 経由で反映される。

  const result  = buildData(null, false);
  const jsonStr = JSON.stringify(result);

  // Google版（社内ログイン制）はドライブから読むので、同じ中身をそちらにも置く。
  // GitHubへの出力は当面そのまま（移行中は両方が動く）。
  try { webappSaveFile_('data.json', jsonStr); } catch (e) {
    Logger.log('⚠️ data.json をドライブに置けません: ' + e);
  }
  const encoded = Utilities.base64Encode(jsonStr, Utilities.Charset.UTF_8);

  const apiBase = 'https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + path;
  // Fine-grained トークン（github_pat_…）は Bearer 形式で送る必要がある。
  // 従来の classic トークンも Bearer で通るので、こちらに統一しておく。
  // （2026-10-17：会社アカウント版で Fine-grained を使うため）
  const headers = {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'GAS-LIME-FIT'
  };

  // SHAをリトライ付きで取得（Bandwidth quota対策）
  let sha = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const getResp = UrlFetchApp.fetch(apiBase, { headers: headers, muteHttpExceptions: true });
      const code = getResp.getResponseCode();
      if (code === 200) {
        sha = JSON.parse(getResp.getContentText()).sha;
        break;
      } else if (code === 403 || code === 429) {
        Logger.log('SHA取得待機中... (' + (attempt+1) + '回目)');
        Utilities.sleep(5000);
      } else {
        Logger.log('SHA取得失敗 HTTP ' + code);
        break;
      }
    } catch(e) {
      Logger.log('SHA取得エラー: ' + e);
      Utilities.sleep(3000);
    }
  }
  if (!sha) Logger.log('⚠️ SHAなしでpushを試みます（新規ファイル作成）');

  const now  = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
  const body = { message: '📊 data更新 ' + now, content: encoded };
  if (sha) body.sha = sha;

  const putResp = UrlFetchApp.fetch(apiBase, {
    method: 'PUT', headers: headers,
    payload: JSON.stringify(body), muteHttpExceptions: true
  });

  const code = putResp.getResponseCode();
  if (code === 200 || code === 201) {
    Logger.log('✅ GitHubへのpush成功！ (' + now + ')');
  } else {
    Logger.log('❌ push失敗 HTTP ' + code + ': ' + putResp.getContentText().slice(0, 200));
  }

  // ▼ HPB掲載ページの情報（依頼67の1章）。
  //   2026年10月8日で止まっていたので、毎日の更新で「取得日時が古い順に25店ずつ」取り直す。
  //   150店なら6日で一周する。失敗してもデータの更新は終わっているので、ログだけ残す。
  try {
    refreshHpbCache(HPB_CACHE_DAILY);
  } catch (e) {
    Logger.log('⚠️ HPB掲載ページを取り直せません（データの更新は終わっています）: ' + e);
  }

  // ▼ 予約インサイト（依頼67の1章）。
  //   作りはできていたのに、毎日の更新から呼んでいなかったので
  //   data/reservation_insights.json が2026年6月で止まっていた。
  //   失敗してもデータの更新は終わっているので、ログだけ残して続ける。
  try {
    exportReservationInsights();
  } catch (e) {
    Logger.log('⚠️ 予約インサイトを作れません（データの更新は終わっています）: ' + e);
  }
}

// HPB（ホットペッパー）をスクレイピングして HPB_Cache を更新し、その後 export する。
// 「ホットペッパーまで含めて最新化したい」とき用。通常の定期更新は exportToGitHub のみでよい。
function refreshHpbThenExport() {
  try { refreshHpbCache(); } catch(e) { Logger.log('⚠️ refreshHpbCache: ' + e); }
  exportToGitHub();
}

// ============================================================
//  店舗一覧スプシへの新店舗自動検出・追記
// ============================================================
function syncNewStoresToMaster() {
  const ssMaster = getSS('SS_MASTER');
  const masterSheet = ssMaster.getSheetByName('店舗一覧');
  if (!masterSheet) { Logger.log('⚠️ 店舗一覧タブが見つかりません'); return; }

  const masterData = masterSheet.getDataRange().getValues();
  // 既にある店舗名は「スペースのゆれを吸収した形」で覚える。
  //   そのまま比べると、CSV側が全角スペース・店舗一覧が半角スペースのときに
  //   「新店だ」と判断して同じ店をもう1行足してしまう。
  //   （2026-10-08：Belle那覇おもろまち・LIME松本・Belle新大阪・
  //     Belle後楽園・春日 の4組がこれで重複していた）
  const existingNames = new Set();
  // 飾りを落とした形 → その行の [略称, 直営/加盟, 担当者, ロイヤリティ]
  //   HPBの掲載名は頭の【…】やブランドの読みがよく変わる。
  //   名前がそのまま一致しなくても、芯が同じなら「同じ店の名前が変わっただけ」。
  //   （2026-10-19：Liftの掲載名が変わり、既存店10店舗が新店として足されていた）
  const byCore = {};
  for (let i = 1; i < masterData.length; i++) {
    const name = masterData[i][0] ? masterData[i][0].toString().trim() : '';
    if (!name) continue;
    existingNames.add(normStoreName_(name));
    const core = stripStoreDeco_(name);
    const short = masterData[i][1] ? masterData[i][1].toString().trim() : '';
    if (core && short && !byCore[core]) {
      byCore[core] = [short,
                      masterData[i][2] ? masterData[i][2].toString().trim() : '',
                      masterData[i][3] ? masterData[i][3].toString().trim() : '',
                      masterData[i][4] ? masterData[i][4].toString().trim() : ''];
    }
  }

  const newStores = [];
  const ssSalon = getSS('SS_SALON');
  const ssBM    = getSS('SS_BM');

  [ssSalon, ssBM].forEach(function(csvSS) {
    try {
      csvSS.getSheets().forEach(function(sheet) {
        const name = sheet.getName();
        if (!name.includes('_実績')) return;
        const rows = sheet.getDataRange().getValues();
        if (rows.length < 2) return;
        const headers = rows[0].map(function(h) { return h.toString().trim(); });
        const storeCol = headers.indexOf('お店名') !== -1 ? headers.indexOf('お店名') : headers.indexOf('店舗名');
        if (storeCol === -1) return;
        for (let i = 1; i < rows.length; i++) {
          const storeName = rows[i][storeCol] ? rows[i][storeCol].toString().trim() : '';
          const key = normStoreName_(storeName);
          if (storeName && !existingNames.has(key)) {
            const hit = byCore[stripStoreDeco_(storeName)];
            newStores.push(hit
              ? { name: storeName, short: hit[0], type: hit[1],
                  person: hit[2], roy: hit[3], renamed: true }
              : { name: storeName });
            existingNames.add(key);
          }
        }
      });
    } catch(e) { Logger.log('CSV読み取りエラー: ' + e); }
  });

  if (newStores.length > 0) {
    const lastRow = masterSheet.getLastRow();
    newStores.forEach(function(store, idx) {
      const row = lastRow + 1 + idx;
      masterSheet.getRange(row, 1).setValue(store.name);
      if (store.renamed) {
        // 既存店の掲載名が変わっただけ。同じ略称に寄せ、設定もそのまま引き継ぐ
        masterSheet.getRange(row, 2, 1, 4)
          .setValues([[store.short, store.type, store.person, store.roy]]);
      } else {
        masterSheet.getRange(row, 2).setValue(generateAbbr(store.name));
      }
    });
    const renamed = newStores.filter(function(s) { return s.renamed; });
    const fresh   = newStores.filter(function(s) { return !s.renamed; });
    if (renamed.length) {
      Logger.log('🔁 掲載名が変わった既存店 ' + renamed.length + '件（略称はそのまま）: '
                 + renamed.map(function(s) { return s.name + '→' + s.short; }).join(', '));
    }
    if (fresh.length) {
      Logger.log('✅ 新店舗追記: ' + fresh.map(function(s) { return s.name; }).join(', '));
    }
  } else {
    Logger.log('✅ 新規店舗なし');
  }
}

// ============================================================
//  直営店目標タブ生成定数・関数
// ============================================================
const DIRECT_LABELS = {
  8:  '合計売上', 9:  '新規契約売上', 10: '新規クーポン売上',
  11: '総施術数', 12: '再来数', 13: '新規数',
  14: '　ピーリング新規数', 15: '　オンダ新規数',
  16: '新規契約数', 17: '　ピーリング新規契約数', 18: '　オンダ新規契約数',
  19: '契約率', 20: '　ピーリング契約率', 21: '　オンダ契約率',
  22: '新規契約単価', 23: '　ピーリング契約単価', 24: '　オンダ契約単価',
  25: '継続/契約売上', 26: '継続契約単価', 27: '継続早期見込み件数',
  28: 'オプション', 29: '再アポ・都度払い',
};
const DIRECT_INPUT_ROWS  = [11, 12, 14, 15, 20, 21, 23, 24, 26, 27, 28, 29];
const DIRECT_CALC_ROWS   = [8, 9, 10, 13, 16, 17, 18, 19, 22, 25];
const DIRECT_PARENT_ROWS = [8, 13, 16, 19, 22];

function columnLetter(col) {
  let letter = '';
  while (col > 0) {
    const mod = (col - 1) % 26;
    letter = String.fromCharCode(65 + mod) + letter;
    col = Math.floor((col - 1) / 26);
  }
  return letter;
}

function createDirectTargetSheet(yyyymm) {
  // yyyymmを省略した場合は「yyyymm」という名前の雛形タブを作成
  const tabName = yyyymm || 'yyyymm';
  const ss = getSS('SS_DIRECT');
  let sheet = ss.getSheetByName(tabName);
  if (sheet) ss.deleteSheet(sheet);
  sheet = ss.insertSheet(tabName);

  // 直営店リストをSS_MASTERの店舗一覧タブ（C列=直営）から取得
  const ssMasterD   = getSS('SS_MASTER');
  const listSheetD  = ssMasterD ? ssMasterD.getSheetByName('店舗一覧') : null;
  const directStores = [];
  const seenShorts = new Set();
  if (listSheetD) {
    const data = listSheetD.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      const short = data[i][1] ? data[i][1].toString().trim() : '';
      const type  = data[i][2] ? data[i][2].toString().trim() : '';
      if (short && type === '直営' && !seenShorts.has(short)) {
        directStores.push(short);
        seenShorts.add(short);
      }
    }
  }

  const storeCount = directStores.length;
  const totalRows  = 29;
  const totalCols  = 2 + storeCount;

  const y = tabName !== 'yyyymm' ? tabName.slice(0, 4) : '';
  const m = tabName !== 'yyyymm' ? parseInt(tabName.slice(4, 6)) : '';
  const titleText = tabName !== 'yyyymm' ? (m + '月 直営店目標') : '直営店目標（雛形）';
  sheet.getRange(1, 1).setValue(titleText);
  sheet.getRange(2, 1).setValue('（1〜6行目は自由に記入できます：店長名・メモ等）');

  const headerValues = ['項目', '合計'];
  directStores.forEach(function(s) { headerValues.push(s); });
  sheet.getRange(DIRECT_ROWS.header, 1, 1, totalCols).setValues([headerValues]);

  for (let row = 8; row <= totalRows; row++) {
    sheet.getRange(row, 1).setValue(DIRECT_LABELS[row] || '');
  }

  for (let ci = 0; ci < storeCount; ci++) {
    const col = ci + 3;
    const c   = columnLetter(col);
    const r   = DIRECT_ROWS;
    sheet.getRange(r.peel_contract_count, col).setFormula('=ROUND(' + c + r.peel_new_count + '*' + c + r.peel_rate + '/100,0)');
    sheet.getRange(r.onda_contract_count, col).setFormula('=ROUND(' + c + r.onda_new_count + '*' + c + r.onda_rate + '/100,0)');
    sheet.getRange(r.new_count, col).setFormula('=' + c + r.peel_new_count + '+' + c + r.onda_new_count);
    sheet.getRange(r.new_contract_count, col).setFormula('=' + c + r.peel_contract_count + '+' + c + r.onda_contract_count);
    sheet.getRange(r.contract_rate, col).setFormula('=IF(' + c + r.new_count + '=0,"",ROUND(' + c + r.new_contract_count + '/' + c + r.new_count + '*100,1)&"%")');
    sheet.getRange(r.contract_unit_price, col).setFormula('=IF(' + c + r.new_contract_count + '=0,"",ROUND((' + c + r.peel_contract_count + '*' + c + r.peel_unit_price + '+' + c + r.onda_contract_count + '*' + c + r.onda_unit_price + ')/' + c + r.new_contract_count + ',0))');
    sheet.getRange(r.new_contract_sales, col).setFormula('=' + c + r.peel_contract_count + '*' + c + r.peel_unit_price + '+' + c + r.onda_contract_count + '*' + c + r.onda_unit_price);
    sheet.getRange(r.coupon_sales, col).setFormula('=' + c + r.peel_new_count + '*5500+' + c + r.onda_new_count + '*15000');
    sheet.getRange(r.keizoku_sales, col).setFormula('=' + c + r.keizoku_count + '*' + c + r.keizoku_unit_price);
    sheet.getRange(r.total_sales, col).setFormula('=' + c + r.new_contract_sales + '+' + c + r.coupon_sales + '+' + c + r.keizoku_sales + '+' + c + r.option_sales + '+' + c + r.reappo_sales);
  }

  if (storeCount > 0) {
    const firstC = columnLetter(3);
    const lastC  = columnLetter(2 + storeCount);
    const sumRows = [9,10,11,12,13,14,15,16,17,18,25,26,27,28,29];
    sumRows.forEach(function(row) { sheet.getRange(row, 2).setFormula('=SUM(' + firstC + row + ':' + lastC + row + ')'); });
    sheet.getRange(DIRECT_ROWS.total_sales, 2).setFormula('=B' + DIRECT_ROWS.new_contract_sales + '+B' + DIRECT_ROWS.coupon_sales + '+B' + DIRECT_ROWS.keizoku_sales + '+B' + DIRECT_ROWS.option_sales + '+B' + DIRECT_ROWS.reappo_sales);
    sheet.getRange(DIRECT_ROWS.contract_rate, 2).setFormula('=IF(B' + DIRECT_ROWS.new_count + '=0,"",ROUND(B' + DIRECT_ROWS.new_contract_count + '/B' + DIRECT_ROWS.new_count + '*100,1)&"%")');
    sheet.getRange(DIRECT_ROWS.contract_unit_price, 2).setFormula('=IF(B' + DIRECT_ROWS.new_contract_count + '=0,"",ROUND(B' + DIRECT_ROWS.new_contract_sales + '/B' + DIRECT_ROWS.new_contract_count + ',0))');
    sheet.getRange(DIRECT_ROWS.peel_rate, 2).setFormula('=IF(B' + DIRECT_ROWS.peel_new_count + '=0,"",ROUND(B' + DIRECT_ROWS.peel_contract_count + '/B' + DIRECT_ROWS.peel_new_count + '*100,1)&"%")');
    sheet.getRange(DIRECT_ROWS.onda_rate, 2).setFormula('=IF(B' + DIRECT_ROWS.onda_new_count + '=0,"",ROUND(B' + DIRECT_ROWS.onda_contract_count + '/B' + DIRECT_ROWS.onda_new_count + '*100,1)&"%")');
    sheet.getRange(DIRECT_ROWS.peel_unit_price, 2).setFormula('=IF(B' + DIRECT_ROWS.peel_contract_count + '=0,"",ROUND((SUMPRODUCT(' + firstC + DIRECT_ROWS.peel_contract_count + ':' + lastC + DIRECT_ROWS.peel_contract_count + '*' + firstC + DIRECT_ROWS.peel_unit_price + ':' + lastC + DIRECT_ROWS.peel_unit_price + '))/B' + DIRECT_ROWS.peel_contract_count + ',0))');
    sheet.getRange(DIRECT_ROWS.onda_unit_price, 2).setFormula('=IF(B' + DIRECT_ROWS.onda_contract_count + '=0,"",ROUND((SUMPRODUCT(' + firstC + DIRECT_ROWS.onda_contract_count + ':' + lastC + DIRECT_ROWS.onda_contract_count + '*' + firstC + DIRECT_ROWS.onda_unit_price + ':' + lastC + DIRECT_ROWS.onda_unit_price + '))/B' + DIRECT_ROWS.onda_contract_count + ',0))');
    sheet.getRange(DIRECT_ROWS.keizoku_sales, 2).setFormula('=B' + DIRECT_ROWS.keizoku_count + '*B' + DIRECT_ROWS.keizoku_unit_price);
  }

  sheet.getRange(1, 1, totalRows, totalCols).setFontFamily('Arial').setFontSize(10);
  sheet.getRange(1, 1, 6, totalCols).setBackground('#e8f4f8');
  sheet.getRange(1, 1).setFontSize(12).setFontWeight('bold');
  sheet.getRange(DIRECT_ROWS.header, 1, 1, totalCols).setBackground('#1a1a2e').setFontColor('#ffffff').setFontWeight('bold');
  DIRECT_INPUT_ROWS.forEach(function(row) { if (storeCount > 0) sheet.getRange(row, 3, 1, storeCount).setBackground('#fffde7'); });
  DIRECT_CALC_ROWS.forEach(function(row)  { sheet.getRange(row, 2, 1, 1 + (storeCount > 0 ? storeCount : 0)).setBackground('#f5f5f5').setFontStyle('italic'); });
  DIRECT_PARENT_ROWS.forEach(function(row) { sheet.getRange(row, 1, 1, totalCols).setFontWeight('bold'); });
  const yenRows = [8, 9, 10, 22, 23, 24, 25, 26, 28, 29];
  yenRows.forEach(function(row) { if (storeCount > 0) sheet.getRange(row, 2, 1, Math.max(1, storeCount)).setNumberFormat('¥#,##0'); });
  sheet.setColumnWidth(1, 180);
  sheet.setColumnWidth(2, 110);
  for (let ci = 0; ci < storeCount; ci++) sheet.setColumnWidth(ci + 3, 100);
  sheet.setFrozenRows(7);
  sheet.setFrozenColumns(1);
  Logger.log('✅ 直営目標タブ作成完了: ' + tabName + '（' + storeCount + '店舗）');
  return sheet;
}


// ============================================================
//  直営店目標 雛形タブ作成（手動実行）
//  実行すると直営店目標スプシに「yyyymm」という雛形タブが作られる
//  → タブを右クリック→コピー→タブ名を202605などに変更して使う
// ============================================================
function createDirectTarget() { createDirectTargetSheet(); }


// ============================================================
//  加盟店担当者タブ 雛形生成
// ============================================================
const KAMEL_BLOCK_DEF    = 15;  // ロイヤリティパターン行削除で15行
const KAMEL_MONTH_START_COL = 4;
const KAMEL_MONTHS = [
  '2026年4月','2026年5月','2026年6月','2026年7月',
  '2026年8月','2026年9月','2026年10月','2026年11月','2026年12月'
];
const ROYALTY_PATTERNS = [
  '固定8.8万円','固定6.6万円','固定5.5万円',
  '売上5%','売上8%','売上10%','売上10%+4.4万円',
  '売上15%（最低13.2万円）',
  '40万円基準:4.4万/10%+4.4万','40万円基準:8.8万/10%+4.4万',
  '55万円基準:4.4万/10%+4.4万','90万円基準:8%/10%',
  '段階制（70/85/95/100万）'
];
// ロイヤリティパターン行を削除（店舗一覧E列で一元管理）→ 15行ブロック
const KB = {
  store_name:    0,  // 店舗名（A列）＋C列にクーポン単価
  total_sales:   1,  // 合計売上（自動）
  royalty:       2,  // ロイヤリティ（自動）
  new_cont_sales:3,  // 新規契約売上（自動）
  coupon_sales:  4,  // 新規クーポン売上（自動）
  new_count:     5,  // 新規数（手入力）
  new_cont_count:6,  // 新規契約数（自動）
  new_cont_rate: 7,  // 新規契約率（手入力）
  new_cont_price:8,  // 新規契約単価（手入力）
  keizoku_sales: 9,  // 継続契約売上（自動）
  keizoku_price: 10, // 継続契約単価（手入力）
  keizoku_count: 11, // 継続見込み件数（手入力）
  option_sales:  12, // オプション（手入力）
  reappo_sales:  13, // 再アポ/分割/都度払い（手入力）
  blank:         14, // 空白区切り
};
const KAMEL_LABELS_DEF = {
  0:'',
  1:'合計売上', 2:'ロイヤリティ', 3:'新規契約売上', 4:'新規クーポン売上',
  5:'新規数', 6:'新規契約数', 7:'新規契約率', 8:'新規契約単価',
  9:'継続契約売上', 10:'継続契約単価', 11:'継続見込み件数',
  12:'オプション', 13:'再アポ/分割/都度払い', 14:'',
};
const KAMEL_INPUT_OFFSETS = [5, 7, 8, 10, 11, 12, 13];
const KAMEL_CALC_OFFSETS  = [1, 2, 3, 4, 6, 9];

function buildRoyaltyFormula(royPatCell, salesCell) {
  const s = salesCell;
  const p = royPatCell;
  return '=IF(' + s + '=0,0,' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"固定.*8.?8万"),88000,' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"固定.*6.?6万"),66000,' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"固定.*5.?5万"),55000,' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"段階|70万"),' +
      'IF(' + s + '<700000,ROUND(' + s + '*0.08,0),' +
      'IF(' + s + '<850000,ROUND(' + s + '*0.09,0),' +
      'IF(' + s + '<950000,ROUND(' + s + '*0.10,0),' +
      'IF(' + s + '<1000000,ROUND(' + s + '*0.12,0),' +
      'ROUND(' + s + '*0.15,0))))),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"90万"),' +
      'IF(' + s + '<900000,ROUND(' + s + '*0.08,0),ROUND(' + s + '*0.10,0)),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"55万"),' +
      'IF(' + s + '<550000,44000,ROUND(' + s + '*0.10+44000,0)),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"40万.*8.?8万"),' +
      'IF(' + s + '<400000,88000,ROUND(' + s + '*0.10+44000,0)),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"40万"),' +
      'IF(' + s + '<400000,44000,ROUND(' + s + '*0.10+44000,0)),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"15%"),' +
      'MAX(ROUND(' + s + '*0.15,0),132000),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"10%.*4.?4万"),' +
      'ROUND(' + s + '*0.10+44000,0),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"10%"),' +
      'ROUND(' + s + '*0.10,0),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"8%"),' +
      'ROUND(' + s + '*0.08,0),' +
    'IF(REGEXMATCH(IFERROR(' + p + ',""),"5%"),' +
      'ROUND(' + s + '*0.05,0),' +
    'ROUND(' + s + '*0.10+44000,0)' +
    '))))))))))))))))';
}

function createKamelTemplate() {
  const ss = getSS('SS_KAMEL');
  let sheet = ss.getSheetByName('雛形');
  if (sheet) ss.deleteSheet(sheet);
  sheet = ss.insertSheet('雛形');

  // 加盟店略称リストをSS_MASTERの店舗一覧タブから取得
  const ssMasterK  = getSS('SS_MASTER');
  const listSheetK = ssMasterK ? ssMasterK.getSheetByName('店舗一覧') : null;
  const shortNames = [];
  if (listSheetK) {
    const data = listSheetK.getDataRange().getValues();
    const seen = new Set();
    for (let i = 1; i < data.length; i++) {
      const short = data[i][1] ? data[i][1].toString().trim() : '';
      const type  = data[i][2] ? data[i][2].toString().trim() : '';
      if (short && type !== '直営' && !seen.has(short)) { shortNames.push(short); seen.add(short); }
    }
  }

  const totalCols = KAMEL_MONTH_START_COL - 1 + KAMEL_MONTHS.length;
  const totalRows = 4 + KAMEL_BLOCK_DEF * KAMEL_MAX_STORES;

  sheet.getRange(1, 1, 1, totalCols).merge().setValue('担当者名 ／ 月次KPI目標値シート')
    .setBackground('#1a1a2e').setFontColor('#ffffff').setFontSize(13).setFontWeight('bold').setHorizontalAlignment('center');
  sheet.getRange(2, 1).setValue('前提');
  sheet.getRange(2, 2).setValue('クーポン単価は各店舗ブロックの3行目に入力してください');
  sheet.getRange(2, 1, 1, totalCols).setBackground('#f0f4ff');
  sheet.getRange(3, 1).setValue('【青文字】手入力  ／  【黒文字】自動計算  ／  ロイヤリティはパターン選択で自動計算');
  sheet.getRange(3, 1, 1, totalCols).setBackground('#fff8e1').setFontSize(9).setFontColor('#888');

  sheet.getRange(4, 1).setValue('店舗名');
  sheet.getRange(4, 2).setValue('項目');
  sheet.getRange(4, 3).setValue('ロイヤリティパターン');
  KAMEL_MONTHS.forEach(function(m, i) { sheet.getRange(4, KAMEL_MONTH_START_COL + i).setValue(m); });
  sheet.getRange(4, 1, 1, totalCols).setBackground('#2d3561').setFontColor('#ffffff').setFontWeight('bold').setFontSize(10);

  for (let bi = 0; bi < KAMEL_MAX_STORES; bi++) {
    const baseRow = 5 + bi * KAMEL_BLOCK_DEF;

    const storeCell = sheet.getRange(baseRow, 1);
    if (shortNames.length > 0) {
      const rule = SpreadsheetApp.newDataValidation().requireValueInList(shortNames, true).setAllowInvalid(true).build();
      storeCell.setDataValidation(rule);
    }
    sheet.getRange(baseRow, 1, 1, 3).setBackground('#e8eaf6').setFontWeight('bold');
    storeCell.setFontSize(12).setFontColor('#1a237e');
    sheet.getRange(baseRow, 2).setValue('← 店舗を選択').setFontColor('#9e9e9e').setFontSize(9).setFontStyle('italic');
    sheet.getRange(baseRow, 3).setBackground('#fffde7').setFontColor('#1565c0').setNumberFormat('#,##0').setNote('クーポン単価を入力（例: 6000）');

    const royRow = baseRow + KB.royalty_pat;
    const royRule = SpreadsheetApp.newDataValidation().requireValueInList(ROYALTY_PATTERNS, true).setAllowInvalid(true).build();
    sheet.getRange(royRow, 2).setValue('ロイヤリティパターン').setFontColor('#555').setFontSize(10);
    sheet.getRange(royRow, 3).setDataValidation(royRule).setBackground('#fff3e0').setFontColor('#e65100').setFontSize(10);

    for (let offset = 2; offset < KAMEL_BLOCK_DEF; offset++) {
      const row   = baseRow + offset;
      const label = KAMEL_LABELS_DEF[offset] || '';
      if (label) sheet.getRange(row, 2).setValue(label).setFontColor('#444').setFontSize(10);
    }

    for (let mi = 0; mi < KAMEL_MONTHS.length; mi++) {
      const mc = KAMEL_MONTH_START_COL + mi;
      const cl = columnLetter(mc);
      const couponPrice  = 'C' + (baseRow + KB.store_name);
      const newCount     = cl + (baseRow + KB.new_count);
      const newRate      = cl + (baseRow + KB.new_cont_rate);
      const newPrice     = cl + (baseRow + KB.new_cont_price);
      const newContCount = cl + (baseRow + KB.new_cont_count);
      const keizokuPrice = cl + (baseRow + KB.keizoku_price);
      const keizokuCount = cl + (baseRow + KB.keizoku_count);
      const optionSales  = cl + (baseRow + KB.option_sales);
      const reappoSales  = cl + (baseRow + KB.reappo_sales);
      const newContSales = cl + (baseRow + KB.new_cont_sales);
      const couponSales  = cl + (baseRow + KB.coupon_sales);
      const keizokuSales = cl + (baseRow + KB.keizoku_sales);
      const totalSales   = cl + (baseRow + KB.total_sales);
      const royPat       = 'C' + (baseRow + KB.royalty_pat);

      sheet.getRange(baseRow + KB.new_cont_count, mc).setFormula('=ROUND(' + newCount + '*' + newRate + ',0)');
      sheet.getRange(baseRow + KB.new_cont_sales, mc).setFormula('=' + newContCount + '*' + newPrice);
      sheet.getRange(baseRow + KB.coupon_sales,   mc).setFormula('=' + newCount + '*' + couponPrice);
      sheet.getRange(baseRow + KB.keizoku_sales,  mc).setFormula('=' + keizokuPrice + '*' + keizokuCount);
      sheet.getRange(baseRow + KB.total_sales,    mc).setFormula('=' + newContSales + '+' + couponSales + '+' + keizokuSales + '+' + optionSales + '+' + reappoSales);
      sheet.getRange(baseRow + KB.royalty,        mc).setFormula(buildRoyaltyFormula(royPat, totalSales));
    }

    KAMEL_INPUT_OFFSETS.forEach(function(offset) {
      sheet.getRange(baseRow + offset, KAMEL_MONTH_START_COL, 1, KAMEL_MONTHS.length).setBackground('#fffde7').setFontColor('#1565c0');
    });
    KAMEL_CALC_OFFSETS.forEach(function(offset) {
      sheet.getRange(baseRow + offset, KAMEL_MONTH_START_COL, 1, KAMEL_MONTHS.length).setBackground('#f5f5f5').setFontStyle('italic');
    });
    [KB.total_sales, KB.royalty, KB.new_cont_sales, KB.coupon_sales, KB.keizoku_sales, KB.keizoku_price, KB.new_cont_price, KB.option_sales, KB.reappo_sales].forEach(function(offset) {
      sheet.getRange(baseRow + offset, KAMEL_MONTH_START_COL, 1, KAMEL_MONTHS.length).setNumberFormat('¥#,##0');
    });
    sheet.getRange(baseRow + KB.new_cont_rate, KAMEL_MONTH_START_COL, 1, KAMEL_MONTHS.length).setNumberFormat('0.0%');
    sheet.getRange(baseRow + KB.total_sales, 1, 1, totalCols).setBackground('#e8f5e9').setFontWeight('bold');
    sheet.getRange(baseRow + KB.royalty, 1, 1, totalCols).setBackground('#fff3e0');
    sheet.getRange(baseRow + KB.blank, 1, 1, totalCols).setBackground('#eeeeee');
  }

  sheet.setColumnWidth(1, 160);
  sheet.setColumnWidth(2, 150);
  sheet.setColumnWidth(3, 170);
  for (let i = 0; i < KAMEL_MONTHS.length; i++) sheet.setColumnWidth(KAMEL_MONTH_START_COL + i, 95);
  sheet.setFrozenRows(4);
  sheet.setFrozenColumns(2);
  Logger.log('✅ 加盟店担当者タブ雛形作成完了');
  return sheet;
}

function createKamelTemplateRun() { createKamelTemplate(); Logger.log('完了'); }


// デバッグ用：直営店リストの読み取り結果を確認
function debugDirectStores() {
  const ssMasterD  = getSS('SS_MASTER');
  const listSheetD = ssMasterD ? ssMasterD.getSheetByName('店舗一覧') : null;
  if (!listSheetD) { Logger.log('❌ 店舗一覧タブが見つかりません'); return; }

  const data = listSheetD.getDataRange().getValues();
  const directRows = [];
  const seenShorts = new Set();
  const duplicates = [];

  for (let i = 1; i < data.length; i++) {
    const full  = data[i][0] ? data[i][0].toString().trim() : '';
    const short = data[i][1] ? data[i][1].toString().trim() : '';
    const type  = data[i][2] ? data[i][2].toString().trim() : '';
    if (type !== '直営' || !short) continue;

    if (seenShorts.has(short)) {
      duplicates.push('重複: ' + short + ' ← ' + full);
    } else {
      seenShorts.add(short);
      directRows.push(short);
    }
  }

  Logger.log('直営店（重複除外後）: ' + directRows.length + '店舗');
  Logger.log(directRows.join(', '));
  if (duplicates.length > 0) {
    Logger.log('重複略称（スキップ）: ' + duplicates.length + '件');
    duplicates.forEach(function(d) { Logger.log(d); });
  } else {
    Logger.log('✅ 重複なし');
  }
}

// サロンボードCSVのヘッダー確認用デバッグ関数
function debugSalonHeaders() {
  const ss = getSS('SS_SALON');
  const sheets = ss.getSheets().filter(function(s) { return s.getName().includes('_実績') && !s.getName().includes('_BM'); });
  if (sheets.length === 0) { Logger.log('❌ 実績タブが見つかりません'); return; }

  const sheet = sheets[0];
  Logger.log('タブ名: ' + sheet.getName());
  const headers = sheet.getRange(1, 1, 1, 30).getValues()[0];
  headers.forEach(function(h, i) {
    if (h) Logger.log((i+1) + '列目: [' + h + ']');
  });

  // 2行目のデータも確認
  const row2 = sheet.getRange(2, 1, 1, 30).getValues()[0];
  Logger.log('2行目のデータ:');
  row2.forEach(function(v, i) {
    if (v !== '') Logger.log('  ' + (i+1) + '列目: ' + v);
  });
}

// ============================================================
//  店舗一覧D列の担当者割り当てを加盟店目標スプシに一括反映
// ============================================================
function syncAllPersonAssignments() {
  const ssMaster  = getSS('SS_MASTER');
  const ssKamel   = getSS('SS_KAMEL');
  const masterSheet = ssMaster.getSheetByName('店舗一覧');
  if (!masterSheet) { Logger.log('❌ 店舗一覧タブが見つかりません'); return; }

  const data = masterSheet.getDataRange().getValues();
  const personToShorts = {};
  for (let i = 1; i < data.length; i++) {
    const short  = data[i][1] ? data[i][1].toString().trim() : '';
    const type   = data[i][2] ? data[i][2].toString().trim() : '';
    const person = data[i][3] ? data[i][3].toString().trim() : '';
    if (!short || !person || person === '担当なし' || type === '直営') continue;
    if (!personToShorts[person]) personToShorts[person] = [];
    if (!personToShorts[person].includes(short)) personToShorts[person].push(short);
  }

  const persons = Object.keys(personToShorts);
  Logger.log('対象担当者: ' + persons.length + '名');

  persons.forEach(function(person) {
    const sheet = ssKamel.getSheetByName(person);
    if (!sheet) { Logger.log('⚠️ タブなし: ' + person); return; }
    const sheetData = sheet.getDataRange().getValues();
    const isNewFormat = sheetData[3] && sheetData[3][1] && sheetData[3][1].toString().includes('項目');
    const blockSize   = isNewFormat ? KAMEL_BLOCK_DEF : KAMEL_BLOCK;
    const dataStart   = isNewFormat ? KAMEL_DATA_START - 1 : DATA_START;
    const existingShorts = new Set();
    for (let i = 0; i < KAMEL_MAX_STORES; i++) {
      const baseRow = dataStart + i * blockSize;
      if (baseRow >= sheetData.length) break;
      const val = sheetData[baseRow][0] ? sheetData[baseRow][0].toString().trim() : '';
      if (val) existingShorts.add(val);
    }
    let addCount = 0;
    personToShorts[person].forEach(function(short) {
      if (existingShorts.has(short)) return;
      for (let i = 0; i < KAMEL_MAX_STORES; i++) {
        const baseRowIdx = dataStart + i * blockSize;
        const baseRow1   = baseRowIdx + 1;
        if (baseRowIdx >= sheetData.length) { sheet.getRange(baseRow1, 1).setValue(short); addCount++; existingShorts.add(short); return; }
        const val = sheetData[baseRowIdx][0] ? sheetData[baseRowIdx][0].toString().trim() : '';
        if (!val) { sheet.getRange(baseRow1, 1).setValue(short); addCount++; existingShorts.add(short); sheetData[baseRowIdx][0] = short; return; }
      }
      Logger.log('⚠️ 空きブロックなし: ' + person + ' / ' + short);
    });
    Logger.log('✅ ' + person + ': ' + addCount + '店舗を追加');
  });
  Logger.log('✅ 一括同期完了');
}

// ============================================================
//  全担当者タブのロイヤリティ数式を店舗一覧E列パターンで一括更新
// ============================================================
function updateRoyaltyFormulasInPersonTabs() {
  const ssMaster  = getSS('SS_MASTER');
  const ssKamel   = getSS('SS_KAMEL');
  const masterSheet = ssMaster.getSheetByName('店舗一覧');
  if (!masterSheet) { Logger.log('❌ 店舗一覧タブが見つかりません'); return; }
  const masterData = masterSheet.getDataRange().getValues();
  const royaltyMap = {};
  for (let i = 1; i < masterData.length; i++) {
    const short  = masterData[i][1] ? masterData[i][1].toString().trim() : '';
    const royPat = masterData[i][4] ? masterData[i][4].toString().trim() : '';
    if (short && royPat) royaltyMap[short] = royPat;
  }
  Logger.log('ロイヤリティパターン登録数: ' + Object.keys(royaltyMap).length);

  const persons = getPersons();
  persons.forEach(function(person) {
    const sheet = ssKamel.getSheetByName(person);
    if (!sheet) return;
    const data = sheet.getDataRange().getValues();
    const isNewFormat = data[3] && data[3][1] && data[3][1].toString().includes('項目');
    const blockSize   = isNewFormat ? KAMEL_BLOCK_DEF : KAMEL_BLOCK;
    const dataStart   = isNewFormat ? KAMEL_DATA_START - 1 : DATA_START;
    const royaltyOffset = isNewFormat ? KB.royalty : 3;
    let updateCount = 0;
    for (let i = 0; i < KAMEL_MAX_STORES; i++) {
      const baseRowIdx = dataStart + i * blockSize;
      if (baseRowIdx >= data.length) break;
      const short = data[baseRowIdx][0] ? data[baseRowIdx][0].toString().trim() : '';
      if (!short) continue;
      const royPat = royaltyMap[short];
      if (!royPat) { Logger.log('  パターン未設定: ' + short); continue; }
      for (let mi = 0; mi < KAMEL_MONTHS.length; mi++) {
        const mc = KAMEL_MONTH_START_COL + mi;
        const cl = columnLetter(mc);
        const totalSalesCell = cl + (baseRowIdx + 1 + KB.total_sales);
        const royaltyRow     = baseRowIdx + 1 + royaltyOffset;
        sheet.getRange(royaltyRow, mc).setFormula(buildRoyaltyFormulaFixed(royPat, totalSalesCell));
      }
      updateCount++;
    }
    Logger.log('✅ ' + person + ': ' + updateCount + '店舗のロイヤリティ数式を更新');
  });
  Logger.log('✅ ロイヤリティ数式一括更新完了');
}

// ロイヤリティ計算式：パターン文字列を直接埋め込む版
function buildRoyaltyFormulaFixed(royPat, salesCell) {
  const s = salesCell;
  if (!royPat) return '=0';
  if (/固定.*8[.・]?8万/.test(royPat)) return '=IF(' + s + '=0,0,88000)';
  if (/固定.*6[.・]?6万/.test(royPat)) return '=IF(' + s + '=0,0,66000)';
  if (/固定.*5[.・]?5万/.test(royPat)) return '=IF(' + s + '=0,0,55000)';
  if (/段階/.test(royPat)) return '=IF(' + s + '=0,0,IF(' + s + '<700000,ROUND(' + s + '*0.08,0),IF(' + s + '<850000,ROUND(' + s + '*0.09,0),IF(' + s + '<950000,ROUND(' + s + '*0.10,0),IF(' + s + '<1000000,ROUND(' + s + '*0.12,0),ROUND(' + s + '*0.15,0))))))';
  if (/90万/.test(royPat)) return '=IF(' + s + '=0,0,IF(' + s + '<900000,ROUND(' + s + '*0.08,0),ROUND(' + s + '*0.10,0)))';
  if (/55万/.test(royPat)) return '=IF(' + s + '=0,0,IF(' + s + '<550000,44000,ROUND(' + s + '*0.10+44000,0)))';
  if (/40万.*8[.・]?8万/.test(royPat)) return '=IF(' + s + '=0,0,IF(' + s + '<400000,88000,ROUND(' + s + '*0.10+44000,0)))';
  if (/40万/.test(royPat)) return '=IF(' + s + '=0,0,IF(' + s + '<400000,44000,ROUND(' + s + '*0.10+44000,0)))';
  if (/15[%％]/.test(royPat)) return '=IF(' + s + '=0,0,MAX(ROUND(' + s + '*0.15,0),132000))';
  if (/10[%％].*4[.・]?4万/.test(royPat)) return '=IF(' + s + '=0,0,ROUND(' + s + '*0.10+44000,0))';
  if (/10[%％]/.test(royPat)) return '=IF(' + s + '=0,0,ROUND(' + s + '*0.10,0))';
  if (/8[%％]/.test(royPat)) return '=IF(' + s + '=0,0,ROUND(' + s + '*0.08,0))';
  if (/5[%％]/.test(royPat)) return '=IF(' + s + '=0,0,ROUND(' + s + '*0.05,0))';
  return '=IF(' + s + '=0,0,ROUND(' + s + '*0.10+44000,0))';
}

// ============================================================
//  加盟店目標の読み取り状況をデバッグ
// ============================================================
function debugKamelTargets() {
  const ss = getSS('SS_KAMEL');
  const persons = getPersons();
  Logger.log('担当者タブ数: ' + persons.length + ' → ' + persons.join(', '));
  persons.forEach(function(person) {
    const sheet = ss.getSheetByName(person);
    if (!sheet) { Logger.log('タブなし: ' + person); return; }
    const data = sheet.getDataRange().getValues();
    if (data.length < 5) { Logger.log(person + ': データが少なすぎ(' + data.length + '行)'); return; }
    const isNewFormat = data[3] && data[3][1] && data[3][1].toString().includes('項目');
    const blockSize   = isNewFormat ? KAMEL_BLOCK_DEF : KAMEL_BLOCK;
    const dataStart   = isNewFormat ? KAMEL_DATA_START - 1 : DATA_START;
    Logger.log(person + ': ' + (isNewFormat ? '新' : '旧') + 'フォーマット blockSize=' + blockSize + ' dataStart=' + dataStart);
    for (let i = 0; i < 3; i++) {
      const baseRow = dataStart + i * blockSize;
      if (baseRow >= data.length) break;
      const storeName = data[baseRow][0] ? data[baseRow][0].toString().trim() : '';
      if (!storeName) continue;
      const col = isNewFormat ? KAMEL_MONTH_START_COL - 1 : 6; // 4月の列（0始まり）
      const totalSales = data[baseRow + KB.total_sales] ? data[baseRow + KB.total_sales][col] : '?';
      Logger.log('  ' + storeName + ': total_sales=' + totalSales);
    }
  });
}

// ============================================================
//  HPB（ホットペッパービューティー）スクレイピング
//  店舗一覧の HPB_URL 列（G列。ヘッダー名で特定）を起点に
//  サロンTOP + クーポンページを取得し、
//  SS_MASTER の HPB_Cache タブにキャッシュする
// ============================================================
function ensureHpbCacheSheet() {
  const ss = getSS('SS_MASTER');
  let sheet = ss.getSheetByName(HPB_CACHE_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(HPB_CACHE_SHEET);
    sheet.getRange(1, 1, 1, HPB_CACHE_HEADERS.length).setValues([HPB_CACHE_HEADERS])
      .setBackground('#1a1a2e').setFontColor('#ffffff').setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.setColumnWidths(1, HPB_CACHE_HEADERS.length, 120);
    sheet.setColumnWidth(3, 280);  // キャッチコピー
    sheet.setColumnWidth(9, 400);  // クーポンJSON
    Logger.log('✅ HPB_Cache シートを作成');
  }
  return sheet;
}

function readHpbCache() {
  const ss = getSS('SS_MASTER');
  const sheet = ss.getSheetByName(HPB_CACHE_SHEET);
  if (!sheet) return {};
  const data = sheet.getDataRange().getValues();
  const result = {};
  for (let i = 1; i < data.length; i++) {
    const short = data[i][0] ? data[i][0].toString().trim() : '';
    if (!short) continue;
    let coupons = [];
    try { coupons = JSON.parse(data[i][8] || '[]'); } catch(e) {}
    result[short] = {
      fetched_at:       data[i][1] ? new Date(data[i][1]).toISOString() : null,
      catch_copy:       data[i][2] || '',
      rating:           parseFloat(data[i][3]) || null,
      review_count:     parseInt(data[i][4])   || 0,
      photo_count:      parseInt(data[i][5])   || 0,
      last_review_date: data[i][6] || null,
      coupon_count:     parseInt(data[i][7])   || 0,
      coupons:          coupons,
      error:            data[i][9] || null
    };
  }
  return result;
}

/** 毎日の更新で少しずつ取り直す件数（依頼67の1章）。
 *  150店を1日25店ずつなら6日で一周する。毎日の更新の時間を使いすぎないための上限。 */
const HPB_CACHE_DAILY = 25;

/**
 * HPB掲載ページの情報（写真枚数・クーポン枚数・口コミ・評価）を取り直す。
 *   limit を渡すと、取得日時が古い順にその件数だけ取り直す（毎日の更新用）。
 *   省略すると今までどおり上から全部まわる（手で実行する用）。
 */
function refreshHpbCache(limit) {
  const ssMaster = getSS('SS_MASTER');
  const listSheet = ssMaster.getSheetByName('店舗一覧');
  if (!listSheet) { Logger.log('⚠️ 店舗一覧タブなし → HPB取得スキップ'); return; }

  const cacheSheet = ensureHpbCacheSheet();
  const listData   = listSheet.getDataRange().getValues();
  const cacheData  = cacheSheet.getDataRange().getValues();

  // HPB_URL の列をヘッダーの文字列から特定する。
  //   2026-10-05 修正：buildData() 側は 596c47d で直したが、ここは
  //   listData[i][5]（F列＝撤退月）のまま残っていた。
  //   そのため撤退月の日付をURLとして渡し、HPB_Cache が
  //   2026-06-23 から更新されない状態になっていた。
  const hdr = listData[0] || [];
  let urlCol = -1;
  hdr.forEach(function(h, idx){
    const t = h ? h.toString().toUpperCase() : '';
    if (t.indexOf('HPB') >= 0 && t.indexOf('URL') >= 0) urlCol = idx;
  });
  if (urlCol < 0) urlCol = 6;   // 見つからなければ G列を既定にする
  const rowByShort = {};
  for (let i = 1; i < cacheData.length; i++) {
    const short = cacheData[i][0] ? cacheData[i][0].toString().trim() : '';
    if (short) rowByShort[short] = i + 1;
  }

  const start = Date.now();
  let updated = 0, skipped = 0, errors = 0;

  // ▼ まわる順番を決める。limit があるときは「取得日時が古い順」に並べ替えて、
  //   その件数だけ取り直す（毎日ちょっとずつ新しくする）。
  const order = [];
  for (let i = 1; i < listData.length; i++) order.push(i);
  if (limit) {
    const fetchedAt = {};
    for (let i = 1; i < cacheData.length; i++) {
      const sh = cacheData[i][0] ? cacheData[i][0].toString().trim() : '';
      if (sh) fetchedAt[sh] = cacheData[i][1] ? String(cacheData[i][1]) : '';
    }
    order.sort(function (a, b) {
      const sa = listData[a][1] ? listData[a][1].toString().trim() : '';
      const sb = listData[b][1] ? listData[b][1].toString().trim() : '';
      return String(fetchedAt[sa] || '').localeCompare(String(fetchedAt[sb] || ''));
    });
  }

  for (let oi = 0; oi < order.length; oi++) {
    const i = order[oi];
    if ((Date.now() - start) / 1000 > HPB_FETCH_TIMEOUT_S) {
      Logger.log('⏱ タイムアウト前にカットオフ（次回継続）');
      break;
    }
    if (limit && updated + errors >= limit) break;
    const short  = listData[i][1] ? listData[i][1].toString().trim() : '';
    const hpbUrl = listData[i][urlCol] ? listData[i][urlCol].toString().trim() : '';
    if (!short || !hpbUrl) { skipped++; continue; }

    const parsed = scrapeHpbStore(hpbUrl);
    const now = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd HH:mm');
    const rowValues = [
      short, now,
      parsed.catch_copy || '',
      parsed.rating || '',
      parsed.review_count || 0,
      parsed.photo_count || 0,
      parsed.last_review_date || '',
      parsed.coupon_count || 0,
      JSON.stringify(parsed.coupons || []),
      parsed.error || ''
    ];
    const targetRow = rowByShort[short] || (cacheSheet.getLastRow() + 1);
    cacheSheet.getRange(targetRow, 1, 1, rowValues.length).setValues([rowValues]);
    rowByShort[short] = targetRow;

    if (parsed.error) errors++; else updated++;
    Utilities.sleep(HPB_FETCH_DELAY_MS);
  }
  Logger.log('✅ HPB取得完了: 更新=' + updated + ' / スキップ=' + skipped + ' / エラー=' + errors);
}

function scrapeHpbStore(salonUrl) {
  const result = { catch_copy:'', rating:null, review_count:0, photo_count:0, last_review_date:'', coupon_count:0, coupons:[], error:null };
  try {
    const topResp = UrlFetchApp.fetch(salonUrl, { muteHttpExceptions: true, followRedirects: true });
    if (topResp.getResponseCode() !== 200) {
      result.error = 'TOP HTTP ' + topResp.getResponseCode();
      return result;
    }
    parseHpbSalonTop(topResp.getContentText(), result);

    const couponUrl = salonUrl.replace(/\/$/, '') + '/coupon/';
    const couponResp = UrlFetchApp.fetch(couponUrl, { muteHttpExceptions: true, followRedirects: true });
    if (couponResp.getResponseCode() === 200) {
      parseHpbCouponPage(couponResp.getContentText(), result);
    }
  } catch(e) {
    result.error = String(e).slice(0, 200);
  }
  return result;
}

function parseHpbSalonTop(html, result) {
  let m;
  m = html.match(/評価[\s\S]{0,80}?([0-9]\.[0-9])/);
  if (m) result.rating = parseFloat(m[1]);

  m = html.match(/口コミ[\s\S]{0,100}?(\d{1,5})\s*件/);
  if (m) result.review_count = parseInt(m[1]);

  m = html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
  if (m) result.catch_copy = decodeHtmlEntities(m[1]).trim().slice(0, 200);

  m = html.match(/フォトギャラリー[\s\S]{0,80}?[(（]\s*(\d{1,4})\s*[)）]/);
  if (m) result.photo_count = parseInt(m[1]);

  m = html.match(/口コミ[\s\S]{0,300}?(20\d{2})[\/年-](\d{1,2})[\/月-](\d{1,2})/);
  if (m) {
    const y = m[1], mo = ('0'+m[2]).slice(-2), d = ('0'+m[3]).slice(-2);
    result.last_review_date = y + '-' + mo + '-' + d;
  }
}

function parseHpbCouponPage(html, result) {
  const titles = [];
  const titleRegex = /class=["'][^"']*couponNm[^"']*["'][^>]*>([\s\S]*?)</gi;
  let tm;
  while ((tm = titleRegex.exec(html)) !== null) {
    titles.push(decodeHtmlEntities(stripTags(tm[1])).trim());
  }
  const prices = [];
  const priceRegex = /¥\s*([\d,]+)/g;
  let pm;
  while ((pm = priceRegex.exec(html)) !== null) {
    prices.push(parseInt(pm[1].replace(/,/g,'')));
  }
  const coupons = [];
  const n = Math.min(titles.length, prices.length);
  for (let i = 0; i < n; i++) {
    coupons.push({ title: titles[i].slice(0, 120), price: prices[i] });
  }
  result.coupons = coupons.slice(0, 30);
  result.coupon_count = coupons.length;
}

function stripTags(s) { return String(s||'').replace(/<[^>]*>/g, ''); }
function decodeHtmlEntities(s) {
  return String(s||'')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

// 単体テスト用：1店舗だけスクレイプして結果をログ出力
// 'https://beauty.hotpepper.jp/slnH000XXXXXX/' を実URLに書き換えて実行
function debugHpbScrape() {
  const url = 'https://beauty.hotpepper.jp/slnH000XXXXXX/';
  const result = scrapeHpbStore(url);
  Logger.log(JSON.stringify(result, null, 2));
}
