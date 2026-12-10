/*
 * stash-tiles / net-checks.js
 * 一个脚本，多个磁贴：由磁贴 argument 里的 mode 决定功能
 *   summary      网络总览（节点、延迟、纯净度、IPv6、一致性、IP 变化、应用汇总）
 *   risk         IP 纯净度 / 风险
 *   consistency  多源一致性（含 IPv6 / DNS）
 *   change       IP 变化提醒
 *   cf           Cloudflare 挑战检测
 *
 * 可选 argument 字段（JSON）：
 *   {"mode":"summary","group":"策略组名","airport":"机场名","debug":false}
 *
 * 数据源（均无需 Key）：Cloudflare trace、ipwho.is、ipinfo.io、ip.sb、ipify、
 *   ipapi.is、ipjudge.org、edns.ip-api.com
 * 风险数据来自 ipapi.is 与 ipjudge.org，请保留来源标注。
 */

const ARG = parseArg();
const MODE = String(ARG.mode || 'summary');
const DEBUG = !!ARG.debug && ARG.debug !== 'false' && ARG.debug !== '0';

const COLOR = { ok: '#2E9E5B', warn: '#E8890C', bad: '#D9453D', na: '#6B7280' };
const DOT = { ok: '🟢', warn: '🟠', bad: '🔴', na: '⚪️' };
const ICON = {
  ok: 'checkmark.shield.fill',
  warn: 'exclamationmark.triangle.fill',
  bad: 'xmark.shield.fill',
  na: 'questionmark.circle.fill'
};
const RANK = { ok: 0, na: 1, warn: 2, bad: 3 };
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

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
function finish(obj) {
  if (finished) return;
  finished = true;
  $done(obj);
}

function worst(list) {
  var w = 'ok';
  list.forEach(function (l) {
    if (l && RANK[l] > RANK[w]) w = l;
  });
  return w;
}

function uniq(a) {
  var r = [];
  a.forEach(function (x) {
    if (r.indexOf(x) < 0) r.push(x);
  });
  return r;
}

function hhmm() {
  var d = new Date();
  var h = d.getHours(),
    m = d.getMinutes();
  return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
}

