// Conversation sync — browser half.
//
// Layout, from the top down:
//   1. what this page does, and where it may appear
//   2. two trees: DSH on the left (workspace → session), machines on the right
//      (machine → tool → session)
//   3. the pairing buttons, which need one selection on each side
//   4. the bindings table: checkbox, direction, manual/auto, which side is newer
//
// Styling uses the app's own design tokens (--dsw-alias-*), so light and dark
// follow the theme instead of a hard-coded palette. There is no CSS-in-JS
// helper in this host, so one <style> tag is injected and the classes are
// prefixed `cs-`.
window.__ModuleLoader__.load({
  id: 'dsh-conversation-sync',
  factory: (require) => {
    const { jsx, jsxs } = require('react/jsx-runtime')
    const { useCallback, useEffect, useMemo, useRef, useState } = require('react')

    const PKG = 'dsh-conversation-sync'
    const NS = 'conversation-sync'
    // Binding status refresh intervals, in minutes: the five options offered by
    // the select at the top of the bindings area. Kept in sync with
    // BINDING_REFRESH_OPTIONS_HOURS in index.js.
    const BINDING_REFRESH_OPTIONS_MINUTES = [10, 30, 60, 180, 360]
    // Session-tree height (px): default, and the range the drag handle clamps
    // to. The value is saved as the `treeHeight` preference when a drag ends.
    const TREE_HEIGHT_DEFAULT = 240
    const TREE_HEIGHT_MIN = 120
    const TREE_HEIGHT_MAX = 640
    // Root-absolute on purpose: the route is served at /api/conversation-sync/rpc
    // (index.js), and every reference plugin registers an absolute path. A
    // relative URL happens to work while the shell is mounted at "/" and 404s
    // the moment the app is hosted under a path prefix.
    const rpc = (action, extra = {}) => fetch('/api/conversation-sync/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...extra }),
    }).then(async response => {
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`)
      return data
    })

    // ---------------------------------------------------------------- styling
    //
    // Only semantic tokens: --dsw-static-* would not flip in dark mode, and a
    // literal colour would not follow the theme at all.
    const CSS = `
.cs-root{display:flex;flex-direction:column;gap:12px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;min-width:0;
  /* The main panel is a flex column with overflow hidden. Without this the
     whole page cannot scroll when opened from the sidebar icon, and the bottom
     of a long binding list is clipped. In the Settings page the parent is not
     a flex container, so flex has no effect and the page scrolls as before. */
  flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;
  scrollbar-gutter:stable;padding-right:2px;
  /* Bigger, higher-contrast scrollbars than the host's 5px default. */
  --dsh-scrollbar-width:12px;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);
  --dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);
  scrollbar-width:auto;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
.cs-root::-webkit-scrollbar,.cs-paneBody::-webkit-scrollbar,.cs-scroll::-webkit-scrollbar{width:12px;height:12px}
.cs-root::-webkit-scrollbar-track,.cs-paneBody::-webkit-scrollbar-track,.cs-scroll::-webkit-scrollbar-track{
  background:color-mix(in srgb,var(--dsw-alias-label-primary) 5%,transparent);border-radius:999px}
.cs-root::-webkit-scrollbar-thumb,.cs-paneBody::-webkit-scrollbar-thumb,.cs-scroll::-webkit-scrollbar-thumb{
  background:var(--dsw-alias-scrollbar-bg-l2);border:2px solid transparent;border-radius:999px;background-clip:content-box;min-height:36px}
.cs-root::-webkit-scrollbar-thumb:hover,.cs-paneBody::-webkit-scrollbar-thumb:hover,.cs-scroll::-webkit-scrollbar-thumb:hover{
  background:var(--dsw-alias-scrollbar-hover-l2);background-clip:content-box}
.cs-paneBody,.cs-scroll{scrollbar-width:auto;scrollbar-color:var(--dsw-alias-scrollbar-bg-l2) transparent}
/* Drag handle under the session trees: a visible grip, a row-resize cursor
   and a generous hit area (the visible line is thin). */
.cs-treeResize{display:flex;align-items:center;justify-content:center;height:16px;margin:-10px 0;cursor:row-resize;
  touch-action:none;user-select:none;border-radius:var(--dsw-radius-xs);
  transition:background var(--ds-transition-duration) var(--ds-ease-in-out)}
.cs-treeResize:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 8%,transparent)}
.cs-treeResize:focus-visible{outline:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent)}
.cs-treeResizeGrip{width:44px;height:4px;border-radius:999px;background:var(--dsw-alias-border-l4);
  transition:background var(--ds-transition-duration) var(--ds-ease-in-out),width var(--ds-transition-duration) var(--ds-ease-in-out)}
.cs-treeResize:hover .cs-treeResizeGrip,.cs-treeResize:active .cs-treeResizeGrip{background:var(--dsw-alias-state-business-primary);width:64px}
/* Header: one soft accent wash, a real title mark, and the one-line promise.
   Every colour is a DSH semantic token (or a color-mix of one), so light and
   dark themes both work and a user theme override is honoured. */
.cs-head{position:relative;display:flex;flex-direction:column;gap:4px;padding:12px 16px 12px 56px;
  border-radius:var(--dsw-radius-lg);
  border:.5px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 22%,var(--dsw-alias-border-l2));
  background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-state-business-primary) 11%,var(--dsw-alias-bg-layer-2)) 0%,var(--dsw-alias-bg-layer-2) 46%,color-mix(in srgb,var(--dsw-alias-state-success-primary) 6%,var(--dsw-alias-bg-layer-2)) 100%)}
.cs-head::before{content:'⇄';position:absolute;left:16px;top:50%;transform:translateY(-50%);display:flex;
  align-items:center;justify-content:center;width:32px;height:32px;border-radius:10px;font-size:17px;font-weight:700;
  color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 13%,transparent);
  box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}
.cs-title{display:flex;align-items:center;gap:8px;margin:0;font-size:17px;font-weight:600;line-height:24px;letter-spacing:.1px}
.cs-sub{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);max-width:86ch}
/* The info bar answers "which build is this, and what just happened": a quiet
   surface, a coloured dot, and the facts in one line. */
.cs-info{display:flex;flex-direction:column;gap:6px;padding:9px 12px;
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);
  border:.5px solid var(--dsw-alias-border-l2);
  border-left:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);
  font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.cs-infoRow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;min-width:0}
.cs-dot{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:var(--dsw-alias-state-success-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-success-primary) 16%,transparent)}
.cs-dot.busy{background:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-business-primary) 16%,transparent);
  animation:cs-pulse 1.4s var(--ds-ease-in-out) infinite}
.cs-dot.error{background:var(--dsw-alias-state-error-primary);
  box-shadow:0 0 0 3px color-mix(in srgb,var(--dsw-alias-state-error-primary) 16%,transparent)}
@keyframes cs-pulse{0%,100%{opacity:1}50%{opacity:.35}}
.cs-infoText{font-weight:500;color:var(--dsw-alias-label-secondary)}
.cs-infoSep{opacity:.35}
.cs-infoLog{display:flex;flex-direction:column;gap:1px;width:100%;padding-top:6px;border-top:.5px solid var(--dsw-alias-border-l1)}
.cs-logLine{display:flex;gap:8px;align-items:baseline;font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-tertiary)}
.cs-logTime{flex:0 0 auto;font-variant-numeric:tabular-nums;opacity:.7}
.cs-logText{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-logLine.ok .cs-logText{color:var(--dsw-alias-label-secondary)}
.cs-logLine.error .cs-logText{color:var(--dsw-alias-state-error-primary)}
.cs-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
/* A framed group so it is clear the buttons inside act on the two selections
   above and on nothing else. */
.cs-actionBar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 12px;
  border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-2)}
.cs-actionScope{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1 1 200px}
.cs-actionTitle{font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-secondary)}
.cs-actionHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.cs-spacer{flex:1 1 auto}
.cs-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;height:28px;padding:0 11px;
  font:inherit;font-size:12px;line-height:18px;font-weight:500;white-space:nowrap;cursor:pointer;
  color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-3);
  border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);
  transition:background var(--ds-transition-duration) var(--ds-ease-in-out),
  border-color var(--ds-transition-duration) var(--ds-ease-in-out),
  color var(--ds-transition-duration) var(--ds-ease-in-out),
  transform var(--ds-transition-duration-fast) var(--ds-ease-in-out)}
.cs-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);border-color:var(--dsw-alias-border-l4)}
.cs-btn:active:not(:disabled){transform:translateY(.5px)}
.cs-btn:focus-visible{outline:none;box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 35%,transparent)}
.cs-btn:disabled{opacity:.4;cursor:not-allowed}
.cs-btn.primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border-color:transparent;
  box-shadow:0 1px 2px color-mix(in srgb,var(--dsw-alias-label-primary) 12%,transparent)}
.cs-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);border-color:transparent}
.cs-btn.primary:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}
.cs-btn.quiet{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary)}
.cs-btn.quiet:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}
.cs-btn.danger{color:var(--dsw-alias-state-error-primary);background:transparent;
  border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 35%,transparent)}
.cs-btn.danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}
/* Refresh strips: the session one sits above the trees, the binding one below
   the bindings table. Different accent, different button, same layout. */
.cs-refreshBar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px 8px 12px;
  border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);
  border-left:2px solid color-mix(in srgb,var(--dsw-alias-state-business-primary) 55%,transparent);
  background:var(--dsw-alias-bg-layer-2)}
.cs-bindingRefresh{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px 8px 12px;
  border-bottom:.5px solid var(--dsw-alias-border-l2);
  border-left:2px solid color-mix(in srgb,var(--dsw-alias-state-success-primary) 55%,transparent);
  background:var(--dsw-alias-bg-module-platform)}
.cs-refreshLead{display:flex;flex-direction:column;gap:0;min-width:0;flex:1 1 220px}
.cs-refreshTitle{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary)}
.cs-refreshHint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}
.cs-refreshControls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cs-refreshAge{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.cs-spin{display:inline-block;animation:cs-spin .9s linear infinite}
@keyframes cs-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.cs-spin,.cs-dot.busy{animation:none}}
.cs-trees{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;align-items:start}
.cs-pane{display:flex;flex-direction:column;min-width:0;border:.5px solid var(--dsw-alias-border-l2);
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);overflow:hidden;
  box-shadow:var(--dsw-shadow-lv1)}
.cs-paneHead{display:flex;align-items:center;gap:6px;height:34px;padding:0 10px;
  border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px;font-weight:600;
  color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-3)}
.cs-paneBody{overflow-y:auto;padding:4px}
.cs-group{display:flex;flex-direction:column}
.cs-groupRow{display:flex;align-items:center;gap:6px;height:28px;padding:0 6px;border-radius:var(--dsw-radius-xs);
  cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.cs-groupRow:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cs-groupRow.sel{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary)}
.cs-caret{width:12px;flex:0 0 12px;text-align:center;opacity:.6}
.cs-groupName{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-item{position:relative;display:flex;align-items:flex-start;gap:6px;padding:5px 6px 5px 20px;border-radius:var(--dsw-radius-xs);cursor:pointer;
  transition:background var(--ds-transition-duration-fast) var(--ds-ease-in-out)}
.cs-item:hover{background:var(--dsw-alias-interactive-bg-hover)}
.cs-item.sel{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent);
  box-shadow:inset 0 0 0 .5px var(--dsw-alias-border-selected)}
/* Already bound, but not the row the user is working on: present, dimmer, and
   marked, so it is obvious why pairing it again is allowed (that is a merge). */
.cs-item.stub{opacity:.5;cursor:default;background:transparent}
.cs-item.stub:hover{background:transparent}
.cs-item.bound{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 7%,transparent)}
.cs-item.bound .cs-itemTitle{color:var(--dsw-alias-label-secondary)}
.cs-item.bound::before{content:'';position:absolute;left:6px;top:50%;width:4px;height:4px;margin-top:-2px;
  border-radius:999px;background:var(--dsw-alias-state-success-primary)}
/* The counterpart of the current selection on the OTHER side: ringed so the
   user can see which conversation this one is wired to, without reading paths. */
.cs-item.linked{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 11%,transparent);
  box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}
.cs-item.linked .cs-itemTitle{color:var(--dsw-alias-label-primary)}
.cs-badge{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:16px;padding:0 4px;
  border-radius:999px;font-size:10px;line-height:16px;font-weight:600;
  color:var(--dsw-alias-state-success-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent)}
/* Short binding id printed next to a bound row, so "who is bound to whom" is
   visible on both sides of the panel, not only in the table below. */
