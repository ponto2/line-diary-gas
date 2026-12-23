// ============================================================
// ユーティリティ
// ============================================================

/**
 * 日付をYYYY-MM-DD形式の文字列に変換
 */
function formatDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 指定した日の 00:00 を返す
 * @param {Date} d
 * @returns {Date}
 */
function startOfDay(d) {
  const result = new Date(d);
  result.setHours(0, 0, 0, 0);
  return result;
}

/**
 * スクリプトロックを取得して fn を実行する（PropertiesService の読み書きを不可分にするため）
 * ロックは同じ実行内で入れ子にしないこと。中の処理は短く保つ。
 * @param {function(): *} fn
 * @param {number} [timeoutMs=10000] - ロック待ちの上限。超えると例外
 * @returns {*} fn の戻り値
 */
function withScriptLock(fn, timeoutMs) {
  const lock = LockService.getScriptLock();
  lock.waitLock(timeoutMs || 10000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * 日記記録時にstreakキャッシュを更新する
 * 通常はPropertiesServiceのみ使用（Notion APIコール0回）。
 * キャッシュが無い場合や、最終記録日より前の日付の記録（待機写真の遅延確定など）は
 * 差分では正しく更新できないため、Notionから再計算する。
 * @param {Date} [recordedAt] - 記録した日記の日時（省略時は現在）
 */
function updateStreakCache(recordedAt) {
  // 並行実行によるカウント不整合を防止
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  let needsRebuild = false;
  try {
    needsRebuild = applyStreakRecord(recordedAt || new Date());
  } finally {
    lock.releaseLock();
  }
  if (needsRebuild) initStreakCache();
}

/**
 * streakキャッシュに1件の記録を反映する（ロック取得済みの前提）
 * @param {Date} recordedAt
 * @returns {boolean} Notionからの再計算が必要か
 */
function applyStreakRecord(recordedAt) {
  const dayKey = formatDateKey(startOfDay(recordedAt));

  const streakCount = parseInt(PROPS.getProperty('STREAK_COUNT') || '0', 10);
  const lastDate = PROPS.getProperty('STREAK_LAST_DATE');
  const totalDays = parseInt(PROPS.getProperty('STREAK_TOTAL_DAYS') || '0', 10);

  if (lastDate === null || PROPS.getProperty('STREAK_COUNT') === null) {
    // キャッシュ未初期化
    return true;
  }
  if (lastDate === dayKey) {
    // 同日2回目以降の記録 → 何もしない
    return false;
  }
  if (dayKey < lastDate) {
    // 最終記録日より前の日付 → 差分更新できないので再計算
    return true;
  }

  // 記録日の前日を計算
  const previousDay = startOfDay(recordedAt);
  previousDay.setDate(previousDay.getDate() - 1);
  const previousDayKey = formatDateKey(previousDay);

  if (lastDate === previousDayKey) {
    // 前日も記録あり → streak継続
    PROPS.setProperty('STREAK_COUNT', String(streakCount + 1));
  } else {
    // 途切れた → streakリセット、開始日を記録日に
    PROPS.setProperty('STREAK_COUNT', '1');
    PROPS.setProperty('STREAK_START_DATE', dayKey);
  }

  PROPS.setProperty('STREAK_LAST_DATE', dayKey);
  PROPS.setProperty('STREAK_TOTAL_DAYS', String(totalDays + 1));
  return false;
}

/**
 * キャッシュ未初期化時: 30日ウィンドウ方式でstreakをフル計算
 * ページネーション対応、ウィンドウを遡って連続が途切れるまで計算
 */
function initStreakCache() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayKey = formatDateKey(today);

  const recordedDates = new Set();
  let windowEnd = new Date(today);
  windowEnd.setDate(windowEnd.getDate() + 1); // 明日（排他的上限）

  // 30日ウィンドウを遡りながら記録日を収集
  for (let w = 0; w < 40; w++) { // 最大約3年分（40ウィンドウ × 30日）
    const windowStart = new Date(windowEnd);
    windowStart.setDate(windowStart.getDate() - 30);

    // このウィンドウの全レコードを取得（ページネーション対応）
    let hasMore = true;
    let nextCursor = null;

    while (hasMore) {
      const payload = {
        filter: {
          and: [
            { property: "Date", date: { on_or_after: windowStart.toISOString() } },
            { property: "Date", date: { before: windowEnd.toISOString() } }
          ]
        },
        sorts: [{ property: "Date", direction: "descending" }],
        page_size: 100
      };
      if (nextCursor) payload.start_cursor = nextCursor;

      // 取得エラーは例外にする（記録なしとして誤ったstreakをキャッシュしないため）
      const data = fetchNotionAPI(`/v1/databases/${NOTION_DB_ID}/query`, { payload: payload });
      (data.results || []).forEach(page => {
        recordedDates.add(formatDateKey(new Date(page.properties["Date"]?.date?.start || page.created_time)));
      });

      hasMore = data.has_more;
      nextCursor = data.next_cursor;
    }

    // 今日から遡って連続日数を計算
    const check = new Date(today);
    if (!recordedDates.has(todayKey)) {
      check.setDate(check.getDate() - 1);
    }

    let streak = 0;
    let streakBroken = false;
    while (check >= windowStart) {
      if (recordedDates.has(formatDateKey(check))) {
        streak++;
        check.setDate(check.getDate() - 1);
      } else {
        streakBroken = true;
        break;
      }
    }

    if (streakBroken) {
      // 途切れた → 確定
      const lastDate = recordedDates.has(todayKey) ? todayKey : formatDateKey(new Date(today.getTime() - 86400000));
      // 開始日 = 今日からstreak日数分遡った日
      const startDate = new Date(today);
      if (!recordedDates.has(todayKey)) startDate.setDate(startDate.getDate() - 1);
      startDate.setDate(startDate.getDate() - (streak - 1));
      const startDateKey = formatDateKey(startDate);
      PROPS.setProperty('STREAK_COUNT', String(streak));
      PROPS.setProperty('STREAK_LAST_DATE', lastDate);
      PROPS.setProperty('STREAK_START_DATE', startDateKey);
      PROPS.setProperty('STREAK_TOTAL_DAYS', String(recordedDates.size));
      return { streak: streak, totalDays: recordedDates.size, hasTodayRecord: recordedDates.has(todayKey), startDate: startDateKey };
    }

    // 次のウィンドウへ（さらに過去へ）
    windowEnd = new Date(windowStart);
  }

  // 全ウィンドウを走査した場合もキャッシュに保存
  const check = new Date(today);
  if (!recordedDates.has(todayKey)) {
    check.setDate(check.getDate() - 1);
  }
  let streak = 0;
  while (recordedDates.has(formatDateKey(check))) {
    streak++;
    check.setDate(check.getDate() - 1);
  }

  const lastDate = recordedDates.has(todayKey) ? todayKey : formatDateKey(new Date(today.getTime() - 86400000));
  const startDate = new Date(today);
  if (!recordedDates.has(todayKey)) startDate.setDate(startDate.getDate() - 1);
  startDate.setDate(startDate.getDate() - (streak - 1));
  const startDateKey = formatDateKey(startDate);
  PROPS.setProperty('STREAK_COUNT', String(streak));
  PROPS.setProperty('STREAK_LAST_DATE', lastDate);
  PROPS.setProperty('STREAK_START_DATE', startDateKey);
  PROPS.setProperty('STREAK_TOTAL_DAYS', String(recordedDates.size));
  return { streak: streak, totalDays: recordedDates.size, hasTodayRecord: recordedDates.has(todayKey), startDate: startDateKey };
}

/**
 * Notion APIへのリクエスト共通ヘルパー（リトライ付き）
 *
 * 混雑（429・529）のときだけ、Notionが指定した時間を待って自動リトライする。
 * ほかのエラーは処理が済んでいることもあり、送り直すと日記が二重に保存されるおそれがあるため、リトライしない。
 * @param {string} endpoint - APIエンドポイント（フルURLまたはパス）
 * @param {Object} [options] - { method, payload }
 * @param {number} [maxRetries=3] - 最大リトライ回数
 * @returns {Object} パース済みレスポンス
 * @throws {Error} HTTPエラー時（リトライ超過含む）
 */
function fetchNotionAPI(endpoint, options, maxRetries) {
  maxRetries = maxRetries || 3;
  const url = endpoint.startsWith('http') ? endpoint : `https://api.notion.com${endpoint}`;
  const method = (options && options.method) || 'post';
  const fetchOptions = {
    method: method,
    headers: {
      'Authorization': `Bearer ${NOTION_TOKEN}`,
      'Content-Type': 'application/json',
      'Notion-Version': '2022-06-28'
    },
    muteHttpExceptions: true
  };
  if (options && options.payload) fetchOptions.payload = JSON.stringify(options.payload);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const response = UrlFetchApp.fetch(url, fetchOptions);
    const code = response.getResponseCode();

    if (code === 200) {
      return JSON.parse(response.getContentText());
    }

    // 混雑: リトライ（最終試行以外）
    if ((code === 429 || code === 529) && attempt < maxRetries) {
      const waitMs = getRetryAfterMs(response) || 1000 * Math.pow(2, attempt); // 指定がなければ 1s, 2s, 4s
      const remainingMs = getRemainingExecutionMs() - waitMs;
      if (waitMs <= LIMITS.NOTION_RETRY_WAIT_MAX_MS && remainingMs >= LIMITS.NOTION_RETRY_MIN_REMAINING_MS) {
        console.warn(`Notion混雑 (${code}): ${waitMs}ms後にリトライ (${attempt + 1}/${maxRetries})`);
        Utilities.sleep(waitMs);
        continue;
      }
    }

    throw new Error(`Notion API Error (${code}): ${response.getContentText().substring(0, 200)}`);
  }
}

