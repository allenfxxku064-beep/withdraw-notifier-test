import 'dotenv/config';
import fs from 'fs';

const BOT_TOKEN = process.env.BOT_TOKEN;
const RCPPAY_COOKIE = process.env.RCPPAY_COOKIE;
const POLL_INTERVAL_SECONDS = Number(process.env.POLL_INTERVAL_SECONDS || 90);

// 已经推送过的记录id，存在本地文件里，防止重启后重复推送
const SEEN_FILE = './seen-ids.json';

function loadSeenIds() {
  try {
    return new Set(JSON.parse(fs.readFileSync(SEEN_FILE, 'utf-8')));
  } catch {
    return new Set();
  }
}

function saveSeenIds(seenSet) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify([...seenSet]));
}

// ---- 字段翻译表：根据实际观察到的数据慢慢补全 ----
// status: 5 已确认是"成功"。其他数字（处理中、失败等）需要你实际遇到后告诉我补充
const STATUS_MAP = {
  5: { emoji: '🟢', text: '成功' },
  // 0: { emoji: '⏳', text: '处理中' },  // 示例：遇到实际值后取消注释并修改
  // 3: { emoji: '🔴', text: '失败' },
};

const CURRENCY_MAP = {
  1: 'USDT',
};

function formatStatus(statusCode) {
  const found = STATUS_MAP[statusCode];
  if (found) return `${found.emoji} <b>${found.text}</b>`;
  // 遇到没见过的状态码，先原样显示，方便你发现后告诉我补充映射表
  return `⚪ <b>状态码${statusCode}（未知，需补充映射）</b>`;
}

function formatTime(isoString) {
  if (!isoString) return '-';
  const d = new Date(isoString);
  // 转成东八区时间显示
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
}

function buildMessage(record) {
  const currency = CURRENCY_MAP[record.currency] || `币种${record.currency}`;
  const lines = [];

  lines.push(`📋 提现更新 · 单号 <b>${record.id}</b>`);
  lines.push('');
  lines.push(formatStatus(record.status));
  lines.push(`💰 金额：<b>${record.amount} ${currency}</b>`);
  if (record.fee) {
    lines.push(`✂️ 手续费：<b>${record.fee} ${currency}</b>`);
  }
  lines.push(`🕐 ${formatTime(record.createdAt)} → ${formatTime(record.completedAt)}`);

  if (record.transactionHash) {
    const shortHash = record.transactionHash.slice(0, 16) + '…';
    lines.push(`🔗 <a href="https://tronscan.org/#/transaction/${record.transactionHash}">查看链上记录（${shortHash}）</a>`);
  }

  return lines.join('\n');
}

async function fetchWithdrawals() {
  // 查询范围：从今天0点到明天0点（东八区），可以根据需要调整
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);

  const from = start.toISOString();
  const to = end.toISOString();

  const url = `https://teb-m.rcppay.com/api/v1/withdrawals?limit=50&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

  const res = await fetch(url, {
    headers: {
      accept: 'application/json',
      cookie: RCPPAY_COOKIE,
    },
  });

  if (res.status === 401 || res.status === 403) {
    throw new Error('登录凭证已过期（401/403），需要重新登录后台并更新 .env 里的 RCPPAY_COOKIE');
  }
  if (!res.ok) {
    throw new Error(`接口请求失败，状态码：${res.status}`);
  }

  const data = await res.json();
  return data.data || [];
}

async function sendTelegramMessage(chatId, text) {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  const result = await res.json();
  if (!result.ok) {
    console.error(`发送给 ${chatId} 失败：`, result.description);
  }
  return result;
}

async function runOnce() {
  const seenIds = loadSeenIds();
  let records;
  try {
    records = await fetchWithdrawals();
  } catch (err) {
    console.error('[错误] 拉取数据失败：', err.message);
    return;
  }

  // 只处理"已完成"（有 completedAt）且之前没推送过的记录
  const newlyCompleted = records.filter(
    (r) => r.completedAt && !seenIds.has(r.id)
  );

  if (newlyCompleted.length === 0) {
    console.log(`[${new Date().toLocaleTimeString()}] 没有新的已完成记录`);
    return;
  }

  for (const record of newlyCompleted) {
    const message = buildMessage(record);
    await sendTelegramMessage(record.telegramId, message);
    seenIds.add(record.id);
    console.log(`[已推送] 单号 ${record.id} → Telegram用户 ${record.telegramId}`);
  }

  saveSeenIds(seenIds);
}

// ==================================================
// 以下是新增部分：接收用户发来的指令/消息，并回复"他自己"的记录
// 注意：这部分会接管机器人的"收消息"功能，启用前必须先调用 deleteWebhook
// 只应在你确认这是安全的（比如先在测试机器人上验证）之后再对正式机器人使用
// ==================================================

let updateOffset = 0;

async function deleteExistingWebhook() {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/deleteWebhook`;
  const res = await fetch(url, { method: 'POST' });
  const result = await res.json();
  console.log('[初始化] deleteWebhook 结果：', result);
}

