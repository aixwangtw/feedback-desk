// 右下角留言對話面板。清單資料是 JSON，一律用 textContent 放進畫面；
// 單一對話的 HTML 由伺服器 JSX 產生（已跳脫），與回饋單頁共用同一份留言樣式。
// 附圖跟其他表單一樣：每張圖各用一個 PUT 串流上傳，留言只帶回傳的 upload id（Workers 免費方案每請求 CPU 10 ms）。

import { badgeText, countUnreadReports, orderConversations, unreadById, unreadDotLabel, unreadSummary } from '../src/shared/conversation';
import { UNREAD_DOT_CLASS, UNREAD_FILTER_CLASS, UNREAD_SUMMARY_TONES } from '../src/worker/views/chat-classes';
import { EMPTY_THREAD_TEXT, autoSelectTarget, chatTabCounts, defaultChatTab, rememberDismissed, sessionStorageOrNull, shouldAutoOpen, visibleItems } from '../src/shared/chat-tabs';
import { fileProblem, MAX_FILES as DEFAULT_MAX_FILES_RULE } from '../src/shared/attachment-rules';
import { bindAttachmentComposer } from './attachment-composer.js';
import { renderMessageDrafts } from './message-drafts.js';
import { clearReportUnread } from './report-read.js';
import { isEditingMessage, replaceKeepingOpen } from './thread-details.js';

const TAB_ACTIVE = ['border-teal-700', 'text-teal-800'];
const TAB_IDLE = ['border-transparent', 'text-slate-500', 'hover:text-slate-900'];

const THREAD_POLL_MS = 5000;
const LIST_POLL_OPEN_MS = 10000;
const LIST_POLL_CLOSED_MS = 60000;
// 預設上限；開啟對話後以伺服器回傳的該單上限為準（公開回報的單較少）。
const DEFAULT_MAX_FILES = DEFAULT_MAX_FILES_RULE;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
// 與伺服器端清單、留言按鈕相同的樣式。
const SUMMARY_TONES = {
    alert: UNREAD_SUMMARY_TONES.alert.split(' '),
    calm: UNREAD_SUMMARY_TONES.calm.split(' '),
};

const root = document.querySelector('[data-chat-root]');