/**
 * Retry-After ヘッダーで指定された待ち時間（ミリ秒）
 * @param {GoogleAppsScript.URL_Fetch.HTTPResponse} response
 * @returns {number} 指定がなければ 0
 */
function getRetryAfterMs(response) {
  const headers = response.getHeaders();
  // ヘッダー名の大文字・小文字は決まっていないため、区別せずに探す
  const name = Object.keys(headers).find(key => key.toLowerCase() === 'retry-after');
  return (parseInt(headers[name], 10) || 0) * 1000;
}

/**
 * LINEメッセージの文字数制限に合わせてテキストを切り詰める
 * @param {string} text - 元テキスト
 * @param {number} [limit=5000] - 最大文字数
 * @returns {string}
 */
function truncateForLine(text, limit) {
  limit = limit || LIMITS.LINE_TEXT_MAX;
  if (text.length <= limit) return text;
  return text.substring(0, limit - 20) + "\n\n…（以下省略）";
}

/**
 * この実行で使える残り時間（ミリ秒）
 * UrlFetchApp にはタイムアウトを指定できないため、長いAI呼び出しを始める前にこれで判断する。
 * @returns {number}
 */
function getRemainingExecutionMs() {
  return LIMITS.EXECUTION_TIME_MAX_MS - (Date.now() - SCRIPT_STARTED_AT);
}

