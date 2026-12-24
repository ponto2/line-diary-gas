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
const DAY = 24 * 60 * MINUTE;
const OWNER = 'U-owner';
const API_KEY = 'fake-gemini-key';
const ANALYSIS = { title: '卒論の比較表作成', mood: '😊', tags: ['研究', '開発'] };
const DIARY = '比較表を作った。夜はBotを直した。';
const TAGS = ['研究', '開発', '学習', '趣味', '健康', '資産', '食事', '外出', '写真', 'その他'];

/** Notionにある日記を作る（1日1件、昨日から過去へ） */
const makeDiaries = (count, change = () => ({})) => Array.from({ length: count }, (_, index) => ({
  title: `日記${index}`, tags: ['研究'], body: '本文', date: START - (index + 1) * DAY, ...change(index)
}));

/** Notionに保存した内容を、確かめやすい形にする */
function readPage({ properties, children }) {
  const parts = children.flatMap(block => block.paragraph.rich_text.map(({ text }) => text));
  return {
    title: properties.Name.title[0].text.content,
    mood: properties.Mood.select.name,
    tags: properties.Tags.multi_select.map(tag => tag.name),
    photos: parts.filter(text => text.link).map(text => text.link.url),
    body: parts.filter(text => !text.link && text.content !== '🔗 ').map(text => text.content).join('')
  };
}

/**
 * 偽のLINE・Gemini・Notionにつながったボットを作る
 * @param {Object} [options]
 * @param {number} [options.geminiMs] - Geminiが1回の応答にかける時間（ミリ秒）
 * @param {function(number, string): *} [options.gemini] - n回目（0始まり）の返答。Errorを返すと通信エラーになる
 * @param {Array<{code: number, headers?: Object}>} [options.saveResponses] - Notionへの保存に対する応答（使い切ったら200）
 * @param {boolean} [options.rejectFlex] - LINEがFlex Messageを受け付けない
 * @param {Array<{title: string, tags: string[], body: string|null, date: number}>} [options.diaries] - Notionにある日記（新しい順）。bodyがnullなら読み込めない
 * @param {number} [options.lockTimeouts] - ロックを取れずに時間切れになる回数（最初から数えて）
 */
