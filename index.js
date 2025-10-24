import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import getRawBody from 'raw-body';
import axios from 'axios';
import { Client, GatewayIntentBits, Partials } from 'discord.js';

const {
  DISCORD_BOT_TOKEN,
  LINE_CHANNEL_SECRET,
  LINE_CHANNEL_ACCESS_TOKEN,
  BINDINGS,
  ADMINS = '',
  PORT = 3000,
  DEDUP_TTL = 30,
  MAX_FILE_BYTES = 5 * 1024 * 1024,
} = process.env;

if (!DISCORD_BOT_TOKEN || !LINE_CHANNEL_SECRET || !LINE_CHANNEL_ACCESS_TOKEN) {
  console.error('缺少必要環境變數，請檢查 .env');
  process.exit(1);
}

const bindings = new Map();
if (BINDINGS) {
  BINDINGS.split(';').map((pair) => pair.trim()).filter(Boolean).forEach((pair) => {
    const [dc, lg] = pair.split('|');
    if (dc && lg) bindings.set(dc, lg);
  });
}

const adminIds = new Set(ADMINS.split(',').map((s) => s.trim()).filter(Boolean));

const dedupStore = new Map();
function makeHash(source, text) {
  return crypto.createHash('sha1').update(source + '::' + text).digest('hex');
}
function remember(hash, ttlSec) { dedupStore.set(hash, Date.now() + ttlSec * 1000); }
function seen(hash) {
  const t = dedupStore.get(hash);
  if (!t) return false;
  if (Date.now() > t) { dedupStore.delete(hash); return false; }
  return true;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of dedupStore) if (now > v) dedupStore.delete(k);
}, 10000);

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Channel, Partials.Message],
});

client.once('ready', () => {
  console.log(`Discord bot logged in as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  if (message.author?.bot) return;

  const isAdmin = adminIds.has(message.author.id);
  const [cmd, arg] = (message.content || '').trim().split(/\s+/);
  if (cmd === '/bind') {
    if (!isAdmin) return message.reply('沒有權限');
    if (!arg) return message.reply('用法：/bind <LINE_GROUP_ID>');
    bindings.set(message.channelId, arg);
    return message.reply(`已綁定：Discord#${message.channelId} → LINE ${arg}`);
  }
  if (cmd === '/unbind') {
    if (!isAdmin) return message.reply('沒有權限');
    bindings.delete(message.channelId);
    return message.reply(`已解除綁定：Discord#${message.channelId}`);
  }
});

client.on('messageCreate', async (message) => {
  try {
    if (message.author?.bot) return;
    const channelId = message.channelId;
    const lineGroupId = bindings.get(channelId);
    if (!lineGroupId) return;

    const author = message.member?.displayName || message.author.username || 'Unknown';
    let content = (message.content || '').trim();

    if (message.mentions?.users?.size) {
      for (const [id, user] of message.mentions.users) {
        const tag = `<@${id}>`;
        const name = user.globalName || user.username;
        content = content.replaceAll(tag, `@${name}`);
      }
    }

    const attachmentLines = [];
    for (const att of message.attachments.values()) {
      if (att.size > MAX_FILE_BYTES) {
        attachmentLines.push(`(附件過大，連結) ${att.name}: ${att.url}`);
      } else {
        attachmentLines.push(att.url);
      }
    }

    const composite = [`【Discord:${author}】`, content || '(無文字)', ...attachmentLines]
      .filter(Boolean).join('\n');

    const h = makeHash('D2L', composite);
    if (seen(h)) return;
    remember(h, Number(DEDUP_TTL));

    await linePushText(lineGroupId, composite);
  } catch (err) {
    console.error('轉發 Discord→LINE 失敗：', err?.response?.data || err);
  }
});

const app = express();

app.post('/webhook/line', rawBodyMiddleware, verifyLineSignature, async (req, res) => {
  try {
    const events = req.body.events || [];
    for (const event of events) {
      if (event.type !== 'message') continue;

      const source = event.source || {};
      const groupId = source.groupId || source.roomId;
      if (!groupId) continue;

      const channelId = findDiscordChannelByLineGroup(groupId);
      if (!channelId) continue;

      const userName = await getLineDisplayName(source);

      let text = '';
      if (event.message.type === 'text') {
        text = event.message.text || '';
      } else if (event.message.type === 'image') {
        const url = await getLineContentAsTempUrl(event.message.id);
        text = `(圖片) ${url}`;
      } else if (event.message.type === 'file') {
        text = `(檔案) ${event.message.fileName} (${event.message.fileSize} bytes)`;
      } else {
        text = `(不支援的訊息類型: ${event.message.type})`;
      }

      const composite = `【LINE:${userName}】\n${text}`;

      const h = makeHash('L2D', composite);
      if (seen(h)) continue;
      remember(h, Number(DEDUP_TTL));

      const ch = await client.channels.fetch(channelId);
      if (ch?.isTextBased()) await ch.send(composite);
    }
    res.status(200).send('OK');
  } catch (err) {
    console.error('處理 LINE webhook 失敗：', err?.response?.data || err);
    res.status(500).send('ERROR');
  }
});

client.login(DISCORD_BOT_TOKEN);
app.listen(PORT, () => console.log(`HTTP server on :${PORT}`));

function rawBodyMiddleware(req, res, next) {
  getRawBody(req)
    .then((buf) => {
      req.rawBody = buf;
      const ctype = req.headers['content-type'] || 'application/json';
      try {
        if (ctype.includes('application/json')) req.body = JSON.parse(buf.toString());
        else req.body = {};
      } catch (_) {
        req.body = {};
      }
      next();
    })
    .catch(next);
}

function verifyLineSignature(req, res, next) {
  const signature = req.headers['x-line-signature'];
  const hmac = crypto
    .createHmac('sha256', process.env.LINE_CHANNEL_SECRET)
    .update(req.rawBody)
    .digest('base64');
  if (signature !== hmac) return res.status(403).send('Invalid signature');
  next();
}

function findDiscordChannelByLineGroup(lineGroupId) {
  for (const [dcId, lgId] of bindings.entries()) {
    if (lgId === lineGroupId) return dcId;
  }
  return null;
}

async function linePushText(to, text) {
  await axios.post(
    'https://api.line.me/v2/bot/message/push',
    { to, messages: [{ type: 'text', text: sliceForLine(text) }] },
    { headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } }
  );
}

function sliceForLine(text) {
  const MAX = 4800;
  return text.length > MAX ? text.slice(0, MAX - 10) + '\n...(略)' : text;
}

async function getLineDisplayName(source) {
  try {
    if (source.userId && source.groupId) {
      const r = await axios.get(
        `https://api.line.me/v2/bot/group/${source.groupId}/member/${source.userId}`,
        { headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` } }
      );
      return r.data?.displayName || 'LINE成員';
    }
  } catch (_) {}
  return 'LINE成員';
}

async function getLineContentAsTempUrl(messageId) {
  try {
    const r = await axios.get(`https://api.line.me/v2/bot/message/${messageId}/content`, {
      responseType: 'arraybuffer',
      headers: { Authorization: `Bearer ${process.env.LINE_CHANNEL_ACCESS_TOKEN}` },
    });
    const base64 = Buffer.from(r.data, 'binary').toString('base64');
    return `data:application/octet-stream;base64,${base64}`;
  } catch (e) {
    return '(圖片擷取失敗)';
  }
}