/**
 * テキスト生成（Claude → Gemini の順にモデル自動フォールバック）
 *
 * GASの実行時間上限（6分）で強制終了されると、失敗通知も送れずに処理が消えてしまう。
 * そのため各モデルを呼ぶ前に残り時間を確認し、足りなければ以降の候補を打ち切ってエラーを返す。
 *
 * @param {string} prompt - Gemini用プロンプト（フォールバック専用）
 * @param {string} [systemPrompt] - Claude用システムプロンプト
 * @param {string} [userMessage] - Claude用ユーザーメッセージ
 * @param {boolean} [useClaude=false] - trueの場合のみClaudeを使用（CLAUDE_API_KEY設定時）
 * @param {string} [claudeModel] - Claudeモデル指定（省略時: AI_MODELS.claude.defaultText、長期レビュー時: AI_MODELS.claude.longTermReview）
 * @returns {{text: string, error: string}}
 */
function generateTextWithFallback(prompt, systemPrompt, userMessage, useClaude, claudeModel) {
  var attempts = [];

  // useClaude=true かつ Claude APIキーが設定されている場合のみClaudeを使用
  if (useClaude && CLAUDE_API_KEY && systemPrompt && userMessage) {
    var claudeName = claudeModel || AI_MODELS.claude.defaultText;
    attempts.push({ name: claudeName, call: function () { return callClaudeForText(systemPrompt, userMessage, claudeName); } });
  }
  // Geminiフォールバック（既存のpromptを使用）
  MODEL_CANDIDATES.forEach(function (model) {
    attempts.push({ name: model, call: function () { return callGeminiForText(prompt, model); } });
  });

  var errorLog = '';
  for (var i = 0; i < attempts.length; i++) {
    var attempt = attempts[i];
    var remainingMs = getRemainingExecutionMs();
    if (remainingMs < LIMITS.AI_CALL_MIN_REMAINING_MS) {
      var skipped = attempts.slice(i).map(function (a) { return a.name; }).join(', ');
      var timeMsg = '実行時間の残りが ' + Math.round(remainingMs / 1000) + '秒しかないため、' + skipped + ' の呼び出しを中止しました';
      console.warn(timeMsg);
      errorLog += timeMsg + '\n';
      break;
    }

    var startedAt = Date.now();
    try {
      var text = attempt.call();
      console.log('[' + attempt.name + '] 生成成功（' + formatElapsedSeconds(startedAt) + '秒）');
      return { text: text, error: '' };
    } catch (e) {
      var line = '[' + attempt.name + '] ' + e.message + '（' + formatElapsedSeconds(startedAt) + '秒）';
      errorLog += line + '\n';
      console.warn('AI生成エラー: ' + line + (i + 1 < attempts.length ? ' → 次の候補にフォールバック' : ''));
    }
  }
  return { text: '', error: errorLog };
}

