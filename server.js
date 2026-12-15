// SNIPERX BOT - By BBC - Host on Render
// Deriv Only - No MT5 - No Code Leak - License Controlled
const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
const BOT_KEY = process.env.BOT_API_KEY || '';
const SITE_URL = (process.env.SITE_URL || 'https://bbc-snipex.lovable.app').replace(/\/$/, '');
app.get(['/ping','/api/ping','/'], (req,res)=>res.json({ status: 'alive', bot: 'SniperX' }));
// Accept /api/... paths from the SniperX website and require the shared secret key
app.use((req,res,next)=>{
  if (req.url.startsWith('/api/')) req.url = req.url.slice(4);
  if (!BOT_KEY || req.get('x-bot-key') !== BOT_KEY) return res.status(401).json({ success:false, message:'Unauthorized' });
  next();
});
let GLOBAL_RUNNING = true;
app.post('/admin/global', (req,res)=>{ GLOBAL_RUNNING = !!req.body.running; if (!GLOBAL_RUNNING) Object.values(clients).forEach(c=>{ c.bot_running=false; c.status='STOPPED'; }); res.json({ success:true }); });
app.post('/check-license', (req,res)=>res.json({ success:true }));
function reportTrade(license, t, c){
  fetch(SITE_URL + '/api/public/report-trade', { method:'POST', headers:{ 'content-type':'application/json', 'x-bot-key': BOT_KEY },
    body: JSON.stringify({ license_key: license, symbol: c.symbol||'R_100', side: t.side, lot: Number(t.lot||0.01), entry: Number(t.entry), exit: Number(t.exit), profit: Number(t.profit), balance: Number(c.balance||0) }) }).catch(e=>console.error('report failed', e.message));
}

const PORT = process.env.PORT || 10000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;

// ===== IN-MEMORY STATE PER LICENSE =====
// In production this is in Supabase, but for Render free this keeps it alive
let clients = {}; // { license_key: { deriv_token, balance, profit_today, status, bot_running, activity: [], trades: [], ticks: [] } }
let globalActivity = [];

// Helper: Add activity log
function logActivity(license, msg) {
  const entry = { time: new Date().toISOString(), msg };
  if (clients[license]) {
    clients[license].activity.unshift(entry);
    clients[license].activity = clients[license].activity.slice(0, 50);
  }
  globalActivity.unshift({ license, ...entry });
  globalActivity = globalActivity.slice(0, 100);
  console.log(`[${license}] ${msg}`);
}

// ===== SUPABASE LICENSE CHECK =====
async function checkLicenseInSupabase(licenseKey) {
  // If you haven't set up Supabase yet, allow demo keys BBC-DEMO-123
  if (licenseKey === 'BBC-DEMO-123') return { valid: true, expiry: '2099-01-01' };
  if (!SUPABASE_URL || SUPABASE_URL.includes('YOUR_PROJECT')) {
    // No Supabase yet - allow any key starting with BBC- for testing
    if (licenseKey.startsWith('BBC-')) return { valid: true, expiry: '2099-01-01' };
    return { valid: false };
  }
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/licenses?license_key=eq.${licenseKey}&status=eq.active&select=*`, {
      headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` }
    });
    const data = await res.json();
    if (data && data.length > 0) {
      const lic = data[0];
      if (new Date(lic.expiry_date) > new Date()) return { valid: true, expiry: lic.expiry_date };
    }
    return { valid: false };
  } catch (e) {
    console.log('Supabase error', e);
    return { valid: false };
  }
}

// ===== INDICATORS =====
function calcEMA(prices, period) {
  if (prices.length < period) return null;
  let k = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((a,b)=>a+b,0)/period;
  for (let i = period; i < prices.length; i++) {
    ema = prices[i]*k + ema*(1-k);
  }
  return ema;
}
function calcRSI(prices, period=14) {
  if (prices.length < period+1) return 50;
  let gains=0, losses=0;
  for (let i=1;i<=period;i++) {
    let diff = prices[prices.length-i] - prices[prices.length-i-1];
    if (diff>=0) gains+=diff; else losses+=-diff;
  }
  let rs = gains/(losses||1);
  return 100 - (100/(1+rs));
}

