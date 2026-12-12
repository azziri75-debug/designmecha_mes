import { useEffect, useRef } from 'react';

const activeOverlays = [];
let suppressNextPopCount = 0;
let lastOverlayPopAt = 0;
let lastProgrammaticPopAt = 0;
let listenerAttached = false;

function onCapturePopState() {
    if (suppressNextPopCount > 0) {
        suppressNextPopCount -= 1;
        lastProgrammaticPopAt = Date.now();
        return;
    }
    if (activeOverlays.length > 0) {
        const top = activeOverlays[activeOverlays.length - 1];
        if (window.history.state?.__mesOverlayId !== top.id) {
            activeOverlays.pop();
            lastOverlayPopAt = Date.now();
            top.closedByPop = true;
            top.onClose();
        }
    }
}

function ensureListener() {
    if (!listenerAttached && typeof window !== 'undefined') {
        window.addEventListener('popstate', onCapturePopState, true);
        listenerAttached = true;
    }
}

export function wasOverlayJustPopped(windowMs = 120) {
    return Date.now() - lastOverlayPopAt < windowMs;
}

export function markProgrammaticPop() {
    ensureListener();
    suppressNextPopCount += 1;
    lastProgrammaticPopAt = Date.now();
}

export function wasProgrammaticPop(windowMs = 200) {
    return Date.now() - lastProgrammaticPopAt < windowMs;
}

export function hasActiveOverlay() {
    return activeOverlays.length > 0;
}

export function shouldReplaceExitGuard() {
    return typeof window !== 'undefined' && Boolean(window.history.state?.__mesExitGuard);
}

export function useOverlayBack(isOpen, onClose, id) {
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!isOpen || typeof window === 'undefined') return undefined;

        ensureListener();
        const entry = {
            id,
            onClose: () => onCloseRef.current?.(),
            closedByPop: false,
        };
        activeOverlays.push(entry);

        const prevState = (window.history.state && typeof window.history.state === 'object')
            ? window.history.state
            : {};
        window.history.pushState(
            { ...prevState, __mesOverlayId: id },
            '',
            window.location.href
        );

        return () => {
            const idx = activeOverlays.lastIndexOf(entry);
            if (idx !== -1) {
                activeOverlays.splice(idx, 1);
            }
            if (!entry.closedByPop && window.history.state?.__mesOverlayId === id) {
                suppressNextPopCount += 1;
                window.history.back();
            }
        };
    }, [isOpen, id]);
}

export default useOverlayBack;
