import { useEffect, useRef } from 'react';

const EVENT_NAMES = [
    'approval_updated',
    'production_updated',
    'inventory_updated',
    'attendance_updated',
];

let sharedES = null;
let retryTimer = null;
let retryCount = 0;
let subscriberCount = 0;
const listeners = new Set();

function closeSharedES() {
    if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
    }
    if (sharedES) {
        sharedES.close();
        sharedES = null;
    }
}

function ensureSharedES() {
    if (sharedES || subscriberCount <= 0) return;

    const es = new EventSource('/api/v1/events/stream');

    es.addEventListener('connected', () => {
        console.log('[SSE] 연결 성공');
        retryCount = 0;
    });

    EVENT_NAMES.forEach((eventName) => {
        es.addEventListener(eventName, (e) => {
            let data = {};
            try {
                data = JSON.parse(e.data || '{}');
            } catch {
                data = {};
            }
            listeners.forEach((cbRef) => {
                try {
                    cbRef.current?.(eventName, data);
                } catch (err) {
                    console.error('[SSE] listener error:', err);
                }
            });
        });
    });

    es.addEventListener('ping', () => {});

    es.onerror = () => {
        es.close();
        if (sharedES === es) {
            sharedES = null;
        }
        if (subscriberCount <= 0) return;
        const delay = Math.min(3000 * Math.pow(2, retryCount), 30000);
        retryCount += 1;
        console.log(`[SSE] 연결 오류. ${delay / 1000}초 후 재연결...`);
        retryTimer = setTimeout(() => {
            retryTimer = null;
            ensureSharedES();
        }, delay);
    };

    sharedES = es;
}

/**
 * SSE (Server-Sent Events) 구독 훅 (싱글톤 EventSource 공유)
 *
 * 여러 컴포넌트가 동시에 구독해도 단일 EventSource 연결만 유지합니다.
 *
 * @param {function} onEvent - (eventName: string, data: object) => void
 * @param {object} options
 * @param {boolean} options.enabled - SSE 연결 활성화 여부 (기본값: true)
 */
export function useSSE(onEvent, { enabled = true } = {}) {
    const onEventRef = useRef(onEvent);

    useEffect(() => {
        onEventRef.current = onEvent;
    }, [onEvent]);

    useEffect(() => {
        if (!enabled) return undefined;

        listeners.add(onEventRef);
        subscriberCount += 1;
        ensureSharedES();

        return () => {
            listeners.delete(onEventRef);
            subscriberCount = Math.max(0, subscriberCount - 1);
            if (subscriberCount === 0) {
                retryCount = 0;
                closeSharedES();
            }
        };
    }, [enabled]);
}

export default useSSE;
