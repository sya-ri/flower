import { createHash } from "node:crypto";
import { parseSnapshot, type Snapshot } from "./model.ts";

/**
 * Embed analysis in one file without interpreting its data as executable HTML.
 * CSP blocks network access, and viewer dependencies are bundled locally.
 */
export function renderReport(
  snapshot: Snapshot,
  assets: {
    /**
     * Bundled viewer JavaScript embedded in the report and covered by its CSP hash.
     */
    script: string;

    /**
     * Bundled viewer styles embedded directly in the standalone report.
     */
    style: string;
  },
): string {
  parseSnapshot(snapshot);
  const data = JSON.stringify(snapshot)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const script = assets.script.replace(/<\/script/gi, "<\\/script");
  const hash = createHash("sha256").update(script).digest("base64");
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>FLOWer</title>
<style>${assets.style}</style>
</head>
<body>
<header class="topbar">
  <a class="brand" href="#" aria-label="FLOWer 全体を表示">
    <svg class="flower" viewBox="0 0 40 40" aria-hidden="true"><g fill="currentColor"><ellipse cx="20" cy="10" rx="5" ry="8"/><ellipse cx="20" cy="10" rx="5" ry="8" transform="rotate(60 20 20)"/><ellipse cx="20" cy="10" rx="5" ry="8" transform="rotate(120 20 20)"/><ellipse cx="20" cy="10" rx="5" ry="8" transform="rotate(180 20 20)"/><ellipse cx="20" cy="10" rx="5" ry="8" transform="rotate(240 20 20)"/><ellipse cx="20" cy="10" rx="5" ry="8" transform="rotate(300 20 20)"/></g><circle cx="20" cy="20" r="5" fill="white"/></svg>
    <span>FLOWer</span>
  </a>
  <div class="navigation-tools">
    <button id="search-button" class="icon-button" aria-label="検索を開く" title="検索" aria-expanded="false" aria-controls="search-panel"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg></button>
    <div id="search-panel" class="search-wrap" data-open="false">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/></svg>
    <button id="close-search" class="icon-button" aria-label="検索を閉じる" title="検索を閉じる"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 5-7 7 7 7M5 12h15"/></svg></button>
    <input id="search" type="search" placeholder="検索" aria-label="画面・入口・API・処理・接続先を検索" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="search-results" aria-autocomplete="list">
    <div id="search-results" class="search-results" role="listbox" hidden></div>
  </div>
  </div>
</header>
<main class="workspace">
  <aside id="sidebar" class="sidebar" aria-label="対象一覧" data-collapsed="false">
    <div class="sidebar-heading"><h2>対象一覧</h2><button id="show-list" class="icon-button" aria-label="対象一覧を折りたたむ" title="対象一覧を折りたたむ" aria-expanded="true" aria-controls="graph-list"><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="3" width="15" height="14" rx="2"/><path d="M8 3v14m5-9-2 2 2 2"/></svg></button></div>
    <nav id="graph-list" class="graph-list" aria-label="対象を選択"></nav>
  </aside>
  <section class="analysis-view" aria-label="解析結果">
  <section class="graph-stage" aria-label="依存関係">
    <div id="graph" tabindex="0" role="region" aria-label="依存グラフ。矢印キーで移動、Enter で詳細、Escape で選択解除"></div>
    <p id="empty-graph" class="empty-graph" hidden>表示できる解析結果がありません</p>
    <button id="open-list" class="icon-button floating-button open-list" aria-label="対象一覧を開く" title="対象一覧を開く" aria-expanded="false" aria-controls="sidebar" hidden><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="3" width="15" height="14" rx="2"/><path d="M8 3v14m3-9 2 2-2 2"/></svg></button>
    <div class="viewport-actions">
      <button id="reset" class="icon-button floating-button" aria-label="全体に戻す" title="全体に戻す"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4"/></svg></button>
      <div class="graph-controls">
      <button id="zoom-out" aria-label="縮小">−</button>
      <button id="zoom-level" aria-label="等倍に戻す">100%</button>
      <button id="zoom-in" aria-label="拡大">＋</button>
      </div>
    <div class="settings-control">
      <button id="settings-button" class="icon-button floating-button settings-button" aria-label="表示設定" title="表示設定" aria-expanded="false" aria-haspopup="dialog" aria-controls="view-settings"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14"/><circle cx="7" cy="5" r="2"/><circle cx="13" cy="10" r="2"/><circle cx="8" cy="15" r="2"/></svg></button>
      <div id="view-settings" class="view-settings" role="dialog" aria-labelledby="settings-title" hidden>
        <div class="settings-heading"><h2 id="settings-title">表示設定</h2><button id="close-settings" class="icon-button" aria-label="表示設定を閉じる"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></div>
        <label class="grouping-control">表示単位<select id="grouping" aria-label="表示単位"><option value="service">サービス・アプリ</option><option value="project">プロジェクト</option></select></label>
        <label class="method-toggle"><input id="show-functions" type="checkbox">メソッドを表示</label>
        <label class="method-toggle"><input id="hide-disconnected" type="checkbox">つながりのない項目を隠す</label>
        <label class="method-toggle"><input id="show-libraries" type="checkbox">ライブラリの呼び出しを表示</label>
        <label id="handoff-toggle" class="method-toggle"><input id="show-handoffs" type="checkbox">引き継ぎを表示</label>
        <p id="analysis-coverage" class="analysis-coverage"></p>
        <button id="explain-analysis" class="analysis-evidence-button" type="button">判定根拠を見る</button>
      </div>
    </div>
    </div>
  </section>
  <section id="details" class="details" aria-label="選択した項目の詳細" hidden>
    <div class="details-heading">
      <h1 id="detail-title"></h1>
      <span id="detail-project" class="runtime"></span>
      <span id="detail-runtime" class="runtime"></span>
      <div class="detail-tabs" role="tablist" aria-label="詳細表示">
        <button id="connections-tab" role="tab" aria-selected="true" aria-controls="connections-panel">接続</button>
        <button id="source-tab" role="tab" aria-selected="false" aria-controls="source-panel" hidden>定義</button>
        <button id="callsites-tab" role="tab" aria-selected="false" aria-controls="source-panel">呼び出し箇所</button>
      </div>
      <button id="close-details" class="tool-button close-button" aria-label="詳細を閉じて選択を解除">閉じる <span aria-hidden="true">×</span></button>
    </div>
    <div class="source-location"><code id="detail-location"></code><span id="detail-confidence"></span><button id="explain-selection" class="analysis-evidence-button" type="button">判定根拠</button></div>
    <div id="connections-panel" class="connections-panel" role="tabpanel" aria-labelledby="connections-tab">
      <section><h2>呼び出し元</h2><div id="incoming" class="connection-items"></div></section>
      <section><h2>呼び出し先</h2><div id="outgoing" class="connection-items"></div></section>
      <section id="handoff-incoming-section" hidden><h2>引き継ぎ元</h2><div id="handoff-incoming" class="connection-items"></div></section>
      <section id="handoff-outgoing-section" hidden><h2>引き継ぎ先</h2><div id="handoff-outgoing" class="connection-items"></div></section>
      <section id="group-members" hidden><h2>内部</h2><div id="members" class="connection-items"></div></section>
    </div>
    <div id="source-panel" class="source-panel" role="tabpanel" aria-labelledby="source-tab" hidden>
      <div id="callsite-list" class="callsite-list" hidden></div>
      <div class="code-content"><p id="callsite-evidence" class="callsite-evidence" hidden></p><p id="source-unavailable" class="source-unavailable" hidden>コード未同梱</p><ol id="source-lines" class="source-lines"></ol></div>
    </div>
  </section>
  </section>
</main>
<dialog id="analysis-evidence" class="analysis-evidence" aria-labelledby="analysis-evidence-title">
  <div class="settings-heading">
    <h2 id="analysis-evidence-title">判定根拠</h2>
    <form method="dialog"><button class="icon-button" type="submit" aria-label="判定根拠を閉じる" autofocus><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></form>
  </div>
  <div id="analysis-evidence-groups"></div>
  <details id="analysis-diagnostics" hidden>
    <summary id="analysis-diagnostics-label">解析診断</summary>
    <ol id="analysis-diagnostics-list"></ol>
    <button id="more-diagnostics" class="analysis-evidence-button" type="button">さらに表示</button>
  </details>
</dialog>
<div id="announcement" class="visually-hidden" role="status" aria-live="polite"></div>
<script id="flower-data" type="application/json">${data}</script>
<script>${script}</script>
</body>
</html>`;
}
