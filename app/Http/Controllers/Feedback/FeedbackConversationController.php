<?php

namespace App\Http\Controllers\Feedback;

use App\Enums\FeedbackAuthorType;
use App\Enums\FeedbackCreatorType;
use App\Enums\FeedbackReportStatus;
use App\Http\Controllers\Controller;
use App\Models\FeedbackMessage;
use App\Models\FeedbackProject;
use App\Models\FeedbackReport;
use App\Support\FeedbackAccess;
use App\Support\FeedbackAlbum;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\Blade;
use Illuminate\Support\Str;

/**
 * 右下角留言對話面板：列出可看的回饋單對話、開啟單一張的留言。
 * 只給已登入專案的開發者與客戶；私密網址回報者與公開回報者沒有這個面板。
 */
class FeedbackConversationController extends Controller
{
    private const PREVIEW_LENGTH = 60;

    public function index(FeedbackProject $feedbackProject, FeedbackAccess $access): JsonResponse
    {
        $this->ensureCanManage($feedbackProject, $access);
        $isOwner = $access->isOwner($feedbackProject);
        $viewer = $access->clientViewer($feedbackProject);

        $latestMessage = fn (string $column) => FeedbackMessage::query()
            ->select($column)
            ->whereColumn('feedback_messages.feedback_report_id', 'feedback_reports.id')
            ->orderByDesc('created_at')
            ->orderByDesc('id')
            ->limit(1);

        // 一次查詢取回整個專案的單與留言統計；編號依建立時間排，所以先取全部（客戶端含已刪除）再過濾。
        $reports = $feedbackProject->feedbackReports()
            ->select([
                'id', 'feedback_project_id', 'public_id', 'title', 'status', 'creator_type', 'creator_developer_id',
                'creator_client_account_id', 'creator_agent', 'reporter_name', 'created_at', 'client_deleted_at', 'owner_last_read_at', 'client_last_read_at', 'adjustment_updated_at',
            ])
            ->when(! $isOwner, fn ($query) => $query->createdByClient())
            ->when(
                $isOwner,
                fn ($query) => $query->withOwnerMessageStats(),
                fn ($query) => $query->withClientNewReplyCount($viewer)
                    ->withCount('feedbackMessages')
                    ->withMax('feedbackMessages as latest_message_at', 'created_at'),
            )
            ->addSelect([
                'latest_message_body' => $latestMessage('body'),
                'latest_message_author' => $latestMessage('author_type'),
            ])
            ->with(['creatorDeveloper', 'creatorClientAccount', 'feedbackProject'])
            ->orderByDesc('created_at')
            ->orderByDesc('id')
            ->get();

        $items = $reports
            ->values()
            ->map(fn (FeedbackReport $report, int $index): array => $this->listItem($feedbackProject, $report, $index + 1, $isOwner))
            // 客戶刪除的單只留紀錄，兩端對話面板都不列；編號仍依全部單計算，所以取完再過濾。
            ->reject(fn (array $item): bool => $item['deleted'])
            ->sort(fn (array $a, array $b): int => $this->sortKey($b) <=> $this->sortKey($a))
            ->values();

        return response()->json([
            'items' => $items->all(),
            'unread_total' => $items->sum('unread'),
            'awaiting_total' => $items->where('awaiting_reply', true)->count(),
            ...($isOwner ? ['drafts_total' => $items->sum('drafts_count')] : []),
        ]);
    }

