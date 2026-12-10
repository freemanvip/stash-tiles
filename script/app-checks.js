/*
 * stash-tiles / app-checks.js
 * 一个脚本，多个磁贴：由磁贴 argument 里的 name 决定检测哪个服务
 *   chatgpt codex claude grok gemini copilot metaai
 *   youtube netflix disney spotify
 *   tiktok facebook instagram whatsapp messenger threads google gvoice
 *
 * argument 示例：{"name":"chatgpt","debug":false}
 *
 * 说明：这是网络层的启发式检测（看能否访问、是否被重定向到“不可用”页面、
 *   是否触发验证等），网站改版后可能需要更新；账号、手机号、应用商店地区等
 *   因素脚本检测不到。
 * AI 服务的“官方区域名单 / IP 类型”判断来自 ipjudge.org（免 Key，请保留来源标注）。
 */

const ARG = parseArg();
const NAME = String(ARG.name || '');
const DEBUG = !!ARG.debug && ARG.debug !== 'false' && ARG.debug !== '0';

const COLOR = { ok: '#2E9E5B', warn: '#E8890C', bad: '#D9453D', na: '#6B7280' };
const DOT = { ok: '🟢', warn: '🟠', bad: '🔴', na: '⚪️' };
const RANK = { ok: 0, na: 1, warn: 2, bad: 3 };
const UA_M =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const UA_D =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';

/* ------------------------------ 基础工具 ------------------------------ */