function createBot({
  geminiMs = 1000, gemini = () => ANALYSIS, saveResponses = [], rejectFlex = false, diaries = makeDiaries(1), lockTimeouts = 0
} = {}) {
  let now = START;
  const properties = new Map(Object.entries({
    LINE_TOKEN: 'fake-line-token', LINE_USER_ID: OWNER, NOTION_TOKEN: 'fake-notion-token', NOTION_DB_ID: 'db',
    GEMINI_API_KEY: API_KEY, DRIVE_FOLDER_ID: 'folder'
  }));
  const replyTokens = new Map();   // 未使用の返信トークン → 発行した時刻
  const responses = saveResponses.slice();
  const savedPages = diaries.map(({ title, tags, date }, index) => ({
    id: `page-${index}`,
    properties: {
      Name: { title: [{ plain_text: title }] },
      Mood: { select: { name: '😊' } },
      Tags: { multi_select: tags.map(name => ({ name })) },
      Date: { date: { start: new Date(date).toISOString() } }
    }
  }));
  const lock = { held: false, timeouts: lockTimeouts, waiting: [] };
  const bot = { delivered: [], geminiRequests: [], saveAttempts: 0, pages: [], waits: [], bodyReads: 0, photos: 0, onFirstWrite: null };

  const respond = (code, body, headers = {}) => ({
    getResponseCode: () => code,
    getContentText: () => JSON.stringify(body),
    getHeaders: () => headers
  });
  const deliver = (via, messages) => {
    if (messages.length > 5) return respond(400, { message: 'Size must be between 1 and 5' });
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
    if (url === 'https://api.notion.com/v1/databases/db/query') {
      const sorted = body.sorts?.[0].direction === 'descending' ? savedPages : savedPages.toReversed();
      const start = Number(body.start_cursor || 0);
      const end = start + Math.min(body.page_size || 100, 100);   // 1回に返すのは100件まで
      const hasMore = end < sorted.length;
      return respond(200, { results: sorted.slice(start, end), has_more: hasMore, next_cursor: hasMore ? String(end) : null });
    }
    if (url.startsWith('https://api.notion.com/v1/blocks/page-')) {
      bot.bodyReads++;
      const text = diaries[parseInt(url.split('page-')[1], 10)].body;
      if (text === null) return respond(502, { object: 'error' });
      return respond(200, { results: [{ type: 'paragraph', paragraph: { rich_text: [{ plain_text: text }] } }] });
    }
    if (url.startsWith('https://api-data.line.me/v2/bot/message/')) {
      return { ...respond(200, {}), getBlob: () => ({ setName: name => name }) };
    }
    throw new Error(`想定していない通信先: ${url}`);
  }

  function acquireLock() {
    if (lock.timeouts > 0) {
      lock.timeouts--;
      throw new Error('Lock timeout');
    }
    assert.ok(!lock.held, 'ロックを取ったまま、もう一度取ろうとしない');
    lock.held = true;
    return true;
  }
  function releaseLock() {
    lock.held = false;
    lock.waiting.splice(0).forEach(run => run());
  }
  /** 最初の書き込みの直前に、別の実行を割り込ませる（ロック中なら、ロックが空くまで待たせる） */
  function runAnotherExecution() {
    const run = bot.onFirstWrite;
    bot.onFirstWrite = null;
    if (run && lock.held) lock.waiting.push(run);
    else if (run) run();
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
      Utilities: { sleep: ms => { bot.waits.push(ms); now += ms; }, formatDate: () => '20261210_120000' },
      Session: { getScriptTimeZone: () => 'Asia/Tokyo' },
      DriveApp: { getFolderById: () => ({ createFile: () => ({ getId: () => `photo-${++bot.photos}` }) }) },
      LockService: { getScriptLock: () => ({ waitLock: acquireLock, tryLock: acquireLock, releaseLock }) },
      ContentService: { createTextOutput: text => text },
      PropertiesService: {
        getScriptProperties: () => ({
          getProperty: key => (properties.has(key) ? properties.get(key) : null),
          setProperty: (key, value) => {
            assert.ok(Buffer.byteLength(String(value)) <= 9 * 1024, `${key} が1つの値の上限（9KB）を超えない`);
            runAnotherExecution();
            properties.set(key, String(value));
          },
          deleteProperty: key => { properties.delete(key); }
        })
      }
    });
    SOURCES.forEach(source => source.runInContext(context));
    return context[functionName](...args);
  }

  let lastEvent = null;
  const receive = event => {
    lastEvent = event;
    execute('doPost', { parameter: {}, postData: { contents: JSON.stringify({ events: [event] }) } });
  };
  let eventCount = 0;
  const sendMessage = message => {
    const id = ++eventCount;
    replyTokens.set(`reply-token-${id}`, now);
    receive({
      type: 'message', webhookEventId: String(id).padStart(26, '0'), deliveryContext: { isRedelivery: false }, replyToken: `reply-token-${id}`,
      timestamp: now, source: { type: 'user', userId: OWNER }, message: { id: `message-${id}`, ...message }
    });
  };
  /** 本人がLINEでテキストや写真を送る */
  bot.send = text => sendMessage({ type: 'text', text });
  bot.sendPhoto = () => sendMessage({ type: 'image' });
  /** LINEが、最後のメッセージをもう一度届ける（再送の印のほかは、最初と同じ内容になる） */
  bot.redeliver = () => receive({ ...lastEvent, deliveryContext: { isRedelivery: true } });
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