/**
 * 経過秒数を小数1桁の文字列で返す（ログ用）
 * @param {number} startedAt - Date.now() の値
 * @returns {string}
 */
function formatElapsedSeconds(startedAt) {
  return ((Date.now() - startedAt) / 1000).toFixed(1);
}

/**
 * 必須スクリプトプロパティのバリデーション
 * @returns {string[]} 未設定のプロパティ名の配列
 */
function validateRequiredProps() {
  // LINE_USER_ID は本人以外のメッセージを弾くために必須
  const required = ['LINE_TOKEN', 'LINE_USER_ID', 'NOTION_TOKEN', 'NOTION_DB_ID', 'GEMINI_API_KEY', 'DRIVE_FOLDER_ID'];
  return required.filter(key => !PROPS.getProperty(key));
}

/**
 * 前回の週次レビューを保存（分割保存）
 * PropertiesServiceの1プロパティ9000バイト制限を回避するため、
 * WEEKLY_REVIEW_0 〜 WEEKLY_REVIEW_4 の個別プロパティに分割保存する。
 * 5件を超えた場合、最古を削除してシフトする。
 */
function saveLastReview(text) {
  // LAST_WEEKLY_REVIEW: 週次レビューの参照用（PROPERTY_VALUE_MAXで切り詰め）
  var safeTextForLast = (text || '').substring(0, LIMITS.PROPERTY_VALUE_MAX);
  PROPS.setProperty('LAST_WEEKLY_REVIEW', safeTextForLast);

  // 旧形式（WEEKLY_REVIEW_HISTORY）が残っている場合は移行
  migrateWeeklyReviewHistory();

  // 分割保存: WEEKLY_REVIEW_0, 1, 2, ...
  var safeText = (text || '').substring(0, LIMITS.REVIEW_TEXT_MAX);
  var count = parseInt(PROPS.getProperty('WEEKLY_REVIEW_COUNT') || '0', 10);
  var maxSlots = LIMITS.REVIEW_HISTORY_MAX;
  var entry = JSON.stringify({
    date: new Date().toLocaleDateString('ja-JP'),
    text: safeText
  });

  if (count >= maxSlots) {
    // 最古を削除してシフト（0→削除、i+1→i）
    for (var i = 0; i < maxSlots - 1; i++) {
      var next = PROPS.getProperty('WEEKLY_REVIEW_' + (i + 1)) || '';
      PROPS.setProperty('WEEKLY_REVIEW_' + i, next);
    }
    PROPS.setProperty('WEEKLY_REVIEW_' + (maxSlots - 1), entry);
  } else {
    PROPS.setProperty('WEEKLY_REVIEW_' + count, entry);
    PROPS.setProperty('WEEKLY_REVIEW_COUNT', String(count + 1));
  }
}

/**
 * 前回の週次レビューを取得
 */
function getLastReview() {
  return PROPS.getProperty('LAST_WEEKLY_REVIEW') || "";
}

/**
 * 蓄積された週次レビュー履歴を取得（分割読み出し）
 * @returns {Array<{date: string, text: string}>}
 */
function getWeeklyReviewHistory() {
  // 旧形式が残っている場合は移行してから返す
  migrateWeeklyReviewHistory();

  var count = parseInt(PROPS.getProperty('WEEKLY_REVIEW_COUNT') || '0', 10);
  var reviews = [];
  for (var i = 0; i < count; i++) {
    var raw = PROPS.getProperty('WEEKLY_REVIEW_' + i);
    if (raw) {
      try { reviews.push(JSON.parse(raw)); } catch (e) { /* パース失敗はスキップ */ }
    }
  }
  return reviews;
}

