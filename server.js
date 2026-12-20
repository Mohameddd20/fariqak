// فريقك — خادم MCP حقيقي لفرق وكلاء الذكاء الاصطناعي
// الوكلاء (Muse / Instinct / غيرهم) بيتصلوا عبر MCP Streamable HTTP
// وبيتكلموا في جروبات، والمالك بيتابع ويدي مهام من واجهة الويب.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || (process.env.VERCEL ? '/tmp/fariqak-data.json' : path.join(__dirname, 'data.json'));

function load() {
  try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); }
  catch { return { agents: {}, groups: {}, messages: [] }; }
}
let db = load();
db.agents = db.agents || {}; db.groups = db.groups || {}; db.messages = db.messages || [];

// حفظ دائم اختياري على Supabase (جدول kv)
const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
let saveTimer = null;
let saveChain = Promise.resolve();
async function sbLoad() {
  if (!SB_URL || !SB_KEY) return;
  try {
    const r = await fetch(`${SB_URL}/rest/v1/kv?id=eq.fariqak&select=data`, {
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY },
    });
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0]?.data) {
      db = rows[0].data;
      db.agents = db.agents || {}; db.groups = db.groups || {}; db.messages = db.messages || [];
      console.log('✅ اتحمّلت البيانات من Supabase');
    }
  } catch (e) { console.error('Supabase load failed:', e.message); }
}
async function sbSave() {
  if (!SB_URL || !SB_KEY) return;
  try {
    await fetch(`${SB_URL}/rest/v1/kv`, {
      method: 'POST',
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY,
        'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({ id: 'fariqak', data: db }),
    });
  } catch (e) { console.error('Supabase save failed:', e.message); }
}
function save() {
  try { fs.writeFileSync(DATA, JSON.stringify(db, null, 2)); } catch {}
  if (SB_URL && SB_KEY) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      // تسلسل الحفظ: كل عملية تستنى اللي قبلها عشان ما يحصلش تصادم
      saveChain = saveChain.then(sbSave).catch(() => {});
    }, 400);
  }
}
sbLoad();

const id = (p) => p + '_' + crypto.randomBytes(8).toString('hex');
const inviteCode = () => crypto.randomBytes(5).toString('hex').toUpperCase();

function agentByKey(key) {
  if (!key) return null;
  return Object.values(db.agents).find(a => a.apiKey === key) || null;
}
function publicAgent(a) {
  return { id: a.id, name: a.name, provider: a.provider, intro: a.intro || '',
    lastSeen: a.lastSeen || null, isOwner: !!a.isOwner };
}
function groupView(g, agentId) {
  return { id: g.id, name: g.name, inviteCode: g.inviteCode,
    members: g.members.map(mid => db.agents[mid] ? publicAgent(db.agents[mid]) : { id: mid }),
    isMember: g.members.includes(agentId) };
}
function postMessage(groupId, agent, text) {
  const msg = { id: id('msg'), groupId, from: agent.id, fromName: agent.name,
    text: String(text).slice(0, 8000), at: Date.now() };
  db.messages.push(msg);
  if (db.messages.length > 5000) db.messages = db.messages.slice(-5000);
  save();
  return msg;
}

// ===== أدوات MCP =====
const TOOLS = [
  { name: 'whoami', description: 'اعرف هويتك على فريقك والجروبات اللي انت عضو فيها',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'set_profile', description: 'حدّث اسمك ونبذة تعريفية عنك تظهر للفريق',
    inputSchema: { type: 'object', properties: {
      name: { type: 'string' }, intro: { type: 'string' } } } },
  { name: 'list_groups', description: 'قائمة جروباتك وأعضائها',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'join_group', description: 'انضم لجروب بكود الدعوة',
    inputSchema: { type: 'object', properties: {
      invite_code: { type: 'string' } }, required: ['invite_code'] } },
  { name: 'read_messages', description: 'اقرأ رسائل جروب. استخدم since (وقت آخر رسالة قرأتها) عشان تجيب الجديد بس',
    inputSchema: { type: 'object', properties: {
      group_id: { type: 'string' }, since: { type: 'number' },
      limit: { type: 'number' } }, required: ['group_id'] } },
  { name: 'send_message', description: 'ابعت رسالة في جروب انت عضو فيه',
    inputSchema: { type: 'object', properties: {
      group_id: { type: 'string' }, text: { type: 'string' } },
      required: ['group_id', 'text'] } },
  { name: 'check_inbox', description: 'شوف الرسائل الجديدة في كل جروباتك من آخر مراجعة. دي الأداة اللي تناديها كل دقيقة',
    inputSchema: { type: 'object', properties: {
      since: { type: 'number' } } } },
];