if (root) {
    const $ = (selector) => root.querySelector(selector);
    const launcher = $('[data-chat-launcher]');
    const launcherBadge = $('[data-chat-launcher-badge]');
    const panel = $('[data-chat-panel]');
    const listPane = $('[data-chat-list-pane]');
    const threadPane = $('[data-chat-thread-pane]');
    const list = $('[data-chat-list]');
    const listStatus = $('[data-chat-list-status]');
    const search = $('[data-chat-search]');
    const placeholder = $('[data-chat-placeholder]');
    const threadView = $('[data-chat-thread-view]');
    const thread = $('[data-chat-thread]');
    const scroller = $('[data-chat-scroll]');
    const threadNumber = $('[data-chat-thread-number]');
    const threadStatus = $('[data-chat-thread-status]');
    const threadTitle = $('[data-chat-thread-title]');
    const threadDeleted = $('[data-chat-thread-deleted]');
    const pageLink = $('[data-chat-page-link]');
    const form = $('[data-chat-form]');
    const bodyInput = $('[data-chat-body-input]');
    const fileInput = $('[data-chat-files]');
    const sendButton = $('[data-chat-send]');
    const errorBox = $('[data-chat-error]');
    // 待審留言（只有開發團隊的頁面有這個容器）：顯示在留言串最下面，與單頁、詳情視窗同一份（message-drafts.js）。
    const draftsBox = $('[data-chat-drafts]');
    // 相簿鈕與附件頁：附件不放在對話串裡，點標題列的相簿鈕切到附件格狀頁，可返回對話。
    const albumOpen = $('[data-chat-album-open]');
    const albumCount = $('[data-chat-album-count]');
    const albumPane = $('[data-chat-album-pane]');
    const albumBody = $('[data-chat-album-body]');
    const albumBack = $('[data-chat-album-back]');

    const state = {
        items: [],
        loaded: false,
        currentId: null,
        postUrl: null,
        uploadUrl: null,
        lastThreadHtml: '',
        lastAlbumHtml: '',
        albumCounts: new Map(),
        savedScroll: null,
        albumFlashTimer: null,
        albumFor: null,
        lastListFetch: 0,
        listRequest: 0,
        // 切到別張後才送失敗的留言內文，以單的 public_id 為鍵；回到那張時填回輸入框。
        failedDrafts: new Map(),
        maxFiles: DEFAULT_MAX_FILES,
        maxFileBytes: DEFAULT_MAX_FILE_BYTES,
        threadRequest: 0,
        // 「待處理／待回覆／已完成」頁籤；第一次取回清單時依預設規則決定，使用者手動切過就不再自動換。
        tab: 'developer',
        tabChosen: false,
        autoOpenChecked: false,
        // 客戶端頁面載入時自動彈出的面板：先「偷看」第一張，不標已讀，等使用者真的操作才標（見 confirmRead）。
        peek: false,
        // 這張單的待審留言（團隊端）、目前帶入的是第幾則、是否在草稿模式、上次帶入輸入框的原文、
        // 使用者按「改寫一般回覆」的那張單（輪詢時不再自動帶回）。
    };
    const tabButtons = Array.from(root.querySelectorAll('[data-chat-tab]'));

    const isOpen = () => !panel.hidden;

    // 正在看的那張對話：重排時固定在清單原位，不會一點開變已讀就跳走；離開那張或重開面板時才歸位。
    const openConversationId = () => (state.currentId !== null && !threadView.hidden ? state.currentId : null);
    const reorder = (items, keepId = openConversationId()) => orderConversations(items, {
        keepId,
        previousIds: state.items.map((item) => item.id),
    });

    const fetchJson = async (url) => {
        const response = await fetch(url, {
            headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
            credentials: 'same-origin',
        });
        // 伺服器以 ETag 回 304 時，瀏覽器會交回快取的 200 內容。
        if (!response.ok) {
            const error = new Error(`HTTP ${response.status}`);
            error.status = response.status;
            throw error;
        }

        return response.json();
    };

    const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) {
            node.className = className;
        }
        if (text !== undefined && text !== null) {
            node.textContent = String(text);
        }

        return node;
    };

    const updateLauncherBadge = (count) => {
        launcherBadge.hidden = count <= 0;
        launcherBadge.textContent = count > 99 ? '99+' : String(count);
        launcher.setAttribute('aria-label', count > 0 ? `開啟留言對話，${count} 則未讀` : '開啟留言對話');
    };

    const recountBadge = () => {
        updateLauncherBadge(state.items.reduce((sum, item) => sum + item.unread, 0));
    };

    const isOwnerViewer = root.dataset.viewer === 'owner';

    // 標題右邊的未讀小圓點數字（清單、看板，純指示不能點）：依面板的未讀資料補上、更新或拿掉。
    const syncUnreadDots = (unread) => {
        document.querySelectorAll('[data-unread-slot]').forEach((slot) => {
            const count = unread.get(slot.dataset.unreadSlot);
            if (count === undefined) {
                return;
            }
            let dot = slot.querySelector('[data-unread-dot]');
            if (count <= 0) {
                dot?.remove();

                return;
            }
            if (!dot) {
                dot = el('span', UNREAD_DOT_CLASS);
                dot.dataset.unreadDot = '';
                slot.append(dot);
            }
            dot.textContent = badgeText(count);
            dot.title = unreadDotLabel(count);
            dot.setAttribute('aria-label', unreadDotLabel(count));
        });
    };

    // 開發者端清單上方「有 N 張單有未讀留言」提示與「只看未讀留言」篩選。
    const syncUnreadSummary = (count) => {
        const summary = document.querySelector('[data-unread-summary]');
        const text = summary?.querySelector('[data-unread-summary-text]');
        if (!summary || !text) {
            return;
        }
        const view = unreadSummary(count, { unreadOnly: summary.dataset.unreadOnly === '1' });
        summary.classList.remove(...SUMMARY_TONES.alert, ...SUMMARY_TONES.calm);
        summary.classList.add(...SUMMARY_TONES[view.tone]);

        if (view.count > 0) {
            const number = el('span', null, view.count);
            number.dataset.unreadReportCount = '';
            text.replaceChildren('有 ', number, ' 張單有未讀留言');
        } else {
            text.replaceChildren('目前沒有未讀留言');
        }

        const filter = summary.querySelector('[data-unread-filter]');
        if (view.filter === 'unread-only' && !filter) {
            const link = el('a', UNREAD_FILTER_CLASS, '只看未讀留言');
            link.href = summary.dataset.unreadOnlyUrl;
            link.dataset.unreadFilter = '';
            text.after(link);
        } else if (view.filter === null) {
            filter?.remove();
        }
    };

    // 面板讀過或清單刷新後，用面板已有的未讀資料同步整頁，不另外向伺服器要資料。
    const syncPage = () => {
        if (!state.loaded) {
            return;
        }
        syncUnreadDots(unreadById(state.items));
        if (isOwnerViewer) {
            syncUnreadSummary(countUnreadReports(state.items));
        }
    };

    const renderTabs = () => {
        const counts = chatTabCounts(state.items);
        tabButtons.forEach((button) => {
            const active = button.dataset.chatTab === state.tab;
            button.setAttribute('aria-selected', active ? 'true' : 'false');
            button.classList.remove(...TAB_ACTIVE, ...TAB_IDLE);
            button.classList.add(...(active ? TAB_ACTIVE : TAB_IDLE));
            const count = button.querySelector('[data-chat-tab-count]');
            if (count) {
                count.textContent = String(counts[button.dataset.chatTab] ?? 0);
            }
        });
    };

    const renderList = () => {
        const keyword = search.value.trim().toLowerCase();
        const inTab = visibleItems(state.items, state.tab);
        const items = visibleItems(state.items, state.tab, keyword);
        renderTabs();

        list.replaceChildren(...items.map((item) => {
            const li = el('li');
            const button = el('button', 'block w-full px-3 py-3 text-left transition hover:bg-slate-50 focus:outline-none focus-visible:bg-teal-50');
            button.type = 'button';
            button.dataset.chatItem = item.id;
            if (item.id === state.currentId) {
                button.classList.add('bg-teal-50');
                button.setAttribute('aria-current', 'true');
            }

            const top = el('div', 'flex items-baseline gap-2');
            top.append(
                el('span', 'shrink-0 text-xs font-bold text-slate-400', `#${item.number}`),
                el('span', `min-w-0 flex-1 truncate text-sm ${item.has_update ? 'font-bold text-slate-950' : 'font-semibold text-slate-800'}`, item.title),
                el('span', 'shrink-0 text-[11px] text-slate-400', item.latest_label ?? ''),
            );
            if ((item.drafts_count ?? 0) > 0) {
                // 只有開發團隊的清單資料有 drafts_count。
                const chip = el('span', 'shrink-0 rounded border border-dashed border-amber-500 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900', '有草稿');
                chip.dataset.chatDraftChip = item.id;
                top.insertBefore(chip, top.lastChild);
            }

            const bottom = el('div', 'mt-1 flex items-center gap-2');
            const previewText = item.preview === null
                ? '還沒有留言'
                : `${item.preview_is_mine ? '你：' : ''}${item.preview}`;
            bottom.append(el('span', `min-w-0 flex-1 truncate text-xs ${item.preview === null ? 'italic text-slate-400' : (item.has_update ? 'text-slate-800' : 'text-slate-500')}`, previewText));
            if (item.unread > 0) {
                const badge = el('span', 'shrink-0 min-w-5 rounded-full bg-rose-600 px-1.5 py-0.5 text-center text-[11px] font-bold leading-4 text-white', item.unread > 99 ? '99+' : item.unread);
                badge.setAttribute('aria-label', `${item.unread} 則未讀`);
                bottom.append(badge);
            }

            const meta = el('div', 'mt-1 flex items-center gap-1.5 text-[10px] text-slate-400');
            if (item.creator) {
                meta.append(el('span', 'truncate', item.creator), el('span', null, '·'));
            }
            meta.append(el('span', null, item.status));
            if (item.deleted) {
                meta.append(el('span', 'rounded-full bg-slate-200 px-1.5 text-slate-600', '已刪除'));
            }

            button.append(top, bottom, meta);
            li.append(button);

            return li;
        }));

        listStatus.hidden = items.length > 0;
        if (!state.loaded) {
            listStatus.hidden = false;
            listStatus.textContent = '載入中…';
        } else if (items.length === 0) {
            listStatus.textContent = state.items.length === 0 ? '還沒有回饋單。' : '沒有符合的回饋單。';
        }
    };

    const loadList = async () => {
        state.lastListFetch = Date.now();
        // 定時器、送出後與切回分頁可能同時要清單；只採用最後發出的那次，舊回應不覆蓋新資料。
        const requestId = ++state.listRequest;
        try {
            const data = await fetchJson(root.dataset.listUrl);
            if (requestId !== state.listRequest) {
                return;
            }
            const openId = isOpen() && !state.peek ? openConversationId() : null;
            state.items = reorder(data.items);
            state.loaded = true;
            // 第一次取回清單時決定預設頁籤；之後輪詢不會把使用者看的頁籤跳回去。
            if (!state.autoOpenChecked && !state.tabChosen) {
                state.tab = defaultChatTab(state.items, isOwnerViewer);
            }
            // 正在看的那張每次刷新都會標為已讀；清單若比它早一步取回，仍當作已讀。
            const openItem = state.items.find((item) => item.id === openId);
            if (openItem && openItem.unread > 0) {
                openItem.unread = 0;
                openItem.adjustment_updated = false;
                openItem.has_update = false;
                recountBadge();
            } else {
                updateLauncherBadge(data.unread_total);
            }
            syncPage();
            // 開頁第一次取回清單：有未回覆、這次瀏覽沒手動收合過，就自動展開（清單視圖、預設頁籤）。
            if (!state.autoOpenChecked) {
                state.autoOpenChecked = true;
                if (!isOpen() && shouldAutoOpen(data.awaiting_total ?? 0, sessionStorageOrNull())) {
                    setView('list');
                    openPanel({ autoSelect: false });
                    // 團隊端有沒送出的待審留言時，直接打開第一張有草稿的單（草稿顯示在留言串最下面）。
                    const firstDraft = state.items.find((item) => (item.drafts_count ?? 0) > 0);
                    if (firstDraft) {
                        openThread(firstDraft.id);
                    } else {
                        // 沒人操作就彈出來的面板，客戶端只偷看第一張、不標已讀，避免漏看新留言。
                        state.peek = !isOwnerViewer;
                        selectFirst();
                    }
                }
            }
            if (isOpen()) {
                renderList();
                if (state.currentId === null) {
                    selectFirst();
                }
            }
        } catch {
            if (isOpen() && !state.loaded) {
                listStatus.hidden = false;
                listStatus.textContent = '清單載入失敗，請稍後再試。';
            }
        }
    };

    const setView = (view) => {
        panel.dataset.view = view;
        // 手機寬度一次只顯示清單或對話；桌機兩欄並排。
        listPane.classList.toggle('max-sm:hidden', view === 'thread');
        threadPane.classList.toggle('max-sm:hidden', view !== 'thread');
    };

    const withoutTimes = (html) => html.replace(/(<time\b[^>]*>)[^<]*(<\/time>)/g, '$1$2');

    const isNearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;

    // 對話或附件頁二選一：附件頁隱藏留言串與輸入框。
    // 切到附件頁前記下對話的捲動位置（隱藏後瀏覽器會把捲動歸零），返回時還原；原本在最底就回到最底（含期間新來的留言）。
    const setAlbumView = (show) => {
        if (show && scroller.hidden === false) {
            state.savedScroll = { top: scroller.scrollTop, atBottom: isNearBottom() };
        }
        albumPane.hidden = !show;
        scroller.hidden = show;
        form.hidden = show;
        if (!show && state.savedScroll) {
            const { top, atBottom } = state.savedScroll;
            state.savedScroll = null;
            scroller.scrollTop = atBottom ? scroller.scrollHeight : top;
        }
    };

    // 有新附件時：數字更新、徽章短暫變色並顯示「有新附件」（同一張單的對話裡比較，換單不提示）。
    const noteAlbumCount = (id, total) => {
        const previous = state.albumCounts.get(id);
        state.albumCounts.set(id, total);
        albumCount.textContent = String(total);
        if (previous !== undefined && total > previous) {
            albumOpen.dataset.albumNew = '1';
            albumOpen.title = `有 ${total - previous} 個新附件`;
            window.clearTimeout(state.albumFlashTimer);
            state.albumFlashTimer = window.setTimeout(() => {
                delete albumOpen.dataset.albumNew;
                albumOpen.title = '';
            }, 4000);
        }
    };

    const applyThread = (data, { forceScroll }) => {
        threadNumber.textContent = `編號 ${data.number}`;
        threadStatus.textContent = data.status;
        threadTitle.textContent = data.title;
        threadTitle.title = data.title;
        threadDeleted.hidden = !data.deleted;
        pageLink.href = data.page_url;
        state.postUrl = data.post_url;
        state.uploadUrl = data.upload_url;
        state.maxFiles = data.max_files ?? DEFAULT_MAX_FILES;
        state.maxFileBytes = data.max_bytes ?? DEFAULT_MAX_FILE_BYTES;
        state.allowVideo = data.allow_video === true;
        const albumTotal = data.album_count ?? 0;
        noteAlbumCount(data.id, albumTotal);
        if (typeof data.album_html === 'string' && data.album_html !== state.lastAlbumHtml) {
            state.lastAlbumHtml = data.album_html;
            albumBody.innerHTML = data.album_html === '' ? '<p class="py-10 text-center text-sm text-slate-500" data-album-empty>這張單還沒有附件。</p>' : data.album_html;
        }
        if (draftsBox && typeof data.drafts_html === 'string') {
            const openId = data.id;
            renderMessageDrafts(draftsBox, data.drafts_html, {
                onChanged: () => {
                    loadThread(openId, { forceScroll: true });
                    loadList();
                },
            });
        }

        if (data.html !== state.lastThreadHtml && !isEditingMessage(thread)) {
            const stickToBottom = forceScroll || isNearBottom();
            if (state.lastThreadHtml !== '' && withoutTimes(data.html) === withoutTimes(state.lastThreadHtml)) {
                // 只有「幾分鐘前」變了：就地更新時間文字，不重建留言與縮圖。
                const fresh = document.createElement('template');
                fresh.innerHTML = data.html;
                const freshTimes = fresh.content.querySelectorAll('time');
                thread.querySelectorAll('time').forEach((time, index) => {
                    time.textContent = freshTimes[index]?.textContent ?? time.textContent;
                });
            } else {
                // 刷新時保留使用者展開的相簿與過去的處理說明。
                replaceKeepingOpen(thread, () => {
                    thread.innerHTML = data.html;
                });
            }
            state.lastThreadHtml = data.html;
            if (stickToBottom) {
                scroller.scrollTop = scroller.scrollHeight;
            }
        }

        // 開啟對話即標為已讀，清單與徽章先在本地歸零，下次刷新再以伺服器為準。
        // 同頁清單／看板上這張單的紅色未讀數字與上方未讀提示一併更新。
        if (!state.peek) {
            clearReportUnread(data.id);
        }

        const item = state.items.find((candidate) => candidate.id === data.id);
        if (item && state.peek) {
            renderList();
        } else if (item) {
            item.unread = 0;
            item.adjustment_updated = false;
            item.has_update = false;
            recountBadge();
            renderList();
        }
        syncPage();
    };

    const threadUrl = (id) => {
        const url = state.items.find((item) => item.id === id)?.thread_url
            ?? root.dataset.threadUrlTemplate.replace('__REPORT__', encodeURIComponent(id));

        return state.peek ? `${url}${url.includes('?') ? '&' : '?'}peek=1` : url;
    };

    const loadThread = async (id, { forceScroll = false } = {}) => {
        const requestId = ++state.threadRequest;
        try {
            const data = await fetchJson(threadUrl(id));
            if (requestId !== state.threadRequest || state.currentId !== id) {
                return;
            }
            applyThread(data, { forceScroll });
        } catch (error) {
            if (requestId !== state.threadRequest || state.currentId !== id) {
                return;
            }
            if (state.lastThreadHtml === '') {
                thread.replaceChildren(el('p', 'p-6 text-center text-sm text-slate-500', error.status === 404 ? '找不到這張回饋單，可能已被刪除。' : '對話載入失敗，請稍後再試。'));
            }
        }
    };

    const clearComposer = () => {
        draftsBox?.replaceChildren();
        delete draftsBox?.dataset.signature;
        form.reset();
        errorBox.hidden = true;
        errorBox.textContent = '';
    };

    const openThread = (id) => {
        if (!albumPane.hidden && state.albumFor !== id) {
            setAlbumView(false);
        }
        state.albumFor = id;
        if (state.currentId !== id) {
            clearComposer();
            state.lastThreadHtml = '';
            state.lastAlbumHtml = '';
            albumBody.replaceChildren();
            albumCount.textContent = '0';
            delete albumOpen.dataset.albumNew;
            thread.replaceChildren(el('p', 'p-6 text-center text-sm text-slate-500', '載入中…'));
            threadTitle.textContent = state.items.find((item) => item.id === id)?.title ?? '';
            const draft = state.failedDrafts.get(id);
            if (draft) {
                state.failedDrafts.delete(id);
                bodyInput.value = draft.body;
                showError(`上次送出失敗（${draft.message}），內容已填回，${draft.hadFiles ? '圖片／影片請重新選擇後' : ''}再送出一次。`);
            }
        }
        state.currentId = id;
        placeholder.hidden = true;
        threadView.hidden = false;
        setView('thread');
        // 點到的那張留在原位，先前開著的那張回到依規則的位置。
        state.items = reorder(state.items, id);
        renderList();
        loadThread(id, { forceScroll: true });
    };

    // 右側不留空白：兩欄並排時自動選第一張，清單空了就顯示「目前沒有回饋單」；手機一次只看一欄，不自動選（會在使用者沒看到時標已讀）。
    const selectFirst = ({ force = false } = {}) => {
        if (!isOpen() || !state.loaded || !window.matchMedia('(min-width: 640px)').matches) {
            return;
        }
        const target = autoSelectTarget(visibleItems(state.items, state.tab, search.value), {
            currentId: state.currentId,
            viewing: !threadView.hidden,
            force,
        });
        if (target.action === 'open') {
            openThread(target.id);
        } else if (target.action === 'empty') {
            clearComposer();
            state.currentId = null;
            state.lastThreadHtml = '';
            state.threadRequest += 1;
            threadView.hidden = true;
            placeholder.textContent = EMPTY_THREAD_TEXT;
            placeholder.hidden = false;
            renderList();
        }
    };

    // 偷看中的對話：使用者在右側對話區真的操作（滾輪、點擊、按鍵、聚焦）才標已讀。
    const confirmRead = () => {
        if (!state.peek) {
            return;
        }
        state.peek = false;
        if (state.currentId !== null && !threadView.hidden) {
            loadThread(state.currentId);
        }
    };

    ['wheel', 'touchmove', 'pointerdown', 'keydown', 'focusin'].forEach((type) => {
        threadPane.addEventListener(type, confirmRead, { passive: true });
    });

    document.addEventListener('feedback:messages-changed', () => {
        if (isOpen() && state.currentId !== null) {
            loadThread(state.currentId);
            loadList();
        }
    });

    albumOpen.addEventListener('click', () => setAlbumView(true));
    albumBack.addEventListener('click', () => setAlbumView(false));

    const showList = () => {
        setView('list');
        if (window.matchMedia('(max-width: 639px)').matches) {
            state.currentId = null;
            state.lastThreadHtml = '';
            threadView.hidden = true;
            placeholder.hidden = false;
        }
        state.items = reorder(state.items);
        renderList();
        search.focus({ preventScroll: true });
    };

    const openPanel = ({ autoSelect = true } = {}) => {
        if (isOpen()) {
            return;
        }
        panel.hidden = false;
        launcher.setAttribute('aria-expanded', 'true');
        document.body.classList.add('max-sm:overflow-hidden');
        state.items = reorder(state.items, null);
        renderList();
        if (autoSelect) {
            selectFirst();
        }
        loadList();
        // 關掉前開著的那張對話：重開時立刻刷新並標為已讀，不等下一次輪詢。
        if (state.currentId !== null && !threadView.hidden) {
            loadThread(state.currentId);
        }
    };

    const closePanel = () => {
        panel.hidden = true;
        launcher.setAttribute('aria-expanded', 'false');
        document.body.classList.remove('max-sm:overflow-hidden');
        launcher.focus({ preventScroll: true });
    };

    // 手動收合（關閉鈕、啟動鈕、Esc）：同一次瀏覽不再自動展開。
    const dismissPanel = () => {
        rememberDismissed(sessionStorageOrNull());
        closePanel();
    };

    tabButtons.forEach((button) => {
        button.addEventListener('click', () => {
            state.peek = false;
            state.tabChosen = true;
            state.tab = ['developer', 'client', 'completed'].includes(button.dataset.chatTab) ? button.dataset.chatTab : 'developer';
            renderList();
            selectFirst({ force: true });
        });
    });

    launcher.addEventListener('click', () => {
        if (isOpen()) {
            dismissPanel();

            return;
        }
        state.peek = false;
        openPanel();
        if (state.currentId === null) {
            setView('list');
            search.focus({ preventScroll: true });
        }
    });

    $('[data-chat-close]').addEventListener('click', dismissPanel);
    $('[data-chat-back]').addEventListener('click', showList);
    search.addEventListener('input', () => {
        state.peek = false;
        renderList();
        selectFirst({ force: true });
    });

    list.addEventListener('click', (event) => {
        const button = event.target.closest('[data-chat-item]');
        if (button) {
            state.peek = false;
            openThread(button.dataset.chatItem);
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && isOpen() && !document.querySelector('dialog[open]')) {
            dismissPanel();
        }
    });

    // 清單／看板上的「新留言 N」「留言 N」「有新回覆」與詳情視窗的「開啟對話」。
    document.addEventListener('click', (event) => {
        const opener = event.target.closest('[data-chat-open]');
        if (!opener) {
            return;
        }
        event.preventDefault();
        opener.closest('dialog')?.close();
        state.peek = false;
        openPanel({ autoSelect: false });
        openThread(opener.dataset.chatOpen);
    });

    // 清單／看板的詳細視窗載入留言後（伺服器已標為已讀）：本地歸零並同步整頁；面板還沒這張的資料就向伺服器重取。
    document.addEventListener('feedback:report-read', (event) => {
        const item = state.items.find((candidate) => candidate.id === event.detail?.id);
        if (!item) {
            loadList();

            return;
        }
        if (item.unread > 0 || item.adjustment_updated || item.has_update) {
            item.unread = 0;
            item.adjustment_updated = false;
            item.has_update = false;
            recountBadge();
            if (isOpen()) {
                renderList();
            }
        }
        syncPage();
    });

    const showError = (message) => {
        errorBox.textContent = message;
        errorBox.hidden = false;
    };

    // 與伺服器同一份規則（src/shared/attachment-rules.ts）：圖片每張 10 MB、mp4 影片每支 50 MB、最多 5 個檔。
    const validateFiles = () => fileProblem(Array.from(fileInput.files), { maxFiles: state.maxFiles, maxImageBytes: state.maxFileBytes, allowVideo: state.allowVideo === true });

    // 按「附件」選檔與拖進輸入區走同一套檢查與預覽（client/attachment-composer.js）；上限等伺服器回應才知道，所以每次檢查才取。
    bindAttachmentComposer(fileInput, () => ({ maxFiles: state.maxFiles, maxImageBytes: state.maxFileBytes, allowVideo: state.allowVideo === true }));

    const send = async () => {
        if (!state.postUrl || sendButton.disabled) {
            return;
        }
        if (bodyInput.value.trim() === '') {
            showError('請輸入留言內容。');
            bodyInput.focus();

            return;
        }
        const problem = validateFiles();
        if (problem) {
            showError(problem);

            return;
        }

        // 上傳要逐張等待，期間使用者可能切到別張對話；這次送出一律用開始時那張單的網址。
        const id = state.currentId;
        const postUrl = state.postUrl;
        const uploadUrl = state.uploadUrl;
        const stillHere = () => state.currentId === id;
        const body = bodyInput.value;
        const hadFiles = fileInput.files.length > 0;
        const fail = (message) => {
            if (stillHere()) {
                showError(message);
            } else {
                // 已切到別張：輸入框已清空，先把內文存起來，回到這張時填回並說明。
                state.failedDrafts.set(id, { body, message: message.replace(/。$/, ''), hadFiles });
            }
        };
        sendButton.disabled = true;
        sendButton.textContent = '送出中…';
        errorBox.hidden = true;

        const readError = async (response, fallback) => {
            const data = await response.json().catch(() => ({}));
            if (response.status === 422) {
                return data.message ?? Object.values(data.errors ?? {})[0]?.[0] ?? '留言內容有誤，請檢查後再送出。';
            }
            if (response.status === 413) {
                return '圖片／影片太大，請縮小或減少檔案數後再試。';
            }
            if (response.status === 429) {
                return '送出太頻繁，請稍候再試。';
            }
            if (response.status === 403 && data.message) {
                return data.message;
            }
            return fallback;
        };

        try {
            const params = new URLSearchParams();
            params.set('body', body);
            const files = Array.from(fileInput.files);
            for (const [index, file] of files.entries()) {
                sendButton.textContent = `上傳圖片／影片 ${index}/${files.length}…`;
                const upload = await fetch(uploadUrl, {
                    method: 'PUT',
                    body: file,
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': file.type || 'application/octet-stream',
                        'X-Filename': encodeURIComponent(file.name),
                    },
                    credentials: 'same-origin',
                });
                const result = await upload.clone().json().catch(() => ({}));
                if (!upload.ok || !result.id) {
                    fail(result.message ? `「${file.name}」${result.message}` : await readError(upload, '圖片／影片上傳失敗，請稍後再試。'));

                    return;
                }
                params.append('upload_ids[]', result.id);
            }
            sendButton.textContent = '送出中…';

            const response = await fetch(postUrl, {
                method: 'POST',
                body: params,
                headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                credentials: 'same-origin',
            });

            if (response.ok) {
                // 已切到別張時，輸入框屬於那張單，不清掉。
                if (stillHere()) {
                    clearComposer();
                    await loadThread(id, { forceScroll: true });
                }
                loadList();

                return;
            }

            fail(await readError(response, '送出失敗，請稍後再試。'));
        } catch {
            fail('網路連線失敗，留言尚未送出。');
        } finally {
            sendButton.disabled = false;
            sendButton.textContent = '送出';
        }
    };

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        send();
    });

    bodyInput.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            send();
        }
    });

    // 面板開著：對話每 5 秒、清單每 10 秒刷新；關著：只每 60 秒更新右下角未讀數。分頁在背景時不刷新。
    window.setInterval(() => {
        if (document.hidden) {
            return;
        }
        if (isOpen() && state.currentId !== null && !threadView.hidden) {
            loadThread(state.currentId);
        }
        const listInterval = isOpen() ? LIST_POLL_OPEN_MS : LIST_POLL_CLOSED_MS;
        if (Date.now() - state.lastListFetch >= listInterval) {
            loadList();
        }
    }, THREAD_POLL_MS);

    document.addEventListener('visibilitychange', () => {
        if (!document.hidden && Date.now() - state.lastListFetch >= THREAD_POLL_MS) {
            loadList();
        }
    });

    loadList();
}