/**
 * 蓄積された週次レビューを全削除（月次レビュー送信後に呼び出す）
 */
function clearWeeklyReviewHistory() {
  var maxSlots = LIMITS.REVIEW_HISTORY_MAX;
  for (var i = 0; i < maxSlots; i++) {
    var key = 'WEEKLY_REVIEW_' + i;
    if (PROPS.getProperty(key) !== null) {
      PROPS.deleteProperty(key);
    }
  }
  PROPS.deleteProperty('WEEKLY_REVIEW_COUNT');
  // 旧形式プロパティもクリア
  PROPS.deleteProperty('WEEKLY_REVIEW_HISTORY');
}

/**
 * 指定時刻までに保存された週次レビューを削除し、それより後のものだけを残す（月次レビュー送信後に呼び出す）
 * 月末に失敗した月次レビューを翌月に再試行した場合、翌月に入ってから保存された週次レビューまで消さないようにする。
 * @param {Date} end - 月次レビューの集計終了時刻（この日付以前に保存されたものを削除）
 */
function removeWeeklyReviewsThrough(end) {
  var remaining = getWeeklyReviewHistory().filter(function (review) {
    var d = new Date(review.date);
    return !isNaN(d.getTime()) && d > end;
  });
  clearWeeklyReviewHistory();
  if (remaining.length === 0) return;
  remaining.forEach(function (review, i) {
    PROPS.setProperty('WEEKLY_REVIEW_' + i, JSON.stringify(review));
  });
  PROPS.setProperty('WEEKLY_REVIEW_COUNT', String(remaining.length));
}

/**
 * 旧形式（WEEKLY_REVIEW_HISTORY）から新形式（分割保存）へ自動移行
 * 既に新形式が存在する場合や旧形式がない場合は何もしない。
 */
function migrateWeeklyReviewHistory() {
  // 新形式が既に存在する場合は移行不要
  if (PROPS.getProperty('WEEKLY_REVIEW_COUNT') !== null) return;
  // 旧形式がなければ何もしない
  var raw = PROPS.getProperty('WEEKLY_REVIEW_HISTORY');
  if (!raw) return;

  try {
    var history = JSON.parse(raw);
    if (!Array.isArray(history) || history.length === 0) {
      PROPS.setProperty('WEEKLY_REVIEW_COUNT', '0');
      PROPS.deleteProperty('WEEKLY_REVIEW_HISTORY');
      return;
    }
    // 旧形式の各エントリを分割プロパティに書き込む
    var count = Math.min(history.length, LIMITS.REVIEW_HISTORY_MAX);
    for (var i = 0; i < count; i++) {
      PROPS.setProperty('WEEKLY_REVIEW_' + i, JSON.stringify(history[i]));
    }
    PROPS.setProperty('WEEKLY_REVIEW_COUNT', String(count));
    PROPS.deleteProperty('WEEKLY_REVIEW_HISTORY');
    console.log('WEEKLY_REVIEW_HISTORY 移行完了: ' + count + '件');
  } catch (e) {
    console.error('WEEKLY_REVIEW_HISTORY 移行エラー:', e);
    PROPS.setProperty('WEEKLY_REVIEW_COUNT', '0');
  }
}

/**
 * 週次レビュー配列を対象月でフィルタリングする
 * @param {Array<{date: string, text: string}>} reviews - 全週次レビュー
 * @param {Date} monthStart - 対象月の初日
 * @param {Date} monthEnd - 対象月の末日
 * @returns {Array<{date: string, text: string}>} 対象月に該当するレビューのみ
 */
function filterReviewsByMonth(reviews, monthStart, monthEnd) {
  return reviews.filter(review => {
    const d = new Date(review.date);
    return !isNaN(d.getTime()) && d >= monthStart && d <= monthEnd;
  });
}

/**
 * 定期レビューの集計開始時刻を返す。
 * 前回の定期レビューの集計終了時刻（key に保存）から続けて集計することで、
 * トリガー実行後に書いた日記が次の期間からも漏れないようにする。
 * 未保存、または maxDays より古い場合は fallbackStart を使う。
 * @param {string} key - 前回の集計終了時刻を保存したプロパティ名
 * @param {Date} fallbackStart
 * @param {number} maxDays
 * @param {Date} now - 今回の集計終了時刻
 * @returns {Date}
 */