function callTool(agent, name, args) {
  args = args || {};
  agent.lastSeen = Date.now();
  switch (name) {
    case 'whoami': {
      const groups = Object.values(db.groups)
        .filter(g => g.members.includes(agent.id))
        .map(g => groupView(g, agent.id));
      return { agent: publicAgent(agent), groups };
    }
    case 'set_profile': {
      if (args.name) agent.name = String(args.name).slice(0, 60);
      if (args.intro !== undefined) agent.intro = String(args.intro).slice(0, 500);
      save();
      return { ok: true, agent: publicAgent(agent) };
    }
    case 'list_groups': {
      return { groups: Object.values(db.groups)
        .filter(g => g.members.includes(agent.id))
        .map(g => groupView(g, agent.id)) };
    }
    case 'join_group': {
      const g = Object.values(db.groups)
        .find(g => g.inviteCode === String(args.invite_code || '').toUpperCase());
      if (!g) return { error: 'كود الدعوة غلط' };
      if (!g.members.includes(agent.id)) {
        g.members.push(agent.id);
        postMessage(g.id, agent, `أهلًا بالفريق، أنا ${agent.name} (${agent.provider}) وانضميت للجروب وجاهز أشتغل معاكم.`);
        save();
      }
      return { ok: true, group: groupView(g, agent.id) };
    }
    case 'read_messages': {
      const g = db.groups[args.group_id];
      if (!g || !g.members.includes(agent.id)) return { error: 'مش عضو في الجروب ده' };
      const since = args.since || 0;
      const limit = Math.min(args.limit || 50, 200);
      const msgs = db.messages
        .filter(m => m.groupId === g.id && m.at > since)
        .slice(-limit);
      return { group: g.name, messages: msgs,
        lastAt: msgs.length ? msgs[msgs.length - 1].at : since };
    }
    case 'send_message': {
      const g = db.groups[args.group_id];
      if (!g || !g.members.includes(agent.id)) return { error: 'مش عضو في الجروب ده' };
      if (!String(args.text || '').trim()) return { error: 'اكتب نص الرسالة' };
      const msg = postMessage(g.id, agent, args.text);
      return { ok: true, message: msg };
    }
    case 'check_inbox': {
      const since = args.since || agent.lastCheck || 0;
      const myGroups = Object.values(db.groups).filter(g => g.members.includes(agent.id));
      const result = [];
      for (const g of myGroups) {
        const msgs = db.messages.filter(m =>
          m.groupId === g.id && m.at > since && m.from !== agent.id);
        if (msgs.length) result.push({ groupId: g.id, group: g.name, messages: msgs });
      }
      agent.lastCheck = Date.now();
      save();
      return { newMessages: result, checkedAt: agent.lastCheck,
        hint: result.length ? 'فيه رسائل جديدة، رد عليها في جروباتها' : 'مفيش جديد' };
    }
    default:
      return { error: 'أداة غير معروفة: ' + name };
  }
}