describe('Notionが混雑しているときの保存', () => {
  test('混雑（429・529）なら、指定された時間だけ待って送り直し、1件だけ保存する', () => {
    for (const [code, header] of [[429, 'Retry-After'], [529, 'retry-after']]) {
      const bot = createBot({ saveResponses: [{ code, headers: { [header]: '60' } }] });
      bot.send(DIARY);
      assert.deepEqual(bot.waits, [MINUTE], `HTTP ${code}`);
      assert.equal(bot.pages.length, 1);
      assert.deepEqual(bot.delivered.map(message => message.text), ['✅ 記録しました: 卒論の比較表作成']);
    }
  });

  test('待ち時間の指定がなければ、間隔を延ばしながら3回まで送り直す', () => {
    const bot = createBot({ saveResponses: Array(4).fill({ code: 429 }) });
    bot.send(DIARY);
    assert.deepEqual(bot.waits, [1000, 2000, 4000]);
    assert.equal(bot.pages.length, 0);
    assert.match(bot.delivered[0].text, /保存されていません/);
  });

  test('1分を超えて待つよう指定されたときは、待たずに保存できなかったことを知らせる', () => {
    const bot = createBot({ saveResponses: [{ code: 429, headers: { 'Retry-After': '61' } }] });
    bot.send(DIARY);
    assert.deepEqual(bot.waits, []);
    assert.match(bot.delivered[0].text, /保存されていません/);
  });

  test('待つと実行時間（6分）が残りわずかになるときも、待たずに知らせる', () => {
    const bot = createBot({ geminiMs: 250 * 1000, saveResponses: [{ code: 429, headers: { 'Retry-After': '60' } }] });
    bot.send(DIARY);
    assert.deepEqual(bot.waits, []);
    assert.match(bot.delivered[0].text, /保存されていません/);
  });

  test('混雑以外のエラーは、保存済みかもしれないので送り直さない', () => {
    const bot = createBot({ saveResponses: [{ code: 502 }] });
    bot.send(DIARY);
    assert.equal(bot.saveAttempts, 1);
    assert.match(bot.delivered[0].text, /保存されていません/);
  });
});

describe('日記を解析したAIの返答の形', () => {
  const save = (...answers) => {
    const bot = createBot({ gemini: index => answers[Math.min(index, answers.length - 1)] });
    bot.send(DIARY);
    assert.equal(bot.pages.length, 1, '日記が1件保存される');
    return { bot, ...readPage(bot.pages[0]) };
  };

  test('指示どおりの形なら、そのまま保存する', () => {
    const { bot, title, mood, tags, body } = save(ANALYSIS);
    assert.deepEqual({ title, mood, tags }, ANALYSIS);
    assert.equal(body, DIARY);
    assert.equal(bot.geminiRequests.length, 1);
  });

  for (const [name, answer, expected] of [
    ['タグが文字列の', { ...ANALYSIS, tags: '研究、開発' }, ANALYSIS],
    ['タグにカンマや空の値が混ざる', { ...ANALYSIS, tags: ['研究, 開発', '', null] }, ANALYSIS],
    ['タグが重複する', { ...ANALYSIS, tags: ['研究', '開発', '研究'] }, ANALYSIS],
    ['タグが一覧にない', { ...ANALYSIS, tags: ['卒論'] }, { ...ANALYSIS, tags: ['その他'] }],
    ['タグがない', { title: ANALYSIS.title, mood: ANALYSIS.mood }, { ...ANALYSIS, tags: ['その他'] }],
    ['気分に説明が付く', { ...ANALYSIS, mood: '😊 楽しい, 満足' }, ANALYSIS],
    ['気分が一覧にない', { ...ANALYSIS, mood: '楽しい, 満足' }, { ...ANALYSIS, mood: '😐' }],
    ['全体が配列の', [ANALYSIS], ANALYSIS],
    ['題名が長すぎる', { ...ANALYSIS, title: `長${'😊'.repeat(1500)}` }, { ...ANALYSIS, title: `長${'😊'.repeat(49)}` }]
  ]) {
    test(`${name}ときは、形を整えて保存する`, () => {
      const { title, mood, tags, body } = save(answer);
      assert.deepEqual({ title, mood, tags }, expected);
      assert.equal(body, DIARY);
    });
  }

  for (const answer of [null, '"卒論"', {}, { ...ANALYSIS, title: ' ' }, { result: ANALYSIS }]) {
    test(`題名を読み取れない（${JSON.stringify(answer)}）ときは、次のモデルで解析し直す`, () => {
      const { bot, title, mood, tags } = save(answer, ANALYSIS);
      assert.deepEqual({ title, mood, tags }, ANALYSIS);
      assert.equal(bot.geminiRequests.length, 2);
    });
  }

  test('どのモデルでも読み取れないときは、原文のまま保存して知らせる', () => {
    const { bot, body } = save({});
    assert.ok(body.endsWith(`【原文】\n${DIARY}`));
    assert.match(bot.delivered[0].text, /原文をNotionに保存しました/);
  });

  test('解析し直すと実行時間（6分）を超えそうなときは、打ち切って原文のまま保存する', () => {
    const bot = createBot({ geminiMs: 130 * 1000, gemini: () => ({}) });
    bot.send(DIARY);
    assert.equal(bot.geminiRequests.length, 2);   // 3回目を呼ぶと6分30秒かかり、保存する前に強制終了される
    assert.equal(bot.pages.length, 1);
    assert.match(bot.delivered[0].text, /原文をNotionに保存しました/);
  });
});