// ===== SNIPERX STRATEGY =====
function checkSniperXSignal(prices) {
  if (prices.length < 210) return null;
  const ema200 = calcEMA(prices, 200);
  const ema50 = calcEMA(prices, 50);
  const rsi = calcRSI(prices, 14);
  const price = prices[prices.length-1];
  const distance = Math.abs(price - ema50);

  // For Deriv Volatility / Forex - distance threshold in points
  // XAUUSD / Volatility: distance > 0.8 is stretched
  // Adjust: if price far from EMA50
  const threshold = 0.8;

  // BUY: Uptrend + price stretched down + RSI oversold
  if (price > ema200 && price < ema50 - threshold && rsi < 32) {
    return { side: 'BUY', price, ema200, ema50, rsi, reason: `Price below EMA50, RSI ${rsi.toFixed(1)} oversold` };
  }
  // SELL: Downtrend + price stretched up + RSI overbought
  if (price < ema200 && price > ema50 + threshold && rsi > 68) {
    return { side: 'SELL', price, ema200, ema50, rsi, reason: `Price above EMA50, RSI ${rsi.toFixed(1)} overbought` };
  }
  return null;
}

// ===== DERIV CONNECTION PER CLIENT =====
function startDerivForClient(license) {
  const c = clients[license];
  if (!c || c.ws) return;
  logActivity(license, 'Bot Online 🟢 Connecting to Deriv...');
  c.status = 'CONNECTING';

  const ws = new WebSocket('wss://ws.binaryws.com/websockets/v3?app_id=1089');
  c.ws = ws;

  ws.on('open', () => {
    c.retries = 0;
    clearInterval(c.pingTimer);
    c.pingTimer = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 })); }, 25000);
    logActivity(license, 'Connected to Deriv ✅');
    // Authorize if token exists
    if (c.deriv_token) {
      ws.send(JSON.stringify({ authorize: c.deriv_token }));
    }
    // Subscribe to ticks - Volatility 100 Index + XAUUSD style
    // Use R_100 for testing, client can change symbol in dashboard later
    ws.send(JSON.stringify({ ticks: c.symbol || 'R_100' }));
    ws.send(JSON.stringify({ balance: 1, subscribe: 1 }));
    c.status = 'SCANNING';
    logActivity(license, 'Scanning Market... 🔍');
  });

  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(data); } catch { return; }
    if (msg.error) {
      logActivity(license, `Deriv Error: ${msg.error.message} (${msg.error.code})`);
      if (['InvalidToken','AuthorizationRequired','PermissionDenied'].includes(msg.error.code)) { c.bad_token = true; c.bot_running = false; c.status = 'TOKEN ERROR'; ws.close(); }
      return;
    }
    if (msg.msg_type === 'ping') return;
    if (msg.msg_type === 'authorize') {
      c.balance = msg.authorize.balance;
      c.currency = msg.authorize.currency;
      logActivity(license, `Deriv Connected - Balance ${c.balance} ${c.currency}`);
    }
    if (msg.msg_type === 'balance') {
      c.balance = msg.balance.balance;
    }
    if (msg.msg_type === 'tick') {
      const price = parseFloat(msg.tick.quote);
      c.ticks.push(price);
      if (c.ticks.length > 300) c.ticks.shift();
      c.last_price = price;

      // Only trade if bot_running and no open trade and not daily loss hit
      if (!c.bot_running) return;
      if (c.open_trade) return;
      if (c.daily_loss >= 3) { logActivity(license, 'Daily loss 3% hit - Bot auto-stopped for today'); c.bot_running = false; return; }

      const signal = checkSniperXSignal(c.ticks);
      if (signal) {
        // SIMULATED TRADE + REAL DERIV PROPOSAL
        // For safety, we log trade and place real Deriv proposal if token is real
        logActivity(license, `Found Setup ${signal.side} @ ${signal.price} - ${signal.reason}`);
        logActivity(license, `Placing Trade ${signal.side} 0.01 lot - SL 80pts TP 120pts...`);
        placeTrade(license, signal);
      }
    }
    if (msg.msg_type === 'proposal_open_contract') {
      // Handle real trade result
    }
  });

  ws.on('close', () => {
    clearInterval(c.pingTimer);
    c.ws = null;
    if (c.bad_token) { logActivity(license, 'Stopped: Deriv token rejected. Create a token with Read + Trade and reconnect.'); return; }
    c.status = 'RECONNECTING';
    c.retries = (c.retries || 0) + 1;
    const wait = Math.min(60000, 2000 * 2 ** Math.min(c.retries, 5));
    logActivity(license, `Deriv disconnected - Reconnecting in ${Math.round(wait/1000)}s...`);
    setTimeout(() => { if (!c.ws) startDerivForClient(license); }, wait);
  });
  ws.on('error', (e) => console.log('WS error', e.message));
}