.cs-rowId{display:inline-flex;align-items:center;flex:0 0 auto;height:15px;padding:0 4px;
  border-radius:var(--dsw-radius-xs);font-family:var(--ds-font-family-code,monospace);
  font-size:9.5px;line-height:15px;color:var(--dsw-alias-state-success-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent)}
.cs-itemMain{flex:1 1 auto;min-width:0}
.cs-itemTitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:18px}
.cs-itemMeta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;
  color:var(--dsw-alias-label-tertiary)}
.cs-tag{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;font-size:11px;line-height:16px;
  font-weight:500;color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l4)}
.cs-tag.on{color:var(--dsw-alias-state-success-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);border-color:transparent}
.cs-tag.busy{color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);border-color:transparent}
.cs-hover{position:fixed;z-index:60;width:320px;max-height:260px;overflow:hidden;padding:10px 12px;
  border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);
  border:.5px solid var(--dsw-alias-border-l2);box-shadow:var(--dsw-shadow-lv2);
  pointer-events:none;display:flex;flex-direction:column;gap:6px}
.cs-hoverTitle{font-size:12px;font-weight:600;line-height:18px;color:var(--dsw-alias-label-primary);
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.cs-hoverMeta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-hoverBody{margin:0;font-size:11px;line-height:17px;color:var(--dsw-alias-label-secondary);
  white-space:pre-wrap;display:-webkit-box;-webkit-line-clamp:8;-webkit-box-orient:vertical;overflow:hidden}
.cs-hoverEmpty{font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary)}
.cs-empty{padding:10px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.cs-note{padding:8px 10px;border-radius:var(--dsw-radius-sm);font-size:12px;line-height:18px;
  background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);
  border:.5px solid var(--dsw-alias-border-l1)}
.cs-err{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border-radius:var(--dsw-radius-sm);
  font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent);
  border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 28%,transparent)}
.cs-warn{font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-primary)}
.cs-hint{margin-left:10px;font-size:12px;color:var(--dsw-alias-label-tertiary)}
.cs-field{display:flex;flex-direction:column;gap:4px;padding:8px 0}
.cs-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.cs-input{height:30px;padding:0 10px;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);
  border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1)}
.cs-input:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.cs-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:18px;cursor:pointer;
  color:var(--dsw-alias-label-secondary)}
.cs-check:hover{color:var(--dsw-alias-label-primary)}
.cs-check input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-state-business-primary);cursor:inherit}
.cs-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}
.cs-table th{text-align:left;padding:6px 8px;font-weight:500;color:var(--dsw-alias-label-tertiary);
  border-bottom:.5px solid var(--dsw-alias-border-l2);white-space:nowrap;
  background:color-mix(in srgb,var(--dsw-alias-bg-module-platform) 55%,transparent)}
.cs-table td{padding:8px;border-bottom:.5px solid var(--dsw-alias-border-l1);vertical-align:middle}
.cs-table tbody tr:hover td{background:color-mix(in srgb,var(--dsw-alias-interactive-bg-hover) 55%,transparent)}
.cs-table tr:last-child td{border-bottom:none}
.cs-table tr.off td{opacity:.55}
.cs-name{display:flex;flex-direction:column;gap:1px;min-width:0}
.cs-nameHead{display:flex;align-items:center;gap:6px;min-width:0}
.cs-id{flex:0 0 auto;padding:0 5px;border-radius:var(--dsw-radius-xs);font-family:var(--ds-font-family-code,monospace);
  font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);
  background:var(--dsw-alias-bg-module-platform);border:.5px solid var(--dsw-alias-border-l2)}
.cs-nameTitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px;color:var(--dsw-alias-label-primary);font-weight:500}
.cs-nameMeta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px;font-size:11px;
  color:var(--dsw-alias-label-tertiary)}
.cs-select{height:26px;padding:0 6px;font:inherit;font-size:12px;color:var(--dsw-alias-label-primary);
  background:var(--dsw-alias-bg-layer-3);border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs);cursor:pointer}
.cs-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l4);background:var(--dsw-alias-interactive-bg-hover)}
.cs-select:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 25%,transparent)}
.cs-newer{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:999px;font-size:11px;line-height:16px;
  font-weight:500;white-space:nowrap;border:.5px solid transparent;background:var(--dsw-alias-bg-module-platform);
  color:var(--dsw-alias-label-tertiary)}
.cs-newer::before{content:'';width:5px;height:5px;border-radius:50%;background:currentColor;opacity:.85}
.cs-newer.external{color:var(--dsw-alias-state-warn-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent)}
.cs-newer.dsh{color:var(--dsw-alias-state-business-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 12%,transparent)}
.cs-newer.equal{color:var(--dsw-alias-state-success-primary);
  background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent)}
