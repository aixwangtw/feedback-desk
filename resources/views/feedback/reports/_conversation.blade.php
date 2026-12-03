{{-- 對話面板開啟單一張單的內容：開單內容（建立者、時間、說明全文，老師／業主開的單不會只剩標題）＋過去的處理說明（舊調整重點，唯讀、收合，有內容才顯示）＋活動時間軸（相簿不在對話串裡，見 _album）。 --}}
{{-- 開單內容：面板只有標題列，說明放在對話最上面；文字與單頁、詳情視窗同一套 FeedbackRichText。 --}}
@php
    $viewerIsOwner ??= app(\App\Support\FeedbackAccess::class)->isOwner($project);
    $panelAttachments = app(\App\Support\FeedbackAlbum::class)->items($report, $viewerIsOwner);
@endphp
<section class="mb-4 rounded-xl border border-slate-200 bg-white px-3.5 py-3 text-sm leading-6 text-slate-800 shadow-sm" aria-label="開單內容" data-chat-report-description>
    <p class="mb-1.5 flex flex-wrap items-baseline gap-x-2 text-xs">
        <span class="font-semibold text-slate-700">開單內容</span>
        <span class="text-slate-500" data-chat-report-creator>{{ $report->creatorLabel() }}</span>
        <x-feedback.time :at="$report->created_at" relative class="text-slate-500" />
    </p>
    <div class="break-words">{{ \App\Support\FeedbackRichText::render($report->description, compact: true) }}</div>
    {{-- 全部附件（原始附件＋每則留言的圖片與影片；草稿附件只有團隊看得到），不收合；網址沿用既有附件路由，權限照原本。 --}}
    @if ($panelAttachments->isNotEmpty())
        <div class="mt-3 border-t border-slate-100 pt-2.5" data-chat-report-attachments>
            <p class="mb-1.5 text-xs font-semibold text-slate-700">附件（{{ $panelAttachments->count() }}）</p>
            <ul class="grid gap-2">
                @foreach ($panelAttachments as $item)
                    <li class="flex min-w-0 items-center gap-2.5" data-chat-report-attachment>
                        <a href="{{ $item['url'] }}" target="_blank" rel="noreferrer" class="block size-12 shrink-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-600" data-lightbox-trigger data-lightbox-alt="{{ $item['name'] }}" title="{{ $item['is_video'] ? '影片：在新分頁開啟' : '放大預覽' }}">
                            <x-feedback.attachment-media :src="$item['url']" :name="$item['name']" :video="$item['is_video']" class="size-full object-cover" />
                        </a>
                        <div class="min-w-0 flex-1 text-xs leading-4">
                            <a href="{{ $item['url'] }}" target="_blank" rel="noreferrer" class="font-semibold text-teal-800 [overflow-wrap:anywhere] hover:underline">{{ $item['name'] }}</a>
                            <p class="text-slate-500 [overflow-wrap:anywhere]">{{ $item['source'] }}@if ($item['kind'] === 'draft')（只有{{ $project->ownerRole() }}看得到）@endif</p>
                        </div>
                    </li>
                @endforeach
            </ul>
        </div>
    @endif
</section>

@if ($report->hasAdjustment())
    <details class="mb-4 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" data-chat-adjustment data-keep-open="past-notes">
        <summary class="cursor-pointer font-semibold text-slate-700">過去的處理說明</summary>
        <div class="mt-2">
            @include('feedback.reports._adjustment', ['project' => $project, 'report' => $report, 'compact' => true, 'showHeading' => false])
        </div>
    </details>
@endif

@include('feedback.reports._thread', ['project' => $project, 'report' => $report, 'viewerIsOwner' => $viewerIsOwner, 'compact' => true])
