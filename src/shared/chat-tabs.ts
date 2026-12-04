import { TAB_LABELS, WAITING_STATUS, type WaitingSide } from './status';

/**
 * 右下角對話面板的「待處理／待回覆／已完成」三個頁籤（與清單相同：new／needs_input／completed）與自動展開規則（純邏輯；DOM 在 client/chat-panel.js）。
 * 未回覆＝單未完成，且對方最後發言、自己還沒回（伺服器端算好的 awaiting_reply）；待審留言草稿不算回覆，
 * 團隊端還有沒送出的草稿時也算未回覆（伺服器端加上去，面板自動彈出並打開第一張有草稿的單）。
 */
export const CHAT_TABS = ['developer', 'client', 'completed'] as const satisfies readonly WaitingSide[];
export type ChatTab = WaitingSide;

/** 頁籤名稱沿用清單的固定名稱。 */
export const CHAT_TAB_LABELS = TAB_LABELS;

/** 清單 JSON 的 status_key（資料庫狀態值）對應頁籤；沒有或不認得的當待處理。 */
export function tabOfStatus(statusKey: string | undefined): ChatTab {
    return CHAT_TABS.find((tab) => WAITING_STATUS[tab] === statusKey) ?? 'developer';
}

/** 手動收合後記在 sessionStorage，同一次瀏覽不再自動展開。 */
export const CHAT_DISMISSED_KEY = 'feedback-chat-dismissed';

/** The part of Web Storage used here (no DOM lib in the Worker build). */
export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/**
 * 對方最後發言：看正式留言的最後一則作者；沒有留言時以開單的一方當最後發言者（客戶或公開回報開的單
 * 算客戶方，團隊開的算團隊方）。團隊端看「客戶最後發言」，客戶端看「團隊最後發言」。已完成的單不算。
 */
export function isAwaitingReply(status: string, latestAuthor: 'reporter' | 'owner' | 'agent' | null, creatorType: string, isOwner: boolean): boolean {
    if (status === 'completed') {
        return false;
    }
    const clientSpokeLast = latestAuthor !== null ? latestAuthor === 'reporter' : creatorType === 'client' || creatorType === 'public';
    return isOwner ? clientSpokeLast : !clientSpokeLast;
}

export function filterByTab<T extends { status_key?: string }>(items: T[], tab: ChatTab): T[] {
    return items.filter((item) => tabOfStatus(item.status_key) === tab);
}

export function chatTabCounts(items: Array<{ status_key?: string }>): Record<ChatTab, number> {
    const counts: Record<ChatTab, number> = { developer: 0, client: 0, completed: 0 };
    for (const item of items) {
        counts[tabOfStatus(item.status_key)] += 1;
    }
    return counts;
}

/**
 * 第一次打開預設的頁籤。團隊端：待處理有單就開待處理，否則開待回覆（待回覆也 0 時仍開待回覆）；
 * 客戶端：客戶該動手的是待回覆，有單就開待回覆，否則開待處理。
 */
export function defaultChatTab(items: Array<{ status_key?: string }>, isOwner: boolean): ChatTab {
    const counts = chatTabCounts(items);
    if (isOwner) {
        return counts.developer > 0 ? 'developer' : 'client';
    }
    return counts.client > 0 ? 'client' : 'developer';
}

/** 有未回覆、且這次瀏覽沒有手動收合過，就自動展開；sessionStorage 不能用時當作沒收合過。 */
export function shouldAutoOpen(awaitingTotal: number, storage: StorageLike | null | undefined): boolean {
    if (awaitingTotal <= 0) {
        return false;
    }
    try {
        return storage?.getItem(CHAT_DISMISSED_KEY) !== '1';
    } catch {
        return true;
    }
}

export function rememberDismissed(storage: StorageLike | null | undefined): void {
    try {
        storage?.setItem(CHAT_DISMISSED_KEY, '1');
    } catch {
        // 私密視窗或封鎖網站資料時寫不進去，只是下次重新整理會再自動展開。
    }
}

/** window.sessionStorage itself can throw (blocked site data); null then. */
export function sessionStorageOrNull(): StorageLike | null {
    try {
        return (globalThis as { sessionStorage?: StorageLike }).sessionStorage ?? null;
    } catch {
        return null;
    }
}

/** 目前頁籤＋搜尋關鍵字篩出來的清單（面板畫出來的就是這份，自動選第一張也看這份）。 */
export function visibleItems<T extends { status_key?: string; title: string; number: number }>(items: T[], tab: ChatTab, keyword = ''): T[] {
    const needle = keyword.trim().toLowerCase();
    const tabItems = filterByTab(items, tab);
    if (needle === '') {
        return tabItems;
    }
    return tabItems.filter((item) => item.title.toLowerCase().includes(needle) || String(item.number) === needle.replace(/^#/, ''));
}

export type AutoSelect = { action: 'keep' } | { action: 'open'; id: string } | { action: 'empty' };

/**
 * 面板兩欄並排時右側不留空白：清單是空的就顯示「目前沒有回饋單」，否則選中第一張。
 * force＝使用者剛切頁籤或改搜尋，一律改選第一張；否則已經在看某張對話就不動它。
 */
export function autoSelectTarget(items: Array<{ id: string }>, { currentId = null, viewing = false, force = false }: { currentId?: string | null; viewing?: boolean; force?: boolean } = {}): AutoSelect {
    if (items.length === 0) {
        return { action: 'empty' };
    }
    if (viewing && currentId !== null && (!force || items[0].id === currentId)) {
        return { action: 'keep' };
    }
    return { action: 'open', id: items[0].id };
}

export const EMPTY_THREAD_TEXT = '目前沒有回饋單';