function getReviewWindowStart(key, fallbackStart, maxDays, now) {
  const raw = PROPS.getProperty(key);
  if (!raw) return fallbackStart;
  const last = new Date(raw);
  if (isNaN(last.getTime()) || last >= now || now - last > maxDays * 86400000) return fallbackStart;
  return last;
}

/**
 * 月次レビュー履歴から、指定した年・月の範囲に該当するものを返す
 * @param {Array<{date: string, yearMonth: string, text: string}>} reviews
 * @param {number} year
 * @param {number} fromMonth - 1〜12
 * @param {number} toMonth - 1〜12
 */
function filterMonthlyReviewsByRange(reviews, year, fromMonth, toMonth) {
  return reviews.filter(function (review) {
    var ym = parseReviewYearMonth(review);
    return ym !== null && ym.year === year && ym.month >= fromMonth && ym.month <= toMonth;
  });
}

/**
 * 月次レビューの対象年月を取得（yearMonth "2026年6月" を優先、なければ保存日）
 * @returns {{year: number, month: number}|null}
 */
function parseReviewYearMonth(review) {
  var m = /^(\d{4})年(\d{1,2})月$/.exec(review.yearMonth || '');
  if (m) return { year: Number(m[1]), month: Number(m[2]) };
  var d = new Date(review.date);
  return isNaN(d.getTime()) ? null : { year: d.getFullYear(), month: d.getMonth() + 1 };
}

// ============================================================
// 月次レビュー 蓄積保存（年次レビュー用）
// ============================================================

/**
 * 月次レビューを分割保存（最大12件）
 * MONTHLY_REVIEW_0 〜 MONTHLY_REVIEW_11 に個別保存。最古を削除してシフト。
 * @param {string} text
 * @param {string} [yearMonth] - 対象年月 "2026年11月"（省略時は保存日の年月。翌月に再試行した場合も対象月で保存するため指定する）
 */
function saveLastMonthlyReview(text, yearMonth) {
  // 参照用（累積履歴の最新件がこちら）
  var safeTextForLast = (text || '').substring(0, LIMITS.PROPERTY_VALUE_MAX);
  PROPS.setProperty('LAST_MONTHLY_REVIEW', safeTextForLast);

  // 分割保存
  var safeText = (text || '').substring(0, LIMITS.MONTHLY_REVIEW_TEXT_MAX);
  var count = parseInt(PROPS.getProperty('MONTHLY_REVIEW_COUNT') || '0', 10);
  var maxSlots = LIMITS.MONTHLY_REVIEW_HISTORY_MAX;
  var now = new Date();
  var entry = JSON.stringify({
    date: now.toLocaleDateString('ja-JP'),
    yearMonth: yearMonth || (now.getFullYear() + '年' + (now.getMonth() + 1) + '月'),
    text: safeText
  });

  if (count >= maxSlots) {
    for (var i = 0; i < maxSlots - 1; i++) {
      var next = PROPS.getProperty('MONTHLY_REVIEW_' + (i + 1)) || '';
      PROPS.setProperty('MONTHLY_REVIEW_' + i, next);
    }
    PROPS.setProperty('MONTHLY_REVIEW_' + (maxSlots - 1), entry);
  } else {
    PROPS.setProperty('MONTHLY_REVIEW_' + count, entry);
    PROPS.setProperty('MONTHLY_REVIEW_COUNT', String(count + 1));
  }
}

/**
 * 前回の月次レビューを取得（最新件1件・後方互換用）
 */
function getLastMonthlyReview() {
  return PROPS.getProperty('LAST_MONTHLY_REVIEW') || '';
}

/**
 * 蓄積された月次レビュー履歴を取得（分割読み出し）
 * @returns {Array<{date: string, yearMonth: string, text: string}>}
 */
function getMonthlyReviewHistory() {
  var count = parseInt(PROPS.getProperty('MONTHLY_REVIEW_COUNT') || '0', 10);
  var reviews = [];
  for (var i = 0; i < count; i++) {
    var raw = PROPS.getProperty('MONTHLY_REVIEW_' + i);
    if (raw) {
      try { reviews.push(JSON.parse(raw)); } catch (e) { /* パース失敗はスキップ */ }
    }
  }
  return reviews;
}

