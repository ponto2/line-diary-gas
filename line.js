// ============================================================
// LINE API 送受信
// ============================================================

/**
 * LINEプッシュ送信（テキスト）
 */
function pushLineMessage(text) {
  const safeText = truncateForLine(text);
  const msg = { type: 'text', text: safeText, quickReply: buildCommandQuickReply() };
  pushMessages([msg]);
}

/**
 * 本人へのお知らせをプッシュ送信（失敗しても例外を投げない）
 */
function notifyOwner(text) {
  try {
    pushLineMessage(text);
  } catch (e) {
    console.error("Push通知失敗:", e);
  }
}

/**
 * LINEプッシュ送信（複数メッセージ対応）
 */
function pushMessages(messages) {
  const url = "https://api.line.me/v2/bot/message/push";
  const response = UrlFetchApp.fetch(url, {
    method: 'post',
    headers: {
      'Authorization': `Bearer ${LINE_TOKEN}`,
      'Content-Type': 'application/json'
    },
    payload: JSON.stringify({
      to: LINE_USER_ID,
      messages: messages
    }),
    muteHttpExceptions: true
  });

  if (response.getResponseCode() !== 200) {
    throw new Error(`LINE Push Error: ${response.getContentText()}`);
  }
}

/**
 * LINE返信送信 (Reply API)
 * @param {string} replyToken
 * @param {string} text
 * @param {Object} [quickReply]
 */
function replyLineMessage(replyToken, text, quickReply) {
  const msg = { type: 'text', text: text };
  if (quickReply) msg.quickReply = quickReply;
  replyMessages(replyToken, [msg]);
}

/**
 * LINE Flex Message返信
 * @param {string} replyToken
 * @param {string} altText
 * @param {Object} flexContents
 * @param {Object} [quickReply]
 */
function replyFlexMessage(replyToken, altText, flexContents, quickReply) {
  const msg = {
    type: 'flex',
    altText: altText,
    contents: flexContents
  };
  if (quickReply) msg.quickReply = quickReply;
  replyMessages(replyToken, [msg]);
}

/**
 * コマンド用 Quick Reply ボタンを生成
 */
function buildCommandQuickReply() {
  const items = [
    { type: "action", action: { type: "message", label: "📝 今日", text: "/today" } },
    { type: "action", action: { type: "message", label: "⏪ 昨日", text: "/yesterday" } },
    { type: "action", action: { type: "message", label: "🎲 ガチャ", text: "/random" } },
    { type: "action", action: { type: "message", label: "📊 統計", text: "/stats" } },
    { type: "action", action: { type: "message", label: "🔥 連続", text: "/streak" } },
    { type: "action", action: { type: "message", label: "🧐 レビュー", text: "/review" } },
    { type: "action", action: { type: "message", label: "🔍 検索", text: "/search" } },
    { type: "action", action: { type: "message", label: "🕰️ 1年前", text: "/onthisday" } }
  ];
  return { items: items };
}

function buildSearchModeQuickReply() {
  return {
    items: [
      { type: "action", action: { type: "message", label: "キャンセル", text: "キャンセル" } }
    ]
  };
}

/**
 * 写真待機時用 Quick Reply（「このまま記録」ボタンのみ）
 */
function buildPhotoQuickReply() {
  return {
    items: [
      { type: "action", action: { type: "message", label: "📷 このまま記録", text: "/saveimage" } }
    ]
  };
}

/**
 * 汎用: 複数メッセージを返信する関数（返信できなければ、同じ内容を本人にプッシュ送信する）
 *
 * 返信トークンは受信から1分以内に使う必要があり、AIの生成などに時間がかかると返信できないことがある。
 * プッシュは無料メッセージ通数に数えられる（返信は数えられない）ため、必ず返信を先に試す。
 * @param {string} replyToken
 * @param {Object[]} messages - 最大5件
 * @throws {Error} プッシュ送信もできなかった場合
 */
function replyMessages(replyToken, messages) {
  const url = "https://api.line.me/v2/bot/message/reply";
  try {
    const response = UrlFetchApp.fetch(url, {
      method: 'post',
      headers: {
        'Authorization': `Bearer ${LINE_TOKEN}`,
        'Content-Type': 'application/json'
      },
      payload: JSON.stringify({
        replyToken: replyToken,
        messages: messages
      }),
      muteHttpExceptions: true
    });

    if (response.getResponseCode() !== 200) {
      throw new Error(`LINE Reply Error: ${response.getContentText()}`);
    }
  } catch (e) {
    console.warn("返信できないため、プッシュ送信に切り替えます:", e);
    pushMessages(messages);
  }
}