    public function show(Request $request, FeedbackProject $feedbackProject, FeedbackReport $feedbackReport, FeedbackAccess $access): JsonResponse
    {
        $this->ensureCanManage($feedbackProject, $access);
        abort_unless($feedbackReport->feedback_project_id === $feedbackProject->id, 404);
        $access->ensureReportVisible($feedbackReport);

        $isOwner = $access->isOwner($feedbackProject);
        $viewer = $access->clientViewer($feedbackProject);

        // 開啟對話（與面板開著時的定時刷新）就算讀過，與回饋單頁的留言刷新一致。
        // 例外：客戶端面板自動彈出時只「偷看」第一張（peek=1），使用者還沒操作前不標已讀，免得漏看新留言；團隊端照常標已讀。
        if ($isOwner) {
            $feedbackReport->markReadByOwner();
        } elseif (! $request->boolean('peek')) {
            $feedbackReport->markReadByClient($viewer);
        }

        $feedbackReport->load(['feedbackMessages.feedbackAttachments', 'feedbackMessages.authorClientAccount', 'feedbackMessages.authorDeveloper', 'adjustmentAttachments']);

        // 待審留言只給開發團隊：客戶端的回應連 drafts 這個欄位都沒有。
        $drafts = $isOwner ? ['drafts_html' => $this->draftsHtml($feedbackProject, $feedbackReport)] : [];

        $albumItems = app(FeedbackAlbum::class)->items($feedbackReport, $isOwner);

        return response()->json([
            ...$drafts,
            // 附件（相簿）：詳情視窗放在說明下方，面板放在標題列相簿鈕切出的附件頁；草稿附件只在團隊端的清單裡。
            'album_count' => $albumItems->count(),
            'album_html' => $albumItems->isEmpty() ? '' : view('feedback.reports._album', [
                'project' => $feedbackProject,
                'report' => $feedbackReport,
                'viewerIsOwner' => $isOwner,
                'albumItems' => $albumItems,
            ])->render(),
            'id' => $feedbackReport->public_id,
            'number' => $feedbackReport->sequenceNumber(clientCreatedOnly: ! $isOwner),
            'title' => $feedbackReport->title,
            'status' => $feedbackReport->displayStatusLabel($feedbackProject),
            'status_value' => $feedbackReport->status->value,
            'deleted' => $feedbackReport->isDeletedByClient(),
            // 詳情視窗右側窄欄（狀態、時間、完成鈕）與清單上的狀態標籤，隨對話一起更新。
            'side_html' => view('feedback.reports._detail-side', [
                'project' => $feedbackProject,
                'report' => $feedbackReport,
                'isOwner' => $isOwner,
                'context' => 'dialog',
            ])->render(),
            'status_badge_html' => Blade::render('<x-feedback.status-badge :status="$status" :$project :$deleted data-report-status-badge="{{ $id }}" />', ['status' => $feedbackReport->status, 'project' => $feedbackProject, 'deleted' => $feedbackReport->isDeletedByClient(), 'id' => $feedbackReport->public_id]),
            'page_url' => route('feedback.reports.show', [$feedbackProject, $feedbackReport]),
            'post_url' => route('feedback.messages.store', [$feedbackProject, $feedbackReport]),
            'html' => view('feedback.reports._conversation', [
                'project' => $feedbackProject,
                'report' => $feedbackReport,
                'viewerIsOwner' => $isOwner,
            ])->render(),
        ]);
    }

    /**
     * 待審留言的畫面（單頁、詳情視窗、面板共用同一份 feedback.reports._drafts），沒有草稿時是空字串。
     */
    private function draftsHtml(FeedbackProject $project, FeedbackReport $report): string
    {
        $drafts = $report->messageDrafts()
            ->with(['authorDeveloper', 'replacesMessage'])
            ->orderBy('id')
            ->get();

        return $drafts->isEmpty() ? '' : view('feedback.reports._drafts', [
            'project' => $project,
            'report' => $report,
            'drafts' => $drafts,
            'anchor' => false,
        ])->render();
    }

    /**
     * 對話清單排序，與問題清單、看板的預設排序同一套規則（FeedbackReport::conversationSortKey）。
     *
     * @param  array{unread: int, messages_count: int, latest_at: string|null, created_at: string, number: int}  $item
     * @return array{0: int, 1: int, 2: int}
     */
    private function sortKey(array $item): array
    {
        return FeedbackReport::conversationSortKey($item['unread'], $item['messages_count'], $item['latest_at'], $item['created_at'], $item['number']);
    }