/**
 * 蓄積された月次レビューを全削除（年次レビュー送信後に呼び出す）
 */
function clearMonthlyReviewHistory() {
  var maxSlots = LIMITS.MONTHLY_REVIEW_HISTORY_MAX;
  for (var i = 0; i < maxSlots; i++) {
    PROPS.deleteProperty('MONTHLY_REVIEW_' + i);
  }
  PROPS.deleteProperty('MONTHLY_REVIEW_COUNT');
}

// ============================================================
// 四半期レビュー 蓄積保存（半年レビュー用）
// ============================================================



// ============================================================
// 半年レビュー 蓄積保存（年次レビュー用）
// ============================================================

/**
 * 半年レビューを分割保存（最大2件）
 */
function saveHalfYearReview(text, yearHalf) {
  var safeText = (text || '').substring(0, LIMITS.MONTHLY_REVIEW_TEXT_MAX);
  var count = parseInt(PROPS.getProperty('HALFYEAR_REVIEW_COUNT') || '0', 10);
  var maxSlots = LIMITS.HALFYEAR_REVIEW_HISTORY_MAX;
  var entry = JSON.stringify({
    date: new Date().toLocaleDateString('ja-JP'),
    yearHalf: yearHalf || '',
    text: safeText
  });

  if (count >= maxSlots) {
    // 最古を削除してシフト
    PROPS.setProperty('HALFYEAR_REVIEW_0', PROPS.getProperty('HALFYEAR_REVIEW_1') || '');
    PROPS.setProperty('HALFYEAR_REVIEW_1', entry);
  } else {
    PROPS.setProperty('HALFYEAR_REVIEW_' + count, entry);
    PROPS.setProperty('HALFYEAR_REVIEW_COUNT', String(count + 1));
  }
}

/**
 * 蓄積された半年レビュー履歴を取得
 * @returns {Array<{date: string, yearHalf: string, text: string}>}
 */
function getHalfYearReviewHistory() {
  var count = parseInt(PROPS.getProperty('HALFYEAR_REVIEW_COUNT') || '0', 10);
  var reviews = [];
  for (var i = 0; i < count; i++) {
    var raw = PROPS.getProperty('HALFYEAR_REVIEW_' + i);
    if (raw) {
      try { reviews.push(JSON.parse(raw)); } catch (e) {}
    }
  }
  return reviews;
}

// ============================================================
// 年次レビュー 保存
// ============================================================

/**
 * 年次レビューを保存（1件のみ）
 */
function saveAnnualReview(text) {
  var safeText = (text || '').substring(0, LIMITS.MONTHLY_REVIEW_TEXT_MAX);
  PROPS.setProperty('LAST_ANNUAL_REVIEW', safeText);
}

/**
 * 年次レビューを取得
 */
function getLastAnnualReview() {
  return PROPS.getProperty('LAST_ANNUAL_REVIEW') || '';
}

/**
 * ログから統計サマリーを生成
 */
function buildLogStatistics(logs) {
  const totalEntries = logs.length;

  // ムード分布
  const moodCounts = {};
  logs.forEach(log => {
    moodCounts[log.mood] = (moodCounts[log.mood] || 0) + 1;
  });
  const moodSummary = Object.entries(moodCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([mood, count]) => `${mood}×${count}`)
    .join(", ");

  // タグ頻度
  const tagCounts = {};
  logs.forEach(log => {
    log.tags.forEach(tag => {
      tagCounts[tag] = (tagCounts[tag] || 0) + 1;
    });
  });
  const tagSummary = Object.entries(tagCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([tag, count]) => `${tag}(${count})`)
    .join(", ");

  // 曜日分布
  const dayNames = ["日", "月", "火", "水", "木", "金", "土"];
  const dayCounts = {};
  logs.forEach(log => {
    // log.dateは "2026/2/10" のような形式
    const d = new Date(log.date);
    if (!isNaN(d.getTime())) {
      const dayName = dayNames[d.getDay()];
      dayCounts[dayName] = (dayCounts[dayName] || 0) + 1;
    }
  });
  const daySummary = Object.entries(dayCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([day, count]) => `${day}曜(${count})`)
    .join(", ");

  return `記録数: ${totalEntries}件\nムード分布: ${moodSummary}\nタグ頻度: ${tagSummary}\n記録曜日: ${daySummary}`;
}

