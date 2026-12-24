// ============================================================
// Gemini API
// ============================================================

function analyzeWithGemini(text, imageBlob) {
  let errorLog = "";
  for (const model of DIARY_MODEL_CANDIDATES) {
    // 実行時間の上限で強制終了されると、原文の保存も失敗の通知もできないため、その前に打ち切る
    if (getRemainingExecutionMs() < LIMITS.AI_CALL_MIN_REMAINING_MS) {
      errorLog += "実行時間の残りが少ないため、解析を打ち切りました\n";
      break;
    }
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
  return normalizeDiaryAnalysis(JSON.parse(rawText));
}

/**
 * AIが返した解析結果を、Notionに保存できる形に整える
 *
 * 指示と違う形のまま送ると、Notionが受け付けず日記が保存されない。
 * 題名を読み取れなければ例外を投げ、次のモデルで解析し直す（どのモデルでもだめなら原文のまま保存する）。
 * @param {*} data - AIが返したJSON
 * @returns {AnalysisResult}
 * @throws {Error} 題名を読み取れない場合
 */
function normalizeDiaryAnalysis(data) {
  const { title, mood, tags } = (Array.isArray(data) ? data[0] : data) || {};
  if (typeof title !== 'string' || !title.trim()) throw new Error("AIの返答から題名を読み取れません");

  // 配列でも「研究、開発」のような文字列でも読めるよう、文字列にしてから分ける
  const names = String(tags).split(/[,、，\n]/).map(name => name.trim());
  const knownTags = [...new Set(names)].filter(name => TAGS.includes(name));

  return {
    title: splitTextForNotion(title.trim(), LIMITS.DIARY_TITLE_MAX)[0],
    mood: MOODS.find(emoji => String(mood).includes(emoji)) || "😐",
    tags: knownTags.length > 0 ? knownTags : ["その他"]
  };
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
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent`;
  const fetchWithConfig = config => UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    // キーをURLに入れると、通信エラーの文面に載って実行ログ・Notion・LINEに残るおそれがあるため、ヘッダーで送る
    headers: { 'x-goog-api-key': GEMINI_API_KEY },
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

/**
 * 動作確認用（GASエディタから手動実行）
 * レビュー生成用と日記解析用の候補モデルに、本番と同じ呼び方で短い入力を送り、結果と所要時間をログに出す。
 * 「成功」と出たモデルは、そのプロジェクトの無料枠（または有料枠）で使える状態。
 * 入力が短いので、所要時間は実際のレビュー生成（1週間〜1年分の日記を読む）よりずっと短く出る。
 */
function testGeminiApi() {
  if (!GEMINI_API_KEY) {
    console.log('GEMINI_API_KEY が未設定です');
    return;
  }
  const tryModel = (label, model, call) => {
    const startedAt = Date.now();
    try {
      const result = call();
      console.log(`[${label}][${model}] 成功（${formatElapsedSeconds(startedAt)}秒）: ${result}`);
    } catch (e) {
      console.error(`[${label}][${model}] 失敗（${formatElapsedSeconds(startedAt)}秒）: ${e.message}`);
    }
  };

  // レビュー生成と同じ思考レベル（AI_MODELS.gemini.reviewThinkingLevel）で、テキストを返せるか
  MODEL_CANDIDATES.forEach(model => tryModel('レビュー', model,
    () => callGeminiForText('「OK」とだけ返してください。', model)));

  // 日記解析と同じ JSON 指定・思考レベル low で、題名・気分・タグを読み取れるか
  DIARY_MODEL_CANDIDATES.forEach(model => tryModel('日記解析', model,
    () => JSON.stringify(callGeminiAPI('今日は研究室で実験をして、帰りに少し散歩した。', null, model))));
}