import React, { useEffect, useRef } from 'react';
import { Loader2, ChevronDown } from 'lucide-react';

/**
 * Shared bottom auto-load (IntersectionObserver) + manual "더 보기" button footer.
 */
const LoadMoreFooter = ({
    hasMore,
    loadingMore = false,
    onLoadMore,
    loadedCount = 0,
    label = '더 보기',
}) => {
    const sentinelRef = useRef(null);
    const onLoadMoreRef = useRef(onLoadMore);
    onLoadMoreRef.current = onLoadMore;

    useEffect(() => {
        const el = sentinelRef.current;
        if (!el || !hasMore || loadingMore) return;

        let triggered = false;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries[0]?.isIntersecting && !triggered) {
                    triggered = true;
                    onLoadMoreRef.current?.();
                }
            },
            { rootMargin: '200px' }
        );
        observer.observe(el);
        return () => observer.disconnect();
    }, [hasMore, loadingMore, loadedCount]);

    if (!hasMore && loadedCount < 50) {
        return null;
    }

    return (
        <div ref={sentinelRef} className="py-4 px-4 flex flex-col items-center justify-center gap-2 border-t border-gray-700/60">
            {hasMore ? (
                <button
                    type="button"
                    disabled={loadingMore}
                    onClick={() => onLoadMoreRef.current?.()}
                    className="inline-flex items-center gap-2 px-5 py-2 rounded-lg bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-600 text-sm font-medium transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
                >
                    {loadingMore ? (
                        <>
                            <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                            <span>불러오는 중...</span>
                        </>
                    ) : (
                        <>
                            <ChevronDown className="w-4 h-4 text-blue-400" />
                            <span>{`${label} (현재 ${loadedCount.toLocaleString()}건 표시)`}</span>
                        </>
                    )}
                </button>
            ) : (
                <span className="text-xs text-gray-500">
                    {`전체 ${loadedCount.toLocaleString()}건을 모두 불러왔습니다.`}
                </span>
            )}
        </div>
    );
};

export default LoadMoreFooter;
