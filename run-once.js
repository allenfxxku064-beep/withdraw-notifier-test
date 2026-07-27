// 这是"单次执行"版本，专门给 GitHub Actions 免费定时任务用
// 每次被触发就跑一遍：检查新完成的提现->推送通知，同时处理一批用户发来的指令，然后退出
import fs from 'fs';
 
const BOT_TOKEN = process.env.BOT_TOKEN;
const RCPPAY_COOKIE = process.env.RCPPAY_COOKIE;
 
const SEEN_FILE = './seen-ids.json';
const OFFSET_FILE = './update-offset.json';
 
function loadJSON(path, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}
function saveJSON(path, data) {
  fs.writeFileSync(path, JSON.stringify(data));
}
 
const STATUS_MAP = {
  5: { emoji: '🟢', text: '成功' },
  // 遇到其他状态码后在这里补充
};
const CURRENCY_MAP = { 1: 'USDT' };
 
function formatStatus(code) {
  const f = STATUS_MAP[code];
  return f ? `${f.emoji} <b>${f.text}</b>` : `⚪ <b>状态码${code}（未知）</b>`;
}
function formatTime(iso) {
  if (!iso) return '-';
  return new Date(iso).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}
function buildMessage(r) {
  const currency = CURRENCY_MAP[r.currency] || `币种${r.currency}`;
  const lines = [`📋 提现更新 · 单号 <b>${r.id}</b>`, '', formatStatus(r.status)];
  lines.push(`💰 金额：<b>${r.amount} ${currency}</b>`);
  if (r.fee) lines.push(`✂️ 手续费：<b>${r.fee} ${currency}</b>`);
  lines.push(`🕐 ${formatTime(r.createdAt)} → ${formatTime(r.completedAt)}`);
  if (r.transactionHash) {
    const short = r.transactionHash.slice(0, 16) + '…';
    lines.push(`🔗 <a href="https://tronscan.org/#/transaction/${r.transactionHash}">查看链上记录（${short}）</a>`);
  }
  return lines.join('\n');
}
 
async function fetchWithdrawals() {
  const now = new Date();
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  const url = `https://teb-m.rcppay.com/api/v1/withdrawals?limit=50&from=${encodeURIComponent(start.toISOString())}&to=${encodeURIComponent(end.toISOString())}`;
  const res = await fetch(url, { headers: { accept: 'application/json', cookie: RCPPAY_COOKIE } });
  if (res.status === 401 || res.status === 403) throw new Error('Cookie已过期，需要重新登录后台获取');
  if (!res.ok) throw new Error(`接口请求失败：${res.status}`);
  const data = await res.json();
  return data.data || [];
}
 
async function sendTelegramMessage(chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const result = await res.json();
  if (!result.ok) console.error(`发送失败(${chatId})：`, result.description);
}
 
async function pushNewCompletions() {
  const seenIds = new Set(loadJSON(SEEN_FILE, []));
  let records;
  try {
    records = await fetchWithdrawals();
  } catch (err) {
    console.error('[拉取数据失败]', err.message);
    return;
  }
  const fresh = records.filter((r) => r.completedAt && !seenIds.has(r.id));
  for (const r of fresh) {
    await sendTelegramMessage(r.telegramId, buildMessage(r));
    seenIds.add(r.id);
    console.log(`[已推送] 单号${r.id} -> ${r.telegramId}`);
  }
  saveJSON(SEEN_FILE, [...seenIds]);
}
 
async function handleCommands() {
  let offset = loadJSON(OFFSET_FILE, 0);
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?offset=${offset}&timeout=0`);
  const data = await res.json();
  if (!data.ok) { console.error('[getUpdates错误]', data.description); return; }
 
  for (const update of data.result) {
    offset = update.update_id + 1;
    const msg = update.message;
    if (!msg || !msg.text) continue;
    const text = msg.text.trim();
    const senderId = msg.from.id;
    const chatId = msg.chat.id;
 
    if (['提现', '/withdraw', '状态', '/status'].includes(text)) {
      try {
        const all = await fetchWithdrawals();
        const mine = all.filter((r) => String(r.telegramId) === String(senderId));
        mine.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const top = mine.slice(0, 2);
        if (top.length === 0) {
          await sendTelegramMessage(chatId, '目前没有查到你的提现记录。');
        } else {
          const lines = [`📋 ID <b>${senderId}</b> 近 ${top.length} 笔`, ''];
          top.forEach((r, i) => { lines.push(buildMessage(r)); if (i < top.length - 1) lines.push('──────'); });
          await sendTelegramMessage(chatId, lines.join('\n'));
        }
      } catch (err) {
        await sendTelegramMessage(chatId, '查询失败，请稍后再试。');
      }
    } else if (['/help', '帮助'].includes(text)) {
      await sendTelegramMessage(chatId, '可用指令\n■ 打「提现」查你的出款进度\n■ 打「状态」也可以\n\n每笔会显示：状态、金额、手续费、时间、链上编号（可点）');
    }
  }
  saveJSON(OFFSET_FILE, offset);
}
 
function ensureStateFilesExist() {
  if (!fs.existsSync(SEEN_FILE)) saveJSON(SEEN_FILE, []);
  if (!fs.existsSync(OFFSET_FILE)) saveJSON(OFFSET_FILE, 0);
}
 
async function main() {
  ensureStateFilesExist();
  console.log('开始本轮检查...');
  await pushNewCompletions();
  await handleCommands();
  console.log('本轮结束');
}
 
main();
