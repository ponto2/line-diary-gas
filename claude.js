// ============================================================
// Claude API (Anthropic)
// ============================================================

/**
 * Claude API でテキスト生成
 * Anthropic Messages API の system/user 分離形式で呼び出す
 *
 * 呼び出し元は utils.js の generateTextWithFallback() 経由で使用すること。
 * 直接呼び出しは避けること（エラーハンドリング・フォールバックがないため）。
 *
 * @param {string} systemPrompt - システムプロンプト（ロール・フレームワーク・ルール）
 * @param {string} userMessage  - ユーザーメッセージ（データ・ログ・統計）
 * @param {string} [model]      - 使用するモデル（省略時: AI_MODELS.claude.defaultText）
 *                                長期レビュー時は AI_MODELS.claude.longTermReview を指定
 * @returns {string} 生成テキスト
 * @throws {Error} APIエラー・安全判定による拒否・空応答・出力の途中終了時
 */
function callClaudeForText(systemPrompt, userMessage, model) {
  var claudeModel = model || AI_MODELS.claude.defaultText;
  var url = 'https://api.anthropic.com/v1/messages';

  var payload = {
    model: claudeModel,
    max_tokens: AI_MODELS.claude.maxTokens,
    // 思考の深さを明示する（モデルの既定値任せにすると応答時間が読めない）
    output_config: { effort: AI_MODELS.claude.effort },
    // 安全判定で断られた場合に、Anthropic 推奨の別モデルでサーバー側で再生成する
    fallbacks: 'default',
    system: systemPrompt,
    messages: [
      { role: 'user', content: userMessage }
    ]
  };

  var response = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': CLAUDE_API_KEY,
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'server-side-fallback-2026-07-01'
    },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = response.getResponseCode();
  var body = response.getContentText();
  if (code !== 200) throw new Error('Claude API Error (' + code + '): ' + body.substring(0, 200));

  return extractClaudeText(JSON.parse(body), claudeModel);
}

/**
 * Claude のレスポンスから本文テキストを取り出す
 *
 * Sonnet 5.5 / Opus 5.5 は思考（adaptive thinking）が既定で有効なため、
 * content の先頭に thinking ブロック（既定では中身が空）が入り、本文の text ブロックはその後ろに来る。
 * content[0] だけを読むと本文を取りこぼすので、text ブロックをすべて連結する。
 *
 * @param {Object} json - Messages API のレスポンス
 * @param {string} requestedModel - リクエストしたモデル（ログ用）
 * @returns {string}
 * @throws {Error} 安全判定による拒否・本文が空・max_tokens で途中終了した場合
 */
function extractClaudeText(json, requestedModel) {
  var stopReason = json.stop_reason;
  if (stopReason === 'refusal') {
    var category = (json.stop_details && json.stop_details.category) || 'unknown';
    throw new Error('Claude API: 安全判定により生成が拒否されました (category: ' + category + ')');
  }

  var text = (json.content || [])
    .filter(function (block) { return block.type === 'text' && typeof block.text === 'string'; })
    .map(function (block) { return block.text; })
    .join('');

  if (!text.trim()) throw new Error('Claude API: Empty response (stop_reason: ' + stopReason + ')');
  if (stopReason === 'max_tokens') {
    // 途中で切れたレビューを送らないよう、フォールバックに回す
    throw new Error('Claude API: 出力が max_tokens (' + AI_MODELS.claude.maxTokens + ') に達して途中で終了しました');
  }

  var usage = json.usage || {};
  var servedByFallback = (usage.iterations || []).some(function (entry) { return entry.type === 'fallback_message'; });
  if (servedByFallback) {
    console.warn('Claude API: ' + requestedModel + ' が生成を断ったため、' + json.model + ' が代わりに生成しました');
  }
  console.log('Claude API 使用モデル: ' + (json.model || requestedModel) +
    ' (入力 ' + usage.input_tokens + ' / 出力 ' + usage.output_tokens + ' トークン)');
  return text;
}

/**
 * 動作確認用（GASエディタから手動実行）
 * 週次・月次用と半年・年次用の両方のモデルに短い質問を送り、結果をログに出す。
 * 「OK」が返れば、レビュー生成で Claude が使える状態。
 */
function testClaudeApi() {
  if (!CLAUDE_API_KEY) {
    console.log('CLAUDE_API_KEY が未設定です');
    return;
  }
  [AI_MODELS.claude.defaultText, AI_MODELS.claude.longTermReview].forEach(function (model) {
    var startedAt = Date.now();
    try {
      var text = callClaudeForText('ユーザーの指示どおりに短く答えてください。', '「OK」とだけ返してください。', model);
      console.log('[' + model + '] 成功（' + ((Date.now() - startedAt) / 1000).toFixed(1) + '秒）: ' + text);
    } catch (e) {
      console.error('[' + model + '] 失敗: ' + e.message);
    }
  });
}
