/* Lotus PL — フロントエンド
   Notion には接続しない。/api/lotus がタイムカードとデジタルメニューの API から
   打刻・会計を取り込み、このアプリ専用の保存先（Upstash Redis）にためる。
   この画面はそれらを店舗・日・月ごとに見て、直し、シフト予定を組むためのもの。 */
(function () {
  'use strict';

  const STORES = ['藤井寺店', '恵我之荘店'];
  const STORE_VAR = { '藤井寺店': 'var(--s1)', '恵我之荘店': 'var(--s2)' };
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const DEFAULT_START = { '藤井寺店': '22:00', '恵我之荘店': '21:00' }; // シフト予定の開始時刻の初期値
  const DEFAULT_END = { '藤井寺店': '03:00', '恵我之荘店': '02:00' }; // 退勤時刻の初期値
  const DEFAULT_STAFF = 'ひろと'; // 出勤を追加するときのスタッフの初期値
  const MS_FIELDS = [['normal', '通常売上'], ['late', '開店後売上'], ['champagne', 'シャンパン'], ['guests', '客数'], ['medals', 'メダル枚数'], ['discount', 'スタッフ割引']];
  const WAGE_END = { '藤井寺店': '04:00', '恵我之荘店': '03:00' }; // 時間給の停止時刻（営業日の翌朝）。api/_lib.js と同じ
  const wageEndLabel = (st) => (WAGE_END[st] ? String(Number(WAGE_END[st].slice(0, 2))) + ':' + WAGE_END[st].slice(3) : '');
  const BUSINESS_CUTOFF_HOUR = 10; // タイムカードに繋がらないときだけ使う予備の切替時刻(JST)
  let serverBusinessDate = null;   // タイムカードが返す「今日の営業日」
  const LS = { store: 'lotus_sm_store', tab: 'lotus_sm_tab' };

  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const yen = (n) => (n == null || isNaN(n) ? '—' : (n < 0 ? '−¥' : '¥') + Math.abs(Math.round(n)).toLocaleString('ja-JP'));
  const yenShort = (n) => (Math.abs(n) >= 10000 ? (n / 10000).toFixed(n % 10000 === 0 ? 0 : 1) + '万' : Math.round(n).toLocaleString('ja-JP'));
  const nz = (n) => (typeof n === 'number' && !isNaN(n) ? n : 0);
  const hrs = (n) => (n == null ? '—' : (Math.round(n * 100) / 100).toFixed(2).replace(/\.?0+$/, '') + 'h');

  function lsGet(k, d) { try { return localStorage.getItem(k) || d; } catch (e) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function ssGet(k) { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function ssSet(k, v) { try { v ? sessionStorage.setItem(k, v) : sessionStorage.removeItem(k); } catch (e) {} }

  // ---------- JST date helpers ----------
  function jstParts(d = new Date()) {
    const t = new Date(d.getTime() + 9 * 3600e3);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes() };
  }
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  function addDays(s, n) {
    const [y, m, d] = s.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate());
  }
  function businessToday() {
    if (serverBusinessDate) return serverBusinessDate;
    const p = jstParts();
    const today = ymd(p.y, p.m, p.d);
    return p.h < BUSINESS_CUTOFF_HOUR ? addDays(today, -1) : today;
  }
  const weekday = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
  const monthOf = (s) => s.slice(0, 7);
  function monthRange(ym) {
    const [y, m] = ym.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: `${ym}-01`, to: `${ym}-${pad(last)}`, days: last };
  }
  function addMonth(ym, n) {
    const [y, m] = ym.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1 + n, 1));
    return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}`;
  }
  function dayLabel(s) { const [, m, d] = s.split('-').map(Number); return `${m}/${d}`; }
  // ISO → "HH:MM"(JST)
  function hm(iso) {
    if (!iso) return '';
    if (!/T/.test(iso)) return '';
    const p = jstParts(new Date(iso));
    return `${pad(p.h)}:${pad(p.mi)}`;
  }
  // ISO → datetime-local 値(JST)
  function toLocalInput(iso) {
    if (!iso || !/T/.test(iso)) return '';
    const p = jstParts(new Date(iso));
    return `${ymd(p.y, p.m, p.d)}T${pad(p.h)}:${pad(p.mi)}`;
  }
  const fromLocalInput = (v) => (v ? `${v}:00+09:00` : null);

  // ---------- state ----------
  const state = {
    store: lsGet(LS.store, STORES[0]),
    tab: lsGet(LS.tab, 'daily'),
    day: businessToday(),
    month: monthOf(businessToday()),
    meta: { staff: [], stores: STORES, pinRequired: false },
    cache: {}, // key: ym|store → {records, orders, plans}
    loading: false,
    error: '',
    openStaff: {},
    showTable: false,
  };
  if (!['藤井寺店', '恵我之荘店', 'all'].includes(state.store)) state.store = STORES[0];
  if (!['daily', 'shift', 'pay', 'sales', 'inv', 'settings'].includes(state.tab)) state.tab = 'daily';

  // ---------- API ----------
  async function api(action, payload = {}, write = false) {
    const body = Object.assign({ action }, payload);
    if (write && state.meta.pinRequired) {
      const pin = await ensurePin();
      if (!pin) throw new Error('キャンセルしました');
      body.pin = pin;
    }
    const r = await fetch('/api/lotus', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({ ok: false, error: '通信エラー' }));
    if (r.status === 401) ssSet('lotus_sm_pin', '');
    if (!j.ok) throw new Error(j.error || 'エラー');
    return j;
  }

  function currentYm() { return state.tab === 'daily' ? monthOf(state.day) : state.month; }

  async function load(force) {
    const ym = currentYm();
    const key = ym + '|' + state.store;
    if (!force && state.cache[key]) { render(); return; }
    state.loading = true; state.error = ''; setSync('load'); render();
    try {
      const j = await api('data', { month: ym, store: state.store, force: !!force });
      const firstLoad = !serverBusinessDate;
      if (j.businessDate) serverBusinessDate = j.businessDate;
      state.cache[key] = { records: j.records, orders: j.orders, removed: j.removed || [], plans: j.plans, errors: j.errors || [], kv: j.kv, startDate: j.startDate || '', at: Date.now() };
      setSync(j.errors && j.errors.length ? 'err' : 'ok');
      // 初回：タイムカードの営業日に合わせて表示日を補正
      if (firstLoad && serverBusinessDate && state.tab === 'daily' && state.day !== serverBusinessDate && !state.userPickedDay) {
        state.day = serverBusinessDate; state.month = monthOf(serverBusinessDate);
        if (monthOf(serverBusinessDate) !== ym) { state.loading = false; return load(); }
      }
    } catch (e) {
      state.error = e.message; setSync('err');
    }
    state.loading = false;
    render();
  }
  function data() { return state.cache[currentYm() + '|' + state.store] || { records: [], orders: [], plans: [] }; }
  function invalidate() { state.cache = {}; }

  function setSync(k) {
    const el = $('#sync');
    el.className = 'sync ' + (k === 'ok' ? 'ok' : k === 'err' ? 'err' : '');
    const p = jstParts();
    el.querySelector('span').textContent = k === 'load' ? '読み込み中…' : k === 'err' ? '一部取得できません' : `取り込み ${pad(p.h)}:${pad(p.mi)}`;
  }

  // ---------- chrome ----------
  function renderStoreSeg() {
    const opts = [...STORES, 'all'];
    $('#storeSeg').innerHTML = opts.map((s) => `<button data-store="${s}" class="${state.store === s ? 'on' : ''}" role="tab" aria-selected="${state.store === s}">${s === 'all' ? '全店' : `<span class="dot" style="background:${STORE_VAR[s]}"></span>${s}`}</button>`).join('');
  }
  function renderTabs() {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === state.tab));
  }
  $('#storeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.store = b.dataset.store; lsSet(LS.store, state.store); renderStoreSeg(); load();
  });
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    if (state.tab === 'daily' && b.dataset.tab !== 'daily') state.month = monthOf(state.day);
    state.tab = b.dataset.tab; lsSet(LS.tab, state.tab); renderTabs(); window.scrollTo({ top: 0 }); load();
  });
  $('#reloadBtn').addEventListener('click', () => { invalidate(); load(true); });

  const storesInView = () => (state.store === 'all' ? STORES : [state.store]);

  // ---------- render root ----------
  function render() {
    const m = $('#main');
    let head = '';
    if (state.tab === 'daily') head = dateBar();
    else if (state.tab === 'settings') head = '';
    else head = monthBar();
    if (state.loading && !state.cache[currentYm() + '|' + state.store]) {
      m.innerHTML = head + '<div class="skel"></div><div class="skel" style="height:220px"></div>';
      return;
    }
    if (state.error) {
      m.innerHTML = head + `<div class="err"><b>読み込めませんでした</b><br>${esc(state.error)}<br><span class="hint">通信状況と、Vercel の Upstash Redis 連携（KV_REST_API_URL / KV_REST_API_TOKEN）を確認してください。</span></div>`;
      return;
    }
    const body = state.tab === 'daily' ? viewDaily() : state.tab === 'shift' ? viewShift() : state.tab === 'pay' ? viewPay() : state.tab === 'sales' ? viewSales() : state.tab === 'inv' ? (window.LotusInv ? window.LotusInv.view() : '') : viewSettings();
    m.innerHTML = head + banner() + body;
    if (state.tab === 'sales') bindChart();
  }

  const chevL = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M15 5l-7 7 7 7"/></svg>';
  const chevR = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M9 5l7 7-7 7"/></svg>';

  function dateBar() {
    const wd = WD[weekday(state.day)];
    const isToday = state.day === businessToday();
    return `<div class="bar">
      <div class="nav-date">
        <button class="icon-btn" data-act="day" data-n="-1" aria-label="前日">${chevL}</button>
        <div class="lbl">${dayLabel(state.day)}<small>(${wd})${isToday ? ' 本日' : ''}</small></div>
        <button class="icon-btn" data-act="day" data-n="1" aria-label="翌日">${chevR}</button>
      </div>
      ${isToday ? '' : '<button class="btn sm" data-act="today">今日へ</button>'}
      <input type="date" class="btn sm" data-act="pickday" value="${state.day}" aria-label="日付を選ぶ" style="padding:5px 8px">
      <span class="spacer"></span>
      <span class="hint">営業日はタイムカードに合わせて切替</span>
    </div>`;
  }
  function monthBar() {
    const [y, m] = state.month.split('-').map(Number);
    const extra = state.tab === 'shift' ? `<span class="spacer"></span><button class="btn primary" data-act="addplan"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>予定を追加</button>` : '';
    return `<div class="bar">
      <div class="nav-date">
        <button class="icon-btn" data-act="month" data-n="-1" aria-label="前月">${chevL}</button>
        <div class="lbl">${y}年 ${m}月</div>
        <button class="icon-btn" data-act="month" data-n="1" aria-label="翌月">${chevR}</button>
      </div>
      ${state.month === monthOf(businessToday()) ? '' : '<button class="btn sm" data-act="thismonth">今月へ</button>'}
      ${extra}
    </div>`;
  }

  // ---------- daily ----------
  function sumOrders(orders) {
    const s = { n: orders.length, guests: 0, newc: 0, rep: 0, normal: 0, late: 0, champagne: 0, medals: 0, discount: 0, tickets: 0 };
    for (const o of orders) {
      s.guests += nz(o.guests); s.normal += nz(o.normal); s.late += nz(o.late); s.champagne += nz(o.champagne); s.medals += nz(o.medals); s.discount += nz(o.discount); s.tickets += nz(o.tickets);
      if (o.kind === '新規') s.newc += nz(o.guests) || 1; else if (o.kind === 'リピート') s.rep += nz(o.guests) || 1;
    }
    s.gross = s.normal + s.late + s.champagne;
    return s;
  }
  function sumRecords(recs) {
    const s = { pay: 0, wage: 0, back: 0, hours: 0 };
    for (const r of recs) { s.pay += nz(r.pay); s.wage += nz(r.wage); s.hours += nz(r.hours); s.back += backOf(r); }
    return s;
  }
  const backOf = (r) => nz(r.normalBack) + nz(r.lateBack) + nz(r.champagneBack) + nz(r.medalBack);
  // 売上は会計（デジタルメニュー）から、バックは計上担当の行から。日次売上 = 通常+開店後+シャンパン − スタッフバック
  const netSales = (recs, orders) => sumOrders(orders).gross - sumRecords(recs).back;

  function viewDaily() {
    const d = data();
    return storesInView().map((st) => {
      const recs = d.records.filter((r) => r.store === st && r.date === state.day).sort((a, b) => String(a.in || 'z').localeCompare(String(b.in || 'z')));
      const orders = d.orders.filter((o) => o.store === st && o.date === state.day);
      const plans = d.plans.filter((p) => p.store === st && p.date === state.day);
      return `<section class="store-block">
        <div class="store-h"><span class="dot" style="background:${STORE_VAR[st]};width:10px;height:10px"></span><h2>${st}</h2><div class="line"></div></div>
        ${dailyStore(st, recs, orders, plans)}
      </section>`;
    }).join('');
  }

  function dailyStore(st, recs, orders, plans) {
    const sd = data().startDate;
    if (sd && state.day < sd) return `<div class="card"><div class="empty"><b>集計開始日（${dayLabel(sd)}）より前の日です</b>設定タブの「集計開始日」で変更できます</div></div>`;
    if (!recs.length && !orders.length && !plans.length) {
      const future = state.day > businessToday();
      return `<div class="card"><div class="empty"><b>${future ? 'まだ営業日前です' : 'この日の記録はありません'}</b>${future ? 'シフト画面で予定を組めます' : state.day < (state.firstDay || '') ? 'このアプリで取り込みを始める前の日です' : 'タイムカードで出勤・デジタルメニューで会計するとここに表示されます'}</div></div>`;
    }
    const rs = sumRecords(recs);
    const os = sumOrders(orders);
    const holder = recs.find((r) => r.holder);
    const cashRec = recs.find((r) => r.cash != null);
    const net = os.gross - rs.back;

    let note = '';
    if (orders.length && !recs.length) note = `<div class="recon ng"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg><div><b>会計はありますが、打刻がありません</b><span class="diffs">売上は集計していますが、バックを付けるスタッフがいません。タイムカードの打刻を確認してください。</span></div></div>`;

    const tiles = `<div class="tiles">
      <div class="tile hero"><div class="k">日次売上（バック控除後）</div><div class="v">${yen(net)}</div><div class="s">通常 ${yen(os.normal)} ・ 開店後 ${yen(os.late)} ・ シャンパン ${yen(os.champagne)}</div></div>
      <div class="tile"><div class="k">会計 / 客数</div><div class="v">${os.n}<small>件</small> ${os.guests}<small>人</small></div><div class="s">新規 ${os.newc} ・ リピート ${os.rep}</div></div>
      <div class="tile"><div class="k">最終レジ金</div><div class="v">${yen(holder ? holder.finalCash : null)}</div><div class="s">スタート ${yen(cashRec ? cashRec.cash : null)}</div></div>
      <div class="tile"><div class="k">スタッフ割引 / メダル</div><div class="v">${yen(os.discount)}</div><div class="s">メダル ${os.medals} 枚 ・ チケット ${os.tickets} 枚</div></div>
      <div class="tile"><div class="k">人件費</div><div class="v">${yen(rs.pay)}</div><div class="s">稼働 ${hrs(rs.hours)} ・ バック ${yen(rs.back)}</div></div>
    </div>`;

    const punchedStaff = new Set(recs.map((r) => r.staff));
    const noShow = plans.filter((p) => !punchedStaff.has(p.staff));
    const rows = recs.map((r) => {
      const planned = plans.find((p) => p.staff === r.staff);
      let tm;
      if (!r.in) tm = '<span class="badge warn">出勤未打刻</span>';
      else tm = `<span class="times">${hm(r.in)} – ${r.out ? hm(r.out) : ''}</span>${r.out ? '' : ' <span class="badge warn">退勤未打刻</span>'}${r.capped ? ` <span class="badge mute" title="${wageEndLabel(r.store)}以降は時間給なし">${wageEndLabel(r.store)}で時給停止</span>` : ''}`;
      return `<button class="srow" data-act="edit" data-id="${r.id}">
        <div class="c-nm nm"><span>${esc(r.staff || '（未選択）')}</span>${r.personal ? `<span class="badge mute" title="個人の計上">通常${yen(r.normal)}${r.late ? '・開店後' + yen(r.late) : ''}${r.champagne ? '・シャンパン' + yen(r.champagne) : ''}・${nz(r.guests)}人</span>` : ''}${r.holder ? '<span class="badge ok">計上担当</span>' : ''}${r.manual ? '<span class="badge mute">手入力</span>' : ''}${r.edited ? '<span class="badge mute">修正済</span>' : ''}${planned ? '' : '<span class="badge mute">予定外</span>'}</div>
        <div class="c-tm">${tm}</div>
        <div class="c-h r">${hrs(r.hours)}</div>
        <div class="c-wage r">${r.rate ? yen(r.wage) : '<span class="badge warn">時給未設定</span>'}</div>
        <div class="c-back r">${yen(backOf(r))}</div>
        <div class="c-pay r"><b>${yen(r.pay)}</b></div>
        <svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg>
      </button>`;
    }).join('') + noShow.map((p) => `<div class="srow" style="cursor:default">
        <div class="c-nm nm"><span>${esc(p.staff)}</span><span class="badge ${state.day < businessToday() ? 'bad' : 'mute'}">${state.day < businessToday() ? '予定・未出勤' : '出勤予定'}</span></div>
        <div class="c-tm times">${esc(p.start || '')}${p.end ? ' – ' + esc(p.end) : ''}</div>
        <div class="c-h"></div><div class="c-wage"></div><div class="c-back"></div><div class="c-pay"></div><span></span></div>`).join('');

    const staffCard = `<div class="card">
      <div class="card-h"><h3>スタッフ</h3><span class="hint">${recs.length} 名出勤</span><span class="spacer"></span>${recs.length ? `<button class="btn sm" data-act="holder" data-store="${esc(st)}">計上担当を変更</button>` : ''}</div>
      ${recs.length || noShow.length ? `<div class="srow head"><div>スタッフ</div><div>出勤 – 退勤</div><div class="r">稼働</div><div class="r">時間給</div><div class="r">バック</div><div class="r">給料</div><span></span></div>${rows}` : '<div class="empty"><b>この日の打刻はありません</b>タイムカードで出勤するとここに表示されます</div>'}
    </div>`;

    const orderCard = `<div class="card">
      <div class="card-h"><h3>デジタルメニューの会計</h3><span class="hint">${orders.length} 件</span></div>
      <div class="card-b">${orders.length ? `<dl class="kv">
        <dt>通常売上</dt><dd>${yen(os.normal)}</dd>
        <dt>開店時間以降売上</dt><dd>${yen(os.late)}</dd>
        <dt>シャンパン</dt><dd>${yen(os.champagne)}</dd>
        <dt>スタッフ割引</dt><dd>${yen(os.discount)}</dd>
        <dt>メダル</dt><dd>${os.medals} 枚</dd>
        <dt>ドリンクチケット</dt><dd>${os.tickets} 枚</dd>
        <div class="sep"></div>
        <dt>スタッフバック</dt><dd>−${yen(rs.back)}</dd>
        <dt><b>日次売上</b></dt><dd>${yen(net)}</dd>
        <div class="sep"></div>
        <dt>客数</dt><dd>${os.guests} 人</dd>
        <dt>客単価</dt><dd>${os.guests ? yen(os.gross / os.guests) : '—'}</dd>
      </dl>` : '<div class="hint">この日の会計はまだありません</div>'}</div>
    </div>`;

    return note + tiles + `<div class="grid2">${staffCard}${orderCard}</div>`;
  }

  // ---------- edit sheet（打刻・レジ金の修正はこのアプリ内だけで保存） ----------
  const xBtn = '<button class="icon-btn x" data-act="close" aria-label="閉じる"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>';
  function openEdit(id) {
    const r = data().records.find((x) => x.id === id) || (allData() && allData().records.find((x) => x.id === id));
    if (!r) return;
    openSheet(`
      <div class="sh-h"><div><h2>${esc(r.staff || '')}</h2><div class="sub">${esc(r.store || '')} ・ ${dayLabel(r.date)}(${WD[weekday(r.date)]})${r.holder ? ' ・ 計上担当' : ''}</div></div>${xBtn}</div>
      <div class="sh-b">
        <div class="grp-h">打刻</div>
        <div class="row2 dt">
          <div class="fld"><label for="f-in">出勤</label><input id="f-in" type="datetime-local" value="${toLocalInput(r.in)}" data-live="time"></div>
          <div class="fld"><label for="f-out">退勤</label><input id="f-out" type="datetime-local" value="${toLocalInput(r.out)}" data-live="time"></div>
        </div>
        <div class="row2">
          <div class="fld"><div class="aux"><label for="f-hours">稼働時間（h）</label><button type="button" class="linkbtn" data-act="calchours">打刻から計算</button></div><input id="f-hours" type="number" inputmode="decimal" step="0.25" min="0" value="${r.hours == null ? '' : r.hours}" data-live="hours" data-rate="${r.rate || 0}" data-back="${backOf(r)}" data-store="${esc(r.store)}" data-date="${r.date}"></div>
          <div class="fld"><label for="f-cash">スタート/レジ金</label><input id="f-cash" type="number" inputmode="numeric" step="1" value="${r.cash == null ? '' : r.cash}"></div>
        </div>
        <dl class="kv" style="margin-top:4px">
          <dt>時間給（${r.rate ? yen(r.rate) + '/h' : '時給未設定'}・${wageEndLabel(r.store)}で停止）</dt><dd id="lv-wage">${yen(r.wage)}</dd>
          ${r.personal ? `<dt class="hint" style="grid-column:1/-1">個人の計上：通常 ${yen(r.normal)}・開店後 ${yen(r.late)}・シャンパン ${yen(r.champagne)}・メダル ${nz(r.medals)}枚・${nz(r.guests)}人（バックは本人の売上から）</dt>` : r.backSplit > 1 ? `<dt class="hint" style="grid-column:1/-1">バックはこの日の${r.backSplit}人で均等に割っています</dt>` : ''}
          <dt>通常バック 10% / 開店後バック 50%</dt><dd>${yen(r.normalBack)} / ${yen(r.lateBack)}</dd>
          <dt>シャンパンバック 20% / メダル ¥50</dt><dd>${yen(r.champagneBack)} / ${yen(r.medalBack)}</dd>
          <div class="sep"></div>
          <dt><b>給料</b></dt><dd id="lv-pay">${yen(r.pay)}</dd>
        </dl>
        <div class="hint">修正はこのアプリの中だけに保存され、タイムカード側の記録は変わりません。${r.edited ? '<button class="linkbtn" data-act="resetov" data-id="' + r.id + '">修正を取り消してタイムカードの値に戻す</button>' : ''}</div>
      </div>
      <div class="sh-f"><button class="btn danger" data-act="delshift" data-id="${r.id}" style="margin-right:auto">このシフトを削除</button><button class="btn" data-act="close">キャンセル</button><button class="btn primary" data-act="save" data-id="${r.id}">保存</button></div>`);
  }

  // シフト（出勤）を後から削除：手入力の出勤は消す。打刻はタイムカードに残したまま、このアプリの集計から外す（あとで元に戻せる）
  async function delShift(id) {
    const r = data().records.find((x) => x.id === id) || (allData() && allData().records.find((x) => x.id === id));
    if (!r) return;
    if (!confirm(`${r.staff}（${r.store}・${dayLabel(r.date)}）のシフトを削除しますか？${r.manual ? '' : '\nタイムカードの記録はそのまま残り、このアプリの集計から外れます。'}`)) return;
    try {
      if (r.manual) await api('manualDelete', { store: r.store, date: r.date, id }, true);
      else await api('override', { store: r.store, date: r.date, id, patch: { deleted: true } }, true);
      if ($('#actual')) { await afterActual(r.date, 'シフトを削除しました'); return; } // 日付の実績入力から消したときは、その画面に戻る
      closeSheet(); toast('シフトを削除しました');
      for (const k of Object.keys(state.cache)) if (k.startsWith(currentYm() + '|')) delete state.cache[k];
      await load(true);
    } catch (e) { toast(e.message); }
  }
  async function undelShift(id, st, ds) {
    try { await api('override', { store: st, date: ds, id, patch: { deleted: false } }, true); await afterActual(ds, 'シフトを元に戻しました'); }
    catch (e) { toast(e.message); }
  }

  async function saveEdit(id) {
    const r = data().records.find((x) => x.id === id) || (allData() && allData().records.find((x) => x.id === id));
    const v = (k) => { const el = $('#f-' + k); return el.value === '' ? null : Number(el.value); };
    const patch = {};
    for (const k of ['hours', 'cash']) { const nv = v(k); if (nv !== r[k]) patch[k] = nv; }
    if (toLocalInput(r.in) !== $('#f-in').value) patch.in = fromLocalInput($('#f-in').value);
    if (toLocalInput(r.out) !== $('#f-out').value) patch.out = fromLocalInput($('#f-out').value);
    if (!Object.keys(patch).length) { closeSheet(); return; }
    const btn = $('[data-act="save"]'); btn.disabled = true; btn.textContent = '保存中…';
    try {
      await api('override', { store: r.store, date: r.date, id, patch }, true);
      closeSheet(); toast('保存しました'); await load(true);
    } catch (e) { btn.disabled = false; btn.textContent = '保存'; toast(e.message); }
  }
  async function resetOverride(id) {
    const r = data().records.find((x) => x.id === id);
    if (!r || !confirm('修正を取り消して、タイムカードの値に戻しますか？')) return;
    try { await api('override', { store: r.store, date: r.date, id, reset: true }, true); closeSheet(); toast('元に戻しました'); await load(true); }
    catch (e) { toast(e.message); }
  }

  function calcHours() {
    const a = $('#f-in').value, b = $('#f-out').value;
    if (!a || !b) { toast('出勤と退勤を入力してください'); return; }
    const h = capHours(a, b);
    if (h < 0) { toast('退勤が出勤より前になっています'); return; }
    $('#f-hours').value = Math.round(h * 100) / 100;
    livePreview();
  }
  // 出勤〜退勤の時間（時間給の停止時刻を過ぎた分は数えない）
  function capHours(a, b) {
    const el = $('#f-hours'), st = el && el.dataset.store, d = el && el.dataset.date;
    const s = new Date(fromLocalInput(a)), e = new Date(fromLocalInput(b));
    let end = e;
    if (WAGE_END[st] && d) { const lim = new Date(`${addDays(d, 1)}T${WAGE_END[st]}:00+09:00`); if (end > lim) end = lim; }
    if (e < s) return -1;
    return Math.max(0, (end - s) / 3600e3);
  }
  // 編集中に稼働時間から時間給・給料をその場で再計算して表示
  function livePreview() {
    const el = $('#f-hours'); if (!el) return;
    const h = el.value === '' ? 0 : Number(el.value) || 0;
    const rate = Number(el.dataset.rate) || 0, back = Number(el.dataset.back) || 0;
    const w = Math.round(h * rate);
    if ($('#lv-wage')) $('#lv-wage').textContent = rate ? yen(w) : '—';
    if ($('#lv-pay')) $('#lv-pay').textContent = yen(w + back);
  }
  document.addEventListener('input', (e) => {
    const k = e.target.dataset && e.target.dataset.live;
    if (k === 'hours') livePreview();
    // 出勤・退勤を変えたら稼働時間も自動で計算し直す
    if (k === 'time') {
      const a = $('#f-in').value, b = $('#f-out').value;
      if (a && b) { const h = capHours(a, b); if (h >= 0) { $('#f-hours').value = Math.round(h * 100) / 100; livePreview(); } }
    }
  });

  // 計上担当（売上とバックが付くスタッフ）
  function openHolder(st) {
    const recs = data().records.filter((r) => r.store === st && r.date === state.day);
    const cur = recs.find((r) => r.holder);
    openSheet(`
      <div class="sh-h"><div><h2>計上担当</h2><div class="sub">${esc(st)} ・ ${dayLabel(state.day)}(${WD[weekday(state.day)]})</div></div>${xBtn}</div>
      <div class="sh-b">
        <div class="hint">その日の売上と、通常10%・開店後50%・シャンパン20%・メダル¥50 のバックが付くスタッフです。通常はタイムカードの日締め代表（なければ最初に出勤した人）が自動で選ばれます。</div>
        <div class="chips">${recs.map((r) => `<button class="chip-sel ${cur && cur.id === r.id ? 'on' : ''}" data-act="setholder" data-store="${esc(st)}" data-v="${esc(r.staff)}">${esc(r.staff)}</button>`).join('')}</div>
        <button class="linkbtn" data-act="setholder" data-store="${esc(st)}" data-v="">自動で選ぶ（手動指定を解除）</button>
      </div>`);
  }
  async function setHolder(st, staff) {
    try { await api('holder', { store: st, date: state.day, staff: staff || null }, true); closeSheet(); toast(staff ? `${staff} を計上担当にしました` : '自動に戻しました'); await load(true); }
    catch (e) { toast(e.message); }
  }

  // ---------- shift calendar ----------
  // その日にどちらかの店舗でタイムカードの打刻があるか（予定を上書きするため）
  function punchedAny(ds, staff) {
    const src = [...data().records, ...((allData() && allData().records) || [])];
    return src.some((r) => r.date === ds && r.staff === staff);
  }
  function viewShift() {
    const d = data();
    if (state.store !== 'all' && !allData() && state.allLoading !== currentYm()) { // 1店舗表示でも、もう一方の店舗の打刻で予定を上書きできるように
      state.allLoading = currentYm();
      ensureAll().then(() => { if (state.tab === 'shift') render(); }).catch(() => {});
    }
    const { from, days } = monthRange(state.month);
    const first = weekday(from);
    const today = businessToday();
    const stores = storesInView();
    let cells = WD.map((w, i) => `<div class="wd ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${w}</div>`).join('');
    for (let i = 0; i < first; i++) cells += '<div class="cell out"></div>';
    for (let day = 1; day <= days; day++) {
      const ds = `${state.month}-${pad(day)}`;
      const wd = weekday(ds);
      const chips = [];
      for (const st of stores) {
        const plans = d.plans.filter((p) => p.date === ds && p.store === st);
        const recs = d.records.filter((r) => r.date === ds && r.store === st);
        const sd = state.store === 'all' ? `<span class="sd" style="background:${STORE_VAR[st]}"></span>` : '';
        // タイムカードの打刻がある人は、予定をその打刻で上書きして表示
        for (const p of plans) {
          if (punchedAny(ds, p.staff)) continue; // 別の店舗で打刻した場合も予定は上書き
          chips.push(`<span class="chip plan" title="登録済みのシフト">${sd}${esc(p.staff)}<span class="t">${esc(p.start || '')}</span></span>`);
        }
        for (const r of recs) chips.push(`<span class="chip">${sd}${esc(r.staff || '?')}<span class="t">${r.in ? hm(r.in) : ''}</span></span>`);
      }
      cells += `<button class="cell ${ds === today ? 'today' : ''} ${wd === 0 ? 'sun' : wd === 6 ? 'sat' : ''}" data-act="dayplan" data-date="${ds}"><div class="d"><span>${day}</span></div>${chips.join('')}</button>`;
    }
    const tail = (first + days) % 7;
    if (tail) for (let i = tail; i < 7; i++) cells += '<div class="cell out"></div>';
    const warn = '';
    return warn + `<div class="cal">${cells}</div>
      <div class="legend"><span class="chip plan">登録済みのシフト</span><span class="chip">出勤（タイムカード）</span><span>打刻があればシフトを打刻の時間で上書き ／ 日付をタップして編集</span></div>`;
  }

  let planDraft = null;
  function openDayPlan(ds) {
    const d = data();
    const stores = storesInView();
    const recs = d.records.filter((r) => r.date === ds && stores.includes(r.store));
    // タイムカードで打刻した人のシフトは「登録済みのシフト」から外す
    const plans = d.plans.filter((p) => p.date === ds && stores.includes(p.store) && !punchedAny(ds, p.staff));
    planDraft = planDraft && planDraft.keep ? planDraft : { staff: [], start: DEFAULT_START[stores[0]] || '21:00', end: DEFAULT_END[stores[0]] || '', store: stores[0], repeat: 1, startEdited: false };
    planDraft.date = ds; planDraft.keep = false;
    const list = plans.length ? `<div class="plist">${plans.map((p) => {
      const r = recs.find((x) => x.staff === p.staff && x.store === p.store); // 打刻があれば打刻の時間で上書き
      const tm = r ? `${r.in ? hm(r.in) : ''}${r.out ? '–' + hm(r.out) : ''}` : `${esc(p.start || '')}${p.end ? '–' + esc(p.end) : ''}`;
      return `<div class="pi plan">${state.store === 'all' ? `<span class="dot" style="background:${STORE_VAR[p.store]}"></span>` : ''}<b>${esc(p.staff)}</b><span class="t">${tm}</span>${p.memo ? `<span class="hint">${esc(p.memo)}</span>` : ''}
        <button class="del" data-act="delplan" data-id="${p.id}" aria-label="${esc(p.staff)}の予定を削除"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg></button></div>`;
    }).join('')}</div>` : '<div class="hint">この日のシフトはまだありません</div>';
    openSheet(`
      <div class="sh-h"><div><h2>${dayLabel(ds)}(${WD[weekday(ds)]}) のシフト</h2><div class="sub">${ds <= businessToday() ? '藤井寺店・恵我之荘店' : state.store === 'all' ? '全店' : esc(state.store)}</div></div>
        <button class="icon-btn x" data-act="close" aria-label="閉じる"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
      <div class="sh-b">
        ${plans.length || ds >= businessToday() ? `<div class="grp-h">登録済みのシフト</div>${list}` : ''}
        ${ds < businessToday() ? '' : `<div class="grp-h" style="margin-top:10px">予定を追加</div>${planForm()}`}
        ${ds <= businessToday() ? `<div id="actual">${actualSection(ds)}</div>` : ''}
      </div>
      <div class="sh-f"><button class="btn" data-act="close">閉じる</button>${ds < businessToday() ? '' : '<button class="btn primary" data-act="saveplan">予定を追加する</button>'}</div>`);
    if (ds <= businessToday() && !allData()) ensureAll().then(() => { const el = $('#actual'); if (el) el.innerHTML = actualSection(ds); });
  }
  // ---------- 実績を後から入力（出勤・計上）：2店舗まとめて ----------
  const allKey = () => currentYm() + '|all';
  const allData = () => state.cache[allKey()];
  async function ensureAll(force) {
    if (!force && allData()) return;
    const j = await api('data', { month: currentYm(), store: 'all' });
    state.cache[allKey()] = { records: j.records, orders: j.orders, excluded: j.excluded || [], removed: j.removed || [], plans: j.plans, errors: j.errors || [], kv: j.kv, startDate: j.startDate || '', at: Date.now() };
  }
  function actualSection(ds) {
    const d = allData();
    if (!d) return '<div class="grp-h" style="margin-top:10px">実績（後から入力）</div><div class="hint">読み込み中…</div>';
    const sd = d.startDate;
    const staffList = state.meta.staff.length ? state.meta.staff : [];
    const del = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>';
    const block = (st, i) => {
      const mine = d.records.filter((r) => r.store === st && r.date === ds);
      const gone = (d.removed || []).filter((r) => r.store === st && r.date === ds);
      const allO = [...d.orders, ...(d.excluded || [])];
      const menu = allO.filter((o) => o.store === st && o.date === ds && !o.manual);
      const menuSum = sumOrders(menu);
      const ms = allO.find((o) => o.store === st && o.date === ds && o.manual) || {};
      // 手入力がなければデジタルメニューの合計を初期値に（保存するとこの値で置き換え）
      const v = (k) => (ms.id ? nz(ms[k]) : nz(menuSum[k]));
      const hasPer = !!(ms.per && Object.keys(ms.per).length);
      return `<div class="act-store ${hasPer ? 'per' : ''}" id="act-${i}">
        <div class="act-h"><span class="dot" style="background:${STORE_VAR[st]}"></span><b>${st}</b></div>
        <div class="fld"><label>出勤</label>
          ${mine.length ? `<div class="plist">${mine.map((r) => `<div class="pi"><b>${esc(r.staff)}</b><span class="t">${r.in ? hm(r.in) : '—'}–${r.out ? hm(r.out) : ''}</span>${r.manual ? '<span class="badge mute">手入力</span>' : '<span class="badge ok">打刻</span>'}
            <button class="linkbtn" data-act="edit" data-id="${r.id}" style="margin-left:auto">修正</button>
            ${r.manual ? `<button class="del" data-act="delman" data-id="${r.id}" data-store="${st}" data-date="${ds}" aria-label="削除">${del}</button>` : `<button class="del" data-act="delshift" data-id="${r.id}" aria-label="削除">${del}</button>`}</div>`).join('')}</div>` : '<div class="hint">出勤なし</div>'}
          ${gone.length ? `<div class="plist" style="margin-top:6px">${gone.map((r) => `<div class="pi gone"><b>${esc(r.staff)}</b><span class="t">${r.in ? hm(r.in) : '—'}–${r.out ? hm(r.out) : ''}</span><span class="badge mute">削除済み</span><button class="linkbtn" data-act="undelshift" data-id="${r.id}" data-store="${st}" data-date="${ds}" style="margin-left:auto">元に戻す</button></div>`).join('')}</div>` : ''}
        </div>
        <div class="row3 act-att">
          <div class="fld"><label for="a-staff-${i}">スタッフ</label><select id="a-staff-${i}">${staffList.map((x) => `<option ${x === DEFAULT_STAFF ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select></div>
          <div class="fld"><label for="a-in-${i}">出勤</label><input id="a-in-${i}" type="time" value="${DEFAULT_START[st] || '21:00'}"></div>
          <div class="fld"><label for="a-out-${i}">退勤</label><input id="a-out-${i}" type="time" value="${DEFAULT_END[st] || ''}"></div>
        </div>
        <div><button class="btn sm" data-act="addman" data-store="${st}" data-i="${i}" data-date="${ds}">＋ 出勤を追加</button></div>
        ${!mine.length && (menu.length || ms.id) ? '<div class="hint" style="color:var(--warn)">出勤がないため、この店舗の売上は集計されていません。出勤を追加すると反映されます</div>' : ''}
        <div class="fld" style="margin-top:4px"><label>計上（手入力）</label>
          ${menu.length ? `<div class="hint">デジタルメニューの会計 ${menu.length}件（通常 ${yen(menuSum.normal)}・開店後 ${yen(menuSum.late)}・シャンパン ${yen(menuSum.champagne)}）${ms.id ? '<b>の代わりに、下の金額で計上中</b>' : 'の合計を表示中。直して保存すると、この金額で置き換えます'}</div>` : ''}</div>
        ${mine.length ? `<label class="per-tg"><input type="checkbox" id="per-on-${i}" data-was="${hasPer ? 1 : 0}" ${hasPer ? 'checked' : ''}> 個人ごとに入力する<span class="hint">（バックは本人の売上から計算）</span></label>` : ''}
        <div class="row3 tot">
          ${MS_FIELDS.map(([k, l]) => `<div class="fld"><label for="m-${k}-${i}">${l}</label><input id="m-${k}-${i}" type="number" inputmode="numeric" min="0" value="${v(k)}" data-orig="${v(k)}" data-has="${ms.id ? 1 : 0}"></div>`).join('')}
        </div>
        <div class="perbox">${mine.map((r) => { const pv = (k) => nz(((ms.per || {})[r.staff] || {})[k]); return `<div class="per-p"><b>${esc(r.staff)}</b><div class="row3">
          ${MS_FIELDS.map(([k, l]) => `<div class="fld"><label>${l}</label><input type="number" inputmode="numeric" min="0" value="${pv(k)}" data-orig="${pv(k)}" data-per="${i}" data-staff="${esc(r.staff)}" data-k="${k}"></div>`).join('')}
        </div></div>`; }).join('')}</div>
      </div>`;
    };
    return `<div class="grp-h" style="margin-top:10px">実績（後から入力）</div>
      ${sd && ds < sd ? `<div class="recon ng" style="margin:0"><div>この日は集計開始日（${dayLabel(sd)}）より前のため、入力しても売上・給与には出ません。設定タブで集計開始日を変更してください。</div></div>` : ''}
      <div class="act-grid">${STORES.map(block).join('')}</div>
      <div><button class="btn primary" data-act="savems" data-date="${ds}">2店舗の計上を保存</button> <span class="hint">空欄は0として保存。変更していない店舗は保存しません（すべて0で保存するとデジタルメニューの会計に戻ります）</span></div>`;
  }
  const hmToIso = (ds, t) => (t ? `${ds}T${t}:00+09:00` : null);
  async function afterActual(ds, msg) {
    toast(msg);
    for (const k of Object.keys(state.cache)) if (k.startsWith(currentYm() + '|')) delete state.cache[k];
    await ensureAll(true); await load(true);
    planDraft.keep = true; openDayPlan(ds);
  }
  async function addManual(ds, st, i) {
    const staff = $('#a-staff-' + i).value, tin = $('#a-in-' + i).value, tout = $('#a-out-' + i).value;
    if (!staff || !tin) { toast('スタッフと出勤時刻を入れてください'); return; }
    const inIso = hmToIso(ds, tin);
    let outIso = hmToIso(ds, tout);
    if (outIso && tout <= tin) outIso = hmToIso(addDays(ds, 1), tout); // 日付をまたぐ退勤
    try { await api('manualAdd', { store: st, date: ds, staff, in: inIso, out: outIso }, true); await afterActual(ds, `${st}：${staff} の出勤を追加しました`); }
    catch (e) { toast(e.message); }
  }
  async function delManual(id, st, ds) {
    if (!confirm('手入力した出勤を削除しますか？')) return;
    try { await api('manualDelete', { store: st, date: ds, id }, true); await afterActual(ds, '削除しました'); }
    catch (e) { toast(e.message); }
  }
  async function saveManualSales(ds) {
    try {
      for (let i = 0; i < STORES.length; i++) {
        const ks = ['normal', 'late', 'champagne', 'guests', 'medals', 'discount'];
        const sales = {}; let changed = false;
        const cb = $(`#per-on-${i}`); const perOn = !!(cb && cb.checked);
        if (cb && String(perOn ? 1 : 0) !== cb.dataset.was) changed = true; // 入力のしかたを切り替えた
        let per = null;
        if (perOn) {
          per = {};
          document.querySelectorAll(`[data-per="${i}"]`).forEach((el) => {
            const p = (per[el.dataset.staff] = per[el.dataset.staff] || {});
            p[el.dataset.k] = Number(el.value) || 0;
            if (p[el.dataset.k] !== Number(el.dataset.orig)) changed = true;
          });
          for (const k of ks) sales[k] = Object.values(per).reduce((a, p) => a + (p[k] || 0), 0);
        } else {
          for (const k of ks) { const el = $(`#m-${k}-${i}`); sales[k] = Number(el.value) || 0; if (sales[k] !== Number(el.dataset.orig)) changed = true; }
        }
        if (!changed) continue; // 触っていない店舗はそのまま
        await api('manualSales', { store: STORES[i], date: ds, sales, per }, true);
      }
      await afterActual(ds, '2店舗の計上を保存しました');
    } catch (e) { toast(e.message); }
  }

  function planForm() {
    const pd = planDraft;
    const staffList = state.meta.staff.length ? state.meta.staff : [];
    return `
      ${state.store === 'all' ? `<div class="fld"><label>店舗</label><div class="chips">${STORES.map((s) => `<button type="button" class="chip-sel ${pd.store === s ? 'on' : ''}" data-act="pstore" data-v="${s}">${s}</button>`).join('')}</div></div>` : ''}
      <div class="fld"><label>スタッフ（複数選択可）</label><div class="chips">${staffList.map((s) => `<button type="button" class="chip-sel ${pd.staff.includes(s) ? 'on' : ''}" data-act="pstaff" data-v="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>
      <div class="row3">
        <div class="fld"><label for="p-start">開始</label><input id="p-start" type="time" value="${pd.start}" oninput="this.dataset.edited='1'"></div>
        <div class="fld"><label for="p-end">終了</label><input id="p-end" type="time" value="${pd.end}" oninput="this.dataset.edited='1'"></div>
        <div class="fld"><label for="p-rep">繰り返し</label><select id="p-rep">${[1, 2, 3, 4, 5].map((n) => `<option value="${n}" ${pd.repeat === n ? 'selected' : ''}>${n === 1 ? 'この日だけ' : `毎週 ${n}回`}</option>`).join('')}</select></div>
      </div>
      <div class="fld"><label for="p-memo">メモ（任意）</label><input id="p-memo" type="text" placeholder="例：イベント対応" value=""></div>`;
  }
  async function savePlan() {
    const pd = planDraft;
    pd.start = $('#p-start').value; pd.end = $('#p-end').value; pd.repeat = Number($('#p-rep').value);
    const memo = $('#p-memo').value.trim();
    if (!pd.staff.length) { toast('スタッフを選んでください'); return; }
    const store = state.store === 'all' ? pd.store : state.store;
    const items = [];
    for (let w = 0; w < pd.repeat; w++) for (const s of pd.staff) items.push({ staff: s, store, date: addDays(pd.date, 7 * w), start: pd.start, end: pd.end, memo });
    const btn = $('[data-act="saveplan"]'); btn.disabled = true; btn.textContent = '登録中…';
    try {
      const j = await api('planAdd', { items }, true);
      // 同じ月のキャッシュに入れる（他月分は次回読み込みで取得）
      for (const key of Object.keys(state.cache)) {
        const [ym, st] = key.split('|');
        for (const p of j.plans) if (monthOf(p.date) === ym && (st === 'all' || st === p.store)) state.cache[key].plans.push(p);
      }
      toast(`${j.plans.length} 件の予定を追加しました`);
      pd.staff = []; render(); openDayPlan(pd.date);
    } catch (e) { btn.disabled = false; btn.textContent = '追加する'; toast(e.message); }
  }
  async function delPlan(id) {
    const p = data().plans.find((x) => x.id === id);
    if (!p || !confirm(`${p.staff} の ${dayLabel(p.date)} の予定を削除しますか？`)) return;
    try {
      await api('planDelete', { id, date: p.date }, true);
      for (const c of Object.values(state.cache)) c.plans = c.plans.filter((x) => x.id !== id);
      toast('削除しました'); render(); planDraft.keep = true; openDayPlan(p.date);
    } catch (e) { toast(e.message); }
  }

  // ---------- payroll ----------
  function viewPay() {
    const d = data();
    const recs = d.records.filter((r) => storesInView().includes(r.store));
    const by = {};
    for (const r of recs) {
      const k = r.staff || '（未選択）';
      (by[k] = by[k] || []).push(r);
    }
    // 出勤がなかったスタッフも含めて全員を表示（並びはデジタルメニューのスタッフ順）
    const order = state.meta.staff || [];
    const names = [...order, ...Object.keys(by).filter((n) => !order.includes(n))];
    for (const n of names) by[n] = by[n] || [];
    if (!names.length) return '<div class="card"><div class="empty"><b>スタッフが登録されていません</b></div></div>';
    const agg = (rs) => {
      const s = { days: new Set(rs.map((r) => r.date + r.store)).size, hours: 0, wage: 0, nb: 0, lb: 0, cb: 0, mb: 0, pay: 0, open: 0 };
      for (const r of rs) { s.hours += nz(r.hours); s.wage += nz(r.wage); s.nb += nz(r.normalBack); s.lb += nz(r.lateBack); s.cb += nz(r.champagneBack); s.mb += nz(r.medalBack); s.pay += nz(r.pay); if (r.in && !r.out) s.open++; }
      return s;
    };
    const tot = agg(recs);
    tot.days = names.reduce((a, n) => a + agg(by[n]).days, 0);
    const rowsHtml = names.map((n) => {
      const rs = by[n].slice().sort((a, b) => a.date.localeCompare(b.date));
      const s = agg(rs);
      const open = state.openStaff[n] && rs.length;
      const sub = open ? rs.map((r) => `<tr class="sub" data-act="edit" data-id="${r.id}" title="タップで打刻・稼働時間を修正"><td>${dayLabel(r.date)}(${WD[weekday(r.date)]}) ${state.store === 'all' ? `<span class="dot" style="background:${STORE_VAR[r.store]}"></span>` : ''} ${r.in ? hm(r.in) : ''}–${r.out ? hm(r.out) : '<span class="badge warn">退勤なし</span>'}</td><td></td><td>${hrs(r.hours)}</td><td>${yen(r.wage)}</td><td>${yen(r.normalBack)}</td><td>${yen(r.lateBack)}</td><td>${yen(r.champagneBack)}</td><td>${yen(r.medalBack)}</td><td class="strong">${yen(r.pay)}</td></tr>`).join('') : '';
      return `<tr class="main${rs.length ? '' : ' none'}" data-act="togglestaff" data-v="${esc(n)}"><td><span class="nmcell">${open ? '▾' : '▸'} ${esc(n)} ${s.open ? `<span class="badge warn">退勤なし ${s.open}</span>` : ''}</span></td><td>${s.days}日</td><td>${hrs(s.hours)}</td><td>${yen(s.wage)}</td><td>${yen(s.nb)}</td><td>${yen(s.lb)}</td><td>${yen(s.cb)}</td><td>${yen(s.mb)}</td><td class="strong">${yen(s.pay)}</td></tr>${sub}`;
    }).join('');
    const sales = netSales(recs, d.orders.filter((o) => storesInView().includes(o.store)));
    return `<div class="tiles">
        <div class="tile hero"><div class="k">給料合計</div><div class="v">${yen(tot.pay)}</div><div class="s">${names.filter((n) => by[n].length).length} 名出勤 ・ 稼働 ${hrs(tot.hours)}</div></div>
        <div class="tile"><div class="k">時間給 計</div><div class="v">${yen(tot.wage)}</div></div>
        <div class="tile"><div class="k">バック 計</div><div class="v">${yen(tot.nb + tot.lb + tot.cb + tot.mb)}</div></div>
        <div class="tile"><div class="k">人件費率</div><div class="v">${sales ? Math.round((tot.pay / sales) * 1000) / 10 + '<small>%</small>' : '—'}</div><div class="s">売上 ${yen(sales)}</div></div>
      </div>
      ${staffPerf(names, by, d.orders.filter((o) => storesInView().includes(o.store)))}
      <div class="card"><div class="tbl-wrap"><table class="tbl">
        <thead><tr><th>スタッフ</th><th>出勤</th><th>稼働</th><th>時間給</th><th>通常バック</th><th>開店後バック</th><th>シャンパンバック</th><th>メダルバック</th><th>給料</th></tr></thead>
        <tbody>${rowsHtml}<tr class="total"><td>合計</td><td>延べ${tot.days}日</td><td>${hrs(tot.hours)}</td><td>${yen(tot.wage)}</td><td>${yen(tot.nb)}</td><td>${yen(tot.lb)}</td><td>${yen(tot.cb)}</td><td>${yen(tot.mb)}</td><td>${yen(tot.pay)}</td></tr></tbody>
      </table></div></div>
      <p class="hint" style="margin-top:10px">時間給＝稼働時間×時給（設定タブ）、バックは計上担当に 通常10%・開店後50%・シャンパン20%・メダル¥50。行をタップすると日別の内訳、日別の行をタップすると稼働時間の修正ができます。</p>`;
  }

  // ---------- スタッフ別の効率（誰が一番利益を出しているか） ----------
  // 会計にはスタッフ名が入らないため、出勤した日の店舗の会計を「その日の出勤人数」で均等に割って各スタッフに振り分ける。
  // 利益 = 振り分けた売上 − そのスタッフの人件費（時間給＋バック）。出勤日数の違いをならすため「1日あたり利益」で順位付け。
  function staffPerf(names, by, orders) {
    const crew = {};
    for (const n of names) for (const r of by[n]) { const k = r.store + '|' + r.date; (crew[k] = crew[k] || new Set()).add(n); }
    const dayTot = {};
    for (const o of orders) { const k = o.store + '|' + o.date; const t = (dayTot[k] = dayTot[k] || { g: 0, s: 0 }); t.g += nz(o.guests); t.s += nz(o.normal) + nz(o.late) + nz(o.champagne); }
    const rows = names.map((n) => {
      const days = new Set(by[n].map((r) => r.store + '|' + r.date));
      let g = 0, sales = 0;
      for (const k of days) {
        // 個人ごとに計上した日は本人の実績、それ以外は出勤人数で均等に割る
        const own = by[n].filter((r) => r.store + '|' + r.date === k && r.personal);
        if (own.length) { for (const r of own) { g += nz(r.guests); sales += nz(r.normal) + nz(r.late) + nz(r.champagne); } continue; }
        const t = dayTot[k]; if (!t) continue; const c = crew[k] ? crew[k].size : 1; g += t.g / c; sales += t.s / c;
      }
      const pay = by[n].reduce((x, r) => x + nz(r.pay), 0);
      const d = days.size || 1;
      return { n, days: days.size, g, sales, pay, profit: sales - pay, ppd: (sales - pay) / d, spd: sales / d, gpd: g / d };
    }).filter((x) => x.days > 0).sort((a, b) => b.ppd - a.ppd);
    if (!rows.length) return '';
    const m = Math.max(1, ...rows.map((r) => Math.abs(r.ppd)));
    const r1 = (x) => Math.round(x * 10) / 10;
    return `<div class="card" style="margin-bottom:14px"><div class="card-h"><h3>スタッフ別の効率</h3><span class="spacer"></span><span class="hint">1日あたりの利益が多い順（利益 ＝ 売上 − 人件費）</span></div>
      <div class="eff">
        ${rows.map((r, i) => `<div class="eff-row ${i === 0 ? 'top' : ''}">
          <div class="eff-rank"><span>${i + 1}</span></div>
          <div class="eff-nm">${esc(r.n)}</div>
          <div class="eff-bar"><div class="pb-track"><i class="${r.ppd < 0 ? 'neg' : ''}" style="width:${Math.max(2, (Math.abs(r.ppd) / m) * 100)}%"></i></div><b class="${r.ppd < 0 ? 'negv' : ''}">${yen(r.ppd)}<small>/日</small></b></div>
          <div class="eff-stats">
            <span><em>出勤</em>${r.days}日</span>
            <span><em>接客</em>${r1(r.g)}人 <small>(${r1(r.gpd)}人/日)</small></span>
            <span><em>売上</em>${yen(r.sales)} <small>(${yen(r.spd)}/日)</small></span>
            <span><em>人件費</em>${yen(r.pay)}</span>
            <span><em>利益</em><b class="${r.profit < 0 ? 'negv' : ''}">${yen(r.profit)}</b></span>
          </div>
        </div>`).join('')}
      </div>
      <p class="hint" style="margin:0;padding:0 16px 14px">売上・接客数は、個人ごとに計上した日は本人の実績、それ以外の日は店舗の会計をその日の出勤人数で均等に割って振り分けています。</p></div>`;
  }

  // ---------- sales dashboard ----------
  let chartModel = null;
  function viewSales() {
    const d = data();
    const stores = storesInView();
    const { days } = monthRange(state.month);
    const recs = d.records.filter((r) => stores.includes(r.store));
    const orders = d.orders.filter((o) => stores.includes(o.store));
    const rs = sumRecords(recs), os = sumOrders(orders);
    const perDay = [];
    for (let i = 1; i <= days; i++) {
      const ds = `${state.month}-${pad(i)}`;
      const row = { date: ds };
      for (const st of stores) row[st] = sumOrders(orders.filter((o) => o.date === ds && o.store === st)).gross; // 粗利の「売上」と同じ（バック控除前）
      row.guests = orders.filter((o) => o.date === ds).reduce((a, o) => a + nz(o.guests), 0);
      perDay.push(row);
    }
    const openDays = new Set([...recs.map((r) => r.date + r.store), ...orders.map((o) => o.date + o.store)]).size;
    const salesAll = os.gross; // 粗利の「売上」と同じ（通常＋開店後＋シャンパン）
    chartModel = { perDay, stores };
    const gp = grossProfit(os, rs);

    const tiles = `<div class="tiles">
      <div class="tile hero"><div class="k">月間売上</div><div class="v">${yen(salesAll)}</div><div class="s">通常 ${yen(os.normal)} ・ 開店後 ${yen(os.late)} ・ シャンパン ${yen(os.champagne)}</div></div>
      <div class="tile"><div class="k">営業日数</div><div class="v">${openDays}<small>日</small></div><div class="s">平均日商 ${openDays ? yen(salesAll / openDays) : '—'}</div></div>
      <div class="tile"><div class="k">来店客数</div><div class="v">${os.guests}<small>人</small></div><div class="s">新規 ${os.newc} ・ リピート ${os.rep}</div></div>
      <div class="tile"><div class="k">客単価</div><div class="v">${os.guests ? yen((os.normal + os.late + os.champagne) / os.guests) : '—'}</div><div class="s">デジタル注文ベース</div></div>
      <div class="tile"><div class="k">人件費率</div><div class="v">${salesAll ? Math.round((rs.pay / salesAll) * 1000) / 10 + '<small>%</small>' : '—'}</div><div class="s">給料 ${yen(rs.pay)}</div></div>
      <div class="tile"><div class="k">ドリンクチケット</div><div class="v">${os.tickets}<small>枚</small></div><div class="s">使用枚数（売上には入りません）</div></div>
    </div>
    ${plCard(stores, os, rs)}
    ${salesCalendar(stores, recs, orders)}`;

    const legend = stores.length > 1 ? `<div class="lg">${stores.map((s) => `<span><span class="sw" style="background:${STORE_VAR[s]}"></span>${s}</span>`).join('')}</div>` : '';
    const chartCard = `<div class="card" style="margin-bottom:14px">
      <div class="card-h"><h3>日別売上${stores.length === 1 ? '（' + stores[0] + '）' : ''}</h3><span class="spacer"></span>${legend}<button class="linkbtn" data-act="toggletable">${state.showTable ? 'グラフで見る' : '表で見る'}</button></div>
      <div class="card-b">${state.showTable ? salesTable(perDay, stores) : `<div class="chart" id="chart">${chartSvg(perDay, stores)}</div>`}</div></div>`;

    const breakdown = `<div class="card"><div class="card-h"><h3>店舗別の内訳</h3></div><div class="tbl-wrap"><table class="tbl" style="min-width:640px">
      <thead><tr><th>店舗</th><th>売上</th><th>通常</th><th>開店後</th><th>シャンパン</th><th>割引</th><th>メダル</th><th>チケット</th><th>客数</th><th>人件費後</th><th>給料</th></tr></thead><tbody>
      ${stores.map((st) => { const a = sumRecords(recs.filter((r) => r.store === st)); const o = sumOrders(orders.filter((x) => x.store === st));
        return `<tr><td><span class="nmcell"><span class="dot" style="background:${STORE_VAR[st]}"></span>${st}</span></td><td class="strong">${yen(o.gross)}</td><td>${yen(o.normal)}</td><td>${yen(o.late)}</td><td>${yen(o.champagne)}</td><td>${yen(o.discount)}</td><td>${o.medals}枚</td><td>${o.tickets}枚</td><td>${o.guests}人</td><td>${yen(grossProfit(o, a).profit)}</td><td>${yen(a.pay)}</td></tr>`; }).join('')}
      </tbody></table></div></div>`;
    return tiles + chartCard + breakdown;
  }

  // PL（飲食店の損益）：売上 − 原価 ＝ 粗利 − 人件費 − 経費 ＝ 営業利益
  // 原価 ＝ 仕入れ額 ＋ 月初在庫 − 月末在庫（在庫は最安の値段で金額にする）
  function plCard(stores, os, rs) {
    const pct = (x) => (os.gross ? `${Math.round((x / os.gross) * 1000) / 10}%` : '—');
    const p = window.LotusInv ? window.LotusInv.plData(stores) : null;
    const head = `<div class="card plcard" style="margin-bottom:14px"><div class="card-h"><h3>PL <small class="hint" style="font-weight:500">損益</small></h3><span class="spacer"></span><span class="hint">売上 − 原価 ＝ 粗利 − 人件費 − 経費 ＝ 営業利益</span></div><div class="card-b"><div class="pl">`;
    const sales = `<div class="pl-row total"><span>売上 <small>通常＋開店後＋シャンパン</small></span><b>${yen(os.gross)}</b></div>`;
    const labor = `<div class="pl-row sub"><span>− 人件費 <small class="hint">L ${pct(rs.pay)}</small></span><b>−${yen(rs.pay)}</b></div>
        <div class="pl-row sub exp-d"><span>バック（通常10%・開店後50%・シャンパン20%・メダル¥50）</span><b>${yen(rs.back)}</b></div>
        <div class="pl-row sub exp-d"><span>時間給</span><b>${yen(rs.wage)}</b></div>`;
    if (!p) return head + sales + labor + '<div class="hint" style="padding:8px 0">原価・経費を読み込み中…</div></div></div></div>';
    const gross = os.gross - p.cost;
    const op = gross - rs.pay - p.expTotal;
    const fl = p.cost + rs.pay;
    const stockRows = p.useStock
      ? `<div class="pl-row sub exp-d"><span>＋ 月初の在庫</span><b>${yen(p.invStart)}</b></div><div class="pl-row sub exp-d"><span>− 月末の在庫${p.endIsNow ? '（今の在庫）' : ''}</span><b>${yen(p.invEnd)}</b></div>`
      : '<div class="pl-row sub exp-d"><span>在庫の増減：記録を始めた月のため計算なし</span><b></b></div>';
    return head + sales + `
        <div class="pl-row sub"><span>− 原価 <small class="hint">F ${pct(p.cost)}</small></span><b>−${yen(p.cost)}</b></div>
        <div class="pl-row sub exp-d"><span>仕入れ額（在庫タブの仕入れ記録）</span><b>${yen(p.buy)}</b></div>
        ${stockRows}
        <div class="pl-row total ${gross < 0 ? 'neg' : ''}"><span>粗利 <small>粗利率 ${pct(gross)}</small></span><b>${yen(gross)}</b></div>
        ${labor}
        <div class="pl-row sub"><span>− 経費 <button class="linkbtn" data-act="invexp">入力・変更</button></span><b>−${yen(p.expTotal)}</b></div>
        ${p.expLines.map(([l, x]) => `<div class="pl-row sub exp-d"><span>${l}</span><b>${yen(x)}</b></div>`).join('')}
        <div class="pl-row total net ${op < 0 ? 'neg' : ''}"><span>営業利益 <small>営業利益率 ${pct(op)}</small></span><b>${yen(op)}</b></div>
        <div class="pl-row sub fl ${os.gross && fl / os.gross > 0.6 ? 'over' : ''}"><span>FLコスト（原価＋人件費） <small class="hint">目安 売上の60%以内</small></span><b>${yen(fl)}（${pct(fl)}）</b></div>
        ${p.expNote ? `<div class="hint exp-h">${p.expNote}</div>` : ''}
        ${p.noPrice ? `<div class="hint exp-h">値段が未登録の商品（${p.noPrice}品）は在庫金額に入っていません</div>` : ''}
      </div></div></div>`;
  }

  // 売上 − 人件費（時間給＋バック）。カレンダーと店舗別の内訳で使う（原価・経費は含めない）
  function grossProfit(os, rs) {
    return { profit: os.gross - rs.pay };
  }

  // 売上カレンダー：日ごとの日次売上（バック控除後）と粗利。タップでその日の日次計上へ
  // カレンダー用：1円単位の正確な金額（スマホでは幅が狭いので ¥ 記号だけ隠す）
  const yenExact = (n) => `${n < 0 ? '−' : ''}<span class="yc">¥</span>${Math.abs(Math.round(n || 0)).toLocaleString('ja-JP')}`;
  function salesCalendar(stores, recs, orders) {
    const { from, days } = monthRange(state.month);
    const first = weekday(from), today = businessToday();
    const vals = [];
    for (let i = 1; i <= days; i++) {
      const ds = `${state.month}-${pad(i)}`;
      const r = recs.filter((x) => x.date === ds), o = orders.filter((x) => x.date === ds);
      const os = sumOrders(o);
      // 日次計上と同じ「日次売上（バック控除後）」＝ 通常＋開店後＋シャンパン − スタッフバック
      const daySales = (oo, rr) => sumOrders(oo).gross - sumRecords(rr).back;
      const per = stores.map((st) => [st, daySales(o.filter((x) => x.store === st), r.filter((x) => x.store === st))]);
      vals.push({ ds, net: daySales(o, r), gp: grossProfit(os, sumRecords(r)).profit, n: os.n, guests: os.guests, per, has: o.length > 0 || r.length > 0 });
    }
    const max = Math.max(1, ...vals.map((v) => v.net));
    let cells = WD.map((w, i) => `<div class="wd ${i === 0 ? 'sun' : i === 6 ? 'sat' : ''}">${w}</div>`).join('');
    for (let i = 0; i < first; i++) cells += '<div class="cell out"></div>';
    for (const v of vals) {
      const wd = weekday(v.ds), lv = v.net > 0 ? Math.max(0.12, v.net / max) : 0;
      cells += `<button class="cell scell ${v.ds === today ? 'today' : ''} ${wd === 0 ? 'sun' : wd === 6 ? 'sat' : ''}" data-act="gotoday" data-date="${v.ds}" style="--lv:${lv}">
        <div class="d"><span>${Number(v.ds.slice(8))}</span></div>
        ${v.has ? `<div class="sv" title="日次売上（バック控除後）">${yenExact(v.net)}</div><div class="sg">人件費後 ${yenExact(v.gp)}</div>
        ${stores.length > 1 ? `<div class="sp">${v.per.filter(([, x]) => x).map(([st, x]) => `<span><i style="background:${STORE_VAR[st]}"></i>${yenExact(x)}</span>`).join(' ')}</div>` : ''}
        <div class="sn">${v.n}件 ${v.guests}人</div>` : ''}
      </button>`;
    }
    const tail = (first + days) % 7;
    if (tail) for (let i = tail; i < 7; i++) cells += '<div class="cell out"></div>';
    return `<div class="card" style="margin-bottom:14px"><div class="card-h"><h3>売上カレンダー</h3><span class="spacer"></span><span class="hint">日次売上（バック控除後）・人件費後（売上−人件費） ／ タップでその日の日次計上へ</span></div>
      <div class="card-b"><div class="cal">${cells}</div></div></div>`;
  }

  function salesTable(perDay, stores) {
    return `<div class="tbl-wrap"><table class="tbl" style="min-width:${stores.length > 1 ? 420 : 300}px"><thead><tr><th>日付</th>${stores.map((s) => `<th>${s}</th>`).join('')}<th>客数</th></tr></thead><tbody>
      ${perDay.filter((r) => stores.some((s) => r[s]) || r.guests).map((r) => `<tr><td>${dayLabel(r.date)}(${WD[weekday(r.date)]})</td>${stores.map((s) => `<td>${yen(r[s])}</td>`).join('')}<td>${r.guests}人</td></tr>`).join('') || `<tr><td colspan="${stores.length + 2}" style="text-align:center">データなし</td></tr>`}
    </tbody></table></div>`;
  }

  function niceMax(v) {
    if (v <= 0) return 10000;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }
  function chartSvg(perDay, stores) {
    const W = 1000, H = 260, L = 44, R = 6, T = 10, B = 26;
    const max = niceMax(Math.max(0, ...perDay.flatMap((r) => stores.map((s) => r[s]))));
    const n = perDay.length, slot = (W - L - R) / n;
    const gap = 2, groupPad = Math.max(3, slot * 0.18);
    const bw = Math.max(2, (slot - groupPad * 2 - gap * (stores.length - 1)) / stores.length);
    const y = (v) => T + (H - T - B) * (1 - v / max);
    let g = '<g class="grid">';
    for (let i = 0; i <= 4; i++) { const v = (max / 4) * i; g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/>`; }
    g += '</g><g class="axis">';
    for (let i = 0; i <= 4; i++) { const v = (max / 4) * i; g += `<text x="${L - 6}" y="${y(v) + 3}" text-anchor="end">${yenShort(v)}</text>`; }
    perDay.forEach((r, i) => { const d = i + 1; if (d === 1 || d % 5 === 0) g += `<text x="${L + slot * i + slot / 2}" y="${H - 8}" text-anchor="middle">${d}</text>`; });
    g += '</g>';
    let bars = '', hits = '';
    const rad = Math.min(4, bw / 2);
    perDay.forEach((r, i) => {
      stores.forEach((s, k) => {
        const v = r[s]; if (!v) return;
        const x = L + slot * i + groupPad + k * (bw + gap), top = y(v), base = y(0), h = Math.max(1, base - top);
        const rr = Math.min(rad, h);
        bars += `<path style="fill:${STORE_VAR[s]}" d="M${x},${base} V${top + rr} Q${x},${top} ${x + rr},${top} H${x + bw - rr} Q${x + bw},${top} ${x + bw},${top + rr} V${base} Z"/>`;
      });
      hits += `<rect class="hit" data-i="${i}" x="${L + slot * i}" y="${T}" width="${slot}" height="${H - T - B}" rx="4"/>`;
    });
    return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="日別売上グラフ">${g}${hits}<g style="pointer-events:none">${bars}</g><line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="var(--ink-3)"/></svg>`;
  }
  function bindChart() {
    const c = $('#chart'); if (!c || !chartModel) return;
    const tip = $('#tip');
    const show = (e) => {
      const t = e.target.closest('.hit'); if (!t) { tip.classList.remove('on'); return; }
      const r = chartModel.perDay[Number(t.dataset.i)];
      const total = chartModel.stores.reduce((a, s) => a + r[s], 0);
      tip.innerHTML = `<b>${dayLabel(r.date)}(${WD[weekday(r.date)]})</b>${chartModel.stores.map((s) => `<div class="row"><span>${s}</span><span>${yen(r[s])}</span></div>`).join('')}${chartModel.stores.length > 1 ? `<div class="row"><span>合計</span><span>${yen(total)}</span></div>` : ''}<div class="row"><span>客数</span><span>${r.guests}人</span></div>`;
      const pt = e.touches ? e.touches[0] : e;
      const x = Math.min(window.innerWidth - 230, pt.clientX + 14), yy = Math.max(8, pt.clientY - 80);
      tip.style.left = x + 'px'; tip.style.top = yy + 'px'; tip.classList.add('on');
    };
    c.addEventListener('mousemove', show);
    c.addEventListener('click', show);
    c.addEventListener('mouseleave', () => tip.classList.remove('on'));
  }

  // ---------- banner（取り込みの警告） ----------
  function banner() {
    if (state.tab === 'settings') return '';
    const d = data();
    const msgs = [];
    if (d.kv === false) msgs.push('保存先（Upstash Redis）が未設定です。修正・予定・時給が保存されません。README の手順で Vercel に追加してください。');
    for (const e of d.errors || []) msgs.push(e);
    if (d.startDate && (state.tab === 'sales' || state.tab === 'pay') && monthOf(d.startDate) === state.month)
      return (msgs.length ? `<div class="recon ng"><div>${msgs.map(esc).join('<br>')}</div></div>` : '') + `<div class="hint" style="margin:-6px 0 12px">※ ${dayLabel(d.startDate)} 以降を集計しています（設定タブの「集計開始日」で変更）</div>`;
    return msgs.length ? `<div class="recon ng"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 8v5M12 16.5v.5"/><circle cx="12" cy="12" r="9"/></svg><div>${msgs.map(esc).join('<br>')}</div></div>` : '';
  }

  // ---------- settings（時給） ----------
  function viewSettings() {
    const m = state.meta;
    const wages = (m.settings && m.settings.wages) || {};
    const staff = [...new Set([...(m.staff || []), ...Object.keys(wages)])];
    return `<div class="card" style="max-width:640px">
      <div class="card-h"><h3>時給</h3><span class="hint">時間給 = 稼働時間 × 時給（藤井寺店は4:00、恵我之荘店は3:00で時間給停止）</span></div>
      <div class="card-b" style="display:flex;flex-direction:column;gap:12px">
        <div class="fld"><label for="w-default">標準の時給（個別に入れていないスタッフに適用）</label><input id="w-default" type="number" inputmode="numeric" min="0" step="10" value="${(m.settings && m.settings.defaultWage) || ''}" placeholder="例：1100"></div>
        <div class="row3">${staff.map((s) => `<div class="fld"><label>${esc(s)}</label><input type="number" inputmode="numeric" min="0" step="10" data-wage="${esc(s)}" value="${wages[s] == null ? '' : wages[s]}" placeholder="標準"></div>`).join('')}</div>
        <div><button class="btn primary" data-act="savesettings">保存</button></div>
      </div></div>
      <div class="card" style="max-width:640px;margin-top:14px"><div class="card-h"><h3>集計開始日</h3></div><div class="card-b" style="display:flex;flex-direction:column;gap:10px">
        <div class="fld"><label for="s-start">この日から売上・給与・日次計上に反映します（空欄＝全期間）</label><input id="s-start" type="date" value="${(m.settings && m.settings.startDate) || ''}"></div>
        <div><button class="btn primary" data-act="savestart">保存</button></div></div></div>
      <div class="card" style="max-width:640px;margin-top:14px"><div class="card-h"><h3>バック率</h3></div><div class="card-b"><dl class="kv">
        <dt>通常売上</dt><dd>10%</dd><dt>開店時間以降売上</dt><dd>50%</dd><dt>シャンパン</dt><dd>20%</dd><dt>メダル</dt><dd>1枚 ¥50</dd>
      </dl><p class="hint">その日その店舗で働いたスタッフの人数で均等に割ります（1人なら全額、2人なら半分ずつ）。率を変えるときは api/_lib.js の BACK を編集してください。</p></div></div>
      <div class="card" style="max-width:640px;margin-top:14px"><div class="card-h"><h3>データの取り込み</h3></div><div class="card-b"><p class="hint" style="margin:0">打刻はタイムカード、会計はデジタルメニューから自動で取り込みます（画面を開いたとき＋毎日16:00）。タイムカードは当日の打刻しか返さないため、このアプリを使い始めた日より前の打刻は表示されません。</p></div></div>`;
  }
  async function saveStart() {
    try {
      const j = await api('settings', { startDate: $('#s-start').value || '' }, true);
      state.meta.settings = j.settings; invalidate(); toast('集計開始日を保存しました');
    } catch (e) { toast(e.message); }
  }
  async function saveSettings() {
    const wages = {};
    document.querySelectorAll('[data-wage]').forEach((el) => { if (el.value !== '') wages[el.dataset.wage] = Number(el.value); });
    try {
      const j = await api('settings', { wages, defaultWage: Number($('#w-default').value) || 0 }, true);
      state.meta.settings = j.settings; invalidate(); toast('保存しました');
    } catch (e) { toast(e.message); }
  }

  // ---------- sheet / toast / pin ----------
  function openSheet(html) { $('#sheet').innerHTML = html; $('#overlay').classList.add('on'); $('#overlay').setAttribute('aria-hidden', 'false'); }
  function closeSheet() { $('#overlay').classList.remove('on'); $('#overlay').setAttribute('aria-hidden', 'true'); }
  $('#overlay').addEventListener('click', (e) => { if (e.target.id === 'overlay') closeSheet(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSheet(); });
  function toast(m) { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('on'), 2600); }

  function ensurePin() {
    const saved = ssGet('lotus_sm_pin');
    if (saved) return Promise.resolve(saved);
    const pin = window.prompt('管理者PINを入力してください');
    if (pin) ssSet('lotus_sm_pin', pin);
    return Promise.resolve(pin || '');
  }

  // ---------- event delegation ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    switch (act) {
      case 'day': state.day = addDays(state.day, Number(b.dataset.n)); state.userPickedDay = true; load(); break;
      case 'today': state.day = businessToday(); load(); break;
      case 'month': state.month = addMonth(state.month, Number(b.dataset.n)); state.openStaff = {}; load(); break;
      case 'thismonth': state.month = monthOf(businessToday()); load(); break;
      case 'edit': openEdit(b.dataset.id); break;
      case 'close': closeSheet(); break;
      case 'save': saveEdit(b.dataset.id); break;
      case 'calchours': calcHours(); break;
      case 'holder': openHolder(b.dataset.store); break;
      case 'setholder': setHolder(b.dataset.store, b.dataset.v); break;
      case 'resetov': resetOverride(b.dataset.id); break;
      case 'savesettings': saveSettings(); break;
      case 'savestart': saveStart(); break;
      case 'addman': addManual(b.dataset.date, b.dataset.store, b.dataset.i); break;
      case 'delman': delManual(b.dataset.id, b.dataset.store, b.dataset.date); break;
      case 'delshift': delShift(b.dataset.id); break;
      case 'undelshift': undelShift(b.dataset.id, b.dataset.store, b.dataset.date); break;
      case 'savems': saveManualSales(b.dataset.date); break;
      case 'gotoday': state.day = b.dataset.date; state.userPickedDay = true; state.tab = 'daily'; lsSet(LS.tab, 'daily'); renderTabs(); window.scrollTo({ top: 0 }); load(); break;
      case 'dayplan': openDayPlan(b.dataset.date); break;
      case 'addplan': {
        const t = businessToday();
        openDayPlan(monthOf(t) === state.month ? t : `${state.month}-01`); break;
      }
      case 'pstaff': { const v = b.dataset.v; const i = planDraft.staff.indexOf(v); i >= 0 ? planDraft.staff.splice(i, 1) : planDraft.staff.push(v); b.classList.toggle('on'); break; }
      case 'pstore': {
        planDraft.store = b.dataset.v; b.parentElement.querySelectorAll('.chip-sel').forEach((x) => x.classList.toggle('on', x === b));
        const st = $('#p-start'); if (st && !st.dataset.edited) st.value = DEFAULT_START[b.dataset.v] || st.value; // 店舗を切り替えたら開始時刻の初期値も切り替え
        const en = $('#p-end'); if (en && !en.dataset.edited) en.value = DEFAULT_END[b.dataset.v] || en.value;
        break;
      }
      case 'saveplan': savePlan(); break;
      case 'delplan': delPlan(b.dataset.id); break;
      case 'togglestaff': state.openStaff[b.dataset.v] = !state.openStaff[b.dataset.v]; render(); break;
      case 'toggletable': state.showTable = !state.showTable; render(); break;
      default: if (act.startsWith('inv') && window.LotusInv) window.LotusInv.act(act, b, e); // 在庫（inv.js）
    }
  });
  document.addEventListener('change', (e) => {
    if (e.target.id && e.target.id.startsWith('per-on-')) { const box = $('#act-' + e.target.id.slice(7)); if (box) box.classList.toggle('per', e.target.checked); }
    if (e.target.matches('[data-act="pickday"]') && e.target.value) { state.day = e.target.value; state.userPickedDay = true; load(); }
  });
  // 画面に戻ってきたら最新化（打刻・会計が他端末で進むため）
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - (data().at || 0) > 60e3) { invalidate(); load(true); } });

  // 在庫タブ（inv.js）から使う共通の部品
  window.LotusPL = { state, api, render, openSheet, closeSheet, toast, esc, yen, nz, STORES, STORE_VAR, businessToday, storesInView, monthOf, dayLabel, $ };

  // ---------- boot ----------
  renderStoreSeg(); renderTabs();
  api('meta').then((m) => { state.meta = Object.assign(state.meta, m); }).catch(() => {}).finally(() => load());
})();