function parseArg() {
  try {
    if (typeof $argument === 'undefined' || !$argument) return {};
    if (typeof $argument === 'object') return $argument;
    var s = String($argument).trim();
    if (s.charAt(0) === '{') return JSON.parse(s);
    var o = {};
    s.split('&').forEach(function (kv) {
      var p = kv.split('=');
      if (p[0]) o[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
    return o;
  } catch (e) {
    return {};
  }
}
function log(s) {
  if (DEBUG) console.log(typeof s === 'string' ? s : JSON.stringify(s));
}
var finished = false;
function finish(o) {
  if (finished) return;
  finished = true;
  $done(o);
}
function worst(list) {
  var w = 'ok';
  list.forEach(function (l) {
    if (l && RANK[l] > RANK[w]) w = l;
  });
  return w;
}
function hhmm() {
  var d = new Date();
  var h = d.getHours(),
    m = d.getMinutes();
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}
function sget(k) {
  try {
    var v = $persistentStore.read(k);
    return v ? JSON.parse(v) : null;
  } catch (e) {
    return null;
  }
}
function sset(k, v) {
  try {
    $persistentStore.write(JSON.stringify(v), k);
  } catch (e) {}
}
async function cached(key, ttl, fn) {
  var c = sget(key);
  if (c && Date.now() - c.t < ttl) return c.v;
  var v = await fn();
  if (v) sset(key, { t: Date.now(), v: v });
  return v;
}

function http(url, opt) {
  opt = opt || {};
  return new Promise(function (resolve) {
    var t0 = Date.now();
    var req = {
      url: url,
      headers: Object.assign({ 'User-Agent': UA_M, 'Accept-Language': 'en-US,en;q=0.9' }, opt.headers || {}),
      timeout: opt.timeout || 8,
      'auto-redirect': false
    };
    var cb = function (err, resp, body) {
      var ms = Date.now() - t0;
      if (err || !resp) return resolve({ error: String(err || 'no response'), ms: ms });
      var h = {};
      var rh = resp.headers || {};
      Object.keys(rh).forEach(function (k) {
        h[k.toLowerCase()] = rh[k];
      });
      resolve({
        status: resp.status || resp.statusCode,
        headers: h,
        body: typeof body === 'string' ? body : body == null ? '' : String(body),
        ms: ms
      });
    };
    try {
      $httpClient[(opt.method || 'get').toLowerCase()](req, cb);
    } catch (e) {
      resolve({ error: String(e), ms: Date.now() - t0 });
    }
  });
}

function absUrl(base, loc) {
  if (/^https?:/i.test(loc)) return loc;
  var m = base.match(/^(https?:\/\/[^\/]+)/i);
  if (!m) return loc;
  if (loc.charAt(0) === '/') return m[1] + loc;
  return base.replace(/[^\/]*$/, '') + loc;
}

// 跟随重定向，记录经过的地址（trail），便于判断是否被送到“不可用”页面
async function fetchFollow(url, opt, hops) {
  hops = hops === undefined ? 4 : hops;
  var trail = [url];
  var cur = url;
  var r;
  for (var i = 0; i <= hops; i++) {
    r = await http(cur, opt);
    if (r.error) break;
    if ([301, 302, 303, 307, 308].indexOf(r.status) >= 0 && r.headers.location) {
      cur = absUrl(cur, r.headers.location);
      trail.push(cur);
      continue;
    }
    break;
  }
  r.trail = trail;
  r.finalUrl = cur;
  return r;
}

async function getJSON(url, opt) {
  var r = await http(url, opt);
  if (r.error) return { error: r.error };
  if (r.status < 200 || r.status >= 300) return { error: 'HTTP ' + r.status };
  try {
    return { data: JSON.parse(r.body) };
  } catch (e) {
    return { error: 'bad json' };
  }
}

function isCf(r) {
  if (!r || r.error) return false;
  if (String(r.headers['cf-mitigated'] || '').toLowerCase() === 'challenge') return true;
  return (r.status === 403 || r.status === 503) && /Just a moment|cf-chl|challenge-platform|Attention Required|Verify you are human/i.test((r.body || '').slice(0, 20000));
}

function res(l, t) {
  return { l: l, t: t };
}

/* ------------------------------ 出口 IP 与 ipjudge ------------------------------ */

async function getCtx() {
  var r = await http('https://www.cloudflare.com/cdn-cgi/trace', { timeout: 6 });
  var o = {};
  if (!r.error && r.status === 200) {
    r.body.split('\n').forEach(function (l) {
      var i = l.indexOf('=');
      if (i > 0) o[l.slice(0, i)] = l.slice(i + 1).trim();
    });
  }
  return { ip: o.ip || null, cc: o.loc || null };
}

async function queryIpjudge(ip) {
  var r = await getJSON('https://ipjudge.org/api/ip/' + encodeURIComponent(ip), { timeout: 10 });
  var d = r.data;
  if (!d) {
    log('ipjudge fail ' + r.error);
    return null;
  }
  if (d.result && typeof d.result === 'object') d = d.result;
  else if (d.data && typeof d.data === 'object' && !Array.isArray(d.data)) d = d.data;
  if (d.error) return null;
  var sc = typeof d.score === 'number' ? d.score : parseFloat(d.score);
  return {
    kind: d.kind,
    score: isNaN(sc) ? null : sc,
    grade: d.grade,
    native: d.native,
    cc: d.country_code,
    asn: d.asn,
    relay: d.relay,
    platforms: d.platforms
  };
}

function findPlatform(p, key) {
  if (!p) return null;
  var low = function (x) {
    return String(x || '').toLowerCase();
  };
  if (Array.isArray(p)) {
    var id = function (x) {
      return low(x && (x.id || x.key || x.name || x.platform));
    };
    return (
      p.filter(function (x) { return id(x) === key; })[0] ||
      p.filter(function (x) { return id(x).indexOf(key) >= 0; })[0] ||
      null
    );
  }
  if (typeof p === 'object') {
    var ks = Object.keys(p);
    var k =
      ks.filter(function (x) { return low(x) === key; })[0] ||
      ks.filter(function (x) { return low(x).indexOf(key) >= 0; })[0];
    return k ? p[k] : null;
  }
  return null;
}

async function ipjudgePlatform(ctx, key) {
  if (!ctx.ip) return null;
  var v = await cached('stashtiles.ipj.' + ctx.ip, 6 * 3600 * 1000, function () {
    return queryIpjudge(ctx.ip);
  });
  if (!v) return null;
  var x = findPlatform(v.platforms, key);
  if (!x) return null;
  var lv = String(typeof x === 'string' ? x : x.level || x.status || '').toLowerCase();
  var l = lv === 'good' || lv === 'ok' ? 'ok' : lv === 'warn' || lv === 'warning' ? 'warn' : lv === 'bad' ? 'bad' : 'na';
  var note = typeof x === 'object' ? x.note || x.text || x.desc || x.description || x.msg || x.message || x.reason || x.detail || '' : '';
  note = String(note);
  if (note.length > 36) note = note.slice(0, 36) + '…';
  return { l: l, note: note };
}

/* ------------------------------ 通用检测 ------------------------------ */

async function generic(cfg) {
  var r = await fetchFollow(cfg.url, { headers: cfg.headers || {} });
  log({ url: cfg.url, status: r.status, trail: r.trail, err: r.error });
  if (r.error) return res('bad', '连接失败或被阻断');
  var trail = r.trail.join(' ');
  var body = (r.body || '').slice(0, 60000);
  if (isCf(r)) return res('warn', '触发 Cloudflare 验证');
  if (cfg.badUrl && cfg.badUrl.test(trail)) return res('bad', '所在地区不可用');
  if (cfg.badBody && cfg.badBody.test(body)) return res('bad', '所在地区不可用');
  if (r.status === 429) return res('warn', '被限流 / 风控（429）');
  if (r.status === 403) return res(cfg.forbidden || 'warn', '访问被拒绝（403）');
  if (r.status >= 500) return res('warn', '服务暂时异常（' + r.status + '）');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  if (cfg.warnBody && cfg.warnBody.test(body)) return res('warn', cfg.warnText || '页面提示异常');
  var region = cfg.region ? cfg.region(r) : null;
  return res('ok', (cfg.okText || '可访问') + (region ? ' · 区域 ' + region : ''));
}

/* ------------------------------ AI ------------------------------ */

async function chatgptWeb(ctx) {
  var ps = await Promise.all([
    http('https://api.openai.com/compliance/cookie_requirements', { headers: { authorization: 'Bearer null', 'content-type': 'application/json' } }),
    http('https://ios.chat.openai.com/')
  ]);
  var a = ps[0],
    b = ps[1];
  log({ cookie_requirements: a.status, ios: b.status });
  if (a.error) return res('bad', '连接失败或被阻断');
  if (/unsupported_country/i.test(a.body || '')) return res('bad', '所在地区不支持 ChatGPT');
  if (isCf(a)) return res('warn', '触发 Cloudflare 验证');
  if (!b.error && !isCf(b) && /VPN/i.test((b.body || '').slice(0, 20000))) return res('warn', 'Web 可用，iOS 端提示 VPN / 代理');
  return res('ok', 'Web 与 iOS 可用' + (ctx.cc ? ' · 出口 ' + ctx.cc : ''));
}

async function chatgpt(ctx) {
  return chatgptWeb(ctx);
}

async function codex(ctx) {
  var w = await chatgptWeb(ctx);
  if (w.l === 'bad') return w;
  var r = await fetchFollow('https://chatgpt.com/codex');
  log({ codex: r.status, trail: r.trail });
  if (r.error) return res('bad', 'Codex 入口连接失败');
  if (isCf(r)) return res('warn', 'Codex 入口触发 Cloudflare 验证');
  if (r.status === 403 || r.status === 404) return res('warn', 'Codex 入口返回 ' + r.status);
  if (w.l === 'warn') return w;
  return res('ok', 'Codex 入口可访问' + (ctx.cc ? ' · 出口 ' + ctx.cc : ''));
}

async function claude(ctx) {
  var ps = await Promise.all([fetchFollow('https://claude.ai/login'), http('https://api.anthropic.com/v1/models')]);
  var r = ps[0],
    api = ps[1];
  log({ claude: r.status, trail: r.trail, api: api.status });
  if (r.error) return res('bad', '连接失败或被阻断');
  if (/unavailable-in-region/i.test(r.trail.join(' ') + (r.body || '').slice(0, 20000))) return res('bad', '所在地区不支持 Claude');
  if (!api.error && api.status === 403 && /Request not allowed/i.test(api.body || '')) return res('bad', '所在地区不支持（API 返回 403）');
  if (isCf(r)) return res('warn', '触发 Cloudflare 验证');
  if (r.status === 403) return res('warn', '访问被拒绝（403），可能被风控');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('ok', '网页与 API 可访问' + (ctx.cc ? ' · 出口 ' + ctx.cc : ''));
}

async function grok() {
  return generic({ url: 'https://grok.com/', badBody: /not available in your (region|country)|isn['’]t available in your/i, forbidden: 'warn' });
}

async function gemini() {
  var r = await fetchFollow('https://gemini.google.com/app', { headers: { 'Accept-Language': 'en' } });
  log({ gemini: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  var body = r.body || '';
  if (/google\.com\/sorry/i.test(r.trail.join(' '))) return res('warn', '触发 Google 人机验证');
  if (/45631641,null,true/.test(body)) {
    var m = body.match(/,2,1,200,"([A-Z]{3})"/);
    return res('ok', 'Gemini 可用' + (m ? ' · 区域 ' + m[1] : ''));
  }
  if (/isn['’]t available|not available in your (country|region)|unavailable/i.test(body.slice(0, 40000)) && r.status === 200) return res('bad', '所在地区不可用');
  if (r.status === 403) return res('warn', '访问被拒绝（403）');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('warn', '页面可打开，但无法确认 Gemini 是否可用');
}

async function copilot() {
  return generic({ url: 'https://copilot.microsoft.com/', badUrl: /unsupported|not-available|unavailable/i, badBody: /not available in your (region|country)|isn['’]t available in your/i });
}

async function metaai() {
  return generic({
    url: 'https://www.meta.ai/',
    headers: { 'User-Agent': UA_D },
    badUrl: /unavailable|not-available|unsupported/i,
    badBody: /isn['’]t available (in|to)|not available in your (country|region)|not yet available in your/i
  });
}

/* ------------------------------ 流媒体 ------------------------------ */

async function youtube() {
  var r = await fetchFollow('https://www.youtube.com/premium', { headers: { 'Accept-Language': 'en', 'User-Agent': UA_D } });
  log({ youtube: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  if (/google\.com\/sorry/i.test(r.trail.join(' '))) return res('warn', '触发 Google 人机验证');
  var body = r.body || '';
  var m = body.match(/"(?:countryCode|INNERTUBE_CONTEXT_GL|GL)":"([A-Z]{2})"/);
  var region = m ? m[1] : null;
  if (/Premium is not available in your country/i.test(body)) return res('bad', '该地区不提供 Premium' + (region ? '（' + region + '）' : ''));
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('ok', 'Premium 可用' + (region ? ' · 区域 ' + region : ''));
}

async function netflix() {
  var h = { 'User-Agent': UA_D };
  var ps = await Promise.all([
    http('https://www.netflix.com/title/81280792', { headers: h }),
    http('https://www.netflix.com/title/70143836', { headers: h })
  ]);
  var a = ps[0],
    b = ps[1];
  log({ netflix: [a.status, b.status] });
  if (a.error && b.error) return res('bad', '连接失败或被阻断');
  var okAny = [a, b].some(function (x) { return !x.error && x.status === 200; });
  var all404 = [a, b].every(function (x) { return !x.error && x.status === 404; });
  var blocked = [a, b].some(function (x) { return !x.error && x.status === 403; });
  var body = (a.body || '') + (b.body || '');
  var m = body.match(/"requestCountry":\{"id":"([A-Z]{2})"/) || body.match(/"currentCountry":"([A-Z]{2})"/) || body.match(/"countryCode":"([A-Z]{2})"/);
  var region = m ? m[1] : null;
  if (/unblocker|proxy or VPN/i.test(body)) return res('bad', '检测到代理 / VPN');
  if (okAny) return res('ok', '完整解锁' + (region ? ' · 区域 ' + region : ''));
  if (all404) return res('warn', '仅自制剧（非自制内容不可看）');
  if (blocked) return res('bad', '访问被拒绝（403），IP 可能被封');
  return res('warn', '无法确认（HTTP ' + a.status + '/' + b.status + '）');
}

async function disney() {
  var r = await fetchFollow('https://www.disneyplus.com/');
  log({ disney: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  var trail = r.trail.join(' ');
  if (/disneyplus\.com\/unavailable|preview\.disneyplus\.com\/unavailable|\/unavailable/i.test(trail)) return res('bad', '所在地区不可用');
  if (isCf(r)) return res('warn', '触发 Cloudflare 验证');
  if (r.status === 403) return res('warn', '访问被拒绝（403）');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  var m = trail.match(/disneyplus\.com\/[a-z]{2}-([a-z]{2})\//i);
  return res('ok', '可访问' + (m ? ' · 区域 ' + m[1].toUpperCase() : ''));
}

async function spotify() {
  var r = await fetchFollow('https://www.spotify.com/');
  log({ spotify: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  var m = r.trail.join(' ').match(/spotify\.com\/([a-z]{2})(?:-[a-z]{2})?\//i);
  var region = m ? m[1].toUpperCase() : null;
  if (region && ['CN', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'].indexOf(region) >= 0) return res('bad', '所在地区不可用' + '（' + region + '）');
  if (isCf(r)) return res('warn', '触发验证');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('ok', '可访问' + (region ? ' · 区域 ' + region : ''));
}

/* ------------------------------ 社交 / Google / TikTok ------------------------------ */

function social(url, extra) {
  return generic(
    Object.assign(
      {
        url: url,
        headers: { 'User-Agent': UA_D },
        warnBody: /checkpoint|temporarily blocked|temporarily restricted|unusual activity|suspicious/i,
        warnText: '页面提示账号 / 网络异常，可能被风控'
      },
      extra || {}
    )
  );
}

async function facebook() {
  return social('https://www.facebook.com/');
}
async function instagram() {
  return social('https://www.instagram.com/');
}
async function whatsapp() {
  return social('https://web.whatsapp.com/', { warnBody: /unsupported browser|temporarily blocked/i });
}
async function messenger() {
  return social('https://www.messenger.com/');
}
async function threads() {
  return social('https://www.threads.com/');
}

async function google() {
  var r = await fetchFollow('https://accounts.google.com/signup/v2/webcreateaccount?flowName=GlifWebSignIn&flowEntry=SignUp', { headers: { 'Accept-Language': 'en' } });
  log({ google: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  if (/google\.com\/sorry/i.test(r.trail.join(' ')) || /unusual traffic/i.test((r.body || '').slice(0, 20000))) return res('warn', '触发 Google 人机验证');
  if (r.status === 429) return res('warn', '被限流 / 风控（429）');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('ok', '注册 / 登录页可打开（能否注册还取决于手机号与风控）');
}

async function gvoice(ctx) {
  var r = await fetchFollow('https://voice.google.com/', { headers: { 'Accept-Language': 'en' } });
  log({ gvoice: r.status, trail: r.trail, cc: ctx.cc });
  if (r.error) return res('bad', '连接失败或被阻断');
  if (/google\.com\/sorry/i.test(r.trail.join(' '))) return res('warn', '触发 Google 人机验证');
  var body = (r.body || '').slice(0, 60000);
  if (/isn['’]t available in your (country|region)|not available in your (country|region)|only available in the (US|United States)/i.test(body)) return res('bad', '所在地区不可用（仅限美国）');
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  if (ctx.cc && ctx.cc !== 'US') return res('bad', '出口为 ' + ctx.cc + '，Google Voice 仅限美国');
  return res('ok', '可访问' + (ctx.cc ? ' · 出口 ' + ctx.cc : ''));
}

async function tiktok() {
  var r = await fetchFollow('https://www.tiktok.com/', { headers: { 'User-Agent': UA_D } });
  log({ tiktok: r.status, trail: r.trail });
  if (r.error) return res('bad', '连接失败或被阻断');
  var body = (r.body || '').slice(0, 200000);
  if (r.status === 403 || /Access Denied/i.test(body.slice(0, 3000))) return res('bad', '访问被拒绝，IP 被拦截');
  var m = body.match(/"region":"([A-Za-z]{2})"/);
  if (m) return res('ok', '可访问 · 区域 ' + m[1].toUpperCase());
  if (r.status >= 400) return res('warn', 'HTTP ' + r.status);
  return res('warn', '页面可打开，但识别不到区域');
}

/* ------------------------------ 服务表 ------------------------------ */

var SERVICES = {
  chatgpt: { label: 'ChatGPT', run: chatgpt, ipj: 'chatgpt' },
  codex: { label: 'Codex', run: codex, ipj: 'chatgpt' },
  claude: { label: 'Claude', run: claude, ipj: 'claude' },
  grok: { label: 'Grok', run: grok },
  gemini: { label: 'Gemini', run: gemini, ipj: 'gemini' },
  copilot: { label: 'Copilot', run: copilot },
  metaai: { label: 'Meta AI (Muse)', run: metaai, ipj: 'muse' },
  youtube: { label: 'YouTube', run: youtube },
  netflix: { label: 'Netflix', run: netflix },
  disney: { label: 'Disney+', run: disney },
  spotify: { label: 'Spotify', run: spotify },
  tiktok: { label: 'TikTok', run: tiktok },
  facebook: { label: 'Facebook', run: facebook },
  instagram: { label: 'Instagram', run: instagram },
  whatsapp: { label: 'WhatsApp', run: whatsapp },
  messenger: { label: 'Messenger', run: messenger },
  threads: { label: 'Threads', run: threads },
  google: { label: 'Google 账号', run: google },
  gvoice: { label: 'Google Voice', run: gvoice }
};

function saveApp(name, label, level) {
  var m = sget('stashtiles.apps') || {};
  m[name] = { l: level, t: Date.now(), n: label };
  sset('stashtiles.apps', m);
}

(async function () {
  try {
    var svc = SERVICES[NAME];
    if (!svc) return finish({ title: '⚪️ 未知服务', content: 'argument 里的 name 无效：' + NAME, backgroundColor: COLOR.na });
    var ctx = await getCtx();
    var ps = [svc.run(ctx)];
    if (svc.ipj) ps.push(ipjudgePlatform(ctx, svc.ipj));
    var rs = await Promise.all(ps);
    var main = rs[0];
    var ipj = rs[1] || null;
    var level = ipj ? worst([main.l, ipj.l === 'na' ? 'ok' : ipj.l]) : main.l;
    var lines = [main.t];
    if (ipj && ipj.l !== 'na' && main.l !== 'bad') lines.push('官方区域 / IP 类型：' + { ok: '可用', warn: '有风险', bad: '不建议' }[ipj.l] + (ipj.note ? '（' + ipj.note + '）' : ''));
    lines.push((ipj ? '含 ipjudge.org 数据 · ' : '') + '检测于 ' + hhmm());
    saveApp(NAME, svc.label, level);
    finish({ title: DOT[level] + ' ' + svc.label, content: lines.join('\n'), backgroundColor: COLOR[level] });
  } catch (e) {
    console.log('app-checks error: ' + e);
    finish({ title: '⚪️ 检测出错', content: String(e).slice(0, 100), backgroundColor: COLOR.na });
  }
})();

setTimeout(function () {
  finish({ title: '⚪️ 检测超时', content: '网络较慢或节点不可用，稍后自动重试', backgroundColor: COLOR.na });
}, 45000);