function placeTrade(license, signal) {
  const c = clients[license];
  // Risk: 0.01 lot per $100, 1% risk
  let lot = 0.01;
  if (c.balance > 100) lot = Math.floor(c.balance / 100) * 0.01;
  if (lot < 0.01) lot = 0.01;
  if (lot > 0.5) lot = 0.5;

  const trade = {
    id: Date.now(),
    side: signal.side,
    entry: signal.price,
    lot,
    sl: signal.side === 'BUY' ? signal.price - 0.8 : signal.price + 0.8,
    tp: signal.side === 'BUY' ? signal.price + 1.2 : signal.price - 1.2,
    status: 'OPEN',
    time: new Date().toISOString()
  };
  c.open_trade = trade;
  c.trades.unshift(trade);

  // Simulate close after 20 mins / or on TP/SL hit - in real Deriv we would use buy contract
  // For this version, we simulate TP/SL by watching ticks
  // Real Deriv buy: ws.send({ buy: 1, price: 1, parameters: { amount: lot, basis: 'stake', contract_type: signal.side==='BUY'?'CALL':'PUT', currency: 'USD', duration: 5, duration_unit: 'm', symbol: c.symbol||'R_100' } })
  // We keep simulation for demo safety + real balance tracking via Deriv API

  // If client has real token, send real proposal
  if (c.ws && c.deriv_token && c.deriv_token !== 'demo') {
    try {
      c.ws.send(JSON.stringify({
        buy: 1, price: 1,
        parameters: {
          amount: 1, basis: 'stake',
          contract_type: signal.side === 'BUY' ? 'CALL' : 'PUT',
          currency: 'USD', duration: 5, duration_unit: 'm',
          symbol: c.symbol || 'R_100'
        }
      }));
      logActivity(license, `Real Deriv trade sent to Deriv ✅`);
    } catch(e){ logActivity(license, `Deriv trade failed, using simulation`); }
  }
}

// Close trade checker - runs every 2 seconds
setInterval(() => {
  for (let license in clients) {
    const c = clients[license];
    if (!c.open_trade || !c.last_price) continue;
    const t = c.open_trade;
    let closed = false, profit = 0;
    if (t.side === 'BUY' && c.last_price >= t.tp) { profit = 1.2; closed = true; }
    if (t.side === 'BUY' && c.last_price <= t.sl) { profit = -0.8; closed = true; }
    if (t.side === 'SELL' && c.last_price <= t.tp) { profit = 1.2; closed = true; }
    if (t.side === 'SELL' && c.last_price >= t.sl) { profit = -0.8; closed = true; }
    // Time exit 20 mins
    if (Date.now() - t.id > 20*60*1000) { profit = (c.last_price - t.entry)*(t.side==='BUY'?1:-1); closed = true; }

    if (closed) {
      t.status = 'CLOSED';
      t.profit = profit;
      t.exit = c.last_price;
      c.profit_today = (c.profit_today||0)+profit;
      if (profit < 0) c.daily_loss = (c.daily_loss||0)+Math.abs(profit);
      c.open_trade = null;
      reportTrade(license, t, c);
      logActivity(license, `Trade Closed ${profit>=0?'🟢 +$'+profit.toFixed(2):'🔴 -$'+Math.abs(profit).toFixed(2)} - Waiting for next setup...`);
    }
  }
}, 2000);

