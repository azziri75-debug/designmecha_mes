/**
 * 모바일 햅틱(진동) 피드백 유틸리티
 * - Android Chrome / Samsung Internet / PWA: navigator.vibrate() 패턴 지원
 * - iOS 17.4+ Safari / PWA: 숨겨진 <input type="checkbox" switch> + <label>.click() 트릭을 이용한 Taptic Engine 보조 햅틱
 */

const HAPTIC_PATTERNS = {
    light: 10,
    medium: 18,
    success: [14, 30, 18],
    error: [28, 35, 28],
};

const COOLDOWN_MS = 35;

let _lastTriggeredAt = 0;
let _isProxyClicking = false;
let _iosLabel = null;
let _iosInput = null;

const isBrowser = () => typeof window !== 'undefined' && typeof document !== 'undefined';

const supportsVibrate = () =>
    typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function';

const isIosDevice = () => {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
};

function ensureIosSwitchProxy() {
    if (!isBrowser() || !document.body) return null;
    if (_iosLabel && _iosInput && document.body.contains(_iosLabel)) {
        return _iosLabel;
    }

    const id = 'mes-ios-haptic-switch';
    let label = document.getElementById(`${id}-label`);
    let input = document.getElementById(id);

    if (!label || !input) {
        label = document.createElement('label');
        label.id = `${id}-label`;
        label.htmlFor = id;
        label.setAttribute('data-haptic-proxy', '1');
        label.setAttribute('aria-hidden', 'true');
        Object.assign(label.style, {
            position: 'fixed',
            left: '-9999px',
            top: '0',
            width: '1px',
            height: '1px',
            opacity: '0',
            pointerEvents: 'none',
            overflow: 'hidden',
        });

        input = document.createElement('input');
        input.id = id;
        input.type = 'checkbox';
        input.setAttribute('switch', '');
        input.setAttribute('data-haptic-proxy', '1');
        input.tabIndex = -1;
        input.setAttribute('aria-hidden', 'true');
        Object.assign(input.style, {
            position: 'fixed',
            left: '-9999px',
            top: '0',
            width: '1px',
            height: '1px',
            opacity: '0',
            pointerEvents: 'none',
        });

        label.appendChild(input);
        document.body.appendChild(label);
    }

    _iosLabel = label;
    _iosInput = input;
    return _iosLabel;
}

function triggerIosSwitchHaptic() {
    if (!isBrowser()) return;
    const label = ensureIosSwitchProxy();
    if (!label) return;
    _isProxyClicking = true;
    try {
        label.click();
    } catch {
        // iOS 구버전/제한 환경에서는 조용히 무시
    } finally {
        _isProxyClicking = false;
    }
}

export function triggerHaptic(type = 'light', { bypassCooldown = false } = {}) {
    if (!isBrowser()) return;
    const now = Date.now();
    if (!bypassCooldown && now - _lastTriggeredAt < COOLDOWN_MS) return;
    _lastTriggeredAt = now;

    const pattern = HAPTIC_PATTERNS[type] ?? HAPTIC_PATTERNS.light;

    if (supportsVibrate()) {
        try {
            navigator.vibrate(pattern);
            return;
        } catch {
            // fallback below
        }
    }

    if (isIosDevice()) {
        triggerIosSwitchHaptic();
    }
}

export const hapticLight = () => triggerHaptic('light');
export const hapticMedium = () => triggerHaptic('medium');
export const hapticSuccess = () => triggerHaptic('success', { bypassCooldown: true });
export const hapticError = () => triggerHaptic('error', { bypassCooldown: true });

const INTERACTIVE_SELECTOR = [
    '[data-haptic]',
    'button',
    '[role="button"]',
    '.MuiButtonBase-root',
    '.MuiTab-root',
    '.MuiBottomNavigationAction-root',
    'a[href]',
].join(', ');

/**
 * 모바일 레이아웃 전체(포털 포함)에 전역 클릭 햅틱 리스너를 등록합니다.
 */
export function initGlobalMobileHaptics() {
    if (!isBrowser()) return () => {};

    const onCaptureClick = (event) => {
        if (_isProxyClicking) return;
        const target = event.target;
        if (!(target instanceof Element)) return;
        if (target.closest('[data-haptic-proxy]')) return;

        const el = target.closest(INTERACTIVE_SELECTOR);
        if (!el) return;

        if (
            el.hasAttribute('disabled') ||
            el.getAttribute('aria-disabled') === 'true' ||
            el.classList.contains('Mui-disabled')
        ) {
            return;
        }

        const mode = (el.getAttribute('data-haptic') || 'light').toLowerCase();
        if (mode === 'none' || mode === 'off' || mode === 'false') return;

        if (mode === 'medium' || mode === 'success' || mode === 'error') {
            triggerHaptic(mode);
        } else {
            triggerHaptic('light');
        }
    };

    document.addEventListener('click', onCaptureClick, { capture: true, passive: true });
    return () => {
        document.removeEventListener('click', onCaptureClick, { capture: true });
    };
}
