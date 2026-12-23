// ボット全体を、GASを模した環境で動かすテスト（実行: npm test）
// 通信はすべて偽物に差し替えるので、LINE・Notion・Gemini には接続しない。
// 拡張子は .mjs のままにすること。.js にすると clasp push でGASに送られ、import の構文エラーでボット全体が止まる。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

process.env.TZ = 'Asia/Tokyo';   // appsscript.json の timeZone と同じ

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCES = fs.readdirSync(ROOT)
  .filter(name => name.endsWith('.js'))
  .map(name => new vm.Script(fs.readFileSync(path.join(ROOT, name), 'utf8'), { filename: name }));

const START = new Date('2026-12-10T12:00:00+09:00').getTime();
const MINUTE = 60 * 1000;
const OWNER = 'U-owner';
const API_KEY = 'fake-gemini-key';
const ANALYSIS = { title: '卒論の比較表作成', mood: '😊', tags: ['研究', '開発'] };
const DIARY = '比較表を作った。夜はBotを直した。';
const SAVED_LOG = {
  id: 'page-1',
  created_time: '2026-12-09T12:00:00.000Z',
  properties: {
    Name: { title: [{ plain_text: '昨日の日記' }] },
    Mood: { select: { name: '😊' } },
    Tags: { multi_select: [{ name: '研究' }] },
    Date: { date: { start: '2026-12-09T12:00:00.000Z' } }
  }
};

/**
 * 偽のLINE・Gemini・Notionにつながったボットを作る
 * @param {Object} [options]
 * @param {number} [options.geminiMs] - Geminiが1回の応答にかける時間（ミリ秒）
 * @param {function(number, string): *} [options.gemini] - n回目（0始まり）の返答。Errorを返すと通信エラーになる
 * @param {Array<{code: number, headers?: Object}>} [options.saveResponses] - Notionへの保存に対する応答（使い切ったら200）
 * @param {boolean} [options.rejectFlex] - LINEがFlex Messageを受け付けない
 */
function createBot({ geminiMs = 1000, gemini = () => ANALYSIS, saveResponses = [], rejectFlex = false } = {}) {
  let now = START;
  const properties = new Map(Object.entries({
    LINE_TOKEN: 'fake-line-token', LINE_USER_ID: OWNER, NOTION_TOKEN: 'fake-notion-token', NOTION_DB_ID: 'db',
    GEMINI_API_KEY: API_KEY, DRIVE_FOLDER_ID: 'folder'
  }));
  const replyTokens = new Map();   // 未使用の返信トークン → 発行した時刻
  const responses = saveResponses.slice();
  const bot = { delivered: [], geminiRequests: [], saveAttempts: 0, pages: [], waits: [] };

  const respond = (code, body, headers = {}) => ({
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(body),
    getHeaders: () => headers
  });
  const deliver = (via, messages) => {
    if (rejectFlex && messages.some(message => message.type === 'flex')) return respond(400, { message: 'Invalid flex' });
    bot.delivered.push({ via, messages, text: messages.map(message => message.text || message.altText).join('\n') });
    return respond(200, {});
  };

  function fetch(url, params = {}) {
    const body = params.payload && JSON.parse(params.payload);
    if (url === 'https://api.line.me/v2/bot/message/reply') {
      // 返信トークンは1回だけ、受信から1分以内だけ使える
      const issuedAt = replyTokens.get(body.replyToken);
      if (issuedAt === undefined || now - issuedAt > MINUTE) return respond(400, { message: 'Invalid reply token' });
      const response = deliver('reply', body.messages);
      if (response.getResponseCode() === 200) replyTokens.delete(body.replyToken);
      return response;
    }
    if (url === 'https://api.line.me/v2/bot/message/push') {
      assert.equal(body.to, OWNER);
      return deliver('push', body.messages);
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/')) {
      const answer = gemini(bot.geminiRequests.length, url);
      bot.geminiRequests.push({ url, headers: params.headers || {} });
      now += geminiMs;
      if (answer instanceof Error) throw answer;
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      return respond(200, { candidates: [{ finishReason: 'STOP', content: { parts: [{ text }] } }] });
    }
    if (url === 'https://api.notion.com/v1/pages') {
      const { code, headers } = responses.shift() || { code: 200 };
      bot.saveAttempts++;
      if (code === 200) bot.pages.push(body);
      return respond(code, { object: code === 200 ? 'page' : 'error' }, headers);
    }
    if (url.startsWith('https://api.notion.com/v1/databases/')) return respond(200, { results: [SAVED_LOG], has_more: false });
    if (url.startsWith('https://api.notion.com/v1/blocks/')) {
      return respond(200, { results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: '本文' }] } }] });
    }
    throw new Error(`想定していない通信先: ${url}`);
  }

  /** GASと同じく、実行のたびに全ファイルを読み込み直してから関数を呼ぶ */
  function execute(functionName, ...args) {
    class BotDate extends Date {
      constructor(...parts) { super(...(parts.length > 0 ? parts : [now])); }
      static now() { return now; }
    }
    const context = vm.createContext({
      Date: BotDate,
      console: { log() {}, info() {}, warn() {}, error() {} },
      UrlFetchApp: { fetch },
      Utilities: { sleep: ms => { bot.waits.push(ms); now += ms; } },
      LockService: { getScriptLock: () => ({ waitLock() {}, tryLock: () => true, releaseLock() {} }) },
      ContentService: { createTextOutput: text => text },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: key => (properties.has(key) ? properties.get(key) : null),
          setProperty: (key, value) => { properties.set(key, String(value)); },
          deleteProperty: key => { properties.delete(key); }
        })
      }
    });
    SOURCES.forEach(source => source.runInContext(context));
    return context[functionName](...args);
  }

  /** 本人がLINEでテキストを送る */
  bot.send = text => {
    const replyToken = `reply-token-${now}`;
    replyTokens.set(replyToken, now);
    const event = { type: 'message', replyToken, timestamp: now, source: { type: 'user', userId: OWNER }, message: { type: 'text', text } };
    execute('doPost', { parameter: {}, postData: { contents: JSON.stringify({ events: [event] }) } });
  };
  return bot;
}