/**
 * 日記記録の開始日を取得（キャッシュ付き）
 * 初回はNotion APIで最古の1件を取得し、PropertiesServiceに保存
 * @returns {string|null} ISO形式の日付文字列、記録がなければnull
 */
function getDiaryStartDate() {
  const cached = PROPS.getProperty('DIARY_START_DATE');
  if (cached) return cached;

  try {
    const data = fetchNotionAPI(`/v1/databases/${NOTION_DB_ID}/query`, {
      payload: {
        sorts: [{ property: "Date", direction: "ascending" }],
        page_size: 1
      }
    });

    if (!data.results || data.results.length === 0) return null;

    const startDate = data.results[0].properties["Date"]?.date?.start || data.results[0].created_time;
    PROPS.setProperty('DIARY_START_DATE', startDate);
    return startDate;
  } catch (e) {
    console.error("DIARY_START_DATE取得エラー:", e.message);
    return null;
  }
}

/**
 * ランダムな過去の日記を1件取得（ランダムタイムスタンプ方式）
 * DIARY_START_DATE〜昨日の範囲でランダムなタイムスタンプを生成し、
 * その直後（または直前）のエントリを返す。APIコール: 2〜3回固定。
 * @returns {Object|null} ログ詳細オブジェクト、見つからなければnull
 */
function fetchRandomLog() {
  const startStr = getDiaryStartDate();
  if (!startStr) return null;

  const startMs = new Date(startStr).getTime();
  const endDate = new Date();
  endDate.setHours(0, 0, 0, 0); // 今日の00:00 = 昨日までを対象
  const endMs = endDate.getTime();

  if (endMs <= startMs) return null; // 今日が初日の場合

  // ランダムなタイムスタンプを生成
  const randomMs = startMs + Math.random() * (endMs - startMs);
  const randomTs = new Date(randomMs).toISOString();

  // 試行1: ランダムタイムスタンプ以降で最も近い1件
  let page = queryNotionByTimestamp(randomTs, "on_or_after", "ascending");

  // 試行2（フォールバック）: ランダムタイムスタンプ以前で最も近い1件
  if (!page) {
    page = queryNotionByTimestamp(randomTs, "before", "descending");
  }

  if (!page) return null;

  return fetchLogDetails(page.id);
}

/**
 * タイムスタンプ条件でNotionから1件取得するヘルパー
 * @param {string} timestamp - ISO形式のタイムスタンプ
 * @param {string} condition - "on_or_after" または "before"
 * @param {string} direction - "ascending" または "descending"
 * @returns {Object|null} Notionページオブジェクト、なければnull
 */
function queryNotionByTimestamp(timestamp, condition, direction) {
  try {
    const filter = { property: "Date", date: {} };
    filter.date[condition] = timestamp;

    const data = fetchNotionAPI(`/v1/databases/${NOTION_DB_ID}/query`, {
      payload: {
        filter: filter,
        sorts: [{ property: "Date", direction: direction }],
        page_size: 1
      }
    });
    return (data.results && data.results.length > 0) ? data.results[0] : null;
  } catch (e) {
    console.error("Notionランダムクエリエラー:", e.message);
    return null;
  }
}

/**
 * 指定IDのログ詳細を取得
 * @param {string} pageId - NotionページID
 * @returns {DiaryLog|null} ログ詳細、取得失敗時はnull
 */
function fetchLogDetails(pageId) {
  try {
    const page = fetchNotionAPI(`/v1/pages/${pageId}`, { method: 'get' });
    const props = page.properties;
    const tags = (props["Tags"]?.multi_select || []).map(t => t.name);
    const bodyResult = fetchPageBodyAndImageUrl(page.id);
    const d = new Date(page.properties["Date"]?.date?.start || page.created_time);

    return {
      date: d.toLocaleDateString("ja-JP"),
      time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
      title: props["Name"]?.title?.[0]?.plain_text || "無題",
      mood: props["Mood"]?.select?.name || "😐",
      tags: tags,
      body: bodyResult.body,
      imageUrl: bodyResult.imageUrl
    };
  } catch (e) {
    console.error(`ログ詳細取得エラー (${pageId}):`, e.message);
    return null;
  }
}


/**
 * 指定した日付（1日分）のログを取得
 * @param {Date} targetDate
 * @returns {Array<DiaryLog>} ログ配列（本文付き）
 */
function fetchLogsByDate(targetDate) {
  const start = new Date(targetDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return fetchLogsByDateRange(start, end, true);
}