describe('AIの解析に失敗したときのタイトルとタグ', () => {
  const failAnalysis = () => new Error('Service unavailable');

  for (const [name, text, title] of [
    ['短い本文は、そのままタイトルにする', '比較表を作った。', '比較表を作った。'],
    ['長い本文は、最初の20文字をタイトルにする', '朝から研究室に行って比較表を作り直した。夜はBotを直した。', '朝から研究室に行って比較表を作り直した。'],
    ['改行があれば、最初の行をタイトルにする', '\n比較表を作った。\n夜はBotを直した。', '比較表を作った。'],
    ['絵文字の途中では切らない', `楽${'😊'.repeat(15)}`, `楽${'😊'.repeat(9)}`]
  ]) {
    test(name, () => {
      const bot = createBot({ gemini: failAnalysis });
      bot.send(text);
      const page = readPage(bot.pages[0]);
      assert.deepEqual([page.title, page.tags], [title, ['その他']]);
      assert.ok(page.body.endsWith(`【原文】\n${text}`));
    });
  }

  test('写真付きの日記には「写真」タグを付ける', () => {
    const bot = createBot({ gemini: failAnalysis });
    bot.sendPhoto();
    bot.send('比較表を作った。');
    const page = readPage(bot.pages[0]);
    assert.deepEqual([page.title, page.tags, page.photos.length], ['比較表を作った。', ['写真'], 1]);
  });
});

describe('写真付きの日記のタグ', () => {
  for (const [name, tags, expected] of [
    ['AIが付けていなければ「写真」を足す', ['研究', '開発'], ['研究', '開発', '写真']],
    ['AIが付けていれば「写真」を重ねない', ['写真', '食事'], ['写真', '食事']],
    ['「その他」は、ほかに合うタグがないときだけなので「写真」に替える', ['その他'], ['写真']]
  ]) {
    test(name, () => {
      const bot = createBot({ gemini: () => ({ ...ANALYSIS, tags }) });
      bot.sendPhoto();
      bot.send(DIARY);
      assert.equal(bot.pages.length, 1);
      assert.deepEqual(readPage(bot.pages[0]), { ...ANALYSIS, tags: expected, photos: ['https://drive.google.com/uc?export=view&id=photo-1'], body: DIARY });
      const card = JSON.stringify(bot.delivered.at(-1).messages[0].contents);
      assert.deepEqual(TAGS.filter(tag => card.includes(`"${tag}"`)).sort(), [...expected].sort(), '返信のカードにも同じタグが並ぶ');
    });
  }
});

