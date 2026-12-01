// ============================================================
// Gemini API
// ============================================================

function analyzeWithGemini(text, imageBlob) {
  let errorLog = "";
  for (const model of DIARY_MODEL_CANDIDATES) {
    try {
      return { success: true, data: callGeminiAPI(text, imageBlob, model) };
    } catch (e) {
      errorLog += `[${model}] ${e.message}\n`;
    }
  }
  return { success: false, error: errorLog };
}

function callGeminiAPI(text, imageBlob, modelName) {
  const systemPrompt = buildDiaryAnalysisPrompt();

  // ユーザーの入力テキスト
  const userContent = imageBlob
    ? `添付画像を分析し、上記ルールに従ってJSONを生成してください。\n補足テキスト: ${text}`
    : `以下のテキストを分析し、上記ルールに従ってJSONを生成してください。\nテキスト: ${text}`;

  const promptPart = { text: systemPrompt + "\n\n" + userContent };

  const parts = [promptPart];

  if (imageBlob) {
    parts.push({
      inline_data: {
        mime_type: imageBlob.getContentType(),
        data: Utilities.base64Encode(imageBlob.getBytes())
      }
    });
  }

  // タイトル・気分・タグの分類だけなので思考レベルは low で十分（既定の medium は応答が遅い）
  const json = fetchGeminiGenerateContent(modelName, parts, { response_mime_type: "application/json" }, "low");

  // Geminiレスポンスからテキストを取得しパース
  const rawText = extractGeminiText(json);
  return JSON.parse(rawText);
}

/**
 * Gemini generateContent を呼ぶ（思考レベル指定付き）
 * thinkingLevel 非対応のモデルで400が返った場合は、思考レベルの指定なしで1回だけ再試行する。
 * @param {string} modelName
 * @param {Object[]} parts - contents[0].parts
 * @param {Object} generationConfig - thinkingConfig 以外の生成設定（空なら {}）
 * @param {string} thinkingLevel - "low" / "medium" など
 * @returns {Object} パース済みレスポンス
 * @throws {Error} HTTPエラー時
 */
function fetchGeminiGenerateContent(modelName, parts, generationConfig, thinkingLevel) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_API_KEY}`;
  const fetchWithConfig = config => UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ contents: [{ parts: parts }], generationConfig: config }),
    muteHttpExceptions: true
  });

  let response = fetchWithConfig(Object.assign({}, generationConfig, { thinkingConfig: { thinkingLevel: thinkingLevel } }));
  // thinkingLevel 非対応のモデルの場合だけ指定なしで再試行（他の400で無駄に再送しない）
  if (response.getResponseCode() === 400 && /thinking/i.test(response.getContentText())) {
    console.warn(`[${modelName}] thinkingLevel "${thinkingLevel}" 指定で400。指定なしで再試行: ${response.getContentText().substring(0, 200)}`);
    response = fetchWithConfig(generationConfig);
  }

  const code = response.getResponseCode();
  const body = response.getContentText();
  if (code !== 200) throw new Error(`API Error (${code}): ${body.substring(0, 200)}`);
  return JSON.parse(body);
}

/**
 * Geminiのレスポンスから本文テキストを取り出す（全partを連結、思考partは除外）
 * 本文が空の場合（セーフティブロック等）は理由付きで例外を投げる。
 * 空応答を成功扱いすると、次のモデルへのフォールバックが働かないため。
 * @param {Object} json - generateContent のレスポンス
 * @returns {string}
 * @throws {Error} 本文が空の場合
 */
function extractGeminiText(json) {
  const candidate = json?.candidates?.[0];
  const text = (candidate?.content?.parts || [])
    .filter(part => !part.thought && typeof part.text === 'string')
    .map(part => part.text)
    .join('');

  if (!text.trim()) {
    const reason = candidate?.finishReason || json?.promptFeedback?.blockReason || 'unknown';
    throw new Error(`Empty response from Gemini (reason: ${reason})`);
  }
  if (candidate.finishReason && candidate.finishReason !== 'STOP') {
    console.warn(`Gemini finishReason: ${candidate.finishReason}`);
  }
  return text;
}

/**
 * Gemini API (テキスト生成版)
 * ※既存のcallGeminiAPIはJSONを強制するため、レビュー用にテキスト版を用意
 */
function callGeminiForText(prompt, modelName) {
  const json = fetchGeminiGenerateContent(modelName, [{ text: prompt }], {}, AI_MODELS.gemini.reviewThinkingLevel);
  return extractGeminiText(json);
}