describe('返信の期限（受信から1分）', () => {
  for (const [command, title] of [['/review', '【週次レビュー】'], ['/monthly', '月次レビュー']]) {
    test(`${command} が1分以内に終われば返信で届き、プッシュの通数を使わない`, () => {
      const bot = createBot({ geminiMs: 10 * 1000, gemini: () => '生成したレビュー' });
      bot.send(command);
      assert.deepEqual(bot.delivered.map(message => message.via), ['reply']);
      assert.match(bot.delivered[0].text, new RegExp(`${title}[^]*生成したレビュー`));
    });

    test(`${command} に1分以上かかっても、レビューがプッシュで1回だけ届く`, () => {
      const bot = createBot({ geminiMs: 70 * 1000, gemini: () => '生成したレビュー' });
      bot.send(command);
      assert.deepEqual(bot.delivered.map(message => message.via), ['push']);
      assert.match(bot.delivered[0].text, new RegExp(`${title}[^]*生成したレビュー`));
    });

    test(`${command} の生成に1分以上かけて失敗しても、失敗したことが届く`, () => {
      const bot = createBot({ geminiMs: 70 * 1000, gemini: () => new Error('Timeout') });
      bot.send(command);
      assert.deepEqual(bot.delivered.map(message => message.via), ['push']);
      assert.match(bot.delivered[0].text, /生成に失敗しました[^]*Timeout/);
    });
  }

  test('日記の保存に1分以上かけて失敗しても、保存されていないことが届く', () => {
    const bot = createBot({ geminiMs: 70 * 1000, saveResponses: [{ code: 400 }] });
    bot.send(DIARY);
    assert.equal(bot.pages.length, 0);
    assert.deepEqual(bot.delivered.map(message => message.via), ['push']);
    assert.match(bot.delivered[0].text, /保存されていません/);
  });

  test('日記の記録に1分以上かかっても、記録したカードがプッシュで1回だけ届く', () => {
    const bot = createBot({ geminiMs: 70 * 1000 });
    bot.send(DIARY);
    assert.equal(bot.pages.length, 1);
    assert.deepEqual(bot.delivered.map(message => [message.via, message.messages[0].type]), [['push', 'flex']]);
  });

  test('LINEがカードを受け付けないときは、記録したことがテキストで届く', () => {
    const bot = createBot({ rejectFlex: true });
    bot.send(DIARY);
    assert.equal(bot.pages.length, 1);
    assert.deepEqual(bot.delivered.map(message => message.messages[0].type), ['text']);
    assert.match(bot.delivered[0].text, /記録しました[^]*卒論の比較表作成/);
  });
});