function fmtDur(ms) {
  var m = Math.floor(ms / 60000);
  if (m < 1) return '不足 1 分钟';
  if (m < 60) return m + ' 分钟';
  var h = Math.floor(m / 60);
  if (h < 48) return h + ' 小时 ' + (m % 60) + ' 分';
  return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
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
      headers: Object.assign({ 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, opt.headers || {}),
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

async function getJSON(url, opt) {
  var r = await http(url, opt);
  if (r.error) return { error: r.error, ms: r.ms };
  if (r.status < 200 || r.status >= 300) return { error: 'HTTP ' + r.status, ms: r.ms, status: r.status };
  try {
    return { data: JSON.parse(r.body), ms: r.ms };
  } catch (e) {
    return { error: 'bad json', ms: r.ms };
  }
}

/* ------------------------------ 数据源 ------------------------------ */

async function trace() {
  var r = await http('https://www.cloudflare.com/cdn-cgi/trace', { timeout: 6 });
  if (r.error || r.status !== 200) return { error: r.error || 'HTTP ' + r.status, ms: r.ms };
  var o = {};
  r.body.split('\n').forEach(function (l) {
    var i = l.indexOf('=');
    if (i > 0) o[l.slice(0, i)] = l.slice(i + 1).trim();
  });
  if (!o.ip) return { error: 'no ip', ms: r.ms };
  return { ip: o.ip, cc: o.loc, colo: o.colo, ms: r.ms };
}

async function srcCF() {
  var t = await trace();
  return t.error ? null : { name: 'Cloudflare', ip: t.ip, cc: t.cc };
}
async function srcIpwho() {
  var r = await getJSON('https://ipwho.is/');
  var d = r.data;
  if (!d || d.success === false || !d.ip) return null;
  var c = d.connection || {};
  return { name: 'ipwho.is', ip: d.ip, cc: d.country_code, country: d.country, city: d.city, asn: c.asn ? String(c.asn) : null, org: c.isp || c.org };
}
async function srcIpinfo() {
  var r = await getJSON('https://ipinfo.io/json');
  var d = r.data;
  if (!d || !d.ip) return null;
  var m = String(d.org || '').match(/^AS(\d+)/i);
  return { name: 'ipinfo', ip: d.ip, cc: d.country, city: d.city, asn: m ? m[1] : null, org: d.org };
}
async function srcIpsb() {
  var r = await getJSON('https://api.ip.sb/geoip');
  var d = r.data;
  if (!d || !d.ip) return null;
  return { name: 'ip.sb', ip: d.ip, cc: d.country_code, city: d.city, asn: d.asn ? String(d.asn) : null, org: d.isp };
}
async function srcIpify() {
  var r = await getJSON('https://api.ipify.org?format=json');
  var d = r.data;
  if (!d || !d.ip) return null;
  return { name: 'ipify', ip: d.ip };
}

async function queryIpapi(ip) {
  var r = await getJSON('https://api.ipapi.is/?q=' + encodeURIComponent(ip), { timeout: 10 });
  var d = r.data;
  if (!d || d.error || !d.ip) {
    log('ipapi.is fail ' + (r.error || (d && d.error)));
    return null;
  }
  var co = d.company || {};
  var asn = d.asn || {};
  var loc = d.location || {};
  return {
    dc: !!d.is_datacenter,
    proxy: !!d.is_proxy,
    vpn: !!d.is_vpn,
    tor: !!d.is_tor,
    abuser: !!d.is_abuser,
    ctype: co.type || asn.type || '',
    label: String(co.abuser_score || ''),
    asn: asn.asn,
    asnCc: asn.country,
    org: co.name || asn.org,
    cc: loc.country_code,
    city: loc.city
  };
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

var HOUR6 = 6 * 3600 * 1000;
async function getRisk(ip) {
  var res = await Promise.all([
    cached('stashtiles.ipapi.' + ip, HOUR6, function () {
      return queryIpapi(ip);
    }),
    cached('stashtiles.ipj.' + ip, HOUR6, function () {
      return queryIpjudge(ip);
    })
  ]);
  return { a: res[0], b: res[1] };
}

/* ------------------------------ 风险判定 ------------------------------ */

function nativeState(a, b) {
  if (b && b.native !== undefined && b.native !== null) {
    if (typeof b.native === 'boolean') return b.native;
    var s = String(b.native);
    if (/native|原生|true/i.test(s)) return true;
    if (/broadcast|广播|false/i.test(s)) return false;
  }
  if (a && a.asnCc && a.cc) return a.asnCc === a.cc;
  return null;
}

var KIND = { res: '住宅', isp: 'ISP 住宅', mobile: '移动网络', biz: '商业宽带', dc: '机房', proxy: '代理', unknown: '未知' };
var CTYPE = { isp: 'ISP', hosting: '机房', business: '商业', education: '教育', government: '政府' };

function yn(v) {
  return v === null || v === undefined ? '?' : v ? '是' : '否';
}

function judgeRisk(v) {
  var a = v.a,
    b = v.b;
  var level = 'ok';
  var bump = function (l) {
    if (RANK[l] > RANK[level]) level = l;
  };
  var dc = null,
    proxy = null,
    vpn = null;
  if (a) {
    dc = a.dc;
    proxy = a.proxy;
    vpn = a.vpn;
    if (a.tor) bump('bad');
    if (/high/i.test(a.label)) bump('bad');
    else if (/elevated/i.test(a.label)) bump('warn');
    if (a.dc || a.ctype === 'hosting') bump('warn');
    if (a.vpn || a.proxy) bump('warn');
  }
  if (b) {
    if (dc === null && b.kind) dc = b.kind === 'dc';
    if (proxy === null && b.kind) proxy = b.kind === 'proxy';
    if (b.score !== null && b.score !== undefined) {
      if (b.score < 60) bump('bad');
      else if (b.score < 80) bump('warn');
    }
    if (b.kind === 'dc' || b.kind === 'proxy') bump('warn');
    if (b.relay) bump('warn');
  }
  var nat = nativeState(a, b);
  if (nat === false) bump('warn');
  if (!a && !b) level = 'na';
  var tag = { ok: '低风险', warn: '中风险', bad: '高风险', na: '未知' }[level];
  var type = b && b.kind ? KIND[b.kind] || b.kind : a && a.ctype ? CTYPE[a.ctype] || a.ctype : '未知';
  return { level: level, tag: tag, type: type, dc: dc, proxy: proxy, vpn: vpn, native: nat, score: b ? b.score : null, grade: b ? b.grade : null };
}

function riskLine(j) {
  return '机房' + yn(j.dc) + ' · 代理' + yn(j.proxy) + ' · VPN' + yn(j.vpn) + ' · 原生' + yn(j.native);
}

/* ------------------------------ 一致性 / IPv6 / DNS ------------------------------ */

function consistency(srcs) {
  var v4 = srcs.filter(function (s) {
    return s && s.ip && s.ip.indexOf(':') < 0;
  });
  var n = v4.length;
  if (n < 2) return { l: 'na', t: '来源不足（' + n + '）', n: n, ip: n ? v4[0].ip : null };
  var ips = uniq(v4.map(function (s) { return s.ip; }));
  var ccs = uniq(v4.map(function (s) { return s.cc; }).filter(Boolean));
  var asns = uniq(v4.map(function (s) { return s.asn; }).filter(Boolean));
  var info = v4.filter(function (s) { return s.cc; })[0] || v4[0];
  var base = { n: n, ip: ips[0], cc: ccs[0], asn: asns[0], country: (v4.filter(function (s) { return s.country; })[0] || {}).country };
  if (ips.length > 1) return Object.assign(base, { l: 'bad', t: '来源 IP 不一致：' + ips.join(' / ') });
  if (ccs.length > 1) return Object.assign(base, { l: 'warn', t: '国家不一致：' + ccs.join(' / ') });
  if (asns.length > 1) return Object.assign(base, { l: 'warn', t: 'ASN 不一致：' + asns.join(' / ') });
  if (n < 3) return Object.assign(base, { l: 'warn', t: '仅 ' + n + ' 个来源可用，一致' });
  return Object.assign(base, { l: 'ok', t: n + '/' + n + ' 来源一致 · ' + (ccs[0] || '?') + (asns[0] ? ' · AS' + asns[0] : '') });
}

async function ipv6Check(cc4) {
  var r = await getJSON('https://api6.ipify.org?format=json', { timeout: 5 });
  if (!r.data || !r.data.ip || r.data.ip.indexOf(':') < 0) return { has: false, l: 'ok', t: '无 IPv6' };
  var ip6 = r.data.ip;
  var g = await getJSON('https://ipwho.is/' + ip6, { timeout: 6 });
  var cc6 = g.data && g.data.success !== false ? g.data.country_code : null;
  if (!cc6) return { has: true, ip6: ip6, l: 'warn', t: '有 IPv6（归属未知）' };
  if (cc4 && cc6 !== cc4) return { has: true, ip6: ip6, cc6: cc6, l: 'bad', t: 'IPv6 在 ' + cc6 + '，与 IPv4（' + cc4 + '）不同，可能泄漏' };
  return { has: true, ip6: ip6, cc6: cc6, l: 'ok', t: '有 IPv6（同国）' };
}

async function dnsCheck(countryName) {
  var r = await getJSON('http://edns.ip-api.com/json', { timeout: 6 });
  var d = r.data;
  if (!d || !d.dns) return { l: 'na', t: 'DNS：未检测' };
  var geo = String(d.dns.geo || '');
  if (!countryName) return { l: 'na', t: 'DNS：' + geo };
  if (geo.toLowerCase().indexOf(String(countryName).toLowerCase()) === 0) return { l: 'ok', t: 'DNS：' + geo };
  return { l: 'warn', t: 'DNS 解析在 ' + geo + '，与出口国家不同' };
}

async function runConsistency(lite) {
  var fns = lite ? [srcCF, srcIpwho, srcIpinfo] : [srcCF, srcIpwho, srcIpinfo, srcIpsb, srcIpify];
  var srcs = (await Promise.all(fns.map(function (f) { return f(); }))).filter(Boolean);
  log(srcs);
  var c = consistency(srcs);
  var v6 = await ipv6Check(c.cc);
  var dns = lite ? null : await dnsCheck(c.country);
  return { c: c, v6: v6, dns: dns, srcs: srcs };
}

/* ------------------------------ 节点信息 ------------------------------ */

function valName(x) {
  if (x === null || x === undefined) return null;
  if (typeof x === 'string') return x;
  if (typeof x === 'object') return x.name || x.now || x.selected || null;
  return String(x);
}

async function nodeInfo() {
  var out = { chain: null, node: null, airport: ARG.airport || null };
  try {
    if (typeof $stash === 'undefined' || typeof $stash.selectGroupDetails !== 'function') {
      out.err = 'no $stash api';
      return out;
    }
    var r = await $stash.selectGroupDetails();
    if (DEBUG) console.log('selectGroupDetails: ' + JSON.stringify(r).slice(0, 3000));
    var map = {};
    var decisions = r && r.decisions;
    var groups = r && r.groups;
    if (Array.isArray(decisions)) {
      decisions.forEach(function (d) {
        if (d && typeof d === 'object') {
          var g = d.group || d.name;
          var s = valName(d.now || d.selected || d.decision || d.proxy);
          if (g && s) map[g] = s;
        }
      });
    } else if (decisions && typeof decisions === 'object') {
      Object.keys(decisions).forEach(function (k) {
        var s = valName(decisions[k]);
        if (s) map[k] = s;
      });
    }
    var order = [];
    if (Array.isArray(groups)) {
      groups.forEach(function (g) {
        if (g && typeof g === 'object' && g.name) {
          order.push(g.name);
          var s = valName(g.now || g.selected || g.decision);
          if (s && !(g.name in map)) map[g.name] = s;
        } else if (typeof g === 'string') order.push(g);
      });
    }
    var start = ARG.group && map[ARG.group] ? ARG.group : null;
    if (!start) {
      for (var i = 0; i < order.length; i++) {
        if (map[order[i]]) {
          start = order[i];
          break;
        }
      }
    }
    if (!start) start = Object.keys(map)[0] || null;
    if (!start) {
      out.err = 'no group';
      return out;
    }
    var chain = [start];
    var cur = start;
    for (var n = 0; n < 6 && map[cur]; n++) {
      cur = map[cur];
      chain.push(cur);
      if (chain.indexOf(cur) !== chain.length - 1) break;
    }
    out.chain = chain;
    out.node = chain[chain.length - 1];
  } catch (e) {
    out.err = String(e);
    log('nodeInfo error ' + e);
  }
  return out;
}

function nodeLine(ni) {
  if (!ni.node) return '节点：未读取到（开启 debug 查看日志）' + (ni.airport ? ' · 机场：' + ni.airport : '');
  var ch = ni.chain;
  var s = ch.length > 3 ? ch[0] + ' → … → ' + ch[ch.length - 1] : ch.join(' → ');
  return '节点：' + s + (ni.airport ? ' · 机场：' + ni.airport : '');
}

/* ------------------------------ 延迟 ------------------------------ */

async function latency() {
  var ms = [];
  var fail = 0;
  for (var i = 0; i < 3; i++) {
    var r = await http('https://cp.cloudflare.com/generate_204', { timeout: 5 });
    if (r.error || !(r.status >= 200 && r.status < 400)) fail++;
    else ms.push(r.ms);
  }
  if (!ms.length) return { l: 'bad', t: '延迟：不可达', min: null };
  var min = Math.min.apply(null, ms);
  var max = Math.max.apply(null, ms);
  var l = min <= 300 ? 'ok' : min <= 600 ? 'warn' : 'bad';
  return { l: l, min: min, jit: max - min, t: '延迟 ' + min + 'ms（抖动 ' + (max - min) + '）' + (fail ? ' · 丢 ' + fail + '/3' : '') };
}

/* ------------------------------ IP 变化 ------------------------------ */

var CHANGE_KEY = 'stashtiles.ipstate';

function readChange(ip) {
  var s = sget(CHANGE_KEY);
  if (!s) return { l: 'na', t: 'IP 变化：尚无基线', s: null };
  if (s.ip !== ip) return { l: 'warn', t: 'IP 已变化（' + s.ip + ' → ' + ip + '）', s: s, pending: true };
  var recent = s.prev && Date.now() - s.since < 3600 * 1000;
  return { l: recent ? 'warn' : 'ok', t: 'IP 稳定 ' + fmtDur(Date.now() - s.since), s: s };
}

/* ------------------------------ 应用汇总 ------------------------------ */

function appSummary() {
  var m = sget('stashtiles.apps');
  if (!m) return null;
  var names = Object.keys(m);
  var now = Date.now();
  var list = names
    .map(function (k) { return m[k]; })
    .filter(function (x) { return x && now - x.t < 48 * 3600 * 1000; });
  if (!list.length) return null;
  var okc = list.filter(function (x) { return x.l === 'ok'; }).length;
  var probs = list.filter(function (x) { return x.l !== 'ok'; }).map(function (x) { return x.n; });
  var l = okc === list.length ? 'ok' : probs.length * 2 >= list.length ? 'bad' : 'warn';
  return { l: l, t: '应用 ' + okc + '/' + list.length + ' 可用' + (probs.length ? '（' + probs.slice(0, 2).join('、') + (probs.length > 2 ? ' 等' : '') + ' 异常）' : '') };
}

/* ------------------------------ 各模式 ------------------------------ */

async function modeRisk() {
  var t = await trace();
  if (t.error) return mk('bad', '纯净度：无法获取 IP', '请求 Cloudflare trace 失败：' + t.error);
  var v = await getRisk(t.ip);
  var j = judgeRisk(v);
  var a = v.a;
  var city = (a && a.city) || '';
  var lines = [
    t.ip + ' · ' + (t.cc || '?') + (city ? ' ' + city : ''),
    '类型 ' + j.type + ' · 原生 ' + yn(j.native),
    '机房' + yn(j.dc) + ' · 代理' + yn(j.proxy) + ' · VPN' + yn(j.vpn)
  ];
  if (j.score !== null && j.score !== undefined) lines.push('纯净度 ' + j.score + '/100' + (j.grade ? '（' + j.grade + '）' : ''));
  if (j.level === 'na') lines = ['风险接口暂不可用', '稍后自动重试'];
  lines.push('数据：ipapi.is · ipjudge.org · ' + hhmm());
  var o = mk(j.level, '纯净度：' + j.tag, lines.join('\n'));
  o.url = 'https://ipjudge.org/ip/' + t.ip;
  return o;
}

async function modeConsistency() {
  var r = await runConsistency(false);
  var level = worst([r.c.l === 'na' ? 'warn' : r.c.l, r.v6.l, r.dns && r.dns.l === 'warn' ? 'warn' : 'ok']);
  var lines = [r.c.t, 'IPv6：' + r.v6.t, r.dns ? r.dns.t : '', '检测于 ' + hhmm()].filter(Boolean);
  return mk(level, '多源一致性：' + { ok: '一致', warn: '有差异', bad: '不一致', na: '未知' }[level], lines.join('\n'));
}

async function modeChange() {
  var t = await trace();
  if (t.error) return mk('bad', 'IP 变化：无法获取 IP', t.error);
  var ip = t.ip;
  var now = Date.now();
  var s = sget(CHANGE_KEY);
  var lines;
  var level = 'ok';
  if (!s) {
    s = { ip: ip, since: now, checked: now };
    lines = ['已记录基线 IP', ip];
  } else if (s.ip !== ip) {
    var old = s.ip;
    s = { ip: ip, since: now, prev: old, prevAt: now, checked: now };
    level = 'warn';
    lines = ['IP 已变化', old + ' → ' + ip];
    try {
      $notification.post('出口 IP 已变化', old + ' → ' + ip, '时间 ' + hhmm());
    } catch (e) {}
  } else {
    s.checked = now;
    var recent = s.prev && now - s.since < 3600 * 1000;
    if (recent) level = 'warn';
    lines = ['当前 ' + ip, '已稳定 ' + fmtDur(now - s.since)];
    if (s.prev) lines.push('上次变化：' + s.prev + ' → ' + s.ip);
  }
  sset(CHANGE_KEY, s);
  lines.push('检测于 ' + hhmm());
  return mk(level, 'IP 变化：' + (level === 'ok' ? '无' : '刚变化'), lines.join('\n'));
}

function cfJudge(r) {
  if (r.error) return { l: 'na', t: '失败' };
  var b = (r.body || '').slice(0, 20000);
  var st = r.status;
  if (/unsupported_country|unsupported_region/i.test(b)) return { l: 'bad', t: '地区不支持' };
  if (/error code: 10(20|06|05|10|15)|You are unable to access|Sorry, you have been blocked/i.test(b)) return { l: 'bad', t: '被拦截' };
  if (String(r.headers['cf-mitigated'] || '').toLowerCase() === 'challenge' || /Just a moment|cf-chl|challenge-platform|Verify you are human|Checking your browser/i.test(b)) return { l: 'warn', t: '触发验证' };
  if (st === 429) return { l: 'warn', t: '被限流' };
  if ((st >= 200 && st < 400) || st === 401 || st === 404 || st === 405) return { l: 'ok', t: '通过' };
  if (st === 403) return { l: 'warn', t: '403' };
  return { l: 'na', t: 'HTTP ' + st };
}

async function modeCF() {
  var control = { n: 'Cloudflare 官网（对照）', u: 'https://www.cloudflare.com/' };
  var targets = [
    { n: 'Discord API', u: 'https://discord.com/api/v9/gateway' },
    { n: 'OpenAI API', u: 'https://api.openai.com/v1/models' },
    { n: 'Anthropic API', u: 'https://api.anthropic.com/v1/models' }
  ];
  var all = [control].concat(targets);
  var res = await Promise.all(all.map(function (x) { return http(x.u, { timeout: 8 }); }));
  var js = res.map(cfJudge);
  log(js);
  var ctl = js[0];
  var rest = js.slice(1);
  var lines = [];
  var level;
  if (ctl.l === 'warn' || ctl.l === 'bad') {
    level = 'na';
    lines.push('对照站点也被验证，脚本自身可能被识别为非浏览器，结果不可靠');
  } else {
    level = worst(rest.map(function (x) { return x.l === 'na' ? 'ok' : x.l; }));
    if (rest.every(function (x) { return x.l === 'na'; })) level = 'na';
  }
  targets.forEach(function (x, i) {
    lines.push(x.n + '：' + rest[i].t);
  });
  lines.push('脚本非真实浏览器，结果仅供参考 · ' + hhmm());
  var tag = { ok: '未触发', warn: '有验证', bad: '被拦截', na: '不可靠' }[level];
  return mk(level, 'Cloudflare 挑战：' + tag, lines.join('\n'));
}

async function modeSummary() {
  var ps = await Promise.all([trace(), latency(), runConsistency(true), nodeInfo()]);
  var t = ps[0],
    lat = ps[1],
    cons = ps[2],
    ni = ps[3];
  if (t.error) {
    return mk('bad', '网络总览：无法联网', ['无法获取出口 IP：' + t.error, nodeLine(ni), lat.t, '检测于 ' + hhmm()].join('\n'));
  }
  var v = await getRisk(t.ip);
  var j = judgeRisk(v);
  var ch = readChange(t.ip);
  var apps = appSummary();
  var a = v.a;
  var asn = (a && a.asn) || cons.c.asn;
  var city = (a && a.city) || '';
  var line1 = (t.cc || '?') + (city ? ' ' + city : '') + (asn ? ' · AS' + asn : '') + ' · ' + j.type + ' · ' + t.ip;
  var v6t = cons.v6.has ? (cons.v6.l === 'ok' ? 'IPv6 同国' : 'IPv6 异常') : '无 IPv6';
  var agree = cons.c.l === 'na' ? '一致性未知' : cons.c.l === 'ok' ? '多源一致' : '多源有差异';
  var line4 = '纯净度 ' + j.tag + (j.score !== null && j.score !== undefined ? '(' + j.score + ')' : '') + ' · ' + riskLine(j);
  var line5 = [ch.t.replace('IP 变化：', ''), apps ? apps.t : null, hhmm()].filter(Boolean).join(' · ');
  var lines = [line1, nodeLine(ni), lat.t + ' · ' + v6t + ' · ' + agree, line4, line5];
  var level = worst([j.level === 'na' ? 'ok' : j.level, cons.c.l === 'na' ? 'ok' : cons.c.l, cons.v6.l, lat.l, ch.l === 'na' ? 'ok' : ch.l, apps ? apps.l : 'ok']);
  var o = mk(level, '网络总览 · ' + (t.cc || '?'), lines.join('\n'));
  o.url = 'https://ipjudge.org/ip/' + t.ip;
  return o;
}

function mk(level, title, content) {
  return { title: DOT[level] + ' ' + title, content: content, backgroundColor: COLOR[level], icon: ICON[level] };
}

/* ------------------------------ 入口 ------------------------------ */

(async function () {
  try {
    var out;
    if (MODE === 'risk') out = await modeRisk();
    else if (MODE === 'consistency') out = await modeConsistency();
    else if (MODE === 'change') out = await modeChange();
    else if (MODE === 'cf') out = await modeCF();
    else out = await modeSummary();
    finish(out);
  } catch (e) {
    console.log('net-checks error: ' + e);
    finish(mk('na', '检测出错', String(e).slice(0, 100)));
  }
})();

setTimeout(function () {
  finish(mk('na', '检测超时', '网络较慢或节点不可用，稍后自动重试'));
}, 45000);