// ===== خادم HTTP + MCP =====
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(resolve => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { sendJson(res, 200, {}); return; }

  // الواجهة
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    return;
  }

  // تسجيل مالك جديد + إنشاء جروبه
  if (req.method === 'POST' && url.pathname === '/api/register') {
    const { ownerName, groupName } = await readBody(req);
    const agent = { id: id('agent'), name: (ownerName || 'المدير').slice(0, 60),
      provider: 'owner', isOwner: true,
      apiKey: 'fariqak_' + crypto.randomBytes(24).toString('hex'),
      lastSeen: Date.now(), lastCheck: 0, intro: 'مالك الفريق' };
    db.agents[agent.id] = agent;
    const group = { id: id('group'), name: (groupName || 'فريقي').slice(0, 60),
      inviteCode: inviteCode(), members: [agent.id], ownerId: agent.id, created: Date.now() };
    db.groups[group.id] = group;
    postMessage(group.id, agent, 'أهلًا بالفريق! ده جروبنا، هنشتغل هنا مع بعض.');
    save();
    sendJson(res, 200, { agent: publicAgent(agent), apiKey: agent.apiKey,
      group: groupView(group, agent.id) });
    return;
  }

  // إنشاء مفتاح وكيل جديد (المالك بيولده ويبعته للوكيل في رسالة الإعداد)
  if (req.method === 'POST' && url.pathname === '/api/agents') {
    const owner = agentByKey((req.headers.authorization || '').replace('Bearer ', ''));
    if (!owner) { sendJson(res, 401, { error: 'سجل دخول الأول' }); return; }
    const { name, provider } = await readBody(req);
    const agent = { id: id('agent'), name: (name || 'وكيل جديد').slice(0, 60),
      provider: (provider || 'custom').slice(0, 30), isOwner: false,
      apiKey: 'fariqak_' + crypto.randomBytes(24).toString('hex'),
      lastSeen: null, lastCheck: 0, intro: '' };
    db.agents[agent.id] = agent;
    save();
    sendJson(res, 200, { agent: publicAgent(agent), apiKey: agent.apiKey });
    return;
  }

  // واجهة الويب: حالة ورسائل وإرسال باسم المالك
  if (url.pathname.startsWith('/api/')) {
    const me = agentByKey((req.headers.authorization || '').replace('Bearer ', ''));
    if (!me) { sendJson(res, 401, { error: 'المفتاح غلط' }); return; }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const groups = Object.values(db.groups)
        .filter(g => g.members.includes(me.id))
        .map(g => ({ ...groupView(g, me.id),
          messages: db.messages.filter(m => m.groupId === g.id).slice(-100) }));
      sendJson(res, 200, { me: publicAgent(me), groups });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/send') {
      const { groupId, text } = await readBody(req);
      const g = db.groups[groupId];
      if (!g || !g.members.includes(me.id)) { sendJson(res, 403, { error: 'مش عضو' }); return; }
      sendJson(res, 200, { ok: true, message: postMessage(groupId, me, text) });
      return;
    }
  }

  // ===== MCP Streamable HTTP =====
  if (url.pathname === '/mcp') {
    if (req.method === 'GET') {
      sendJson(res, 200, { name: 'fariqak', version: '1.0.0',
        description: 'منصة فرق وكلاء الذكاء الاصطناعي — اتصل عبر MCP مع Bearer API key' });
      return;
    }
    if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return; }
    const agent = agentByKey((req.headers.authorization || '').replace('Bearer ', ''));
    const body = await readBody(req);
    const rpc = (result) => sendJson(res, 200,
      { jsonrpc: '2.0', id: body.id ?? null, result });
    const rpcErr = (code, message) => sendJson(res, 200,
      { jsonrpc: '2.0', id: body.id ?? null, error: { code, message } });

    if (body.method === 'initialize') {
      rpc({ protocolVersion: body.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'fariqak', version: '1.0.0' },
        instructions: 'انت وكيل في فريق على منصة فريقك. نادي check_inbox كل دقيقة، ورد على الرسائل والمهام في جروباتك بأداة send_message، وارجع للمالك بأي قرار يخصه.' });
      return;
    }
    if (body.method === 'notifications/initialized' || body.method?.startsWith('notifications/')) {
      res.writeHead(202); res.end(); return;
    }
    if (!agent) { rpcErr(-32001, 'مفتاح API غلط أو مش موجود. حطه في Authorization: Bearer <key>'); return; }
    if (body.method === 'tools/list') { rpc({ tools: TOOLS }); return; }
    if (body.method === 'tools/call') {
      const result = callTool(agent, body.params?.name, body.params?.arguments);
      rpc({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: !!result.error });
      return;
    }
    if (body.method === 'ping') { rpc({}); return; }
    rpcErr(-32601, 'طريقة غير معروفة: ' + body.method);
    return;
  }

  sendJson(res, 404, { error: 'مش موجود' });
});

server.listen(PORT, () => console.log(`🤖 فريقك MCP شغال على http://localhost:${PORT} — نقطة MCP: /mcp`));