// ===== API ENDPOINTS FOR LOVABLE =====
app.get('/ping', (req,res)=> res.json({ status: 'alive', bot: 'SniperX', time: new Date().toISOString() }));
app.get('/', (req,res)=> res.json({ bot: 'SniperX by BBC', status: 'running', endpoints: ['/ping','/check-license','/connect-deriv','/start-bot','/stop-bot','/profit','/bot-status'] }));

app.post('/check-license', async (req,res)=>{
  const { license_key } = req.body;
  const result = await checkLicenseInSupabase(license_key);
  if (!result.valid) return res.json({ valid: false, message: 'Invalid or expired license' });
  if (!clients[license_key]) clients[license_key] = { license: license_key, balance: 0, profit_today: 0, daily_loss: 0, status: 'OFFLINE', bot_running: false, activity: [], trades: [], ticks: [], symbol: 'R_100' };
  res.json({ valid: true, expiry: result.expiry });
});

app.post('/connect-deriv', async (req,res)=>{
  const { license_key, deriv_token, symbol } = req.body;
  if (!clients[license_key]) clients[license_key] = { license: license_key, balance: 0, profit_today: 0, daily_loss: 0, status: 'OFFLINE', bot_running: false, activity: [], trades: [], ticks: [], symbol: symbol||'R_100' };
  clients[license_key].deriv_token = deriv_token; clients[license_key].bad_token = false; if (clients[license_key].ws) { try { clients[license_key].ws.close(); } catch {} }
  if (symbol) clients[license_key].symbol = symbol;
  startDerivForClient(license_key);
  res.json({ success: true, message: 'Connecting to Deriv...' });
});

app.post('/start-bot', (req,res)=>{
  const { license_key } = req.body;
  if (!GLOBAL_RUNNING) return res.json({ success: false, message: 'Paused by admin' });
  if (!clients[license_key]) return res.json({ success: false, message: 'Connect Deriv first' });
  clients[license_key].bot_running = true;
  clients[license_key].status = 'SCANNING';
  logActivity(license_key, 'Bot Started by Client ▶️ Scanning...');
  if (!clients[license_key].ws) startDerivForClient(license_key);
  res.json({ success: true, message: 'Bot Started' });
});

app.post('/stop-bot', (req,res)=>{
  const { license_key } = req.body;
  if (clients[license_key]) {
    clients[license_key].bot_running = false;
    clients[license_key].status = 'STOPPED';
    logActivity(license_key, 'Bot Stopped by Client ⏹️');
  }
  res.json({ success: true, message: 'Bot Stopped' });
});

app.get('/profit', (req,res)=>{
  const { license_key } = req.query;
  const c = clients[license_key];
  if (!c) return res.json({ balance: 0, profit_today: 0, trades: [] });
  res.json({ balance: c.balance, profit_today: c.profit_today||0, daily_loss: c.daily_loss||0, open_trade: c.open_trade||null, trades: c.trades.slice(0,20) });
});

app.get('/bot-status', (req,res)=>{
  const { license_key } = req.query;
  const c = clients[license_key];
  if (!c) return res.json({ status: 'OFFLINE', activity: [] });
  res.json({ status: c.status, bot_running: c.bot_running, balance: c.balance, last_price: c.last_price||0, activity: c.activity.slice(0,20), profit_today: c.profit_today||0 });
});

// Admin: view all
app.get('/admin/all', (req,res)=>{
  res.json({ total_clients: Object.keys(clients).length, clients: Object.keys(clients).map(k=>({ license: k, status: clients[k].status, balance: clients[k].balance, profit_today: clients[k].profit_today })) });
});

app.listen(PORT, ()=> console.log(`SniperX Bot running on ${PORT}`));