describe('写真を待っている間のコマンド', () => {
  for (const command of ['/saveimage', '/SaveImage', '/saveimage お願い', '/saveimage　お願い', '/saveimage\nお願い']) {
    test(`${JSON.stringify(command)} は写真だけの日記を記録し、知らせは1つだけ届く`, () => {
      const bot = createBot();
      bot.sendPhoto();
      bot.send(command);
      assert.deepEqual(bot.pages.map(page => readPage(page).tags), [['写真']]);
      assert.deepEqual(bot.delivered.slice(1).map(message => message.text), ['📷 写真日記を記録しました']);
    });
  }

  test('ほかのコマンドは、写真だけの日記を記録してから実行する', () => {
    const bot = createBot();
    bot.sendPhoto();
    bot.send('/help');
    assert.deepEqual(bot.pages.map(page => readPage(page).tags), [['写真']]);
    assert.deepEqual(bot.delivered.slice(1).map(message => message.text), ['📷 待機中の写真を写真日記として記録しました', 'コマンド一覧']);
  });
});

describe('検索モード', () => {
  test('/search のあとに送った言葉で検索する', () => {
    const bot = createBot();
    bot.send('/search');
    bot.send('研究');
    assert.equal(bot.pages.length, 0);
    assert.match(bot.delivered[1].text, /検索結果/);
  });

  for (const command of ['/help', '/search 研究', '/cancel']) {
    test(`${command} を送ると終わり、次の文章は日記になる`, () => {
      const bot = createBot();
      bot.send('/search');
      bot.send(command);
      bot.send(DIARY);
      assert.equal(bot.pages.length, 1);
    });
  }
});

describe('/search で調べる範囲', () => {
  const NOT_FOUND = '🔍 「味噌ラーメン」に一致する記録は見つかりませんでした。';
  const TITLE_ONLY = '※ 2026/10/10以前の日記は、タイトルとタグだけを調べました（本文は調べていません）。';   // 61件目の日付
  const search = (diaries, keyword = '味噌ラーメン') => {
    const bot = createBot({ diaries });
    bot.send(`/search ${keyword}`);
    assert.equal(bot.delivered.length, 1);
    const { messages } = bot.delivered[0];
    assert.ok(messages.at(-1).quickReply, '最後のメッセージにボタンが付く');
    return { bot, texts: messages.map(message => message.text || message.altText) };
  };

  test('古い日記も、タイトルかタグが合えば見つける', () => {
    const byTitle = search(makeDiaries(250, index => (index === 249 ? { title: '駅前の味噌ラーメン' } : {})));
    assert.deepEqual(byTitle.texts, ['🔍 検索結果: 駅前の味噌ラーメン', TITLE_ONLY]);
    const byTag = search(makeDiaries(250, index => (index === 249 ? { tags: ['外出', '食事'] } : {})), '食事');
    assert.deepEqual(byTag.texts, ['🔍 検索結果: 日記249', TITLE_ONLY]);
  });

  test('本文は新しい60件まで調べ、それより前を調べていないことを知らせる', () => {
    const withBodyAt = target => makeDiaries(61, index => (index === target ? { body: '夜は味噌ラーメン。' } : {}));
    assert.deepEqual(search(withBodyAt(59)).texts, ['🔍 検索結果: 日記59', TITLE_ONLY]);
    const { bot, texts } = search(withBodyAt(60));
    assert.deepEqual(texts, [`${NOT_FOUND}\n${TITLE_ONLY}`]);
    assert.equal(bot.bodyReads, 60);
  });

  test('すべての本文を調べたときは、見つからなかったことだけを知らせる', () => {
    assert.deepEqual(search(makeDiaries(60)).texts, [NOT_FOUND]);
    assert.deepEqual(search([]).texts, [NOT_FOUND]);
  });

  test('本文を読み込めなかった日記があれば、その件数を知らせる', () => {
    const unreadable = makeDiaries(3, index => (index > 0 ? { body: null } : {}));
    assert.deepEqual(search(unreadable).texts, [`${NOT_FOUND}\n※ 本文を読み込めなかった日記が2件あります。`]);
    assert.deepEqual(search(unreadable, '失敗').texts, ['🔍 「失敗」に一致する記録は見つかりませんでした。\n※ 本文を読み込めなかった日記が2件あります。']);
  });

  test('新しい順に5件見つかったら、そこで終える', () => {
    const { bot, texts } = search(makeDiaries(250, () => ({ tags: ['味噌ラーメン'] })));
    assert.deepEqual(texts, [0, 1, 2, 3, 4].map(index => `🔍 検索結果: 日記${index}`));
    assert.equal(bot.bodyReads, 5);
  });

  test('5件そろったら、一度に返信できるのは5件までなので、結果だけを知らせる', () => {
    const { texts } = search(makeDiaries(250, index => (index < 4 || index === 249 ? { tags: ['味噌ラーメン'] } : {})));
    assert.deepEqual(texts, [0, 1, 2, 3, 249].map(index => `🔍 検索結果: 日記${index}`));
  });
});