// 根据发消息人自己的 Telegram ID，只筛出属于他自己的记录（绝不返回给别人）
async function queryOwnRecords(telegramUserId) {
  const all = await fetchWithdrawals();
  const mine = all.filter((r) => String(r.telegramId) === String(telegramUserId));
  mine.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return mine.slice(0, 2);
}

function buildQueryReply(records, telegramUserId) {
  if (records.length === 0) {
    return '目前没有查到你的提现记录。';
  }
  const lines = [`📋 ID <b>${telegramUserId}</b> 近 ${records.length} 笔`, ''];
  records.forEach((r, i) => {
    lines.push(buildMessage(r));
    if (i < records.length - 1) lines.push('──────');
  });
  return lines.join('\n');
}

async function handleIncomingMessage(message) {
  const chatId = message.chat.id;
  const senderId = message.from.id; // Telegram 自动提供的发送者ID，不是用户手动输入的
  const text = (message.text || '').trim();

  const isWithdrawQuery = text === '提现' || text === '/withdraw' || text === '状态' || text === '/status';
  const isHelp = text === '/help' || text === '帮助';

  if (isWithdrawQuery) {
    try {
      const records = await queryOwnRecords(senderId);
      const reply = buildQueryReply(records, senderId);
      await sendTelegramMessage(chatId, reply);
    } catch (err) {
      console.error('[查询出错]', err.message);
      await sendTelegramMessage(chatId, '查询失败，请稍后再试。');
    }
  } else if (isHelp) {
    await sendTelegramMessage(
      chatId,
      '可用指令\n■ 打「提现」查你的出款进度\n■ 打「状态」也可以\n\n每笔会显示：状态、金额、手续费、时间、链上编号（可点）'
    );
  }
}

async function pollTelegramUpdates() {
  const url = `https://api.telegram.org/bot${BOT_TOKEN}/getUpdates?offset=${updateOffset}&timeout=30`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!data.ok) {
      console.error('[getUpdates错误]', data.description);
      return;
    }
    for (const update of data.result) {
      updateOffset = update.update_id + 1;
      if (update.message) {
        await handleIncomingMessage(update.message);
      }
    }
  } catch (err) {
    console.error('[轮询出错]', err.message);
  }
}

async function startBot() {
  console.log(`提现通知服务已启动，每 ${POLL_INTERVAL_SECONDS} 秒检查一次`);
  runOnce();
  setInterval(runOnce, POLL_INTERVAL_SECONDS * 1000);

  // 接管指令处理前，先删除平台原有的 webhook（如果有的话）
  await deleteExistingWebhook();
  console.log('已接管指令处理，开始监听用户消息...');

  while (true) {
    await pollTelegramUpdates();
  }
}

startBot();
