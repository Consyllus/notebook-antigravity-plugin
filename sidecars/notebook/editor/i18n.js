/*
 * Notebook Editor — UI Internationalization Dictionary & Locale Helpers (`editor/i18n.js`).
 *
 * Browser-safe classic-script IIFE (no ES module syntax). Exposes:
 *   `globalThis.NotebookEditor.I18n = { I18N, detectBrowserLocale, resolveLang, translate }`
 */
(function () {
  'use strict';

  const root =
    typeof globalThis !== 'undefined'
      ? globalThis
      : typeof window !== 'undefined'
        ? window
        : typeof self !== 'undefined'
          ? self
          : {};

  const I18N = {
    'zh-CN': {
      appTitle: '笔记本',
      untitledNote: '未命名笔记',
      notebookTitleFallback: '笔记本',
      drawerTitleAttr: '笔记列表',
      renameNoteTitleAttr: '点击重命名当前笔记',
      renameNoteAria: '重命名笔记',
      newNoteTitleAttr: '新建笔记 (Ctrl+N)',
      modeBtnSource: '源码',
      modeBtnLive: '实时',
      modeBtnTitleAttr: '切换实时预览 / Markdown 源码 (Ctrl+E)',
      settingsBtnTitleAttr: '设置与权限锁',
      fmtH1Title: '一级标题 (# )',
      fmtH2Title: '二级标题 (## )',
      fmtBoldTitle: '加粗 (Ctrl+B)',
      fmtItalicTitle: '斜体',
      fmtCodeTitle: '行内代码',
      fmtQuoteTitle: '引用 (> )',
      fmtUlLabel: '• 列表',
      fmtUlTitle: '无序列表 (- ，Tab / Shift+Tab 调整层级)',
      fmtOlLabel: '1. 列表',
      fmtOlTitle: '有序列表 (1. ，Tab / Shift+Tab 调整层级)',
      fmtTodoLabel: '☐ 待办',
      fmtTodoTitle: '待办 (- [ ] ，Tab / Shift+Tab 调整层级)',
      statusReady: '就绪',
      statusSaving: '保存中…',
      statusUnsaved: '未保存',
      statusSaved: '已保存',
      boldFallback: '加粗文本',
      italicFallback: '斜体文本',
      emptyTitle: '还没有笔记',
      emptyCreateBtn: '新建第一篇笔记',
      emptyDirPrefix: (dir) => `保存位置：${dir}`,
      liveEditorAria: '实时预览编辑区',
      selBoxAria: '@@ 上下文框选区域',
      selDragTitle: '按住上下拖拽调整框选范围',
      selCloseTitle: '删除选框',
      sourcePlaceholder: '输入 Markdown 源码…',
      phH1: '一级标题',
      phH2: '二级标题',
      phH3: '三级标题',
      phH4: '四级标题',
      phQuote: '引用内容…',
      phList: '列表项…',
      phTodo: '待办事项…',
      phCode: '输入代码…',
      phMath: '输入 LaTeX 数学公式（支持 aligned、matrix、\\ce{...} 等）…',
      phFirstLine: '随手记录内容，输入 @@ 框选片段发给 AI，输入 || 插入当前对话链接…',
      codeLeaveHint: 'Ctrl+Enter 离开代码块',
      mathLeaveHint: 'Ctrl+Enter 离开公式块',
      mathPreviewEmpty: '输入 LaTeX 后在此实时预览公式',
      lockBadgeTitle: '点击修改权限与 @@ 模式设置',
      quoteBadgeTitle: '当前 @@ 框选模式（点击切换）',
      dirIndicatorTitle: '点击打开存储设置',
      badgeNoAccess: '🔒 禁访',
      badgeReadOnly: '👁 只读',
      badgeReadWrite: '🔓 读写',
      badgeModeA: '@@ 方式A·单轮',
      badgeModeB: '@@ 方式B·常驻',
      tagWorkspace: '工作区',
      tagCustom: '自定义',
      wordCount: (n) => `${n} 字`,
      drawerHeadTitle: '全部笔记',
      drawerNewBtn: '+ 新建',
      closeAria: '关闭',
      searchPlaceholder: '搜索笔记标题或内容…',
      newNamePlaceholder: '输入笔记名称（无需 .md）',
      defaultNewNoteName: (ymd) => `${ymd} 笔记`,
      btnCreate: '创建',
      btnCancel: '取消',
      noSearchMatch: '没有匹配的笔记',
      emptyNoteList: '暂无笔记，点上方「+ 新建」开始记录',
      btnDelete: '删除',
      btnConfirmDelete: '确认删除',
      emptyNotePreview: '空笔记',
      todayTime: (hm) => `今天 ${hm}`,
      drawerDirBtnTitle: '更改存储目录',
      settingsTitle: '笔记本设置',
      secLang: '界面语言',
      secQuoteMode: '@@ 框选上下文模式（二选一互斥）',
      quoteATitle: '方式 A · 单轮文档索引引用（默认）',
      quoteADesc:
        '给宿主发送文档位置与行号索引；初始为蓝色半透明框，在聊天窗口发送一轮消息后自动变灰失效。',
      quoteBTitle: '方式 B · 常驻纯片段直投',
      quoteBDesc:
        '仅直接注入框选区域的纯文本（不含文档其余内容与路径），选框一直保持蓝色常驻生效，直至点右上角 ✕ 删除。',
      secAgentPerm: 'Agent 访问权限锁（PreToolUse 引擎拦截）',
      permReadTitle: '允许 Agent 读取笔记',
      permReadDesc: '关闭后，宿主引擎将拒绝聊天窗口读取或检索笔记目录（不影响方式 B 的框选直投）。',
      permWriteTitle: '允许 Agent 修改笔记',
      permWriteDesc:
        '关闭后禁止 Agent 修改笔记；开启时若光标在笔记本内且未保存也会自动临时锁写，光标离开即放行。',
      secStorage: '笔记存储位置',
      modeWsTitle: '跟随当前工作区（默认）',
      modeWsDesc: '切换项目时自动保存到当前工作区目录中。',
      wsSubdirLabel: '工作区子目录（留空则直接存在根目录）',
      btnPresetRoot: '根目录',
      wsResolvedPath: (p) => `当前解析路径：${p}`,
      wsFallbackPath: (p) => `未检测到打开的工作区，将回退至：${p}`,
      modeCustomTitle: '自定义存储目录',
      modeCustomDesc: '固定将所有笔记保存在你指定的本地文件夹（不存在时会自动创建）。',
      customDirPlaceholder: '例如 C:\\MyNotes 或 D:\\Study\\Notes',
      btnBrowse: '浏览',
      btnBrowseUp: '↑ 上级',
      selectDrive: '选择磁盘',
      btnBrowseSelect: '选定此目录',
      noSubfolders: '此目录下没有子文件夹',
      btnSaveSettings: '保存设置',
      reqFailed: (s) => `请求失败 (${s})`,
      saveReqFailed: (s) => `保存失败 (${s})`,
      toastSpawnSel: '已生成 @@ 选框：向上拖拽框选范围，松手固定',
      toastPinnedModeB: '@@ 常驻上下文已固定',
      toastPinnedModeA: '@@ 单轮引用已固定（发消息后自动变灰）',
      toastClearedSel: '已删除 @@ 选框',
      toastNoteRemovedExt: '外部已移除当前笔记，已刷新',
      toastSyncedExt: '已同步聊天窗口修改',
      toastSaveErr: (m) => `保存失败：${m}`,
      toastCreated: (title) => `已新建：${title}`,
      toastRenamed: '已重命名',
      toastDeleted: '已删除笔记',
      toastSettingsSaved: '设置已保存',
      toastSaved: '已保存',
      convLinkTitle: (shortId) => `点击切换至宿主对话 (${shortId}…)`,
      fileLinkTitle: '点击打开关联文件',
      defaultConvLabel: (shortId) => `对话 ${shortId}`,
      toastInsertedConvLink: '已插入当前对话跳转链接',
      toastNoHostConv: '未检测到当前宿主对话窗口',
      toastHostConvUnsupported: '当前环境不支持直接跳转宿主对话窗口',
      toastHostFileUnsupported: '当前环境不支持直接打开本地文件视图',
    },
    en: {
      appTitle: 'Notebook',
      untitledNote: 'Untitled Note',
      notebookTitleFallback: 'Notebook',
      drawerTitleAttr: 'Notes list',
      renameNoteTitleAttr: 'Click to rename current note',
      renameNoteAria: 'Rename note',
      newNoteTitleAttr: 'New note (Ctrl+N)',
      modeBtnSource: 'Source',
      modeBtnLive: 'Live',
      modeBtnTitleAttr: 'Toggle Live Preview / Markdown Source (Ctrl+E)',
      settingsBtnTitleAttr: 'Settings & Permissions',
      fmtH1Title: 'Heading 1 (# )',
      fmtH2Title: 'Heading 2 (## )',
      fmtBoldTitle: 'Bold (Ctrl+B)',
      fmtItalicTitle: 'Italic',
      fmtCodeTitle: 'Inline code',
      fmtQuoteTitle: 'Blockquote (> )',
      fmtUlLabel: '• List',
      fmtUlTitle: 'Bullet list (- , Tab / Shift+Tab to indent)',
      fmtOlLabel: '1. List',
      fmtOlTitle: 'Numbered list (1. , Tab / Shift+Tab to indent)',
      fmtTodoLabel: '☐ Todo',
      fmtTodoTitle: 'Task list (- [ ] , Tab / Shift+Tab to indent)',
      statusReady: 'Ready',
      statusSaving: 'Saving…',
      statusUnsaved: 'Unsaved',
      statusSaved: 'Saved',
      boldFallback: 'bold text',
      italicFallback: 'italic text',
      emptyTitle: 'No notes yet',
      emptyCreateBtn: 'Create First Note',
      emptyDirPrefix: (dir) => `Location: ${dir}`,
      liveEditorAria: 'Live preview editor',
      selBoxAria: '@@ context selection area',
      selDragTitle: 'Drag up or down to adjust selection range',
      selCloseTitle: 'Remove selection',
      sourcePlaceholder: 'Write Markdown source…',
      phH1: 'Heading 1',
      phH2: 'Heading 2',
      phH3: 'Heading 3',
      phH4: 'Heading 4',
      phQuote: 'Quote…',
      phList: 'List item…',
      phTodo: 'To-do…',
      phCode: 'Enter code…',
      phMath: 'Enter LaTeX math formula (aligned, matrix, \\ce{...}, etc.)…',
      phFirstLine: 'Start typing to take notes — type @@ to share context, or || to link current chat…',
      codeLeaveHint: 'Ctrl+Enter to leave code block',
      mathLeaveHint: 'Ctrl+Enter to leave math block',
      mathPreviewEmpty: 'Live LaTeX preview appears here',
      lockBadgeTitle: 'Click to configure permissions & @@ mode',
      quoteBadgeTitle: 'Current @@ selection mode (click to change)',
      dirIndicatorTitle: 'Click to open storage settings',
      badgeNoAccess: '🔒 Locked',
      badgeReadOnly: '👁 Read-only',
      badgeReadWrite: '🔓 R/W',
      badgeModeA: '@@ Mode A·1-Turn',
      badgeModeB: '@@ Mode B·Pinned',
      tagWorkspace: 'Workspace',
      tagCustom: 'Custom',
      wordCount: (n) => `${n} chars`,
      drawerHeadTitle: 'All Notes',
      drawerNewBtn: '+ New',
      closeAria: 'Close',
      searchPlaceholder: 'Search title or content…',
      newNamePlaceholder: 'Note name (without .md)',
      defaultNewNoteName: (ymd) => `${ymd} Notes`,
      btnCreate: 'Create',
      btnCancel: 'Cancel',
      noSearchMatch: 'No matching notes',
      emptyNoteList: 'No notes yet — click "+ New" above to start',
      btnDelete: 'Delete',
      btnConfirmDelete: 'Confirm',
      emptyNotePreview: 'Empty note',
      todayTime: (hm) => `Today ${hm}`,
      drawerDirBtnTitle: 'Change storage directory',
      settingsTitle: 'Notebook Settings',
      secLang: 'Language',
      secQuoteMode: '@@ Context Selection Mode',
      quoteATitle: 'Mode A · Single-Turn Line Reference (Default)',
      quoteADesc:
        'Sends file URI and line numbers for one chat turn; the blue box automatically turns gray after sending a message.',
      quoteBTitle: 'Mode B · Persistent Snippet Injection',
      quoteBDesc:
        'Injects only the selected plain text (without file path or outside content); stays active across turns until closed with ✕.',
      secAgentPerm: 'Agent Access Permissions (PreToolUse Guard)',
      permReadTitle: 'Allow Agent to Read Notes',
      permReadDesc:
        'When off, blocks the Agent from reading or searching your notes directory (Mode B snippet injection still works).',
      permWriteTitle: 'Allow Agent to Edit Notes',
      permWriteDesc:
        'When off, blocks Agent edits; when on, writes are also temporarily paused while you have unsaved edits focused.',
      secStorage: 'Storage Location',
      modeWsTitle: 'Follow Current Workspace (Default)',
      modeWsDesc:
        'Automatically stores notes inside the active workspace folder when switching projects.',
      wsSubdirLabel: 'Workspace subdirectory (leave blank for workspace root)',
      btnPresetRoot: 'Root',
      wsResolvedPath: (p) => `Resolved path: ${p}`,
      wsFallbackPath: (p) => `No active workspace detected; falling back to: ${p}`,
      modeCustomTitle: 'Custom Directory',
      modeCustomDesc:
        'Stores all notes in a fixed local folder of your choice (created automatically if missing).',
      customDirPlaceholder: 'e.g. C:\\MyNotes or ~/Documents/Notes',
      btnBrowse: 'Browse',
      btnBrowseUp: '↑ Up',
      selectDrive: 'Select Drive',
      btnBrowseSelect: 'Select Folder',
      noSubfolders: 'No subfolders in this directory',
      btnSaveSettings: 'Save Settings',
      reqFailed: (s) => `Request failed (${s})`,
      saveReqFailed: (s) => `Save failed (${s})`,
      toastSpawnSel: '@@ selection created: drag up to adjust range, release to pin',
      toastPinnedModeB: '@@ persistent snippet pinned',
      toastPinnedModeA: '@@ 1-turn reference pinned (turns gray after next message)',
      toastClearedSel: '@@ selection removed',
      toastNoteRemovedExt: 'Current note was removed externally, refreshed',
      toastSyncedExt: 'Synced external changes',
      toastSaveErr: (m) => `Save failed: ${m}`,
      toastCreated: (title) => `Created: ${title}`,
      toastRenamed: 'Renamed',
      toastDeleted: 'Note deleted',
      toastSettingsSaved: 'Settings saved',
      toastSaved: 'Saved',
      convLinkTitle: (shortId) => `Switch to conversation (${shortId}…)`,
      fileLinkTitle: 'Open linked file',
      defaultConvLabel: (shortId) => `Chat ${shortId}`,
      toastInsertedConvLink: 'Inserted current chat jump link',
      toastNoHostConv: 'No active host conversation detected',
      toastHostConvUnsupported: 'Conversation jump requires the Antigravity host app',
      toastHostFileUnsupported: 'File preview requires the Antigravity host app',
    },
  };

  function detectBrowserLocale() {
    if (typeof navigator === 'undefined') return 'en';
    const langs =
      Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : [navigator.language || 'en'];
    for (const l of langs) {
      if (/^zh\b/i.test(String(l).trim())) return 'zh-CN';
    }
    return 'en';
  }

  function resolveLang(pref, browserLocale) {
    if (pref === 'zh-CN' || pref === 'en') return pref;
    return browserLocale || detectBrowserLocale();
  }

  function translate(lang, key, ...args) {
    const dict = I18N[lang] || I18N.en;
    const entry = dict[key] !== undefined ? dict[key] : I18N.en[key];
    return typeof entry === 'function' ? entry(...args) : entry ?? key;
  }

  const api = {
    I18N,
    detectBrowserLocale,
    resolveLang,
    translate,
  };

  root.NotebookEditor = root.NotebookEditor || {};
  root.NotebookEditor.I18n = api;
  if (typeof module !== 'undefined' && module && module.exports) {
    module.exports = api;
  }
})();