.cs-newer.unknown{color:var(--dsw-alias-label-tertiary)}
.cs-confirm{display:inline-flex;align-items:center;gap:6px;padding:2px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform)}
.cs-scroll{overflow-x:auto}
`

    // Returns its own disposal so the stylesheet leaves with the plugin. Without
    // this the <style> node outlives a disable/reload and stale CSS keeps
    // applying to the app.
    const applyStyle = () => {
      if (typeof document === 'undefined') return () => {}
      const id = `${PKG}/style`
      const existing = document.querySelector(`style[data-plugin-css="${id}"]`)
      if (existing) return () => existing.remove()
      const tag = document.createElement('style')
      tag.dataset.plugin = PKG
      tag.dataset.pluginCss = id
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => tag.remove()
    }

    // Where the two entries live. Both are on by default; each toggle registers
    // or disposes its own slot entry, so turning one off removes it immediately
    // instead of waiting for a reload.
    let applyPlacement = () => {}
    let hostSessions
    const refreshDshSessions = async () => {
      // A stale sidebar is better than a failed sync, so this never throws.
      try { await hostSessions?.refresh?.() } catch { /* ignore */ }
    }

    // The left tree lists existing DSH sessions, but importing a conversation
    // that has never been in DSH has to create one. Rather than weakening the
    // "both sides must be chosen" rule, the left pane offers an explicit
    // new-session target — so there is always something on the left to choose.
    const NEW_LEFT = '__new__'
    // Same rule as the host's NO_NEW_SESSION_KINDS: these tools cannot start a
    // conversation from DSH, so hiding the "new session on this machine" row
    // stops a pair that could only fail (TRAE IDE's database is the IDE's).
    const NO_NEW_SESSION_KINDS = new Set(['deepseekExport', 'opencode', 'traeIde'])

    const format = (template, values) => String(template).replace(/\{(\w+)\}/g, (match, key) => values?.[key] ?? match)
    const titleOf = item => item?.title || item?.name || item?.id || '—'
    const shortId = id => String(id ?? '').length > 18 ? `${String(id).slice(0, 12)}…${String(id).slice(-4)}` : String(id ?? '')

    /** A collapsible group: a clickable header row plus its children. */
    const Group = ({ open, onToggle, label, count, selected, children }) => jsxs('div', {
      className: 'cs-group',
      children: [
        jsxs('div', {
          className: `cs-groupRow${selected ? ' sel' : ''}`,
          onClick: onToggle,
          role: 'button',
          tabIndex: 0,
          onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') onToggle() },
          children: [
            jsx('span', { className: 'cs-caret', children: open ? '▾' : '▸' }),
            jsx('span', { className: 'cs-groupName', title: label, children: label }),
            jsx('span', { className: 'cs-tag', children: count }),
          ],
        }),
        open ? children : null,
      ],
    })

    function Page({ t }) {
      const [machines, setMachines] = useState([])
      const [machineWarnings, setMachineWarnings] = useState([])
      const [keys, setKeys] = useState({})
      const [cache, setCache] = useState({ dsh: [], external: {}, errors: {}, workspaces: [], at: 0 })
      const [bindings, setBindings] = useState([])
      const [states, setStates] = useState([])
      const [comparisons, setComparisons] = useState({})
      // Selection is a pair: a DSH session on the left, an external session on
      // the right. Neither side alone can be bound.
      const [left, setLeft] = useState('')
      const [right, setRight] = useState(null)
      const [openGroups, setOpenGroups] = useState({})
      // The hover card is positioned from the row's own rectangle, so it lands
      // next to whatever the pointer is over instead of in a fixed corner.
      const [hover, setHover] = useState(null)
      const [keyEdit, setKeyEdit] = useState('')
      // Codex records WHY a thread exists: a conversation the person started, an
      // automated review of another thread, or a delegated worker. On one real
      // machine 18 of 40 readable rollouts were automated, which is why the list
      // looked like it held other people's work. Off by default; one click shows
      // everything.
      const [showAutomated, setShowAutomated] = useState(false)
      // A compacted rollout (Codex replaced its body with an encrypted summary)
      // hides by default: it cannot be imported and used to fill the list with
      // rows that only produced errors. One click shows them, still marked.
      const [showCompacted, setShowCompacted] = useState(false)
      // Archived conversations are still real conversations, so they stay in
      // the list by default; this switch lets a user focus on active threads.
      const [showArchived, setShowArchived] = useState(true)
      const [keyValue, setKeyValue] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      // Two independent manual refreshes, mirroring the two independent
      // cadences: sessions (machines + DSH listing) and binding status. Each
      // has its own button and its own in-flight flag, so pressing one never
      // disables or waits for the other.
      const [refreshingSessions, setRefreshingSessions] = useState(false)
      const [refreshingBindings, setRefreshingBindings] = useState(false)
      // Height of the two session trees (px). Loaded from the saved preference
      // and changed by dragging the handle below the trees.
      const [treeHeight, setTreeHeight] = useState(TREE_HEIGHT_DEFAULT)
      const treeDrag = useRef(null)
      const [lastResult, setLastResult] = useState(undefined)
      // The host answers 503 "not ready" until its storage is open. That is a
      // loading state, not an empty one: showing "no sessions" for it is what
      // made the panel look empty for the first seconds after it opened.
      const [loading, setLoading] = useState(true)
      const [prefs, setPrefs] = useState({ sidebarEntry: true, settingsEntry: true })
      const [status, setStatus] = useState({})
      // Which binding is waiting for "remove?" confirmation. An inline row
      // question instead of window.confirm, which blocks the whole app and
      // cannot be styled or read out.
      const [confirming, setConfirming] = useState('')

      // Every call bumps the generation. A slow poll that resolves after the
      // user pressed a button must not write its older snapshot over the fresher
      // one, so a stale response is dropped instead of applied.
      const loadGen = useRef(0)
      const load = useCallback(async (force = false) => {
        const mine = ++loadGen.current
        // Each call lands on its own, and the loading state is cleared by the
        // FIRST one that answers rather than by the last. They used to be one
        // Promise.all, so a single slow reply held back every other field: a
        // machine scan that took 110 seconds left the info bar showing `v—` and
        // the lists showing "the plugin host is still starting", although
        // `status` had answered in 12 milliseconds.
        //
        // `status` is the readiness signal — it is the only route the host
        // serves before its storage opens, and it answers in single-digit
        // milliseconds once the host is up. Everything else is a payload that
        // may arrive later.
        const settle = (promise, fn) =>
          promise.then(value => {
            if (mine !== loadGen.current) return undefined
            fn(value)
            return true
          }, error => error)
        const [statusResult] = await Promise.all([
          settle(rpc('status'), value => {
            setStatus(value ?? {})
            // The host answered, so it is up. Paint the panel now; the lists
            // fill in as their own calls resolve.
            setError('')
            setLoading(false)
          }),
          settle(rpc('machines', force ? { refresh: true } : {}), value => {
            setMachines(value.machines ?? [])
            setMachineWarnings(value.warnings ?? [])
            setKeys(value.keys ?? {})
          }),
          // `wait: false` is the panel's contract: only scan on explicit refresh,
          // answer from the cache immediately, and let the poll fill the trees
          // in. Without it a refresh would freeze the window for the whole scan.
          settle(rpc('sessions', force ? { force: true, wait: false } : { wait: false }), value => setCache(value)),
          settle(rpc('bindings', { cachedOnly: !force }), value => {
            setBindings(value.bindings ?? [])
            setStates(value.states ?? [])
            setComparisons(value.comparisons ?? {})
          }),
          settle(rpc('preferences'), value => setPrefs(value.preferences ?? { sidebarEntry: true, settingsEntry: true })),
        ])
        if (mine !== loadGen.current) return
        // Only a host that answered NOTHING keeps the loading state, and then
        // only while it is still starting; a real error has to be visible.
        if (statusResult !== true) {
          const message = statusResult?.message ?? 'the plugin host did not answer'
          if (!/not ready/i.test(message)) { setError(message); setLoading(false) }
        }
      }, [])

      // Poll, but never while the tab is hidden: a backgrounded panel used to
      // keep asking the host for SSH round trips it could not even show.
      useEffect(() => {
        void load()
        const id = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void load() }, 5000)
        const onVisible = () => { if (typeof document !== 'undefined' && !document.hidden) void load() }
        document.addEventListener?.('visibilitychange', onVisible)
        return () => {
          clearInterval(id)
          document.removeEventListener?.('visibilitychange', onVisible)
        }
      }, [load])

      // Manual session refresh: the top control. Re-reads ~/.ssh/config, starts
      // a real rescan of the enabled machines and re-lists DSH sessions. It
      // deliberately does NOT force a binding comparison: that is the separate
      // bottom button, with its own cadence and its own in-flight state.
      const refreshSessions = async () => {
        if (refreshingSessions) return
        setRefreshingSessions(true)
        try {
          // Re-read ~/.ssh/config FIRST, so the rescan the sessions call kicks
          // off sees any host that was just added or removed.
          const machinesResult = await rpc('machines', { refresh: true })
          setMachines(machinesResult.machines ?? [])
          setMachineWarnings(machinesResult.warnings ?? [])
          setKeys(machinesResult.keys ?? {})
          const sessionsResult = await rpc('sessions', { force: true, wait: false })
          setCache(sessionsResult)
          setError('')
        } catch (e) { setError(e.message) } finally { setRefreshingSessions(false) }
      }

      // Manual binding refresh: the bottom control. Re-compares both sides of
      // every binding now (the host bypasses its 2-second comparison cache) and
      // updates only the newer-side status. It never syncs and never rescans
      // machines.
      const refreshBindings = async () => {
        if (refreshingBindings) return
        setRefreshingBindings(true)
        try {
          const result = await rpc('refreshBindings')
          const fresh = result.comparisons ?? {}
          setComparisons(prev => ({ ...prev, ...fresh }))
          setError('')
          // Re-read the rows/states without triggering another comparison.
          const listing = await rpc('bindings', { cachedOnly: true })
          setBindings(listing.bindings ?? [])
          setStates(listing.states ?? [])
          setComparisons(prev => ({ ...prev, ...fresh, ...(listing.comparisons ?? {}) }))
        } catch (e) { setError(e.message) } finally { setRefreshingBindings(false) }
      }

      const stateFor = id => states.find(x => x.bindingId === id)
      // A session may be bound more than once on purpose: two sources bound to
      // one DSH session is how you merge two conversations into one. So these
      // return every match, and the trees show the count.
      const boundDsh = id => bindings.filter(b => b.dshSessionIds?.includes(id))
      const boundExternal = (machineId, sessionPath, kind) =>
        bindings.filter(b => b.externalPath === sessionPath && b.machineId === machineId && (!kind || b.kind === kind))
      const toggleGroup = key => setOpenGroups(prev => ({ ...prev, [key]: prev[key] === false }))

      // When one side of a binding is selected, the counterpart on the other
      // side is marked so the pair is obvious. A selection can belong to more
      // than one binding (a merge), so these are sets of ids.
      const linkedDshIds = new Set()
      for (const binding of bindings) {
        const touchesLeft = left && left !== NEW_LEFT && binding.dshSessionIds?.includes(left)
        const touchesRight = right && !right.__new && binding.externalPath === right.path && binding.machineId === right.machineId
        if (touchesLeft || touchesRight) {
          for (const id of binding.dshSessionIds ?? []) linkedDshIds.add(id)
        }
      }
      const linkedExternalKeys = new Set()
      for (const binding of bindings) {
        const touchesLeft = left && left !== NEW_LEFT && binding.dshSessionIds?.includes(left)
        const touchesRight = right && !right.__new && binding.externalPath === right.path && binding.machineId === right.machineId
        if (touchesLeft || touchesRight) {
          linkedExternalKeys.add(`${binding.machineId}:${binding.kind}:${binding.externalPath}`)
        }
      }
      const externalKey = (machineId, kind, sessionPath) => `${machineId}:${kind}:${sessionPath}`

      // Selecting a DSH session selects its counterpart on the right. The ring
      // (linkedExternalKeys) already showed the pair, and the groups already
      // opened themselves, but the right-hand SELECTION stayed empty - so a
      // click on the left told you "this is wired to something" without
      // pointing at it. The reverse direction already worked because the right
      // rows carry their own machineId.
      //
      // Only left-initiated: reacting to `right` too would fight the user's own
      // pick (and loop), so it keys on `left` alone via a ref of the last value
      // handled.
      const lastAutoLeft = useRef('')
      // The right-hand list is its own scroll box. Selecting a row that sits
      // below the fold selects something the user cannot see, which is exactly
      // what "I still had to scroll around to find it" meant. This ref points at
      // that box so the selected row can be brought into view directly.
      const rightPane = useRef(null)
      const rowFor = binding => {
        const rows = cache.external?.[binding.machineId] ?? []
        return rows.find(session => session.path === binding.externalPath && session.kind === binding.kind)
      }
      useEffect(() => {
        if (!left || left === NEW_LEFT) { lastAutoLeft.current = left; return }
        if (lastAutoLeft.current === left) return
        lastAutoLeft.current = left
        const match = bindings.find(binding => binding.dshSessionIds?.includes(left))
        if (!match) return
        const session = rowFor(match)
        // A hidden row (archived/compacted switch off) cannot be selected
        // without also revealing it, so reveal it instead of selecting nothing.
        if (!session) return
        // A row the switches currently hide gets revealed, so the user can see
        // the pair. A stub is revealed but NOT selected: pairing with it can
        // only fail ("no importable messages"), and the row itself refuses
        // clicks for the same reason.
        if (session.importable === false) { setShowCompacted(true); return }
        if (session.archived === true) setShowArchived(true)
        setRight({ ...session, machineId: match.machineId })
        // Selecting is not the same as SEEING. The row can be far down a
        // 300px-tall scroll box (or below a collapsed group that this same
        // effect just opened), so bring it into view on the next frame, once
        // React has rendered the opened groups and the new selection class.
        const target = externalKey(match.machineId, match.kind, match.externalPath)
        const reveal = () => {
          const pane = rightPane.current
          if (!pane?.querySelector) return
          const row = pane.querySelector(`[data-row="${target.replace(/["\\]/g, '\\$&')}"]`)
          row?.scrollIntoView?.({ block: 'center' })
        }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(reveal)
        else setTimeout(reveal, 0)
      }, [left, bindings, cache.external])

      // A row's `name` is the tool's own id (a UUID, or a rollout timestamp),
      // which tells a reader nothing. The card shows the title and the first
      // few lines instead, so two similar sessions can be told apart.
      const hoverProps = session => ({
        onMouseEnter: event => {
          const rect = event.currentTarget.getBoundingClientRect()
          const below = window.innerHeight - rect.bottom > 280
          setHover({
            session,
            left: Math.min(rect.left, Math.max(8, window.innerWidth - 336)),
            top: below ? rect.bottom + 6 : Math.max(8, rect.top - 268),
          })
        },
        onMouseLeave: () => setHover(null),
      })

      // LEFT TREE: workspace → session. A session cannot name its profile (the
      // session header has no such field, and the sessions directory never
      // depends on it), so the workspace is the only honest top level — it is
      // also exactly how DSH's own sidebar groups sessions.
      const leftTree = useMemo(() => {
        const sessions = cache.dsh ?? []
        const byId = new Map(sessions.map(session => [session.id, session]))
        const claimed = new Set()
        const groups = []
        for (const workspace of cache.workspaces ?? []) {
          const rows = []
          for (const id of workspace.sessionIds ?? []) {
            const session = byId.get(id)
            if (!session) continue
            claimed.add(id)
            rows.push(session)
          }
          if (!rows.length) continue
          rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
          groups.push({ key: `ws:${workspace.id}`, label: workspace.title || workspace.path, rows })
        }
        const orphans = sessions.filter(session => !claimed.has(session.id))
        if (orphans.length) {
          groups.push({ key: 'ws:none', label: t('panel.noWorkspace'), rows: orphans })
        }
        return groups
      }, [cache.dsh, cache.workspaces, t])

      // Selecting one side reveals the counterpart's groups on the other side,
      // even if the user had collapsed them. Derived from the current selection
      // (not stored in openGroups) so it always matches the bindings on screen.
      // Declared after leftTree because it reads the left group keys.
      const forceOpen = new Set()
      for (const binding of bindings) {
        const touchesLeft = left && left !== NEW_LEFT && binding.dshSessionIds?.includes(left)
        const touchesRight = right && !right.__new && binding.externalPath === right.path && binding.machineId === right.machineId
        if (touchesLeft) {
          forceOpen.add(`m:${binding.machineId}`)
          if (binding.kind) forceOpen.add(`k:${binding.machineId}:${binding.kind}`)
        }
        if (touchesRight) {
          for (const group of leftTree) {
            if (group.rows.some(session => binding.dshSessionIds?.includes(session.id))) forceOpen.add(group.key)
          }
        }
      }

      // RIGHT TREE: machine → tool → session.
      const rightTree = useMemo(() => {
        return machines.map(machine => {
          const sessions = cache.external?.[machine.id] ?? []
          const automated = session => session.threadSource === 'guardian_review'
            || session.threadSource === 'subagent'
            // Antigravity's title-generator / helper turns live in the same
            // storage as real conversations and are just as uninteresting.
            || session.threadSource === 'utility'
          // Three independent switches decide which rows are visible. A
          // compacted stub hides by default (it cannot be imported), archived
          // threads show by default, automated threads hide by default.
          const visible = session =>
            (showAutomated || !automated(session)) &&
            (showArchived || !session.archived) &&
            (showCompacted || !session.compacted)
          const shown = sessions.filter(visible)
          const hidden = sessions.length - shown.length
          const byKind = new Map()
          for (const session of shown) {
            if (!byKind.has(session.kind)) byKind.set(session.kind, [])
            byKind.get(session.kind).push(session)
          }
          return {
            machine,
            // Rows that cannot be imported are counted separately: a stub
            // rollout is visible so it can be explained, but it must not
            // inflate the number the user reads as "my conversations".
            total: shown.filter(session => session.importable !== false).length,
            stubs: shown.filter(session => session.importable === false).length,
            hidden,
            errors: cache.errors?.[machine.id] ?? [],
            kinds: [...byKind.entries()].map(([kind, rows]) => ({ kind, rows })),
            // A scan that is still running has not reported on this machine yet.
            // Saying "no sessions" for it would be a lie, and it is the lie that
            // made a healthy host look broken: eleven machines answered in
            // seconds while one jump host was still working, and the panel
            // showed the whole list as empty.
            pending: (cache.pending ?? []).includes(machine.id),
            // An SSH host is not scanned until the user ticks its switch, so an
            // empty group here is a CHOICE, not a failure. Saying "nothing here"
            // for it would be the same lie the pending state exists to avoid.
            scanOff: machine.kind === 'ssh' && prefs.scanMachines?.[machine.id] !== true,
          }
        })
      }, [machines, cache.external, cache.errors, cache.pending, showAutomated, showArchived, showCompacted, prefs.scanMachines])

      const setPreference = async patch => {
        try {
          const next = await rpc('setPreferences', patch)
          setPrefs(next.preferences ?? prefs)
          // The placement of the entries is a client decision, so the change has
          // to be applied here; the host only remembers it.
          applyPlacement?.(next.preferences)
        } catch (e) { setError(e.message) }
      }

      // Follow the saved tree height once preferences arrive (or change in
      // another tab), unless the user is in the middle of a drag.
      useEffect(() => {
        if (treeDrag.current) return
        const saved = Number(prefs.treeHeight)
        if (!Number.isFinite(saved) || saved <= 0) return
        const next = Math.min(TREE_HEIGHT_MAX, Math.max(TREE_HEIGHT_MIN, Math.round(saved)))
        setTreeHeight(previous => (previous === next ? previous : next))
      }, [prefs.treeHeight])

      // Drag the handle under the session trees to resize them. Pointer events
      // (not mouse events) also cover touch and pen; the value is written to
      // the preferences store once, when the drag ends.
      const beginTreeResize = event => {
        if (event.button !== undefined && event.button !== 0) return
        event.preventDefault()
        const startY = event.clientY
        const startHeight = treeHeight
        treeDrag.current = { latest: startHeight }
        const move = moveEvent => {
          if (!treeDrag.current) return
          const next = Math.min(TREE_HEIGHT_MAX, Math.max(TREE_HEIGHT_MIN,
            Math.round(startHeight + (moveEvent.clientY - startY))))
          treeDrag.current.latest = next
          setTreeHeight(next)
        }
        const finish = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', finish)
          window.removeEventListener('pointercancel', finish)
          const latest = treeDrag.current?.latest ?? startHeight
          treeDrag.current = null
          if (latest !== startHeight) void setPreference({ treeHeight: latest })
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', finish)
        window.addEventListener('pointercancel', finish)
      }

      // Flicking one machine's switch. Sent as a single-key map so the host
      // merges it and leaves every other machine alone.
      const setMachineScan = async (machineId, on) => {
        try {
          const next = await rpc('setPreferences', { scanMachines: { [machineId]: on } })
          setPrefs(next.preferences ?? prefs)
          // A host that was just switched on has no cached rows, so it shows as
          // pending until the scan reports — which is exactly what the pending
          // rendering is for. Re-reading now picks up the new `pending` list.
          await load(true)
        } catch (e) { setError(e.message) }
      }

      // Both sides are required, for every direction: an import needs to know
      // which DSH session to grow, and an export needs to know what to write.
      const pair = async direction => {
        if (!right) { setError(t('panel.pickRight')); return }
        // A brand-new destination only makes sense when there is something to
        // write into it, and only for an export leg.
        if (right.__new === true && direction === 'in') {
          setError(t('panel.newExternalNeedsExport'))
          return
        }
        if (!left) { setError(t('panel.pickLeft')); return }
        // The new-session target means "create the DSH side from this source";
        // any real selection means "write into that existing session".
        const targets = left === NEW_LEFT ? [] : [left]
        setBusy(true)
        try {
          // A destination that does not exist yet: ask the host where this tool
          // keeps its rollouts on that machine, so the file lands somewhere the
          // next scan will find it.
          let externalPath = right.path
          // SQLite-backed rows (OpenCode, TRAE IDE) carry the database path and
          // the session selector separately from the human file path.
          const dbBacked = right.kind === 'opencode' || right.kind === 'traeIde'
          let externalSessionId = dbBacked ? right.id : undefined
          let dbPath = dbBacked ? (right.dbPath ?? right.path) : undefined
          if (right.__new === true) {
            // Pass the DSH session too: Claude and Codex name the project folder
            // after the conversation's own working directory, so a file dropped
            // in a generic folder is never discovered by the tool.
            const suggested = await rpc('suggestPath', {
              machineId: right.machineId,
              kind: right.kind,
              ...(targets.length ? { dshSessionId: targets[0] } : {}),
            })
            externalPath = suggested.path
            externalSessionId = undefined
            dbPath = undefined
          }
          // OpenCode sessions live inside one SQLite file: the file is the
          // external path and the row id is the session selector.
          const result = await rpc('pair', {
            binding: {
              name: titleOf(right),
              machineId: right.machineId,
              externalPath,
              externalSessionId,
              dbPath,
              kind: right.kind,
              dshSessionIds: targets,
              direction,
              checked: true,
              enabled: true,
            },
          })
          setLastResult(result.result)
          // The host refreshes the binding's status once right after the sync;
          // apply that fresh comparison immediately instead of waiting for the
          // next poll.
          if (result.comparisons) setComparisons(prev => ({ ...prev, ...result.comparisons }))
          // Clear before setting: a failure that a later action fixes must not
          // leave the red banner pinned (it used to clear only on a clean poll).
          setError(result.result?.failure ? result.result.failure.reason : '')
          await refreshDshSessions()
          await load(true)
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const sync = async (id, direction) => {
        setBusy(true)
        try {
          const result = await rpc('sync', id ? { id, direction } : {})
          if (result.results?.length === 1) setLastResult(result.results[0])
          if (result.comparisons) setComparisons(prev => ({ ...prev, ...result.comparisons }))
          await refreshDshSessions()
          await load()
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const updateBinding = async (id, patch) => {
        setBusy(true)
        try {
          await rpc('setBinding', { id, ...patch })
          await load()
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const unbind = async id => {
        setConfirming('')
        setBusy(true)
        try { await rpc('unbind', { id }); await load() } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      // Select-all is derived from the table, so it can never drift out of step
      // with the rows: it reads "all", "none" or "some" from the current list.
      const checkedCount = bindings.filter(binding => binding.checked !== false).length
      const allChecked = bindings.length > 0 && checkedCount === bindings.length

      // One round trip for the whole table. Toggling row by row would leave the
      // table half-updated if the user clicked twice quickly.
      //
      // The host half is newer than the browser half after an update - the
      // client bundle is re-served on reload while the host process keeps
      // running until the app restarts. So fall back to per-row updates instead
      // of showing "unknown action: setBindingAll" to someone who has not
      // restarted yet.
      const toggleAll = async () => {
        const next = !allChecked
        setBusy(true)
        try {
          try {
            await rpc('setBindingAll', { checked: next })
          } catch (e) {
            if (!/unknown action/i.test(e.message)) throw e
            for (const binding of bindings) {
              if ((binding.checked !== false) !== next) await rpc('setBinding', { id: binding.id, checked: next })
            }
          }
          await load()
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      // Sync only what is checked, in one request. The host skips unchecked
      // bindings on its own, so this is the same gate the poll uses.
      const syncChecked = async () => {
        setBusy(true)
        try {
          const result = await rpc('sync')
          const results = result.results ?? []
          setLastResult(results.length === 1 ? results[0] : { batch: results.length })
          if (result.comparisons) setComparisons(prev => ({ ...prev, ...result.comparisons }))
          await refreshDshSessions()
          await load()
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const saveKey = async () => {
        if (!keyEdit || !keyValue.trim()) return
        setBusy(true)
        try {
          await rpc('setKey', { machineId: keyEdit, path: keyValue.trim() })
          setKeyEdit('')
          setKeyValue('')
          await load(true)
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const newerLabel = binding => {
        const comparison = comparisons[binding.id]
        const key = comparison?.newer ?? 'unknown'
        const text = key === 'external' ? t('panel.newerExternal')
          : key === 'dsh' ? t('panel.newerDsh')
            : key === 'equal' ? t('panel.newerEqual')
              : t('panel.newerUnknown')
        return jsx('span', { className: `cs-newer ${key}`, title: comparison?.reason ?? t('panel.newerPending'), children: text })
      }

      const renderLeft = () => {
        const newRow = jsxs('div', {
          className: `cs-item${left === NEW_LEFT ? ' sel' : ''}`,
          onClick: () => setLeft(left === NEW_LEFT ? '' : NEW_LEFT),
          role: 'button',
          tabIndex: 0,
          onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') setLeft(NEW_LEFT) },
          children: [
            jsxs('div', { className: 'cs-itemMain', children: [
              jsx('div', { className: 'cs-itemTitle', children: t('panel.newSession') }),
              jsx('div', { className: 'cs-itemMeta', children: t('panel.newSessionHint') }),
            ] }),
          ],
        }, 'new')
        if (loading) return [newRow, jsx('div', { className: 'cs-empty', children: t('panel.loading') })]
        if (!leftTree.length) return [newRow, jsx('div', { className: 'cs-empty', children: t('panel.noDsh') })]
        return [newRow, ...leftTree.map(group => {
          const open = openGroups[group.key] !== false || forceOpen.has(group.key)
          return jsx(Group, {
            open,
            onToggle: () => toggleGroup(group.key),
            label: group.label,
            count: group.rows.length,
            children: jsx('div', {
              children: group.rows.map(session => {
                const boundTo = boundDsh(session.id)
                const selected = left === session.id
                // Four states: the current selection, the counterpart of a
                // selection on the other side, an ordinary bound row, and an
                // unbound one. The linked ring answers "who is this wired to".
                const linked = linkedDshIds.has(session.id) && !selected
                const state = selected ? 'sel' : linked ? 'linked' : boundTo.length ? 'bound' : ''
                return jsxs('div', {
                  className: `cs-item${state ? ` ${state}` : ''}`,
                  onClick: () => setLeft(selected ? '' : session.id),
                  role: 'button',
                  tabIndex: 0,
                  onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') setLeft(session.id) },
                  ...hoverProps(session),
                  children: [
                    jsxs('div', { className: 'cs-itemMain', children: [
                      jsxs('div', { className: 'cs-itemTitle', children: [
                        titleOf(session),
                        // One chip per binding id: a DSH session can be merged
                        // with several external ones, and this is how a reader
                        // matches the row to the table below.
                        ...boundTo.map(b => jsx('span', {
                          className: 'cs-rowId',
                          title: `${t('panel.bindingId')}: ${b.id}`,
                          children: shortId(b.id),
                        }, b.id)),
                        boundTo.length > 1 ? jsx('span', { className: 'cs-badge', title: t('panel.multiBound'), children: `×${boundTo.length}` }) : null,
                      ] }),
                      jsxs('div', { className: 'cs-itemMeta', children: [
                        `${shortId(session.id)}${session.count !== undefined ? ` · ${session.count}` : ''}`,
                        boundTo.length ? ` · ${t('panel.bound')}` : '',
                      ] }),
                    ] }),
                  ],
                }, session.id)
              }),
            }),
          }, group.key)
        })]
      }

      const renderRight = () => {
        if (loading) return jsx('div', { className: 'cs-empty', children: t('panel.loading') })
        if (!rightTree.length) return jsx('div', { className: 'cs-empty', children: t('panel.noExternal') })
        return rightTree.map(({ machine, total, stubs, hidden, errors, kinds, pending, scanOff }) => {
          const machineKey = `m:${machine.id}`
          const machineOpen = openGroups[machineKey] !== false || forceOpen.has(machineKey)
          const isSsh = machine.kind === 'ssh'
          return jsxs('div', {
            children: [
              jsx(Group, {
                open: machineOpen,
                onToggle: () => toggleGroup(machineKey),
                label: `${isSsh ? '⇄ ' : '⌂ '}${machine.label}`,
                count: total,
                children: jsxs('div', {
                  children: [
                    errors.length ? jsx('div', { className: 'cs-warn', style: { padding: '4px 6px 4px 20px' }, children: errors.join(' · ') }) : null,
                    // The machine has not reported yet. An empty group with no
                    // explanation reads as "you have no conversations here".
                    scanOff && !total ? jsx('div', {
                      className: 'cs-itemMeta',
                      style: { padding: '2px 6px 2px 20px' },
                      children: t('panel.machineOff'),
                    }) : pending && !total && !stubs ? jsx('div', {
                      className: 'cs-itemMeta',
                      style: { padding: '2px 6px 2px 20px' },
                      children: t('panel.machinePending'),
                    }) : null,
                    // Say why the visible row count and the clickable count differ,
                    // otherwise "not importable" rows look like a bug.
                    hidden ? jsx('div', {
                      className: 'cs-itemMeta',
                      style: { padding: '2px 6px 2px 20px' },
                      children: format(t('panel.hiddenAutomated'), { count: hidden }),
                    }) : null,
                    stubs ? jsx('div', {
                      className: 'cs-itemMeta',
                      style: { padding: '2px 6px 2px 20px' },
                      children: format(t('panel.stubs'), { count: stubs }),
                    }) : null,
                    isSsh ? jsxs('div', {
                      className: 'cs-bar',
                      style: { padding: '2px 6px 4px 20px' },
                      children: [
                        // The per-machine switch. SSH hosts are OFF until the
                        // user ticks them: ~/.ssh/config lists every host ever
                        // configured, and scanning all of them by default cost
                        // over a minute and filled the panel with conversations
                        // from machines nobody asked about.
                        jsx('label', {
                          className: 'cs-check',
                          title: t('panel.scanMachineHint'),
                          children: [
                            jsx('input', {
                              type: 'checkbox',
                              checked: prefs.scanMachines?.[machine.id] === true,
                              onChange: e => void setMachineScan(machine.id, e.target.checked),
                            }),
                            jsx('span', { children: t('panel.scanMachine') }),
                          ],
                        }),
                        jsx('span', { className: 'cs-itemMeta', style: { flex: '1 1 auto' }, title: keys[machine.id] ?? '', children: `${t('panel.key')}: ${keys[machine.id] ? keys[machine.id] : t('panel.keyMissing')}` }),
                        jsx('button', {
                          className: 'cs-btn quiet',
                          onClick: () => { setKeyEdit(machine.id); setKeyValue(keys[machine.id] ?? '') },
                          children: t('panel.setKey'),
                        }),
                      ],
                    }) : null,
                    keyEdit === machine.id ? jsxs('div', {
                      className: 'cs-field',
                      style: { padding: '4px 6px 8px 20px' },
                      children: [
                        jsx('span', { className: 'cs-label', children: t('panel.keyPath') }),
                        jsx('input', {
                          className: 'cs-input',
                          value: keyValue,
                          onChange: e => setKeyValue(e.target.value),
                          placeholder: '~/.ssh/id_ed25519',
                        }),
                        jsxs('div', { className: 'cs-bar', children: [
                          jsx('button', { className: 'cs-btn primary', disabled: busy, onClick: () => void saveKey(), children: t('panel.save') }),
                          jsx('button', { className: 'cs-btn', onClick: () => setKeyEdit(''), children: t('panel.cancel') }),
                        ] }),
                      ],
                    }) : null,
                    ...kinds.map(({ kind, rows }) => {
                      const kindKey = `k:${machine.id}:${kind}`
                      const kindOpen = openGroups[kindKey] !== false || forceOpen.has(kindKey)
                      const canCreate = !NO_NEW_SESSION_KINDS.has(kind)
                      return jsx(Group, {
                        open: kindOpen,
                        onToggle: () => toggleGroup(kindKey),
                        label: t(`panel.kinds.${kind}`),
                        count: rows.length,
                        children: jsx('div', {
                          children: [
                            // A destination that does not exist yet. It lives
                            // inside this tool group on purpose: sitting here is
                            // what fixes the machine and the tool, so the user
                            // cannot pick an impossible pair. Tools that cannot
                            // create conversations from DSH do not offer it.
                            canCreate ? (() => {
                              const isNew = right?.__new === true && right.machineId === machine.id && right.kind === kind
                              return jsxs('div', {
                                className: `cs-item${isNew ? ' sel' : ''}`,
                                onClick: () => setRight(isNew ? null : { __new: true, machineId: machine.id, kind }),
                                role: 'button',
                                tabIndex: 0,
                                onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') setRight({ __new: true, machineId: machine.id, kind }) },
                                children: [jsxs('div', { className: 'cs-itemMain', children: [
                                  jsx('div', { className: 'cs-itemTitle', children: t('panel.newExternal') }),
                                  jsx('div', { className: 'cs-itemMeta', children: t('panel.newExternalHint') }),
                                ] })],
                              }, 'new')
                            })() : null,
                            ...rows.map(session => {
                            const selected = right?.machineId === machine.id && right?.path === session.path && right?.kind === kind
                            const boundTo = boundExternal(machine.id, session.path, kind)
                            const linked = linkedExternalKeys.has(externalKey(machine.id, kind, session.path)) && !selected
                            const state = selected ? 'sel' : linked ? 'linked' : boundTo.length ? 'bound' : ''
                            // A stub cannot be imported, so selecting it would only
                            // produce an error on pairing. It stays visible (and
                            // labelled) so the count is explainable, not clickable.
                            const stub = session.importable === false
                            return jsxs('div', {
                              className: `cs-item${state ? ` ${state}` : ''}${stub ? ' stub' : ''}`,
                              title: stub ? t('panel.stubHint') : undefined,
                              // Stable handle for the scroll-into-view above:
                              // the counterpart of a left click has to be
                              // findable in the DOM without depending on order.
                              'data-row': externalKey(machine.id, kind, session.path),
                              onClick: stub ? undefined : () => setRight(selected ? null : { ...session, machineId: machine.id }),
                              role: 'button',
                              tabIndex: 0,
                              onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') setRight({ ...session, machineId: machine.id }) },
                              ...hoverProps(session),
                              children: [
                                jsxs('div', { className: 'cs-itemMain', children: [
                                  jsxs('div', { className: 'cs-itemTitle', children: [
                                    titleOf(session),
                                    ...boundTo.map(b => jsx('span', {
                                      className: 'cs-rowId',
                                      title: `${t('panel.bindingId')}: ${b.id}`,
                                      children: shortId(b.id),
                                    }, b.id)),
                                    boundTo.length > 1 ? jsx('span', { className: 'cs-badge', title: t('panel.multiBound'), children: `×${boundTo.length}` }) : null,
                                  ] }),
                                  jsxs('div', { className: 'cs-itemMeta', children: [
                                    // The internal path is the tool's own id; it stays
                                    // visible but secondary, because it is what the
                                    // binding is actually keyed on.
                                    stub ? t('panel.stub') : null,
                                    stub ? '' : (session.count !== undefined ? `${session.count} · ` : ''),
                                    stub ? '' : shortId(session.path),
                                    stub ? '' : (boundTo.length ? ` · ${t('panel.bound')}` : ''),
                                    stub ? '' : (session.threadSource && session.threadSource !== 'user' ? ` · ${session.threadSource}` : ''),
                                  ] }),
                                ] }),
                              ],
                            }, `${machine.id}:${kind}:${session.path}`)
                            }),
                          ],
                        }),
                      }, kindKey)
                    }),
                  ],
                }),
              }),
            ],
          }, machineKey)
        })
      }

      const renderBindings = () => {
        if (!bindings.length) return jsx('div', { className: 'cs-empty', children: t('panel.noBindings') })
        return jsx('div', { className: 'cs-scroll', children: jsxs('table', {
          className: 'cs-table',
          children: [
            jsx('thead', { children: jsx('tr', { children: [
              jsx('th', { style: { width: 28 }, children: '' }),
              jsx('th', { children: t('panel.colBinding') }),
              jsx('th', { children: t('panel.colDirection') }),
              jsx('th', { children: t('panel.colNewer') }),
              jsx('th', { children: t('panel.colActions') }),
            ] }) }),
            jsx('tbody', { children: bindings.map(binding => {
              const state = stateFor(binding.id)
              const checked = binding.checked !== false
              return jsxs('tr', {
                className: checked ? '' : 'off',
                children: [
                  jsx('td', { children: jsx('input', {
                    type: 'checkbox',
                    checked,
                    title: t('panel.checkedHint'),
                    onChange: e => void updateBinding(binding.id, { checked: e.target.checked }),
                  }) }),
                  jsx('td', { children: jsxs('div', { className: 'cs-name', children: [
                    jsxs('div', { className: 'cs-nameHead', children: [
                      // A short handle, so two bindings that touch the same
                      // conversation can be told apart at a glance and quoted
                      // when something goes wrong.
                      jsx('span', { className: 'cs-id', title: binding.id, children: shortId(binding.id) }),
                      jsx('span', { className: 'cs-nameTitle', title: binding.name, children: binding.name }),
                    ] }),
                    jsx('span', { className: 'cs-nameMeta', title: binding.externalPath, children: `${binding.machineId} · ${binding.externalPath}` }),
                    state?.lastFailure
                      ? jsxs('span', { className: 'cs-nameMeta', style: { color: 'var(--dsw-alias-state-error-primary)' }, children: `${t('panel.failure')} ${state.lastFailure.reason}` })
                      : state?.lastSyncAt
                        ? jsx('span', { className: 'cs-nameMeta', children: `${t('panel.lastSync')} ${new Date(state.lastSyncAt).toLocaleString()}` })
                        : null,
                    // The file was rewritten by the repair: say so, because the
                    // user's own file changed and a silent change is worse than
                    // an explained one.
                    state?.lastRepaired
                      ? jsx('span', { className: 'cs-nameMeta', children: format(t('panel.repaired'), { count: state.lastRepaired }) })
                      : null,
                    // "Synced" is not the same as "the tool shows it". This is
                    // the line that turns a silent no-op into a report: hidden
                    // when the tool confirmed the write, shown with the reason
                    // when it did not.
                    state?.lastVisibility && state.lastVisibility.visible === false
                      ? jsx('span', {
                        className: 'cs-nameMeta',
                        style: { color: 'var(--dsw-alias-state-warn-primary)' },
                        title: state.lastVisibility.reason,
                        children: `${state.lastVisibility.confirmed === false ? t('panel.unconfirmed') : t('panel.notVisible')} ${state.lastVisibility.reason}`,
                      })
                      : null,
                  ] }) }),
                  jsx('td', { children: jsx('select', {
                    className: 'cs-select',
                    // A binding stored by an older build may still say 'both';
                    // that is the legacy "each side catches up" mode, which is
                    // what 'auto' performs now.
                    value: binding.direction === 'both' ? 'auto' : binding.direction,
                    disabled: busy,
                    onChange: e => void updateBinding(binding.id, { direction: e.target.value }),
                    children: [
                      jsx('option', { value: 'auto', children: t('panel.dirAuto') }),
                      jsx('option', { value: 'newer', children: t('panel.dirNewer') }),
                      jsx('option', { value: 'in', children: t('panel.dirIn') }),
                      jsx('option', { value: 'out', children: t('panel.dirOut') }),
                    ],
                  }) }),
                  jsx('td', { children: newerLabel(binding) }),
                  jsx('td', { children: jsxs('div', { className: 'cs-bar', children: [
                    jsx('button', {
                      className: 'cs-btn',
                      disabled: busy || !checked,
                      onClick: () => void sync(binding.id, binding.direction),
                      children: t('panel.syncNow'),
                    }),
                    // Two-step removal, in the row it belongs to: first click
                    // asks, nothing is destroyed until the second.
                    confirming === binding.id
                      ? jsxs('span', { className: 'cs-confirm', role: 'group', 'aria-label': t('panel.confirmRemove'), children: [
                        jsx('button', {
                          className: 'cs-btn danger',
                          disabled: busy,
                          autoFocus: true,
                          onClick: () => void unbind(binding.id),
                          children: t('panel.removeConfirmYes'),
                        }),
                        jsx('button', {
                          className: 'cs-btn',
                          disabled: busy,
                          onClick: () => setConfirming(''),
                          children: t('panel.removeConfirmNo'),
                        }),
                      ] })
                      : jsx('button', {
                        className: 'cs-btn danger',
                        disabled: busy,
                        onClick: () => setConfirming(binding.id),
                        children: t('panel.removeSource'),
                      }),
                  ] }) }),
                ],
              }, binding.id)
            }) }),
          ],
        }) })
      }

      const selection = jsxs('div', { className: 'cs-note', children: [
        jsx('div', { children: `${t('panel.selectedLeft')}: ${left === NEW_LEFT ? t('panel.newSession') : left ? titleOf((cache.dsh ?? []).find(s => s.id === left)) : t('panel.none')}` }),
        jsx('div', { children: `${t('panel.selectedRight')}: ${right ? (right.__new === true ? `${t('panel.newExternal')} · ${t(`panel.kinds.${right.kind}`)}` : titleOf(right)) : t('panel.none')}` }),
      ] })

      // The status strip. The top line is reserved for operations that are
      // still running, with enough detail to tell what the plugin is doing
      // (which machine, how many done, which binding and which phase). The log
      // below lists at most five COMPLETED outcomes; notes emitted while a
      // sync is still in flight stay out of the log until it finishes.
      const ops = status.operations ?? []
      const syncOp = ops.find(op => op.kind === 'sync')
      const scanOp = ops.find(op => op.kind === 'scan')
      const dshOp = ops.find(op => op.kind === 'dsh-list')
      const statusOp = ops.find(op => op.kind === 'status-refresh')
      const progressParts = []
      if (syncOp) {
        const phaseKey = `panel.progress.sync.${syncOp.phase ?? 'compare'}`
        progressParts.push(format(t(phaseKey), { name: syncOp.bindingName ?? syncOp.bindingId ?? '—' }))
      }
      if (scanOp) {
        const current = (scanOp.current ?? []).filter(Boolean)
        const suffix = current.length ? format(t('panel.progress.scanCurrent'), { names: current.join(', ') }) : ''
        progressParts.push(format(t('panel.progress.scan'), { done: scanOp.machinesDone ?? 0, total: scanOp.machinesTotal ?? 0, current: suffix }))
      }
      if (dshOp) {
        progressParts.push(format(t('panel.progress.dsh'), { done: dshOp.done ?? 0, total: dshOp.total ?? '…' }))
      }
      if (statusOp && !syncOp) {
        progressParts.push(format(t('panel.progress.status'), { name: statusOp.bindingName ?? statusOp.bindingId ?? '—' }))
      }
      const activityText = progressParts.length ? progressParts.join(' · ')
        : busy ? t('panel.working')
          : t('panel.idle')
      const latest = [...(status.activity ?? [])].reverse().find(entry => entry.level !== 'info') ?? status.activity?.[status.activity?.length - 1]
      const dotClass = `cs-dot${progressParts.length || busy ? ' busy' : latest?.level === 'error' ? ' error' : ''}`
      const started = status.startedAt ? new Date(status.startedAt) : undefined
      // Log lines live in their own block under the status row. At most the 5
      // most recent completed outcomes are shown; identical consecutive
      // outcomes collapse into one line with a repeat count.
      const logEntries = []
      const hideSyncNotesSince = syncOp?.startedAt
      for (const entry of [...(status.activity ?? [])].reverse()) {
        // In-flight progress notes never reach the log; only the final result
        // recorded after the operation completes does.
        if (entry.progress) continue
        if (hideSyncNotesSince !== undefined && entry.at >= hideSyncNotesSince) continue
        const previous = logEntries[logEntries.length - 1]
        if (previous && previous.level === entry.level && previous.text === entry.text) {
          previous.repeat = (previous.repeat ?? 1) + 1
          continue
        }
        if (logEntries.length >= 5) break
        logEntries.push({ ...entry })
      }
      const infoBar = jsxs('div', { className: 'cs-info', children: [
        jsxs('div', { className: 'cs-infoRow', children: [
          jsx('span', { className: dotClass }),
          jsx('span', { className: 'cs-infoText', children: activityText }),
          jsx('span', { className: 'cs-infoSep', children: '·' }),
          jsx('span', { title: t('panel.versionHint'), children: `v${status.version ?? '—'}` }),
          jsx('span', { className: 'cs-infoSep', children: '·' }),
          jsx('span', { title: t('panel.uptimeHint'), children: started ? format(t('panel.uptime'), { when: started.toLocaleTimeString() }) : '—' }),
          jsx('span', { className: 'cs-spacer' }),
        ] }),
        logEntries.length
          ? jsx('div', { className: 'cs-infoLog', children: logEntries.map((entry, index) => jsxs('div', {
            className: `cs-logLine ${entry.level}`,
            children: [
              jsx('span', { className: 'cs-logTime', children: new Date(entry.at).toLocaleTimeString() }),
              jsx('span', { className: 'cs-logText', title: entry.text, children: entry.text }),
              entry.repeat > 1 ? jsx('span', { className: 'cs-logTime', children: `×${entry.repeat}` }) : null,
            ],
          }, `log${index}`)) })
          : null,
      ] })

      return jsxs('div', { className: 'cs-root', children: [
        jsxs('div', { className: 'cs-head', children: [
          jsx('h3', { className: 'cs-title', children: t('panel.title') }),
          jsx('p', { className: 'cs-sub', children: t('panel.subtitle') }),
        ] }),

        // Directly under the explanation, above the view switches: it answers
        // "what is this build, and what did the last click do" before anything
        // else on the page.
        infoBar,

        jsxs('div', { className: 'cs-bar', children: [
          jsx('span', { className: 'cs-sub', children: t('panel.placement') }),
          jsxs('label', { className: 'cs-check', children: [
            jsx('input', {
              type: 'checkbox',
              checked: prefs.sidebarEntry !== false,
              onChange: e => void setPreference({ sidebarEntry: e.target.checked }),
            }),
            t('panel.sidebarEntry'),
          ] }),
          jsxs('label', { className: 'cs-check', children: [
            jsx('input', {
              type: 'checkbox',
              checked: prefs.settingsEntry !== false,
              onChange: e => void setPreference({ settingsEntry: e.target.checked }),
            }),
            t('panel.settingsEntry'),
          ] }),
          jsxs('label', { className: 'cs-check', title: t('panel.showAutomatedHint'), children: [
            jsx('input', {
              type: 'checkbox',
              checked: showAutomated,
              onChange: e => setShowAutomated(e.target.checked),
            }),
            t('panel.showAutomated'),
          ] }),
          jsxs('label', { className: 'cs-check', title: t('panel.showArchivedHint'), children: [
            jsx('input', {
              type: 'checkbox',
              checked: showArchived,
              onChange: e => setShowArchived(e.target.checked),
            }),
            t('panel.showArchived'),
          ] }),
          jsxs('label', { className: 'cs-check', title: t('panel.showCompactedHint'), children: [
            jsx('input', {
              type: 'checkbox',
              checked: showCompacted,
              onChange: e => setShowCompacted(e.target.checked),
            }),
            t('panel.showCompacted'),
          ] }),
        ] }),

        error ? jsx('div', { className: 'cs-err', role: 'alert', children: error }) : null,
        lastResult?.failure ? jsxs('div', { className: 'cs-err', role: 'alert', children: [
          jsx('div', { children: `${t('panel.failure')} ${lastResult.failure.reason}` }),
          ...(lastResult.failure.conditions ?? []).map((c, i) => jsx('div', { children: `• ${c}` }, i)),
          ...(lastResult.failure.cleanup ?? []).map((c, i) => jsx('div', { children: `• ${c}` }, `c${i}`)),
        ] }) : null,
        machineWarnings.length ? jsx('div', { className: 'cs-warn', children: machineWarnings.join(' · ') }) : null,

        // ── Session refresh (top) ───────────────────────────────────────────
        // Placed above the two trees it refreshes, with its own interval and
        // its own manual button. Deliberately independent of the binding
        // refresh below the table: different cache, different timer, different
        // button, so one never waits for the other.
        jsxs('div', { className: 'cs-refreshBar', children: [
          jsxs('div', { className: 'cs-refreshLead', children: [
            jsx('span', { className: 'cs-refreshTitle', children: `↻ ${t('panel.sessionRefresh')}` }),
            jsx('span', { className: 'cs-refreshHint', children: t('panel.sessionRefreshHint') }),
          ] }),
          jsxs('div', { className: 'cs-refreshControls', children: [
            jsxs('label', { className: 'cs-check', title: t('panel.sessionRefreshHint'), children: [
              jsx('span', { children: t('panel.sessionRefreshEvery') }),
              jsx('select', {
                className: 'cs-select',
                value: String(prefs.scanRefreshHours ?? 12),
                disabled: refreshingSessions,
                onChange: e => void setPreference({ scanRefreshHours: Number(e.target.value) }),
                children: [0, 1, 6, 12, 24].map(hours => jsx('option', {
                  value: String(hours),
                  children: hours === 0 ? t('panel.autoRefreshOff') : format(t('panel.autoRefreshHours'), { hours }),
                }, `refresh${hours}`)),
              }),
            ] }),
            jsx('button', {
              className: 'cs-btn',
              onClick: () => void refreshSessions(),
              disabled: refreshingSessions,
              title: t('panel.refreshSessionsHint'),
              children: jsxs('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 }, children: [
                jsx('span', { className: refreshingSessions ? 'cs-spin' : undefined, children: '↻' }),
                refreshingSessions ? t('panel.refreshingSessions') : t('panel.refreshSessions'),
              ] }),
            }),
            // Where the visible list came from. Without this line a restored
            // cache and a fresh scan look identical, and the user cannot tell
            // whether what they are looking at is a minute or a day old.
            (cache.at ?? 0) > 0
              ? jsx('span', {
                className: 'cs-refreshAge',
                title: cache.stale ? t('panel.cacheStale') : t('panel.cacheRestored'),
                children: format(t('panel.cacheAge'), {
                  when: new Date(cache.at).toLocaleTimeString(),
                }) + (cache.stale ? ` · ${t('panel.cacheStale')}` : ''),
              })
              : null,
          ] }),
        ] }),

        jsxs('div', { className: 'cs-trees', children: [
          jsxs('div', { className: 'cs-pane', children: [
            jsxs('div', { className: 'cs-paneHead', children: [
              jsx('span', { children: t('panel.dshColumn') }),
              jsx('span', { className: 'cs-spacer' }),
              jsx('span', { className: 'cs-tag', children: cache.dsh?.length ?? 0 }),
            ] }),
            jsx('div', { className: 'cs-paneBody', style: { height: `${treeHeight}px` }, children: renderLeft() }),
          ] }),
          jsxs('div', { className: 'cs-pane', children: [
            jsxs('div', { className: 'cs-paneHead', children: [
              jsx('span', { children: t('panel.externalColumn') }),
              jsx('span', { className: 'cs-spacer' }),
              jsx('span', { className: 'cs-tag', children: Object.values(cache.external ?? {}).reduce((sum, rows) => sum + (rows?.length ?? 0), 0) }),
            ] }),
            jsx('div', { className: 'cs-paneBody', style: { height: `${treeHeight}px` }, ref: rightPane, children: renderRight() }),
          ] }),
        ] }),

        // Drag this handle to resize the two session trees; the new height is
        // saved as the treeHeight preference when the drag ends.
        jsx('div', {
          className: 'cs-treeResize',
          role: 'separator',
          'aria-orientation': 'horizontal',
          'aria-label': t('panel.resizeTrees'),
          title: t('panel.resizeTreesHint'),
          onPointerDown: beginTreeResize,
          children: jsx('span', { className: 'cs-treeResizeGrip' }),
        }),

        selection,

        // The buttons below act on the two selections above and nothing else,
        // so they say so and stay disabled until both exist.
        jsxs('div', { className: 'cs-actionBar', children: [
          jsxs('div', { className: 'cs-actionScope', children: [
            jsx('span', { className: 'cs-actionTitle', children: t('panel.pairScope') }),
            jsx('span', { className: 'cs-actionHint', children: t('panel.arrowsHint') }),
          ] }),
          jsxs('div', { className: 'cs-bar', children: [
            jsx('button', {
              className: 'cs-btn primary',
              disabled: busy || !left || !right,
              title: t('panel.importHint'),
              onClick: () => void pair('in'),
              children: t('panel.import'),
            }),
            jsx('button', {
              className: 'cs-btn primary',
              disabled: busy || !left || !right,
              title: t('panel.exportHint'),
              onClick: () => void pair('out'),
              children: t('panel.export'),
            }),
            // One button per action, each labelled with what it does. Four
            // functions, four buttons - no intermediate "choose then apply".
            jsx('button', {
              className: 'cs-btn',
              disabled: busy || !left || !right,
              title: t('panel.newerHint'),
              onClick: () => void pair('newer'),
              children: t('panel.newerPair'),
            }),
            jsx('button', {
              className: 'cs-btn',
              disabled: busy || !left || !right,
              title: t('panel.autoPairHint'),
              onClick: () => void pair('auto'),
              children: t('panel.autoPair'),
            }),
          ] }),
        ] }),

        jsxs('div', { className: 'cs-pane', children: [
          jsxs('div', { className: 'cs-paneHead', children: [
            jsx('span', { children: t('panel.bindings') }),
            jsx('span', { className: 'cs-tag', children: `${checkedCount}/${bindings.length}` }),
            jsx('span', { className: 'cs-spacer' }),
            // These two act on the whole table, which the label says outright.
            jsxs('label', { className: 'cs-check', title: t('panel.selectAllHint'), children: [
              jsx('input', {
                type: 'checkbox',
                checked: allChecked,
                disabled: busy || !bindings.length,
                onChange: () => void toggleAll(),
              }),
              t('panel.selectAll'),
            ] }),
            jsx('button', {
              className: 'cs-btn primary',
              disabled: busy || !checkedCount,
              title: t('panel.syncCheckedHint'),
              onClick: () => void syncChecked(),
              children: t('panel.syncChecked'),
            }),
          ] }),
          // ── Binding refresh: top of the bindings area ───────────────────
          // Status only: re-compares both sides and updates the "newer side"
          // column; it never syncs and never rescans machines. Five intervals:
          // 10 minutes, 30 minutes, 1 hour, 3 hours, 6 hours.
          jsxs('div', { className: 'cs-bindingRefresh', children: [
            jsxs('div', { className: 'cs-refreshLead', children: [
              jsx('span', { className: 'cs-refreshTitle', children: `↻ ${t('panel.bindingRefreshTitle')}` }),
              jsx('span', { className: 'cs-refreshHint', children: t('panel.bindingRefreshHint') }),
            ] }),
            jsxs('div', { className: 'cs-refreshControls', children: [
              jsxs('label', { className: 'cs-check', title: t('panel.bindingRefreshHint'), children: [
                jsx('span', { children: t('panel.bindingRefresh') }),
                jsx('select', {
                  className: 'cs-select',
                  value: String((() => {
                    const minutes = Math.round((prefs.bindingRefreshHours ?? 1) * 60)
                    return BINDING_REFRESH_OPTIONS_MINUTES.includes(minutes) ? minutes : 60
                  })()),
                  disabled: refreshingBindings,
                  onChange: e => void setPreference({ bindingRefreshHours: Number(e.target.value) / 60 }),
                  children: BINDING_REFRESH_OPTIONS_MINUTES.map(minutes => jsx('option', {
                    value: String(minutes),
                    children: minutes < 60
                      ? format(t('panel.autoRefreshMinutes'), { minutes })
                      : format(t('panel.autoRefreshHours'), { hours: minutes / 60 }),
                  }, `bindingRefresh${minutes}`)),
                }),
              ] }),
              jsx('button', {
                className: 'cs-btn',
                onClick: () => void refreshBindings(),
                disabled: refreshingBindings || !bindings.length,
                title: t('panel.refreshBindingsHint'),
                children: jsxs('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 }, children: [
                  jsx('span', { className: refreshingBindings ? 'cs-spin' : undefined, children: '↻' }),
                  refreshingBindings ? t('panel.refreshingBindings') : t('panel.refreshBindings'),
                ] }),
              }),
            ] }),
          ] }),
          renderBindings(),
        ] }),

        jsx('div', { className: 'cs-warn', children: t('panel.warnings.writeBack') }),

        hover ? jsxs('div', {
          className: 'cs-hover',
          style: { left: hover.left, top: hover.top },
          children: [
            jsx('div', { className: 'cs-hoverTitle', children: titleOf(hover.session) }),
            jsxs('div', { className: 'cs-hoverMeta', children: [
              t(`panel.kinds.${hover.session.kind}`),
              hover.session.count !== undefined ? ` · ${hover.session.count}` : '',
              hover.session.machineId ? ` · ${hover.session.machineId}` : '',
              hover.session.mtimeMs ? ` · ${new Date(hover.session.mtimeMs).toLocaleString()}` : '',
            ] }),
            hover.session.preview
              ? jsx('pre', { className: 'cs-hoverBody', children: hover.session.preview })
              : jsx('div', { className: 'cs-hoverEmpty', children: t('panel.noPreview') }),
          ],
        }) : null,
      ] })
    }

    const en = {
      summary: 'Conversation sync',
      'settings.nav': 'Conversation sync',
      'panel.title': 'Conversation sync',
      'panel.subtitle': 'Left: DSH sessions, grouped by workspace. Right: machines, and under each machine the tools, and under each tool its sessions. Pick one on each side to bind them, then sync the bound conversation.',
      'panel.working': 'Working on your request and refreshing the panel…',
      'panel.syncing': 'Syncing…',
      'panel.scanning': 'Scanning machines…',
      'panel.idle': 'Ready · no operation in progress',
      'panel.progress.scan': 'Scanning machines: {done}/{total} done{current}',
      'panel.progress.scanCurrent': ' · checking {names}',
      'panel.progress.dsh': 'Listing DSH sessions: {done}/{total}',
      'panel.progress.status': 'Checking which side of “{name}” is newer…',
      'panel.progress.sync.compare': 'Syncing “{name}”: comparing both sides…',
      'panel.progress.sync.preflight': 'Syncing “{name}”: checking preconditions…',
      'panel.progress.sync.write': 'Syncing “{name}”: importing / exporting changes…',
      'panel.progress.sync.verify': 'Syncing “{name}”: verifying the written result…',
      'panel.newerPending': 'Status has not been compared yet; press “Refresh bindings” to check both sides.',
      'panel.versionHint': 'Version of the running plugin host. If this is older than the installed package, restart the app.',
      'panel.uptimeHint': 'When this plugin host started',
      'panel.uptime': 'since {when}',
      'panel.sessionRefresh': 'Session refresh',
      'panel.sessionRefreshHint': 'How often machines and their session lists are re-scanned in the background. Sessions refresh every 12 hours by default; 0 turns automatic refreshes off.',
      'panel.sessionRefreshEvery': 'Refresh every',
      'panel.refreshSessions': 'Refresh sessions',
      'panel.refreshingSessions': 'Refreshing sessions…',
      'panel.refreshSessionsHint': 'Rescan machines and re-read the DSH session list now',
      'panel.bindingRefreshTitle': 'Binding refresh',
      'panel.refreshBindings': 'Refresh bindings',
      'panel.refreshingBindings': 'Refreshing bindings…',
      'panel.refreshBindingsHint': 'Compare both sides of every binding now and update which side is newer. Status only — never syncs.',
      'panel.autoRefreshOff': 'never',
      'panel.autoRefreshHours': '{hours}h',
      'panel.autoRefreshMinutes': '{minutes} min',
      'panel.bindingRefresh': 'Refresh every',
      'panel.bindingRefreshHint': 'How often both sides of each binding are compared to refresh which side is newer. Status only: it never syncs — syncing happens only when you press Sync now.',
      'panel.resizeTrees': 'Drag to resize the session lists',
      'panel.resizeTreesHint': 'Drag to resize the session lists; the height is saved automatically.',
      'panel.cacheAge': 'machine list scanned {when}',
      'panel.cacheStale': 'machine list may be out of date — scanning again',
      'panel.cacheRestored': 'machine list restored from disk',
      'panel.noWorkspace': 'No workspace',
      'panel.newSession': 'New session',
      'panel.newSessionHint': 'create a DSH session from the source on the right',
      'panel.dshColumn': 'DSH sessions',
      'panel.externalColumn': 'External sessions',
      'panel.import': '← Import into DSH',
      'panel.export': 'Export to machine →',
      'panel.newerPair': 'Newer overwrites older',
      'panel.autoPair': 'Two-way incremental ⇄',
      'panel.arrowsHint': 'The arrow points at where the text goes: ← into the selected DSH session, → out to the selected machine file.',
      'panel.pairScope': 'Create a binding from the two selections',
      'panel.importHint': 'Append the machine session into the selected DSH session. Nothing is written to the machine.',
      'panel.exportHint': 'Append the DSH session into the selected machine file. Nothing is written to DSH.',
      'panel.newerHint': 'Compare both sides and write only from the newer side into the older one. Does nothing when they are already in step.',
      'panel.autoPairHint': 'Compare both sides, then incrementally append whatever each side is missing. Does nothing when they are already in step.',
      'panel.multiBound': 'Bound to more than one session — this merges conversations',
      'panel.selectAll': 'All',
      'panel.selectAllHint': 'Check or uncheck every binding. Only checked bindings sync.',
      'panel.syncChecked': 'Sync checked',
      'panel.syncCheckedHint': 'Sync every checked binding now, in one pass.',
      'panel.selectedLeft': 'Left',
      'panel.selectedRight': 'Right',
      'panel.none': 'nothing selected',
      'panel.bindings': 'Bindings',
      'panel.colBinding': 'Binding',
      'panel.colDirection': 'Direction',
      'panel.colNewer': 'Newer side',
      'panel.colActions': 'Actions',
      'panel.dirAuto': 'Two-way incremental (auto)',
      'panel.dirIn': 'Import into DSH only',
      'panel.dirOut': 'Export to machine only',
      'panel.dirNewer': 'Newer overwrites older',
      'panel.syncNow': 'Sync now',
      'panel.checkedHint': 'Only checked bindings sync',
      'panel.newerExternal': 'machine',
      'panel.newerDsh': 'DSH',
      'panel.newerEqual': 'in step',
      'panel.newerUnknown': 'unknown',
      'panel.loading': 'Loading sessions… (the plugin host is still starting)',
      'panel.machinePending': 'Looking for sessions on this machine…',
      'panel.scanMachine': 'Scan',
      'panel.machineOff': 'Scanning is off for this machine — tick Scan to look for its conversations.',
      'panel.scanMachineHint': 'Off by default. Tick it to look for conversations on this host — every host in ~/.ssh/config is listed here, and scanning them all is slow.',
      'panel.placement': 'Show this page in:',
      'panel.sidebarEntry': 'left sidebar',
      'panel.settingsEntry': 'Settings',
      'panel.newExternal': 'New session on this machine',
      'panel.newExternalHint': 'Pick the machine and the tool by picking this row inside its group',
      'panel.newExternalNeedsExport': 'A new session starts empty, so it can only receive an export.',
      'panel.noDsh': 'No DSH sessions found.',
      'panel.noExternal': 'No sessions found on these machines. Set the SSH key, then press “Refresh sessions”.',
      'panel.noBindings': 'No bindings yet. Select a session on each side, then choose a direction.',
      'panel.lastSync': 'Last sync:',
      'panel.failure': 'Sync failed:',
      'panel.notVisible': 'Written, but the tool still shows the old conversation:',
      'panel.unconfirmed': 'Written; the tool could not confirm it:',
      'panel.repaired': 'Removed {count} unreplayable row(s) so the official model works:',
      'panel.pickLeft': 'Select a DSH session on the left first.',
      'panel.pickRight': 'Select an external session on the right first.',
      'panel.removeSource': 'Remove',
      'panel.removeConfirmYes': 'Remove',
      'panel.removeConfirmNo': 'Cancel',
      'panel.confirmRemove': 'Remove this sync binding?',
      'panel.cancel': 'Cancel',
      'panel.save': 'Save',
      'panel.key': 'SSH key',
      'panel.keySet': 'configured',
      'panel.keyMissing': 'not configured',
      'panel.setKey': 'Set key',
      'panel.keyPath': 'Private-key PATH on this machine (stored as a DSH credential). Point it at the .pub file to use ssh-agent.',
      'panel.bound': 'bound',
      'panel.stub': 'no conversation (compacted)',
      'panel.stubHint': 'This rollout holds no conversation text: Codex replaced it with an encrypted summary. It cannot be imported, so it is listed but not selectable.',
      'panel.stubs': '{count} not importable',
      'panel.showAutomated': 'automated threads',
      'panel.showAutomatedHint': 'Also list threads Codex created for itself: guardian reviews and subagent workers. They hold real text but are not conversations you started.',
      'panel.hiddenAutomated': '{count} automated thread(s) hidden',
      'panel.showArchived': 'archived sessions',
      'panel.showArchivedHint': 'Codex moves archived threads to archived_sessions. They are still real conversations, so they show by default.',
      'panel.showCompacted': 'compacted rollouts',
      'panel.showCompactedHint': 'A compacted rollout has its body replaced by an encrypted summary and cannot be imported. Hidden by default; tick to see them.',
      'panel.bindingId': 'Binding',
      'panel.noPreview': 'No readable text yet.',
      'panel.kinds.claude': 'Claude Code',
      'panel.kinds.codex': 'Codex CLI',
      'panel.kinds.workbuddy': 'WorkBuddy / CodeBuddy',
      'panel.kinds.trae': 'TRAE CLI',
      'panel.kinds.traeIde': 'TRAE IDE',
      'panel.kinds.antigravity': 'Antigravity',
      'panel.kinds.gemini': 'Gemini CLI',
      'panel.kinds.kimi': 'Kimi Code',
      'panel.kinds.opencode': 'OpenCode',
      'panel.kinds.jsonl': 'Generic JSONL',
      'panel.kinds.deepseekExport': 'DeepSeek export ZIP',
      'panel.warnings.writeBack': 'Write-back edits the original tool\'s live files. A backup is taken before every write and restored if verification fails, but data loss is still possible.',
    }
    const zh = {
      summary: '会话同步',
      'settings.nav': '会话同步',
      'panel.title': '会话同步',
      'panel.subtitle': '左侧：DSH 会话，按工作区分组。右侧：机器，每台机器下面是它的各种工具，每个工具下面是它的会话。左右各选一个即可建立绑定，并对绑定的会话进行同步。',
      'panel.working': '正在处理你的请求并刷新面板……',
      'panel.syncing': '正在同步……',
      'panel.scanning': '正在扫描机器……',
      'panel.idle': '空闲 · 当前没有进行中的操作',
      'panel.progress.scan': '正在扫描机器：已完成 {done}/{total} 台{current}',
      'panel.progress.scanCurrent': ' · 正在检查 {names}',
      'panel.progress.dsh': '正在整理 DSH 会话列表：{done}/{total}',
      'panel.progress.status': '正在检查绑定「{name}」哪边更新……',
      'panel.progress.sync.compare': '正在同步「{name}」：比较两端内容……',
      'panel.progress.sync.preflight': '正在同步「{name}」：检查前置条件……',
      'panel.progress.sync.write': '正在同步「{name}」：导入 / 导出变更……',
      'panel.progress.sync.verify': '正在同步「{name}」：校验写入结果……',
      'panel.newerPending': '尚未比较两端状态，点击“刷新绑定”即可检查。',
      'panel.versionHint': '正在运行的插件宿主版本。如果比已安装的版本旧，请重启应用。',
      'panel.uptimeHint': '这个插件宿主的启动时间',
      'panel.uptime': '自 {when}',
      'panel.sessionRefresh': '会话刷新',
      'panel.sessionRefreshHint': '后台重新扫描机器及会话列表的间隔。会话默认每 12 小时刷新一次；0 表示不自动刷新。',
      'panel.sessionRefreshEvery': '刷新间隔',
      'panel.refreshSessions': '刷新会话',
      'panel.refreshingSessions': '正在刷新会话……',
      'panel.refreshSessionsHint': '立刻重新扫描机器并重新读取 DSH 会话列表',
      'panel.bindingRefreshTitle': '绑定刷新',
      'panel.refreshBindings': '刷新绑定',
      'panel.refreshingBindings': '正在刷新绑定……',
      'panel.refreshBindingsHint': '立刻比较所有绑定的两端并更新“哪边更新”。只刷新状态，不会同步。',
      'panel.autoRefreshOff': '不自动',
      'panel.autoRefreshHours': '{hours} 小时',
      'panel.autoRefreshMinutes': '{minutes} 分钟',
      'panel.bindingRefresh': '刷新间隔',
      'panel.bindingRefreshHint': '多久比较一次绑定两端、刷新“哪边更新”的状态。这里只刷新状态，不会自动同步；同步只在你手动点击“立即同步”时发生。',
      'panel.resizeTrees': '拖动调整会话列表高度',
      'panel.resizeTreesHint': '拖动调整会话列表高度，松开后自动保存。',
      'panel.cacheAge': '机器列表扫描于 {when}',
      'panel.cacheStale': '机器列表可能已过期 —— 正在重新扫描',
      'panel.cacheRestored': '机器列表来自磁盘缓存',
      'panel.noWorkspace': '未归属工作区',
      'panel.newSession': '新建会话',
      'panel.newSessionHint': '用右侧的来源创建一个 DSH 会话',
      'panel.dshColumn': 'DSH 会话',
      'panel.externalColumn': '外部会话',
      'panel.import': '← 导入到 DSH',
      'panel.export': '导出到机器 →',
      'panel.newerPair': '用较新的覆盖较旧的',
      'panel.autoPair': '双向增量 ⇄',
      'panel.arrowsHint': '箭头指向文字的去处：← 写入选中的 DSH 会话，→ 写入选中的机器文件。',
      'panel.pairScope': '用左右两个选择建立绑定',
      'panel.importHint': '把机器上的会话追加进选中的 DSH 会话。不会改动机器上的文件。',
      'panel.exportHint': '把 DSH 会话追加进选中的机器文件。不会改动 DSH。',
      'panel.newerHint': '先比较两端，只把较新一侧的变更写到较旧一侧；两侧一致时什么都不做。',
      'panel.autoPairHint': '先比对两侧，再把各自缺少的内容增量追加过去。两侧一致时什么都不做。',
      'panel.multiBound': '绑定了多个会话——相当于合并对话',
      'panel.selectAll': '全选',
      'panel.selectAllHint': '一次勾选或取消所有绑定。只有勾选的绑定才会同步。',
      'panel.syncChecked': '同步已勾选',
      'panel.syncCheckedHint': '立刻把已勾选的绑定全部同步一遍。',
      'panel.selectedLeft': '左侧',
      'panel.selectedRight': '右侧',
      'panel.none': '未选择',
      'panel.bindings': '同步绑定',
      'panel.colBinding': '绑定',
      'panel.colDirection': '方向',
      'panel.colNewer': '较新一侧',
      'panel.colActions': '操作',
      'panel.dirAuto': '双向增量（自动）',
      'panel.dirIn': '只导入到 DSH',
      'panel.dirOut': '只导出到机器',
      'panel.dirNewer': '用较新的覆盖较旧的',
      'panel.syncNow': '立即同步',
      'panel.checkedHint': '只有勾选的绑定才会同步',
      'panel.newerExternal': '机器',
      'panel.newerDsh': 'DSH',
      'panel.newerEqual': '一致',
      'panel.newerUnknown': '未知',
      'panel.loading': '正在加载会话……（插件宿主还在启动）',
      'panel.machinePending': '正在查找这台机器上的会话……',
      'panel.scanMachine': '扫描',
      'panel.machineOff': '这台机器没有开启扫描 —— 勾选“扫描”才会查找它的会话。',
      'panel.scanMachineHint': '默认不扫描。勾选后才会在这台机器上查找会话 —— ~/.ssh/config 里的每一台机器都会列在这里，全部扫描会很慢。',
      'panel.placement': '入口位置：',
      'panel.sidebarEntry': '左侧边栏',
      'panel.settingsEntry': '设置页',
      'panel.newExternal': '在这台机器上新建会话',
      'panel.newExternalHint': '在哪个工具下点它，就决定了机器和工具',
      'panel.newExternalNeedsExport': '新建的会话是空的，只能接收导出。',
      'panel.noDsh': '未找到 DSH 会话。',
      'panel.noExternal': '这些机器上未找到会话。请配置 SSH 私钥后点击“刷新会话”。',
      'panel.noBindings': '还没有绑定。在左右两侧各选一个会话，再选择方向。',
      'panel.lastSync': '上次同步：',
      'panel.failure': '同步失败：',
      'panel.notVisible': '已写入，但工具里还是旧会话：',
      'panel.unconfirmed': '已写入，工具未能确认：',
      'panel.repaired': '已移除 {count} 行官方模型无法回放的内容，官方模型现在可用：',
      'panel.pickLeft': '请先在左侧选择一个 DSH 会话。',
      'panel.pickRight': '请先在右侧选择一个外部会话。',
      'panel.removeSource': '删除',
      'panel.removeConfirmYes': '确认删除',
      'panel.removeConfirmNo': '取消',
      'panel.confirmRemove': '确定删除这个同步绑定？',
      'panel.cancel': '取消',
      'panel.save': '保存',
      'panel.key': 'SSH 私钥',
      'panel.keySet': '已配置',
      'panel.keyMissing': '未配置',
      'panel.setKey': '设置私钥',
      'panel.keyPath': '本机上的私钥文件路径（保存为 DSH 凭据）。指向 .pub 文件即可使用 ssh-agent。',
      'panel.bound': '已绑定',
      'panel.stub': '无对话内容（已压缩）',
      'panel.stubHint': '这个 rollout 里没有对话文本：Codex 已用加密摘要替换。它无法导入，因此只列出、不可选择。',
      'panel.stubs': '{count} 个不可导入',
      'panel.showAutomated': '自动线程',
      'panel.showAutomatedHint': '同时列出 Codex 自己创建的线程：guardian 评审和子代理。它们有真实内容，但不是你发起的对话。',
      'panel.hiddenAutomated': '已隐藏 {count} 个自动线程',
      'panel.showArchived': '已归档会话',
      'panel.showArchivedHint': 'Codex 会把归档线程移到 archived_sessions。它们仍是真实对话，因此默认显示。',
      'panel.showCompacted': '已压缩会话',
      'panel.showCompactedHint': '已压缩的 rollout 正文被加密摘要替换，无法导入。默认隐藏，勾选后可查看。',
      'panel.bindingId': '绑定',
      'panel.noPreview': '暂时没有可读文本。',
      'panel.kinds.claude': 'Claude Code',
      'panel.kinds.codex': 'Codex CLI',
      'panel.kinds.workbuddy': 'WorkBuddy / CodeBuddy',
      'panel.kinds.trae': 'TRAE CLI',
      'panel.kinds.traeIde': 'TRAE IDE',
      'panel.kinds.antigravity': 'Antigravity',
      'panel.kinds.gemini': 'Gemini CLI',
      'panel.kinds.kimi': 'Kimi Code',
      'panel.kinds.opencode': 'OpenCode',
      'panel.kinds.jsonl': '通用 JSONL',
      'panel.kinds.deepseekExport': 'DeepSeek 导出 ZIP',
      'panel.warnings.writeBack': '写回会直接修改原工具的活跃文件。每次写入前都会备份，校验失败会自动还原，但仍可能发生数据丢失。',
    }

    const inject = ['slots', 'locale', 'sessions']

    // The same 16px mark in every seat. The slots pass {size, active}; drawing a
    // real SVG (not a text arrow) keeps it on the same baseline and width as the
    // built-in icons at any font.
    const MarkIcon = ({ size = 16, active } = {}) => jsx('svg', {
      width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true, opacity: active === false ? 0.75 : 1,
      'data-conversation-sync-icon': true,
      children: [
        // Two opposed arrows: the bidirectional promise of the feature.
        jsx('path', { d: 'M2.5 5.5h8.5M8.5 3l2.5 2.5-2.5 2.5', key: 'a' }),
        jsx('path', { d: 'M13.5 10.5H5M7.5 8 5 10.5 7.5 13', key: 'b' }),
      ],
    })

    function apply(ctx) {
      hostSessions = ctx.sessions
      // Bound at apply scope so slot labels (sidebar, settings nav) resolve
      // through the same dictionaries as the page itself — they were hardcoded
      // Chinese before, so an English user saw a Chinese nav entry.
      let t = key => key
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'conversation-sync/dictionaries')
      ctx.effect(() => { t = ctx.locale.bind(NS); return () => { t = key => key } }, 'conversation-sync/translate')
      ctx.effect(applyStyle, 'conversation-sync/style')

      // The plugin's own detail page (Plugins → this bundle) always renders:
      // it is where a user looks to confirm the plugin is installed at all, so
      // it must not be one of the switchable placements.
      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config', key: PKG, locale: NS,
      }, ({ t, view }) => (view === 'summary' ? t('summary') : jsx(Page, { t })))), 'conversation-sync/page')

      const entries = {
        settingsEntry: {
          section: () => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: PKG,
            order: 45,
            label: () => t('settings.nav'),
            locale: NS,
            inject: () => ({}),
          }, Page)),
          icon: () => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: PKG,
            order: 45,
            label: 'conversation-sync/settings-icon',
            inject: () => ({}),
          }, MarkIcon)),
        },
        sidebarEntry: {
          list: () => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
            name: 'sidebar.panellist',
            id: PKG,
            order: 30,
            label: () => t('settings.nav'),
            locale: NS,
            inject: () => ({}),
          }, MarkIcon)),
          // `main` is keyed by `key`, while `sidebar.panellist` is keyed by `id`.
          // They must carry the SAME value, because clicking the sidebar entry
          // calls layout.selectPanel(id), and that throws
          //   layout.selectPanel: main panel "<id>" is not registered
          // unless a main panel with that key exists. Passing `id` here left the
          // entry looking installed but opening nothing at all.
          main: () => ctx.slots.inject('main', () => ctx.slots.register({
            name: 'main',
            key: PKG,
            order: 30,
            locale: NS,
            inject: () => ({}),
          }, Page)),
        },
      }

      const placements = {
        settingsEntry: [entries.settingsEntry.section, entries.settingsEntry.icon],
        sidebarEntry: [entries.sidebarEntry.list, entries.sidebarEntry.main],
      }

      const applied = { settingsEntry: null, sidebarEntry: null }

      const applyNow = preferences => {
        for (const [key, registrars] of Object.entries(placements)) {
          const wanted = preferences?.[key] !== false
          const current = applied[key]
          if (wanted && !current) {
            // The registrar returns a disposer through ctx.slots.inject; the
            // effect wrapper gives us the same handle here.
            applied[key] = { dispose: registrars.map(registrar => ctx.effect(registrar, `conversation-sync/${key}`)) }
          } else if (!wanted && current) {
            for (const dispose of current.dispose) { try { dispose?.() } catch { /* already gone */ } }
            applied[key] = null
          }
        }
      }

      // Page calls this after a toggle, so the change is visible at once.
      applyPlacement = applyNow

      // Warm the host's caches the moment the app starts, instead of waiting
      // for someone to open this page. Opening the page used to be the first
      // thing that ever asked the host for a session list, so the first paint
      // after a click was always a spinner — and a user who never opened the
      // page never triggered a scan at all. `wait: false` keeps this free: it
      // starts a scan if one is due and returns the cache immediately.
      ctx.effect(() => {
        let live = true
        const warm = () => {
          if (!live) return
          void rpc('status').catch(() => {})
          void rpc('sessions', { wait: false }).catch(() => {})
          void rpc('machines').catch(() => {})
        }
        warm()
        // The host boots its storage a moment after the client attaches; one
        // retry covers that gap without turning into a poll.
        const retry = setTimeout(warm, 3000)
        return () => { live = false; clearTimeout(retry) }
      }, 'conversation-sync/warm')

      ctx.effect(() => {
        // Read the stored preferences before registering anything: registering
        // first and then removing would flash an entry the user turned off.
        rpc('preferences')
          .then(result => applyNow(result?.preferences))
          .catch(() => applyNow(undefined))
        return () => {
          for (const entry of Object.values(applied)) {
            for (const dispose of entry?.dispose ?? []) { try { dispose?.() } catch { /* already gone */ } }
          }
          applied.settingsEntry = null
          applied.sidebarEntry = null
          applyPlacement = () => {}
        }
      }, 'conversation-sync/placements')
    }

    return { apply, inject }
  },
})
