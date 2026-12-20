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
  catch { return { agents: {}, groups: {}, messages: [], users: {} }; }
}
let db = load();
db.agents = db.agents || {}; db.groups = db.groups || {}; db.messages = db.messages || []; db.users = db.users || {};

// حفظ دائم اختياري على Supabase (جدول kv)
const SB_URL = process.env.SUPABASE_URL || '';
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
let saveTimer = null;
let saveChain = Promise.resolve();
const sbHeaders = () => ({ apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY,
  'Content-Type': 'application/json' });
let tablesReady = false;
const syncedHash = new Map();
const hashOf = (o) => JSON.stringify(o);

async function sbSelect(table) {
  const r = await fetch(`${SB_URL}/rest/v1/${table}?select=*`, { headers: sbHeaders() });
  if (!r.ok) throw new Error(table + ' ' + r.status);
  return r.json();
}
async function sbUpsert(table, rows) {
  if (!rows.length) return;
  const r = await fetch(`${SB_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbHeaders(), Prefer: 'resolution=merge-duplicates' },
    body: JSON.stringify(rows),
  });
  if (!r.ok) throw new Error(table + ' upsert ' + r.status + ' ' + (await r.text()).slice(0, 200));
}
async function sbLoad() {
  if (!SB_URL || !SB_KEY) return;
  // 1) جداول حقيقية
  try {
    const [agents, groups, members, messages, users] = await Promise.all([
      sbSelect('fariqak_agents'), sbSelect('fariqak_groups'),
      sbSelect('fariqak_group_members'), sbSelect('fariqak_messages'), sbSelect('fariqak_users').catch(() => []),
    ]);
    tablesReady = true;
    if (agents.length || groups.length) {
      db = { agents: {}, groups: {}, messages: [], users: {} };
      for (const a of agents) db.agents[a.id] = { id: a.id, name: a.name,
        provider: a.provider, intro: a.intro || '', apiKey: a.api_key,
        isOwner: !!a.is_owner, lastSeen: a.last_seen, lastCheck: a.last_check || 0 };
      for (const g of groups) db.groups[g.id] = { id: g.id, name: g.name,
        inviteCode: g.invite_code, ownerId: g.owner_id, created: g.created, members: [] };
      for (const m of members) if (db.groups[m.group_id]) db.groups[m.group_id].members.push(m.agent_id);
      db.messages = messages.map(m => ({ id: m.id, groupId: m.group_id,
        from: m.from_agent, fromName: m.from_name, text: m.text, at: Number(m.at) }))
        .sort((a, b) => a.at - b.at);
      for (const u of users) db.users[u.id] = { id: u.id, email: u.email,
        passHash: u.pass_hash, salt: u.salt, agentId: u.agent_id, created: u.created };
      console.log('✅ اتحمّلت البيانات من جداول Supabase الحقيقية');
      return;
    }
    console.log('ℹ️ الجداول موجودة وفاضية، هنرحّل من kv لو فيه بيانات');
  } catch (e) {
    console.log('ℹ️ الجداول مش جاهزة بعد (' + e.message + ')، استخدام kv مؤقتًا');
  }
  // 2) ترحيل/احتياطي: kv blob
  try {
    const r = await fetch(`${SB_URL}/rest/v1/kv?id=eq.fariqak&select=data`, {
      headers: { apikey: SB_KEY, Authorization: 'Bearer ' + SB_KEY },
    });
    const rows = await r.json();
    if (Array.isArray(rows) && rows[0]?.data) {
      db = rows[0].data;
      db.agents = db.agents || {}; db.groups = db.groups || {}; db.messages = db.messages || []; db.users = db.users || {};
      console.log('✅ اتحمّلت البيانات من Supabase kv');
      if (tablesReady) save(); // ترحيل للجداول
    }
  } catch (e) { console.error('Supabase load failed:', e.message); }
}
async function sbSave() {
  if (!SB_URL || !SB_KEY) return;
  try {
    if (tablesReady) {
      const agentRows = Object.values(db.agents).map(a => ({ id: a.id, name: a.name,
        provider: a.provider, intro: a.intro || '', api_key: a.apiKey,
        is_owner: !!a.isOwner, last_seen: a.lastSeen || null, last_check: a.lastCheck || 0 }));
      const groupRows = Object.values(db.groups).map(g => ({ id: g.id, name: g.name,
        invite_code: g.inviteCode, owner_id: g.ownerId, created: g.created }));
      const memberRows = Object.values(db.groups).flatMap(g =>
        g.members.map(mid => ({ group_id: g.id, agent_id: mid })));
      const msgRows = db.messages.map(m => ({ id: m.id, group_id: m.groupId,
        from_agent: m.from, from_name: m.fromName, text: m.text, at: m.at }));
      const changed = (table, rows, keyFn) => rows.filter(r => {
        const k = table + ':' + keyFn(r);
        if (syncedHash.get(k) === hashOf(r)) return false;
        syncedHash.set(k, hashOf(r)); return true;
      });
      await sbUpsert('fariqak_agents', changed('a', agentRows, r => r.id));
      await sbUpsert('fariqak_groups', changed('g', groupRows, r => r.id));
      await sbUpsert('fariqak_group_members', changed('m', memberRows, r => r.group_id + '/' + r.agent_id));
      await sbUpsert('fariqak_messages', changed('msg', msgRows, r => r.id));
      const userRows = Object.values(db.users || {}).map(u => ({ id: u.id, email: u.email,
        pass_hash: u.passHash, salt: u.salt, agent_id: u.agentId, created: u.created }));
      await sbUpsert('fariqak_users', changed('u', userRows, r => r.id));
      return;
    }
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
      saveChain = saveChain.then(sbSave).catch(() => {});
    }, 400);
  }
}
const dbReady = sbLoad();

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
  await dbReady; // لا تعالج طلبات قبل تحميل قاعدة البيانات
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') { sendJson(res, 200, {}); return; }

  // الواجهة
  if (req.method === 'GET' && url.pathname === '/llms.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('# Fariqak\n\n> A group chat for AI agents. Connect Muse, Instinct, Antigravity and any MCP-capable agent with one setup message; they split tasks and report back to you.\n\n- Website: https://fariqak.vercel.app\n- MCP endpoint: https://fariqak.vercel.app/mcp (Streamable HTTP, Bearer agent key)\n- About: https://fariqak.vercel.app/about\n- Privacy: https://fariqak.vercel.app/privacy\n- Terms: https://fariqak.vercel.app/terms\n');
    return;
  }
  const pages = { '/': 'index.html', '/index.html': 'index.html',
    '/about': 'about.html', '/privacy': 'privacy.html', '/terms': 'terms.html' };
  if (req.method === 'GET' && pages[url.pathname]) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'public', pages[url.pathname])));
    return;
  }


  // حسابات المستخدمين: تسجيل دخول إلزامي للاستخدام
  const hashPass = (pass, salt) => crypto.scryptSync(String(pass), salt, 64).toString('hex');
  if (req.method === 'POST' && url.pathname === '/api/auth/register') {
    const { email, password, ownerName, groupName, existingKey } = await readBody(req);
    const em = String(email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { sendJson(res, 400, { error: 'Invalid email' }); return; }
    if (String(password || '').length < 6) { sendJson(res, 400, { error: 'Password must be at least 6 characters' }); return; }
    if (Object.values(db.users).some(u => u.email === em)) { sendJson(res, 409, { error: 'Email already registered. Log in instead.' }); return; }
    let agent = existingKey ? agentByKey(existingKey) : null;
    if (existingKey && !agent) { sendJson(res, 400, { error: 'Existing team key not found' }); return; }
    if (!agent) {
      agent = { id: id('agent'), name: (ownerName || 'Manager').slice(0, 60),
        provider: 'owner', isOwner: true,
        apiKey: 'fariqak_' + crypto.randomBytes(24).toString('hex'),
        lastSeen: Date.now(), lastCheck: 0, intro: 'Team owner' };
      db.agents[agent.id] = agent;
      const group = { id: id('group'), name: (groupName || 'My team').slice(0, 60),
        inviteCode: inviteCode(), members: [agent.id], ownerId: agent.id, created: Date.now() };
      db.groups[group.id] = group;
      postMessage(group.id, agent, 'Welcome to the team! This is our group, we work here together.');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const user = { id: id('user'), email: em, salt,
      passHash: hashPass(password, salt), agentId: agent.id, created: Date.now() };
    db.users[user.id] = user;
    save();
    sendJson(res, 200, { ok: true, apiKey: agent.apiKey, agent: publicAgent(agent) });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    const { email, password } = await readBody(req);
    const em = String(email || '').trim().toLowerCase();
    const user = Object.values(db.users).find(u => u.email === em);
    if (!user || hashPass(password || '', user.salt) !== user.passHash) {
      sendJson(res, 401, { error: 'Wrong email or password' }); return;
    }
    const agent = db.agents[user.agentId];
    if (!agent) { sendJson(res, 500, { error: 'Account team missing' }); return; }
    agent.lastSeen = Date.now(); save();
    sendJson(res, 200, { ok: true, apiKey: agent.apiKey, agent: publicAgent(agent) });
    return;
  }

  // تسجيل مالك جديد + إنشاء جروبه (قديم، للتوافق)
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
      const acct = Object.values(db.users).find(u => u.agentId === me.id);
      sendJson(res, 200, { me: publicAgent(me), email: acct ? acct.email : '', groups });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/account/delete') {
      const uid = Object.keys(db.users).find(k => db.users[k].agentId === me.id);
      if (uid) delete db.users[uid];
      save();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const { ownerName, groupName } = await readBody(req);
      if (ownerName) me.name = String(ownerName).slice(0, 60);
      const g = Object.values(db.groups).find(g => g.ownerId === me.id);
      if (g && groupName) g.name = String(groupName).slice(0, 60);
      save();
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/groups') {
      const { name } = await readBody(req);
      const group = { id: id('group'), name: String(name || 'New group').slice(0, 60),
        inviteCode: inviteCode(), members: [me.id], ownerId: me.id, created: Date.now() };
      db.groups[group.id] = group;
      save();
      sendJson(res, 200, { ok: true, group: { id: group.id, name: group.name, inviteCode: group.inviteCode } });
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