    /**
     * @return array{id: string, number: int, title: string, status: string, status_key: string, deleted: bool, preview: string|null, preview_is_mine: bool, latest_at: string|null, latest_label: string|null, created_at: string, unread: int, adjustment_updated: bool, has_update: bool, awaiting_reply: bool, messages_count: int, creator: string, thread_url: string, page_url: string}
     */
    private function listItem(FeedbackProject $project, FeedbackReport $report, int $number, bool $isOwner): array
    {
        // 與清單、看板上留言按鈕的紅色數字相同，只算對方的新留言；客戶端的調整重點更新另用 adjustment_updated 標示，不算未讀。
        $unread = $report->unreadCountFor($isOwner);
        $adjustmentUpdated = ! $isOwner && $report->adjustmentIsNewForClient();
        $latestAt = $report->latest_message_at;
        $latestAuthor = FeedbackAuthorType::tryFrom((string) $report->latest_message_author);

        return [
            'id' => $report->public_id,
            'number' => $number,
            'title' => $report->title,
            'status' => $report->displayStatusLabel($project),
            'status_key' => $report->status->value,
            'deleted' => $report->isDeletedByClient(),
            'preview' => $report->latest_message_body !== null
                ? Str::limit(Str::squish((string) $report->latest_message_body), self::PREVIEW_LENGTH)
                : null,
            'preview_is_mine' => $latestAuthor !== null && ($latestAuthor !== FeedbackAuthorType::Reporter) === $isOwner,
            'latest_at' => $latestAt?->toIso8601String(),
            'latest_label' => $latestAt !== null ? $this->shortTime($latestAt) : null,
            'created_at' => $report->created_at->toIso8601String(),
            'unread' => $unread,
            'adjustment_updated' => $adjustmentUpdated,
            'has_update' => $unread > 0 || $adjustmentUpdated,
            // 團隊端還有沒送出的待審留言也算未回覆（面板會彈出提醒）；客戶端不看草稿。
            'awaiting_reply' => $this->isAwaitingReply($report, $latestAuthor, $isOwner)
                || ($isOwner && (int) ($report->message_drafts_count ?? 0) > 0),
            // 待審留言數只給開發團隊（withOwnerMessageStats 帶出）；客戶端沒有這個欄位。
            ...($isOwner ? ['drafts_count' => (int) ($report->message_drafts_count ?? 0)] : []),
            'messages_count' => (int) $report->feedback_messages_count,
            'creator' => $report->creatorLabel(),
            'thread_url' => route('feedback.conversations.show', [$project, $report]),
            'page_url' => route('feedback.reports.show', [$project, $report]),
        ];
    }

    /**
     * 「未回覆」：對方最後發言、自己還沒回。沒有留言時以開單的一方當最後發言者；已完成的單不算。
     * 只看正式留言，待審留言（草稿）不算回覆。
     */
    private function isAwaitingReply(FeedbackReport $report, ?FeedbackAuthorType $latestAuthor, bool $isOwner): bool
    {
        if ($report->status === FeedbackReportStatus::Completed) {
            return false;
        }

        $clientSpokeLast = $latestAuthor !== null
            ? $latestAuthor === FeedbackAuthorType::Reporter
            : in_array($report->creator_type, [FeedbackCreatorType::Client, FeedbackCreatorType::Public], true);

        return $isOwner ? $clientSpokeLast : ! $clientSpokeLast;
    }

    /**
     * 清單右側的時間：今天顯示時分，今年顯示月日，更早顯示年月日（台北時間）。
     */
    private function shortTime(Carbon $at): string
    {
        $local = $at->copy()->timezone('Asia/Taipei');
        $today = now()->timezone('Asia/Taipei');

        return match (true) {
            $local->isSameDay($today) => $local->format('H:i'),
            $local->isSameYear($today) => $local->format('n/j'),
            default => $local->format('Y/n/j'),
        };
    }

    private function ensureCanManage(FeedbackProject $project, FeedbackAccess $access): void
    {
        if (! $access->canManage($project)) {
            $access->deny($project);
        }
    }
}
