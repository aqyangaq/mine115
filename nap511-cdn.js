/*
 * nap511-cdn.js
 * Infuse 下载 OpenSubtitles 字幕时，会把接口返回直链的主机名替换成
 * www.opensubtitles.com（只保留路径），导致 403。
 * 这里按原直链路径把请求转发到迅雷字幕 CDN。
 */
var CDN_HOST = "https://subtitle.v.geilijiasu.com";
var PATTERN = /^https:\/\/www\.opensubtitles\.com(\/[0-9A-Fa-f]{2}\/[0-9A-Fa-f]{2}\/[0-9A-Fa-f]{40}\.[A-Za-z0-9]+)(?:\?.*)?$/;

var match = PATTERN.exec($request.url);
if (!match) {
  $done({});
} else {
  var target = CDN_HOST + match[1];
  $httpClient.get({ url: target }, function (error, response, body) {
    if (error || !response || response.status !== 200 || !body) {
      console.log("[nap511-cdn] 转发失败: " + target + " err=" + error + " status=" + (response && response.status));
      $done({ response: { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: "subtitle fetch failed" } });
      return;
    }
    if (/^\s*<\?xml|^\s*<Error>/.test(body)) {
      console.log("[nap511-cdn] 文件不存在: " + target);
      $done({ response: { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: "subtitle not found" } });
      return;
    }
    console.log("[nap511-cdn] 转发成功: " + target + " (" + body.length + " bytes)");
    $done({ response: { status: 200, headers: { "Content-Type": "application/x-subrip; charset=utf-8", "Cache-Control": "no-store" }, body: body } });
  });
}