describe('LINEが同じメッセージをもう一度届けたとき', () => {
  test('記録したあとに届いても、記録も返信も増えない', () => {
    const bot = createBot();
    bot.send(DIARY);
    bot.redeliver();
    assert.deepEqual([bot.pages.length, bot.delivered.length], [1, 1]);
  });

  test('記録している途中に届いても、記録も返信も増えない', () => {
    let redelivered = false;
    const bot = createBot({
      gemini: () => {
        if (!redelivered) {
          redelivered = true;
          bot.redeliver();
        }
        return ANALYSIS;
      }
    });
    bot.send(DIARY);
    assert.deepEqual([redelivered, bot.pages.length, bot.delivered.length], [true, 1, 1]);
  });

  test('ほぼ同時に届いても、記録も返信も増えない', () => {
    const bot = createBot();
    bot.onFirstWrite = bot.redeliver;
    bot.send(DIARY);
    assert.deepEqual([bot.onFirstWrite, bot.pages.length, bot.delivered.length], [null, 1, 1]);
  });

  test('保存できなかったと知らせたあとに届いても、記録しない（本人が送り直したものと重なるため）', () => {
    const bot = createBot({ saveResponses: [{ code: 400 }] });
    bot.send(DIARY);
    bot.redeliver();
    assert.deepEqual([bot.pages.length, bot.delivered.length], [0, 1]);
  });

  test('写真も1枚だけ保存する', () => {
    const bot = createBot();
    bot.sendPhoto();
    bot.redeliver();
    bot.send(DIARY);
    assert.deepEqual([bot.photos, readPage(bot.pages[0]).photos.length], [1, 1]);
  });

  test('同じ文章でも、別のメッセージなら両方を記録する', () => {
    const bot = createBot();
    bot.send(DIARY);
    bot.send(DIARY);
    assert.equal(bot.pages.length, 2);
  });

  test('重複かどうかを確かめられないときは、記録を優先する', () => {
    const bot = createBot({ lockTimeouts: 1 });
    bot.send(DIARY);
    assert.deepEqual([bot.pages.length, bot.delivered.map(message => message.text)], [1, ['✅ 記録しました: 卒論の比較表作成']]);
  });

  test('たくさん受け取ったあとでも、直前のメッセージの重複を見分ける', () => {
    const bot = createBot();
    for (let i = 0; i < 400; i++) bot.send('/help');
    bot.redeliver();
    assert.equal(bot.delivered.length, 400);
  });
});

describe('GeminiのAPIキー', () => {
  test('URLに入れず、ヘッダーで送る', () => {
    const bot = createBot();
    bot.send(DIARY);
    bot.send('/review');
    assert.equal(bot.geminiRequests.length, 2);
    for (const { url, headers } of bot.geminiRequests) {
      assert.ok(!url.includes(API_KEY), 'URLにキーがない');
      assert.equal(headers['x-goog-api-key'], API_KEY);
    }
  });

  test('通信エラーの文面にURLが載っても、Notionの記録やLINEの通知にキーが残らない', () => {
    const bot = createBot({ gemini: (index, url) => new Error(`Address unavailable: ${url}`) });
    bot.send(DIARY);
    bot.send('/review');
    const recorded = JSON.stringify([bot.pages, bot.delivered]);
    assert.match(recorded, /Address unavailable/);
    assert.ok(!recorded.includes(API_KEY), '記録と通知にキーがない');
  });
});
