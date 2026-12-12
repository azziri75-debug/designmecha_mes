/**
 * 모바일 메뉴/마스터 데이터용 경량 메모리 SWR 캐시
 * 탭 전환 시 이전 데이터를 즉시 표시하고 TTL 만료 시 백그라운드 갱신합니다.
 */
const cacheStore = new Map();

export const MASTER_TTL_MS = 5 * 60 * 1000; // 5분 (사업부, 거래처, 직원 등 마스터 데이터)
export const LIST_TTL_MS = 45 * 1000;     // 45초 (목록 데이터)

export function getCached(key, ttlMs = LIST_TTL_MS) {
    const entry = cacheStore.get(key);
    if (!entry) return null;
    const age = Date.now() - entry.updatedAt;
    return {
        data: entry.data,
        fresh: age < ttlMs,
        updatedAt: entry.updatedAt,
    };
}

export function setCached(key, data) {
    cacheStore.set(key, {
        data,
        updatedAt: Date.now(),
    });
}

export function invalidateCache(prefix) {
    if (!prefix) return;
    for (const key of cacheStore.keys()) {
        if (key === prefix || key.startsWith(prefix)) {
            cacheStore.delete(key);
        }
    }
}

export function clearCache() {
    cacheStore.clear();
}
