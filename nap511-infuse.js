/*
 * nap511-infuse.js
 *
 * 让 Infuse 使用迅雷字幕库（nap511 同源接口）搜索、下载字幕。
 *
 * 工作方式：
 *   - 拦截 Infuse 对 api.opensubtitles.com 的搜索 / 下载 / 登录请求；
 *   - 搜索：请求迅雷字幕接口，转换成 OpenSubtitles v1 JSON；
 *   - 下载：根据本地保存的 file_id 映射，返回迅雷字幕 CDN 直链；
 *   - 字幕文件：Infuse 会把直链主机名替换成 www.opensubtitles.com，
 *     这里按路径把文件请求转发回迅雷 CDN；
 *   - 登录：返回本地伪造的成功状态，避免 Infuse 要求真实账号。
 *
 * 不依赖任何自建服务器，不向第三方上传数据。
 * 需要 Loon 开启 MITM，并安装、信任 Loon 证书。
 */

(function () {
  "use strict";

  var PATH = parsePath(requestUrl()).replace(/\/+$/, "");
  var HOST = parseHost(requestUrl());
  var SUBTITLE_FILE_PATH = /^\/[0-9A-Fa-f]{2}\/[0-9A-Fa-f]{2}\/[0-9A-Fa-f]{40}\.[A-Za-z0-9]+$/.test(PATH);
  var METHOD = requestMethod();
  var SCRIPT_VERSION = "v6-sr-body64";

  var XUNLEI_API = "https://api-shoulei-ssl.xunlei.com/oracle/subtitle?name=";
  var IMDB_SUGGEST = "https://v3.sg.media-imdb.com/suggestion/x/";
  var USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
  var STORE_PREFIX = "nap511_infuse_sub_";
  var STORE_INDEX = "nap511_infuse_index";
  var STORE_LIMIT = 180;
  var RESULT_LIMIT = 50;
  var REQUEST_TIMEOUT = 9000;
  var DEBUG_NOTIFY = true;

  var LANGUAGE_CODES = [
    "zh-cn", "zh-tw", "ze", "en", "ja", "ko", "fr", "de", "es", "ru",
    "it", "pt-br", "pt-pt", "th", "vi", "ar", "hi", "tr", "pl", "nl",
    "sv", "da", "fi", "no", "cs", "hu", "ro", "uk", "el", "he", "id", "ms"
  ];

  // Infuse 会用该接口填充语言筛选列表，本地返回，避免请求真实 OpenSubtitles。
  var OPENSUB_LANGUAGES = {
    data: [
      { language_code: "zh-cn", language_name: "Chinese (simplified)" },
      { language_code: "zh-tw", language_name: "Chinese (traditional)" },
      { language_code: "ze", language_name: "Chinese bilingual" },
      { language_code: "en", language_name: "English" },
      { language_code: "ja", language_name: "Japanese" },
      { language_code: "ko", language_name: "Korean" },
      { language_code: "fr", language_name: "French" },
      { language_code: "de", language_name: "German" },
      { language_code: "es", language_name: "Spanish" },
      { language_code: "ru", language_name: "Russian" },
      { language_code: "it", language_name: "Italian" },
      { language_code: "pt-br", language_name: "Portuguese (BR)" },
      { language_code: "pt-pt", language_name: "Portuguese" },
      { language_code: "th", language_name: "Thai" },
      { language_code: "vi", language_name: "Vietnamese" },
      { language_code: "ar", language_name: "Arabic" },
      { language_code: "hi", language_name: "Hindi" },
      { language_code: "tr", language_name: "Turkish" },
      { language_code: "pl", language_name: "Polish" },
      { language_code: "nl", language_name: "Dutch" },
      { language_code: "sv", language_name: "Swedish" },
      { language_code: "da", language_name: "Danish" },
      { language_code: "fi", language_name: "Finnish" },
      { language_code: "no", language_name: "Norwegian" },
      { language_code: "cs", language_name: "Czech" },
      { language_code: "hu", language_name: "Hungarian" },
      { language_code: "ro", language_name: "Romanian" },
      { language_code: "uk", language_name: "Ukrainian" },
      { language_code: "el", language_name: "Greek" },
      { language_code: "he", language_name: "Hebrew" },
      { language_code: "id", language_name: "Indonesian" },
      { language_code: "ms", language_name: "Malay" }
    ],
    total_pages: 1,
    total_count: 32,
    per_page: 32
  };

  main();

  function main() {
    if (HOST === "www.opensubtitles.com" && SUBTITLE_FILE_PATH) {
      handleSubtitleFile();
      return;
    }
    if (PATH === "/api/v1/subtitles" && (METHOD === "GET" || METHOD === "POST")) {
      handleSearch();
      return;
    }
    if (PATH === "/api/v1/download" && (METHOD === "POST" || METHOD === "GET")) {
      handleDownload();
      return;
    }
    if (PATH === "/api/v1/login") {
      handleLogin();
      return;
    }
    if (PATH === "/api/v1/infos/user") {
      handleUser();
      return;
    }
    if (PATH === "/api/v1/infos/languages") {
      sendJson(200, OPENSUB_LANGUAGES);
      return;
    }
    if (PATH === "/api/v1/logout") {
      sendJson(200, { status: 200 });
      return;
    }
    // 未处理的请求直接放行，但先报告路径，便于定位 Infuse 的新接口。
    debugNotify("未处理请求 " + SCRIPT_VERSION, METHOD + " " + requestUrl());
    $done({});
  }

  /* ------------------------------- 搜索 ------------------------------- */

  function handleSearch() {
    var params = parseQuery(requestUrl());
    if (METHOD === "POST") {
      mergeParams(params, parseRequestBody(requestBody()));
    }
    var title = cleanTitle(firstValue(params, ["query", "title", "q"]));
    var imdbId = normalizeImdbId(firstValue(params, ["imdb_id", "imdbid"]));
    var season = toPositiveInt(firstValue(params, ["season_number", "season"]));
    var episode = toPositiveInt(firstValue(params, ["episode_number", "episode"]));
    var requested = parseRequestedLanguages(firstValue(params, ["languages", "language"]));

    if (!title && !imdbId) {
      console.log("[nap511] 搜索缺少标题和 IMDb ID");
      sendSearchResult([], requested);
      return;
    }

    if (!title) {
      var javCode = decodeJavImdbId(imdbId);
      if (javCode) {
        console.log("[nap511] 识别 JAV 假 ID: " + imdbId + " -> " + formatJavCode(javCode));
        searchByJavCode(javCode, requested);
        return;
      }
      console.log("[nap511] 只有 IMDb ID，解析片名: " + imdbId);
      resolveImdbTitle(imdbId, function (resolvedTitle, error) {
        if (error) console.log("[nap511] IMDb 解析失败: " + error);
        if (resolvedTitle) {
          searchByTitle(cleanTitle(resolvedTitle), season, episode, requested, imdbId);
        } else {
          searchById(imdbId, requested);
        }
      });
      return;
    }

    searchByTitle(title, season, episode, requested, imdbId);
  }

  function searchByTitle(title, season, episode, requested, imdbId) {
    if (!title) {
      if (imdbId) {
        searchById(imdbId, requested);
      } else {
        sendSearchResult([], requested);
      }
      return;
    }

    var keywords = buildKeywords(title, season, episode);
    console.log("[nap511] 搜索: title=" + title + ", S=" + season + ", E=" + episode +
      ", languages=" + requested.join(",") + ", keywords=" + keywords.join(" | "));

    var cursor = 0;
    var lastError = null;

    function tryNext() {
      if (cursor >= keywords.length) {
        if (lastError) console.log("[nap511] 迅雷接口异常: " + lastError);
        if (imdbId) {
          console.log("[nap511] 片名搜索无结果，改用 IMDb ID: " + imdbId);
          searchById(imdbId, requested);
          return;
        }
        sendSearchResult([], requested);
        return;
      }
      var keyword = keywords[cursor++];
      fetchXunlei(keyword, function (error, items) {
        if (error) lastError = String(error);
        if (items && items.length) {
          sendSearchResult(items, requested);
        } else {
          tryNext();
        }
      });
    }

    tryNext();
  }

  function searchById(imdbId, requested) {
    fetchXunlei(imdbId, function (error, items) {
      if (error) console.log("[nap511] 迅雷 IMDb 搜索异常: " + error);
      sendSearchResult(items || [], requested);
    });
  }

  function searchByJavCode(code, requested) {
    var compact = String(code || "").replace(/[^A-Z0-9]/gi, "").toUpperCase();
    var formatted = formatJavCode(compact);
    var candidates = [formatted, compact, formatted + " 1080p", compact + " 1080p"];
    var keywords = [];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] && keywords.indexOf(candidates[i]) < 0) keywords.push(candidates[i]);
    }
    console.log("[nap511] JAV 番号搜索: " + keywords.join(" | "));

    var cursor = 0;
    var lastError = null;
    function tryNext() {
      if (cursor >= keywords.length) {
        if (lastError) console.log("[nap511] 迅雷接口异常: " + lastError);
        sendSearchResult([], requested);
        return;
      }
      fetchXunlei(keywords[cursor++], function (error, items) {
        if (error) lastError = String(error);
        if (items && items.length) {
          sendSearchResult(items, requested);
        } else {
          tryNext();
        }
      });
    }
    tryNext();
  }

  function resolveImdbTitle(imdbId, callback) {
    var url = IMDB_SUGGEST + encodeURIComponent(imdbId) + ".json";
    $httpClient.get({
      url: url,
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*"
      },
      timeout: REQUEST_TIMEOUT
    }, function (error, response, data) {
      if (error) {
        callback("", error);
        return;
      }
      if (!response || Number(response.status) !== 200) {
        callback("", "HTTP " + (response && response.status));
        return;
      }
      try {
        var text = typeof data === "string" ? data : bytesToString(data);
        var body = JSON.parse(String(text || "").replace(/^\uFEFF/, ""));
        var list = body && body.d;
        if (!list || !list.length) {
          callback("", "no title");
          return;
        }
        for (var i = 0; i < list.length; i++) {
          var entry = list[i];
          if (entry && String(entry.id || "").toLowerCase() === imdbId) {
            var title = entry.l || entry.title;
            if (title) {
              callback(String(title), null);
              return;
            }
          }
        }
        var first = list[0];
        var fallback = first && (first.l || first.title);
        callback(fallback ? String(fallback) : "", fallback ? null : "no title");
      } catch (e) {
        callback("", e);
      }
    });
  }

  function fetchXunlei(keyword, callback) {
    var url = XUNLEI_API + encodeURIComponent(keyword);
    $httpClient.get({
      url: url,
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "application/json, text/plain, */*"
      },
      timeout: REQUEST_TIMEOUT
    }, function (error, response, data) {
      if (error) {
        callback(error, []);
        return;
      }
      if (!response || Number(response.status) !== 200) {
        callback("HTTP " + (response && response.status), []);
        return;
      }
      try {
        var text = typeof data === "string" ? data : bytesToString(data);
        text = String(text || "").replace(/^\uFEFF/, "");
        var body = JSON.parse(text);
        if (!body || body.code !== 0 || !body.data || !body.data.length) {
          callback(null, []);
          return;
        }
        callback(null, body.data);
      } catch (e) {
        callback(e, []);
      }
    });
  }

  function sendSearchResult(rawItems, requested) {
    var mapped = [];
    var seen = {};
    var nowIso = new Date().toISOString();

    for (var i = 0; i < rawItems.length; i++) {
      var item = mapRawItem(rawItems[i], i, requested);
      if (!item) continue;
      if (seen[item.url]) continue;
      seen[item.url] = true;
      item._index = i;
      item._nowIso = nowIso;
      mapped.push(item);
    }

    var filtered = mapped;
    if (requested.length) {
      var matched = [];
      for (var j = 0; j < mapped.length; j++) {
        if (intersects(mapped[j].langCodes, requested)) matched.push(mapped[j]);
      }
      // 语言映射可能有遗漏，匹配不到时仍返回全部，避免 Infuse 显示空列表。
      if (matched.length) filtered = matched;
    }

    filtered.sort(function (a, b) {
      var aLang = requested.length && intersects(a.langCodes, requested) ? 0 : 1;
      var bLang = requested.length && intersects(b.langCodes, requested) ? 0 : 1;
      if (aLang !== bLang) return aLang - bLang;

      var aFormat = formatRank(a.ext);
      var bFormat = formatRank(b.ext);
      if (aFormat !== bFormat) return aFormat - bFormat;

      return a._index - b._index;
    });

    filtered = filtered.slice(0, RESULT_LIMIT);

    hydrateDurations(filtered, function () {
      var data = [];
      var idsToKeep = [];
      for (var k = 0; k < filtered.length; k++) {
        var sub = filtered[k];
        persistSubtitle(sub);
        idsToKeep.push(String(sub.id));
        data.push(toOpenSubItem(sub, k));
      }
      updateStoreIndex(idsToKeep);

      console.log("[nap511] 返回 " + data.length + " 条字幕（迅雷原始 " + rawItems.length + " 条）");
      debugNotify("搜索完成 " + SCRIPT_VERSION, "返回 " + data.length + " 条（原始 " + rawItems.length + " 条）");
      sendJson(200, {
        total_pages: data.length ? 1 : 0,
        total_count: data.length,
        per_page: RESULT_LIMIT,
        data: data
      });
    });
  }

  /* 迅雷只给部分字幕带时长，其余通过读取字幕文件最后一条时间补齐。 */
  function hydrateDurations(items, done) {
    var targets = [];
    for (var i = 0; i < items.length; i++) {
      if (!(Number(items[i].durationMs) > 0)) targets.push(items[i]);
    }
    if (!targets.length) {
      done();
      return;
    }

    var index = 0;
    var active = 0;
    var finished = false;

    function finish() {
      if (finished) return;
      finished = true;
      var withDuration = 0;
      for (var i = 0; i < items.length; i++) {
        if (Number(items[i].durationMs) > 0) withDuration++;
      }
      console.log("[nap511] 时长补全: " + withDuration + "/" + items.length);
      done();
    }

    function next() {
      while (active < 10 && index < targets.length) {
        active++;
        fetchDuration(targets[index++], function () {
          active--;
          if (index >= targets.length && active === 0) finish();
          else next();
        });
      }
    }

    next();
  }

  function fetchDuration(item, callback) {
    $httpClient.get({
      url: item.url,
      headers: { "User-Agent": USER_AGENT },
      timeout: 2500
    }, function (error, response, data) {
      try {
        if (!error && response && Number(response.status) === 200 && data) {
          var ms = lastTimestampMs(bytesToString(data));
          if (ms > 0) {
            item.durationMs = ms;
            item.duration = ms;
            applyDurationLabel(item);
          }
        }
      } catch (e) {}
      callback();
    });
  }

  function applyDurationLabel(item) {
    var label = formatDuration(item.durationMs);
    if (!label) return;
    if (item._baseName) item.name = "[" + label + "] " + item._baseName;
    if (item._baseRelease) item.release = "[" + label + "] " + item._baseRelease;
  }

  function lastTimestampMs(text) {
    if (!text) return 0;
    var best = 0;
    var m;

    var srt = /(\d{1,3}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(\d{1,3}:)?(\d{1,2}):(\d{2})[.,](\d{1,3})/g;
    while ((m = srt.exec(text))) {
      var end = clockMs(m[5], m[6], m[7], m[8]);
      if (end > best) best = end;
    }

    var ass = /Dialogue:[^\r\n]*?,(\d{1,3}):(\d{2}):(\d{2})[.:](\d{1,2}),(\d{1,3}):(\d{2}):(\d{2})[.:](\d{1,2})/g;
    while ((m = ass.exec(text))) {
      var end2 = clockMs(m[5], m[6], m[7], m[8]);
      if (end2 > best) best = end2;
    }

    return best;
  }

  function clockMs(hours, minutes, seconds, fraction) {
    var msPart = 0;
    if (fraction !== undefined && fraction !== null && fraction !== "") {
      var f = String(fraction).replace(/[^\d]/g, "");
      while (f.length < 3) f += "0";
      msPart = Number(f.substring(0, 3)) || 0;
    }
    var h = Number(String(hours || "0").replace(/[^\d]/g, "")) || 0;
    var m = Number(String(minutes || "0").replace(/[^\d]/g, "")) || 0;
    var s = Number(String(seconds || "0").replace(/[^\d]/g, "")) || 0;
    return ((h * 60 + m) * 60 + s) * 1000 + msPart;
  }

  function mapRawItem(raw, index, requested) {
    if (!raw || !raw.url) return null;

    var url = String(raw.url).replace(/^http:\/\//i, "https://");
    if (/^\/\//.test(url)) url = "https:" + url;
    var ext = normalizeExt(raw.ext || extFromUrl(url) || "srt");
    var fileName = toSubtitleFileName(raw.name || raw.simple_name || "subtitle", ext);
    var codes = mapLanguageCodes(raw.languages, raw.name, raw.simple_name);
    var lang = chooseLanguage(codes, requested, raw.name, raw.simple_name);
    var release = String(raw.name || raw.simple_name || fileName)
      .replace(/\.(srt|ass|ssa|vtt|sub|smi)$/i, "")
      .trim();
    var key = String(raw.gcid || raw.cid || url);
    var id = makeFileId(key, url);
    var duration = Number(raw.duration) || 0;
    var baseRelease = release || fileName;
    var durationLabel = formatDuration(duration);
    var displayName = durationLabel ? "[" + durationLabel + "] " + fileName : fileName;
    var displayRelease = durationLabel ? "[" + durationLabel + "] " + baseRelease : baseRelease;

    return {
      id: id,
      url: url,
      name: displayName,
      release: displayRelease,
      _baseName: fileName,
      _baseRelease: baseRelease,
      ext: ext,
      lang: lang,
      langCodes: codes,
      durationMs: duration,
      duration: duration,
      index: index
    };
  }

  function mapLanguageCodes(languages, name, simpleName) {
    var raw = [];
    if (typeof languages === "string" && languages) {
      raw.push(languages);
    } else if (languages && languages.length) {
      for (var i = 0; i < languages.length; i++) {
        var value = languages[i];
        if (value && typeof value === "object") {
          value = value.language_name || value.name || value.language || value.code;
        }
        if (value) raw.push(String(value));
      }
    }
    var text = (raw.join(" ") + " " + String(name || "") + " " + String(simpleName || ""))
      .toLowerCase()
      .replace(/_/g, " ");
    var codes = [];

    function add(code) {
      if (codes.indexOf(code) < 0) codes.push(code);
    }

    if (/简体|简中|chs|zh[ -]?cn|zh[ -]?hans|chinese.*simp/.test(text)) add("zh-cn");
    if (/繁体|繁中|cht|zh[ -]?tw|zh[ -]?hant|chinese.*trad/.test(text)) add("zh-tw");
    if (/中英|简英|双语|bilingual/.test(text)) {
      add("ze");
      add("zh-cn");
      add("en");
    }
    if (/繁英/.test(text)) {
      add("ze");
      add("zh-tw");
      add("en");
    }
    if (/英语|英文|english|eng\b|\ben\b/.test(text)) add("en");
    if (/日语|日文|japanese|jpn\b|ja\b/.test(text)) add("ja");
    if (/韩语|韩文|korean|kor\b|ko\b/.test(text)) add("ko");
    if (/法语|法文|french|fre\b|fra\b|fr\b/.test(text)) add("fr");
    if (/德语|德文|german|ger\b|deu\b|de\b/.test(text)) add("de");
    if (/西班牙|spanish|spa\b|es\b/.test(text)) add("es");
    if (/俄语|俄文|russian|rus\b|ru\b/.test(text)) add("ru");
    if (/意大利|italian|ita\b|it\b/.test(text)) add("it");
    if (/葡萄牙|portuguese|por\b|pt\b/.test(text)) {
      add("pt-br");
      add("pt-pt");
    }
    if (/泰语|thai|tha\b|th\b/.test(text)) add("th");
    if (/越南|vietnamese|vie\b|vi\b/.test(text)) add("vi");
    if (/阿拉伯|arabic|ara\b|ar\b/.test(text)) add("ar");
    if (/印地|hindi|hin\b|hi\b/.test(text)) add("hi");
    if (/土耳其|turkish|tur\b|tr\b/.test(text)) add("tr");
    if (/波兰|polish|pol\b|pl\b/.test(text)) add("pl");
    if (/荷兰|dutch|dut\b|nld\b|nl\b/.test(text)) add("nl");
    if (/瑞典|swedish|swe\b|sv\b/.test(text)) add("sv");
    if (/丹麦|danish|dan\b|da\b/.test(text)) add("da");
    if (/芬兰|finnish|fin\b|fi\b/.test(text)) add("fi");
    if (/挪威|norwegian|nor\b|no\b/.test(text)) add("no");
    if (/捷克|czech|cze\b|ces\b|cs\b/.test(text)) add("cs");
    if (/匈牙利|hungarian|hun\b|hu\b/.test(text)) add("hu");
    if (/罗马尼亚|romanian|rum\b|ron\b|ro\b/.test(text)) add("ro");
    if (/乌克兰|ukrainian|ukr\b|uk\b/.test(text)) add("uk");
    if (/希腊|greek|gre\b|ell\b|el\b/.test(text)) add("el");
    if (/希伯来|hebrew|heb\b|he\b/.test(text)) add("he");
    if (/印度尼西亚|印尼|indonesian|ind\b|id\b/.test(text)) add("id");
    if (/马来|malay|msa\b|may\b|ms\b/.test(text)) add("ms");

    if (!codes.length) {
      // 无法识别语言时，同时接受中/英两种筛选；展示语言按文件名脚本决定。
      add("zh-cn");
      add("en");
    }

    var cleaned = [];
    for (var c = 0; c < codes.length; c++) {
      if (LANGUAGE_CODES.indexOf(codes[c]) >= 0) cleaned.push(codes[c]);
    }
    return cleaned.length ? cleaned : ["en"];
  }

  function chooseLanguage(codes, requested, name, simpleName) {
    for (var i = 0; i < requested.length; i++) {
      if (codes.indexOf(requested[i]) >= 0) return requested[i];
    }
    if (codes.indexOf("ze") >= 0) return "ze";
    if (codes.indexOf("zh-cn") >= 0 && codes.indexOf("en") >= 0) {
      if (/[\u4e00-\u9fff]/.test(String(simpleName || name || ""))) return "zh-cn";
      return "en";
    }
    if (codes.indexOf("zh-cn") >= 0) return "zh-cn";
    if (codes.indexOf("zh-tw") >= 0) return "zh-tw";
    return codes[0] || "en";
  }

  function toOpenSubItem(sub, rank) {
    var downloadCount = 10000 - rank;
    if (downloadCount < 0) downloadCount = 0;
    return {
      id: String(sub.id),
      type: "subtitle",
      attributes: {
        subtitle_id: String(sub.id),
        language: sub.lang,
        download_count: downloadCount,
        hearing_impaired: false,
        hd: true,
        format: sub.ext,
        fps: 0,
        votes: 0,
        points: 0,
        ratings: 0,
        from_trusted: true,
        foreign_parts_only: false,
        ai_translated: false,
        machine_translated: false,
        upload_date: sub._nowIso,
        release: sub.release,
        comments: "迅雷字幕 / nap511-infuse",
        legacy_subtitle_id: 0,
        legacy_uploader_id: 0,
        uploader: {
          uploader_id: 1,
          name: "Xunlei",
          rank: "administrator"
        },
        url: sub.url,
        related_links: [],
        files: [
          {
            file_id: sub.id,
            cd_number: 1,
            file_name: sub.name
          }
        ],
        moviehash_match: false
      }
    };
  }

  /* ------------------------------- 下载 ------------------------------- */

  function handleDownload() {
    var payload = parseRequestBody(requestBody());
    var fileId = payload ? firstValue(payload, ["file_id", "fileId", "id"]) : null;
    if (fileId === null || fileId === undefined || fileId === "") {
      fileId = firstValue(parseQuery(requestUrl()), ["file_id", "fileId", "id"]);
    }

    if (fileId === null || fileId === undefined || fileId === "") {
      debugNotify("缺少 file_id " + SCRIPT_VERSION, METHOD + " " + requestUrl() + "\nbody=" + String(requestBody() || "").slice(0, 160));
      console.log("[nap511] 下载请求缺少 file_id");
      sendJson(400, { message: "缺少 file_id" });
      return;
    }

    var id = String(fileId).replace(/\.0$/, "");
    var record = readSubtitle(id);
    if (!record || !record.u) {
      var indexList = readStoreIndex();
      debugNotify("下载失败：未找到映射 " + SCRIPT_VERSION, "id=" + id + "\n索引内=" + (indexList.indexOf(id) >= 0 ? "有" : "无") + "，已存记录=" + indexList.length);
      console.log("[nap511] 下载失败，未找到映射: " + id);
      sendJson(404, { message: "字幕缓存已失效，请在 Infuse 中重新搜索" });
      return;
    }

    var link = String(record.u).replace(/^http:\/\//i, "https://");
    var fileName = record.n || ("subtitle." + (record.e || "srt"));
    debugNotify("下载 " + SCRIPT_VERSION + ": " + fileName, "id=" + id + "\nlink=" + link.slice(0, 120));
    console.log("[nap511] 下载字幕: " + fileName);

    sendJson(200, {
      link: link,
      file_name: fileName,
      requests: 1,
      remaining: 9999,
      message: "ok",
      reset_time: "1 hour",
      reset_time_utc: new Date(Date.now() + 3600000).toISOString()
    });
  }

  /* ------------------------------- 账户 ------------------------------- */

  function handleLogin() {
    var token = "nap511-" + Date.now().toString(36) + "-" +
      Math.random().toString(36).slice(2, 10);
    console.log("[nap511] 伪造 OpenSubtitles 登录成功");
    sendJson(200, {
      token: token,
      status: 200,
      user: fakeUser()
    });
  }

  function handleUser() {
    sendJson(200, { data: fakeUser() });
  }

  function fakeUser() {
    return {
      allowed_downloads: 9999,
      remaining_downloads: 9999,
      downloads_count: 0,
      level: "VIP",
      user_id: 511511,
      vip: true,
      ext_urlinfo: {}
    };
  }

  /* ----------------------------- 本地存储 ----------------------------- */

  function persistSubtitle(sub) {
    var record = {
      u: sub.url,
      n: sub.name,
      e: sub.ext,
      l: sub.lang,
      t: Date.now()
    };
    $persistentStore.write(JSON.stringify(record), STORE_PREFIX + String(sub.id));
  }

  function readSubtitle(id) {
    try {
      var raw = $persistentStore.read(STORE_PREFIX + id);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function updateStoreIndex(ids) {
    var index = [];
    try {
      var raw = $persistentStore.read(STORE_INDEX);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.length) index = parsed;
      }
    } catch (e) {
      index = [];
    }

    var seen = {};
    var merged = [];
    for (var i = 0; i < index.length; i++) {
      var old = String(index[i]);
      if (!seen[old] && ids.indexOf(old) < 0) {
        seen[old] = true;
        merged.push(old);
      }
    }
    for (var j = 0; j < ids.length; j++) {
      var id = String(ids[j]);
      if (!seen[id]) {
        seen[id] = true;
        merged.push(id);
      }
    }

    while (merged.length > STORE_LIMIT) {
      var expired = merged.shift();
      try {
        $persistentStore.write(undefined, STORE_PREFIX + expired);
      } catch (e) {
        // 旧版本不支持用 undefined 删除时忽略。
      }
    }

    $persistentStore.write(JSON.stringify(merged), STORE_INDEX);
  }

  function readStoreIndex() {
    try {
      var raw = $persistentStore.read(STORE_INDEX);
      var parsed = raw ? JSON.parse(raw) : [];
      return parsed && parsed.length ? parsed.map(String) : [];
    } catch (e) {
      return [];
    }
  }

  function debugNotify(subtitle, content) {
    if (!DEBUG_NOTIFY) return;
    try {
      if (typeof $notification !== "undefined" && $notification &&
          typeof $notification.post === "function") {
        $notification.post("nap511", subtitle, String(content).slice(0, 300));
      }
    } catch (e) {}
  }

  /* ---------------------------- 字幕文件转发 ---------------------------- */

  function handleSubtitleFile() {
    var target = "https://subtitle.v.geilijiasu.com" + PATH;
    $httpClient.get({ url: target }, function (error, response, body) {
      if (error || !response || response.status !== 200 || !body) {
        sendText(502, "subtitle fetch failed");
        return;
      }
      // 迅雷 CDN 对不存在的文件返回 200 + XML 错误体
      if (/^\s*<\?xml|^\s*<Error>/.test(body)) {
        sendText(404, "subtitle not found");
        return;
      }
      console.log("[nap511] 转发字幕: " + target + " (" + body.length + " bytes)");
      $done({
        response: {
          status: 200,
          headers: {
            "Content-Type": "application/x-subrip; charset=utf-8",
            "Cache-Control": "no-store"
          },
          body: body
        }
      });
    });
  }

  /* ------------------------------- 工具 ------------------------------- */

  function requestUrl() {
    return (typeof $request !== "undefined" && $request && $request.url) ? String($request.url) : "";
  }

  function requestMethod() {
    return (typeof $request !== "undefined" && $request && $request.method)
      ? String($request.method).toUpperCase()
      : "GET";
  }

  // Shadowrocket 下读取 $request.body 会把脚本返回的响应体替换成请求体，
  // 改用 body64（base64）绕过该行为；其他运行时没有 body64 时回退到 body。
  function requestBody() {
    if (typeof $request === "undefined" || !$request) return "";
    try {
      if (typeof $request.body64 === "string" && $request.body64) {
        return base64ToUtf8($request.body64);
      }
    } catch (e) {}
    return (typeof $request.body !== "undefined" && $request.body !== null) ? $request.body : "";
  }

  function base64ToUtf8(input) {
    var text = String(input || "").replace(/[^A-Za-z0-9+/=]/g, "");
    if (!text) return "";
    var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var binary = "";
    for (var i = 0; i < text.length; i += 4) {
      var n = 0;
      for (var j = 0; j < 4; j++) {
        var c = text.charAt(i + j);
        n = (n << 6) | (c === "" || c === "=" ? 0 : chars.indexOf(c));
      }
      binary += String.fromCharCode((n >> 16) & 0xff);
      if (text.charAt(i + 2) !== "=" && i + 2 < text.length) binary += String.fromCharCode((n >> 8) & 0xff);
      if (text.charAt(i + 3) !== "=" && i + 3 < text.length) binary += String.fromCharCode(n & 0xff);
    }
    try {
      return decodeURIComponent(escape(binary));
    } catch (e) {
      return binary;
    }
  }

  function parsePath(url) {
    var match = /^https?:\/\/[^\/?#]+(\/[^?#]*)/i.exec(String(url || ""));
    return match ? match[1] : "";
  }

  function parseHost(url) {
    var match = /^https?:\/\/([^\/?#:]+)/i.exec(String(url || ""));
    return match ? match[1].toLowerCase() : "";
  }

  function parseQuery(url) {
    var result = {};
    var text = String(url || "");
    var pos = text.indexOf("?");
    if (pos < 0) return result;
    var query = text.substring(pos + 1);
    var hash = query.indexOf("#");
    if (hash >= 0) query = query.substring(0, hash);

    var pairs = query.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var pair = pairs[i];
      if (!pair) continue;
      var eq = pair.indexOf("=");
      var key = eq >= 0 ? pair.substring(0, eq) : pair;
      var value = eq >= 0 ? pair.substring(eq + 1) : "";
      key = decodeComponent(key);
      value = decodeComponent(value);
      if (!key) continue;
      if (result[key] !== undefined) {
        result[key] = result[key] + "," + value;
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  function parseRequestBody(body) {
    if (!body) return {};
    if (typeof body === "object" && body.length !== undefined) {
      body = bytesToString(body);
    }
    var text = String(body || "").trim();
    if (!text) return {};
    if (text.charAt(0) === "{") {
      try {
        return JSON.parse(text);
      } catch (e) {
        return {};
      }
    }
    var result = {};
    var pairs = text.split("&");
    for (var i = 0; i < pairs.length; i++) {
      var pair = pairs[i];
      var eq = pair.indexOf("=");
      if (eq < 0) continue;
      result[decodeComponent(pair.substring(0, eq))] = decodeComponent(pair.substring(eq + 1));
    }
    return result;
  }

  function mergeParams(target, source) {
    if (!source) return;
    for (var key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key) && target[key] === undefined) {
        target[key] = source[key];
      }
    }
  }

  function decodeComponent(value) {
    try {
      return decodeURIComponent(String(value || "").replace(/\+/g, " "));
    } catch (e) {
      return String(value || "");
    }
  }

  function firstValue(obj, keys) {
    if (!obj) return "";
    for (var i = 0; i < keys.length; i++) {
      if (obj[keys[i]] !== undefined && obj[keys[i]] !== null && obj[keys[i]] !== "") {
        return String(obj[keys[i]]);
      }
    }
    return "";
  }

  function normalizeImdbId(value) {
    var match = /(?:tt)?(\d{5,18})/i.exec(String(value || "").trim());
    return match ? "tt" + match[1] : "";
  }

  // 本地 .nfo 里的假 IMDb ID：9 + base36(番号)，例如 JUQ250 -> tt91200461652。
  function decodeJavImdbId(imdbId) {
    var match = /^tt(\d{5,18})$/i.exec(String(imdbId || "").trim());
    if (!match) return "";
    var digits = match[1];
    if (digits.charAt(0) !== "9") return "";
    var encoded = digits.substring(1);
    if (!encoded || /^0+$/.test(encoded)) return "";
    var code = decimalToBase36(encoded);
    if (!/^[A-Z]{2,6}\d{2,5}[A-Z]{0,2}$/.test(code)) return "";
    return code;
  }

  function decimalToBase36(decimal) {
    var digits = String(decimal || "").replace(/^0+/, "");
    if (!digits || /[^0-9]/.test(digits)) return "";
    var chars = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    var out = "";
    while (digits !== "0" && digits.length) {
      var rem = 0;
      var quotient = "";
      for (var i = 0; i < digits.length; i++) {
        var cur = rem * 10 + (digits.charCodeAt(i) - 48);
        var q = Math.floor(cur / 36);
        rem = cur % 36;
        if (quotient || q) quotient += String(q);
      }
      out = chars.charAt(rem) + out;
      digits = quotient || "0";
    }
    return out;
  }

  function formatJavCode(code) {
    return String(code || "").replace(/^([A-Z]+)(\d+)([A-Z]*)$/, "$1-$2$3");
  }

  function cleanTitle(raw) {
    var title = String(raw || "").trim();
    title = title.replace(/^["'“”]+|["'“”]+$/g, "").trim();

    var withoutDomain = title.replace(/^[a-z0-9][a-z0-9.-]*\.(?:com|net|org|cc|me|tv|xyz|top|club|info|io)@/i, "").trim();
    if (withoutDomain !== title) title = withoutDomain;

    var withoutBracket = title.replace(/^(?:\[[^\]]{1,40}\]\s*)+/i, "").trim();
    if (/^[A-Z]{2,6}[-_ ]?\d{2,5}(?:[-_ ]?[A-Z]{1,2})?\b/i.test(withoutBracket)) {
      title = withoutBracket;
    }

    var videoExt = /\.(mkv|mp4|avi|mov|m4v|ts|rmvb|wmv|flv|webm|iso)$/i;
    var looksLikePath = /[\\\/]/.test(title) &&
      (videoExt.test(title) || /^([A-Za-z]:)?[\\\/]/.test(title));
    if (looksLikePath) {
      title = title.replace(/\\/g, "/");
      var slash = title.lastIndexOf("/");
      if (slash >= 0) title = title.substring(slash + 1);
    }
    title = title.replace(videoExt, "");
    title = title.replace(/\s+/g, " ").trim();
    return title;
  }

  function buildKeywords(title, season, episode) {
    var list = [];
    var base = title;
    var hasTechTag = /\b(2160p|1080p|720p|480p|bluray|web[- ]?dl|hdrip|hdtv|x264|x265|hevc)\b/i.test(base);

    if (season > 0 && episode > 0) {
      var tvBase = base.replace(/\s+(19|20)\d{2}\s*$/, "").trim() || base;
      if (!/s\d{1,3}e\d{1,4}/i.test(tvBase)) {
        list.push(tvBase + " " + episodeTag(season, episode));
      }
      if (!hasTechTag) list.push(tvBase + " 1080p");
      list.push(tvBase);
    } else {
      if (!hasTechTag) list.push(base + " 1080p");
      list.push(base);
    }

    var noYear = base.replace(/\s*[\(\[]?(19|20)\d{2}[\)\]]?\s*$/, "").trim();
    if (noYear && noYear !== base) {
      if (!hasTechTag) list.push(noYear + " 1080p");
      list.push(noYear);
    }

    var result = [];
    for (var i = 0; i < list.length; i++) {
      var keyword = list[i].trim();
      if (keyword && result.indexOf(keyword) < 0) result.push(keyword);
    }
    return result;
  }

  function episodeTag(season, episode) {
    return "S" + pad2(season) + "E" + pad2(episode);
  }

  function pad2(value) {
    return value < 10 ? "0" + value : String(value);
  }

  function toPositiveInt(value) {
    var number = parseInt(String(value || ""), 10);
    return isFinite(number) && number > 0 ? number : 0;
  }

  function parseRequestedLanguages(raw) {
    var result = [];
    var parts = String(raw || "").split(",");
    for (var i = 0; i < parts.length; i++) {
      var code = normalizeLanguage(parts[i]);
      if (!code) continue;
      if (code === "ze") {
        addUnique(result, "ze");
        addUnique(result, "zh-cn");
        addUnique(result, "en");
      } else if (code === "pt") {
        addUnique(result, "pt-br");
        addUnique(result, "pt-pt");
      } else {
        addUnique(result, code);
      }
    }
    return result;
  }

  function normalizeLanguage(raw) {
    var code = String(raw || "").trim().toLowerCase().replace(/_/g, "-");
    if (!code) return "";
    if (code === "zh" || code === "zh-cn" || code === "zh-hans" || code === "zh-sg" || code === "chs") return "zh-cn";
    if (code === "zh-tw" || code === "zh-hk" || code === "zh-hant" || code === "cht") return "zh-tw";
    if (code === "ze") return "ze";
    if (code === "eng") return "en";
    if (code === "jpn") return "ja";
    if (code === "kor") return "ko";
    if (code === "fre" || code === "fra") return "fr";
    if (code === "ger" || code === "deu") return "de";
    if (code === "spa") return "es";
    if (code === "rus") return "ru";
    if (code === "ita") return "it";
    if (code === "por") return "pt";
    return code;
  }

  function addUnique(list, value) {
    if (list.indexOf(value) < 0) list.push(value);
  }

  function intersects(a, b) {
    for (var i = 0; i < a.length; i++) {
      if (b.indexOf(a[i]) >= 0) return true;
    }
    return false;
  }

  function formatRank(ext) {
    if (ext === "srt") return 0;
    if (ext === "vtt") return 1;
    if (ext === "ass" || ext === "ssa") return 2;
    if (ext === "sub") return 3;
    return 4;
  }

  function normalizeExt(ext) {
    var value = String(ext || "").replace(/^\./, "").toLowerCase();
    if (/^(srt|ass|ssa|vtt|sub|smi)$/.test(value)) return value;
    return "srt";
  }

  function extFromUrl(url) {
    var match = /\.([a-z0-9]{2,5})(?:[?#]|$)/i.exec(String(url || ""));
    return match ? match[1].toLowerCase() : "";
  }

  function toSubtitleFileName(name, ext) {
    var value = String(name || "subtitle").trim();
    value = value.replace(/\\/g, "/");
    var slash = value.lastIndexOf("/");
    if (slash >= 0) value = value.substring(slash + 1);
    value = value.replace(/\.(srt|ass|ssa|vtt|sub|smi)$/i, "");
    if (!value) value = "subtitle";
    return value + "." + ext;
  }

  function formatDuration(ms) {
    var value = Number(ms) || 0;
    if (value <= 0) return "";
    var total = Math.round(value / 1000);
    var hours = Math.floor(total / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var seconds = total % 60;
    var mm = (minutes < 10 ? "0" : "") + minutes;
    var ss = (seconds < 10 ? "0" : "") + seconds;
    return hours > 0 ? hours + ":" + mm + ":" + ss : minutes + ":" + ss;
  }

  function makeFileId(key, url) {
    var hex = String(key || "").replace(/[^0-9a-f]/gi, "");
    var id = 0;
    if (hex.length >= 12) {
      id = parseInt(hex.substring(0, 12), 16);
    }
    if (!isFinite(id) || id <= 0) {
      id = fnv1a(String(key || url || ""));
      if (!id) id = 1;
    }
    // 落在 48 位以内，确保 Swift Int64 / JSON number 都不会丢精度。
    return id % 281474976710655 || 1;
  }

  function fnv1a(text) {
    var hash = 2166136261;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
    }
    return hash >>> 0;
  }

  function bytesToString(bytes) {
    if (!bytes) return "";
    if (typeof bytes === "string") return bytes;
    var binary = "";
    for (var i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    try {
      return decodeURIComponent(escape(binary));
    } catch (e) {
      return binary;
    }
  }

  function sendJson(status, object) {
    $done({
      response: {
        status: status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify(object)
      }
    });
  }

  function sendText(status, text) {
    $done({
      response: {
        status: status,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store"
        },
        body: text
      }
    });
  }
})();
