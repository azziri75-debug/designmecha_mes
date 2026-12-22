import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Outlet, useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import { createTheme, ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import {
    BottomNavigation,
    BottomNavigationAction,
    Paper,
    Box,
    AppBar,
    Toolbar,
    Typography,
    IconButton,
    Badge,
    Avatar,
    Menu,
    MenuItem,
    Fab,
    Zoom,
    Snackbar,
} from '@mui/material';
import {
    Assignment as AssignmentIcon,
    BarChart as BarChartIcon,
    Description as DescriptionIcon,
    AssignmentInd as AssignmentIndIcon,
    ArrowBack as ArrowBackIcon,
    Logout as LogoutIcon,
    MoreVert as MoreVertIcon,
    Inventory2 as InventoryIcon,
    KeyboardArrowUp as KeyboardArrowUpIcon,
    BuildCircle as WorkOrderIcon,
    NotificationsActive as NotificationsActiveIcon,
    NotificationsOff as NotificationsOffIcon,
    CalendarMonth as CalendarMonthIcon,
} from '@mui/icons-material';
import { useAuth } from '../contexts/AuthContext';
import { useApprovalBadge } from '../contexts/ApprovalBadgeContext';
import { useWorkOrderBadge } from '../contexts/WorkOrderBadgeContext';
import usePushNotifications from '../hooks/usePushNotifications';
import TodayDutyBanner from './TodayDutyBanner';
import CalendarAlertBanner from './CalendarAlertBanner';
import { initGlobalMobileHaptics } from '../lib/haptics';
import {
    wasOverlayJustPopped,
    wasProgrammaticPop,
    markProgrammaticPop,
    hasActiveOverlay,
} from '../hooks/useOverlayBack';

const EXIT_WINDOW_MS = 2000;
const DOUBLE_BACK_MS = 1500;

const mobileLightTheme = createTheme({
    palette: {
        mode: 'light',
        primary: { main: '#0066cc' },
        secondary: { main: '#0066cc' },
        success: { main: '#1d8a3c' },
        warning: { main: '#b25000' },
        error: { main: '#d70015' },
        background: {
            default: '#f5f5f7',
            paper: '#ffffff',
        },
        text: {
            primary: '#1d1d1f',
            secondary: '#7a7a7a',
        },
        divider: '#e0e0e0',
    },
    shape: { borderRadius: 10 },
    typography: {
        fontFamily: "'SF Pro Display', 'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Pretendard Variable', 'Pretendard', 'Noto Sans KR', 'Malgun Gothic', sans-serif",
    },
    components: {
        MuiButton: {
            styleOverrides: {
                root: { textTransform: 'none', fontWeight: 600 },
            },
        },
    },
});

const MobileLayout = () => {
    const { user, logout } = useAuth();
    const isAdmin = user?.user_type === 'ADMIN';
    const { waitingCount } = useApprovalBadge();
    const { workOrderCount } = useWorkOrderBadge();
    const push = usePushNotifications(user?.id);
    const navigate = useNavigate();
    const location = useLocation();
    const [searchParams, setSearchParams] = useSearchParams();
    
    const [anchorEl, setAnchorEl] = useState(null);
    const [showScrollTop, setShowScrollTop] = useState(false);
    const [exitToastOpen, setExitToastOpen] = useState(false);

    const exitWindowUntilRef = useRef(0);
    const lastBackPopAtRef = useRef(0);
    const armGuardTimerRef = useRef(null);
    const pendingTabNavRef = useRef(null);

    const handlePushClick = async () => {
        if (!push.supported) {
            alert('이 브라우저에서는 웹 푸시 알림이 지원되지 않습니다.');
            return;
        }
        if (!push.isSubscribed || push.permission !== 'granted') {
            const res = await push.subscribeNow();
            if (res.ok) {
                alert('모바일 알림이 활성화되었습니다!');
            } else if (res.message) {
                alert(res.message);
            }
            return;
        }
        if (window.confirm('이 기기는 알림이 활성화되어 있습니다.\n테스트 푸시 알림을 발송하시겠습니까?')) {
            try {
                const tRes = await push.sendTestNotification();
                if (tRes?.sent > 0) {
                    alert(`테스트 알림을 발송했습니다 (${tRes.sent}/${tRes.total}대).`);
                } else {
                    alert('알림 발송에 실패했습니다. 잠시 후 다시 시도하거나 알림 권한을 확인해 주세요.');
                }
            } catch {
                alert('테스트 알림 발송 중 오류가 발생했습니다.');
            }
        }
    };

    // 스크롤 위치 감지 → 상단 이동 버튼 표시 여부
    const handleScroll = useCallback(() => {
        setShowScrollTop(window.scrollY > 200);
    }, []);

    useEffect(() => {
        window.addEventListener('scroll', handleScroll, { passive: true });
        return () => window.removeEventListener('scroll', handleScroll);
    }, [handleScroll]);

    useEffect(() => initGlobalMobileHaptics(), []);

    const scrollToTop = () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const isCalendarPage = location.pathname.startsWith('/mobile/calendar');

    // Sync bottom navigation with current path
    const getActiveTab = () => {
        if (isCalendarPage) return false;
        if (location.pathname.startsWith('/mobile/attendance')) return 4;
        if (location.pathname.startsWith('/mobile/inventory')) return 5;
        const tab = searchParams.get('tab');
        if (tab) return parseInt(tab);
        return 0;
    };

    const isSubView = Boolean(
        searchParams.get('planId') ||
        searchParams.get('itemId') ||
        searchParams.get('step') ||
        searchParams.get('create') ||
        searchParams.get('docId')
    );

    const hasLiveSubView = useCallback(() => {
        if (typeof window === 'undefined') return false;
        const sp = new URLSearchParams(window.location.search);
        return Boolean(
            sp.get('planId') ||
            sp.get('itemId') ||
            sp.get('step') ||
            sp.get('create') ||
            sp.get('docId')
        );
    }, []);

    const armExitGuard = useCallback(() => {
        if (typeof window === 'undefined') return;
        if (armGuardTimerRef.current) {
            clearTimeout(armGuardTimerRef.current);
            armGuardTimerRef.current = null;
        }
        if (hasLiveSubView() || hasActiveOverlay()) return;
        if (Date.now() < exitWindowUntilRef.current) return;

        const curState = (window.history.state && typeof window.history.state === 'object')
            ? window.history.state
            : { usr: null, key: 'default', idx: 0 };
        const curIdx = curState.idx ?? 0;
        if (curIdx === 0 && !curState.__mesExitGuard) {
            window.history.pushState(
                { ...curState, idx: 1, __mesExitGuard: true },
                '',
                window.location.href
            );
        }
    }, [hasLiveSubView]);

    const scheduleReArmGuard = useCallback((delayMs = EXIT_WINDOW_MS) => {
        if (armGuardTimerRef.current) {
            clearTimeout(armGuardTimerRef.current);
        }
        armGuardTimerRef.current = setTimeout(() => {
            armGuardTimerRef.current = null;
            armExitGuard();
        }, Math.max(50, delayMs));
    }, [armExitGuard]);

    const navigateToTopTab = useCallback((targetUrl) => {
        exitWindowUntilRef.current = 0;
        setExitToastOpen(false);
        if (armGuardTimerRef.current) {
            clearTimeout(armGuardTimerRef.current);
            armGuardTimerRef.current = null;
        }
        const curIdx = window.history.state?.idx ?? 0;
        if (curIdx > 0) {
            pendingTabNavRef.current = targetUrl;
            markProgrammaticPop();
            window.history.go(-curIdx);
        } else {
            navigate(targetUrl, { replace: true });
        }
    }, [navigate]);

    const handleTabChange = (event, newValue) => {
        const currentTab = getActiveTab();
        if (newValue === currentTab && !isSubView) {
            scrollToTop();
            return;
        }
        if (newValue === 4) {
            navigateToTopTab('/mobile/attendance');
        } else if (newValue === 5) {
            navigateToTopTab('/mobile/inventory');
        } else {
            navigateToTopTab(`/mobile/work-logs?tab=${newValue}`);
        }
    };

    const handleLogout = async () => {
        if (window.confirm("로그아웃 하시겠습니까?")) {
            await push.detachOnLogout();
            logout();
            navigate('/login');
        }
    };

    // 딥링크 직접 진입(하위 뷰 URL로 바로 열림) 시 최하단 Slot 0에 해당 탭 목록 엔트리를 한 번만 구성
    useEffect(() => {
        if (!sessionStorage.getItem('__mesBaseReady')) {
            sessionStorage.setItem('__mesBaseReady', '1');
            const curIdx = window.history.state?.idx ?? 0;
            if (isSubView && curIdx === 0) {
                const currentHref = window.location.href;
                const tabParam = searchParams.get('tab') || '0';
                const baseState = (window.history.state && typeof window.history.state === 'object')
                    ? window.history.state
                    : { usr: null, key: 'default', idx: 0 };
                window.history.replaceState({ ...baseState, idx: 0 }, '', `/mobile/work-logs?tab=${tabParam}`);
                window.history.pushState({ ...baseState, key: `${baseState.key || 'init'}_dl`, idx: 1 }, '', currentHref);
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // 최상위 탭 정착 시 종료 가드(Slot 1) 배치 또는 종료 대기 윈도우 이후 재장착
    useEffect(() => {
        if (isSubView || pendingTabNavRef.current) return;
        const remaining = exitWindowUntilRef.current - Date.now();
        if (remaining > 0) {
            scheduleReArmGuard(remaining);
        } else {
            armExitGuard();
        }
    }, [location.pathname, location.search, isSubView, armExitGuard, scheduleReArmGuard]);

    // 모바일 하드웨어/제스처 뒤로가기 감지 → 연속 뒤로가기 즉시 종료 대기 또는 스택 정리
    useEffect(() => {
        const onPopState = () => {
            if (pendingTabNavRef.current) {
                const target = pendingTabNavRef.current;
                pendingTabNavRef.current = null;
                setTimeout(() => {
                    navigate(target, { replace: true });
                }, 0);
                return;
            }

            if (wasProgrammaticPop(200) || wasOverlayJustPopped(150)) {
                return;
            }

            const now = Date.now();
            const curIdx = window.history.state?.idx ?? 0;
            const isRapidSecondBack = (now - lastBackPopAtRef.current) < DOUBLE_BACK_MS;
            lastBackPopAtRef.current = now;

            if (curIdx === 0) {
                exitWindowUntilRef.current = now + EXIT_WINDOW_MS;
                setExitToastOpen(true);
                scheduleReArmGuard(EXIT_WINDOW_MS);
            } else if (curIdx > 0 && isRapidSecondBack) {
                exitWindowUntilRef.current = now + EXIT_WINDOW_MS;
                markProgrammaticPop();
                window.history.go(-curIdx);
                try { window.close(); } catch {}
                setExitToastOpen(true);
                scheduleReArmGuard(EXIT_WINDOW_MS);
            }
        };

        window.addEventListener('popstate', onPopState);
        return () => {
            window.removeEventListener('popstate', onPopState);
            if (armGuardTimerRef.current) {
                clearTimeout(armGuardTimerRef.current);
                armGuardTimerRef.current = null;
            }
        };
    }, [navigate, scheduleReArmGuard]);

    // Header Back Button Logic
    const handleHeaderBack = () => {
        if (isSubView && (window.history.state?.idx ?? 0) > 0 && !window.history.state?.__mesExitGuard) {
            markProgrammaticPop();
            navigate(-1);
            return;
        }
        if (!isSubView && location.pathname !== '/mobile/work-logs') {
            navigateToTopTab('/mobile/work-logs?tab=0');
            return;
        }
        const next = new URLSearchParams(searchParams);
        if (next.get('step')) {
            next.delete('step');
            setSearchParams(next, { replace: true });
        } else if (next.get('itemId')) {
            next.delete('itemId');
            setSearchParams(next, { replace: true });
        } else if (next.get('planId')) {
            next.delete('planId');
            setSearchParams(next, { replace: true });
        } else if (next.get('create') || next.get('docId')) {
            next.delete('create');
            next.delete('docId');
            setSearchParams(next, { replace: true });
        } else {
            navigateToTopTab('/mobile/work-logs?tab=0');
        }
    };

    return (
        <MuiThemeProvider theme={mobileLightTheme}>
        <Box className="mes-mobile-shell" sx={{ bgcolor: '#f5f5f7', color: '#1d1d1f', width: '100%', maxWidth: '100vw', overflowX: 'hidden' }}>
            {/* Unified Mobile Header - Fixed at Top (Frosted Parchment) */}
            <AppBar position="fixed" elevation={0} sx={{ bgcolor: 'rgba(245, 245, 247, 0.88)', backdropFilter: 'saturate(180%) blur(20px)', WebkitBackdropFilter: 'saturate(180%) blur(20px)', color: '#1d1d1f', borderBottom: '1px solid #e0e0e0', zIndex: 1100 }}>
                <Toolbar variant="dense" sx={{ justifyContent: 'space-between', color: '#111827', px: 1.25, gap: 0.5 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', minWidth: 0, flex: 1 }}>
                        {(isSubView || location.pathname !== '/mobile/work-logs') && (
                            <IconButton edge="start" aria-label="뒤로가기" onClick={handleHeaderBack} sx={{ mr: 1, color: '#111827' }}>
                                <ArrowBackIcon />
                            </IconButton>
                        )}
                        <Typography variant="h6" sx={{ fontWeight: 'bold', fontSize: '1.1rem', color: '#111827', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {(() => {
                                if (isCalendarPage) return '팀 일정';
                                const tab = getActiveTab();
                                switch(tab) {
                                    case 0: return '생산현황';
                                    case 1: return '작업지시';
                                    case 2: return '내 실적';
                                    case 3: return '전자결재';
                                    case 4: return '근태관리';
                                    case 5: return '재고현황';
                                    default: return '현장 작업관리';
                                }
                            })()}
                        </Typography>
                    </Box>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexShrink: 0 }}>
                        <IconButton
                            size="small"
                            onClick={() => (isCalendarPage ? scrollToTop() : navigateToTopTab('/mobile/calendar'))}
                            title="팀 일정 (공유 캘린더)"
                            aria-label="팀 일정"
                            sx={{
                                color: isCalendarPage ? '#ffffff' : '#2563eb',
                                bgcolor: isCalendarPage ? '#2563eb' : 'rgba(37,99,235,0.1)',
                                '&:hover': { bgcolor: isCalendarPage ? '#1d4ed8' : 'rgba(37,99,235,0.18)' },
                            }}
                        >
                            <CalendarMonthIcon fontSize="small" />
                        </IconButton>
                        <IconButton
                            size="small"
                            onClick={handlePushClick}
                            disabled={push.subscribing}
                            title={push.isSubscribed ? '푸시 알림 활성 (눌러서 테스트)' : '푸시 알림 활성화'}
                            sx={{
                                color: push.isSubscribed ? '#10b981' : '#f59e0b',
                                bgcolor: push.isSubscribed ? 'rgba(16,185,129,0.1)' : 'rgba(245,158,11,0.12)',
                            }}
                        >
                            {push.isSubscribed
                                ? <NotificationsActiveIcon fontSize="small" />
                                : <NotificationsOffIcon fontSize="small" />}
                        </IconButton>
                        <Avatar 
                            sx={{ width: 30, height: 30, bgcolor: '#0066cc', fontSize: '0.78rem', fontWeight: 600 }}
                            onClick={(e) => setAnchorEl(e.currentTarget)}
                        >
                            {user?.name?.charAt(0)}
                        </Avatar>
                        <Menu
                            anchorEl={anchorEl}
                            open={Boolean(anchorEl)}
                            onClose={() => setAnchorEl(null)}
                        >
                            <MenuItem onClick={() => { setAnchorEl(null); handlePushClick(); }}>
                                {push.isSubscribed
                                    ? <NotificationsActiveIcon fontSize="small" sx={{ mr: 1, color: '#10b981' }} />
                                    : <NotificationsOffIcon fontSize="small" sx={{ mr: 1, color: '#f59e0b' }} />}
                                {push.isSubscribed ? '푸시 알림 테스트' : '푸시 알림 활성화'}
                            </MenuItem>
                            {push.isSubscribed && (
                                <MenuItem onClick={async () => {
                                    setAnchorEl(null);
                                    if (!window.confirm('이 모바일 기기에서 푸시 알림을 끄시겠습니까?')) return;
                                    const res = await push.unsubscribeNow();
                                    if (res.ok) alert('이 기기의 푸시 알림이 꺼졌습니다.');
                                }}>
                                    <NotificationsOffIcon fontSize="small" sx={{ mr: 1, color: '#ef4444' }} />
                                    이 기기 알림 끄기
                                </MenuItem>
                            )}
                            <MenuItem onClick={handleLogout}>
                                <LogoutIcon fontSize="small" sx={{ mr: 1 }} /> 로그아웃
                            </MenuItem>
                        </Menu>
                    </Box>
                </Toolbar>
            </AppBar>

            {/* Content Area - Natural Scroll with padding for fixed header/footer & FAB */}
            <Box sx={{ 
                pt: '48px', // Dense Toolbar height
                pb: '96px', // Bottom Nav height + Chatbot FAB safe area
                minHeight: '100vh',
                boxSizing: 'border-box'
            }}>
                <TodayDutyBanner userId={user?.id} variant="mobile" />
                <CalendarAlertBanner userId={user?.id} variant="mobile" />
                <Outlet />
            </Box>

            {/* 상단 이동 버튼 - 스크롤 200px 이상 시 하단 중앙에 표시 */}
            <Zoom in={showScrollTop} unmountOnExit>
                <Fab
                    onClick={scrollToTop}
                    size="medium"
                    sx={{
                        position: 'fixed',
                        bottom: 80,
                        left: '50%',
                        transform: 'translateX(-50%)',
                        zIndex: 1050,
                        bgcolor: 'rgba(59, 130, 246, 0.92)',
                        color: 'white',
                        backdropFilter: 'blur(4px)',
                        boxShadow: '0 4px 16px rgba(59,130,246,0.4)',
                        '&:hover': { bgcolor: '#2563eb' },
                        width: 44,
                        height: 44,
                    }}
                >
                    <KeyboardArrowUpIcon fontSize="medium" />
                </Fab>
            </Zoom>

            {/* Global Bottom Navigation - Fixed at Bottom (6개 탭 360px+ 화면 전체 맞춤) */}
            <Paper sx={{ 
                position: 'fixed', 
                bottom: 0, 
                left: 0, 
                right: 0, 
                flexShrink: 0, 
                bgcolor: 'rgba(245, 245, 247, 0.9)',
                backdropFilter: 'saturate(180%) blur(20px)',
                WebkitBackdropFilter: 'saturate(180%) blur(20px)',
                borderTop: '1px solid #e0e0e0',
                zIndex: 1100,
                overflow: 'hidden',
            }} elevation={0}>
                <BottomNavigation
                    showLabels
                    value={getActiveTab()}
                    onChange={handleTabChange}
                    sx={{
                        width: '100%',
                        minWidth: 0,
                        height: 62,
                        bgcolor: 'transparent',
                        '& .MuiBottomNavigationAction-root': {
                            flex: 1,
                            minWidth: 0,
                            maxWidth: 'none',
                            px: 0.25,
                            py: 0.5,
                            color: '#7a7a7a',
                            '&.Mui-selected': { color: '#0066cc' },
                        },
                        '& .MuiBottomNavigationAction-label': {
                            fontSize: 'clamp(9px, 2.7vw, 10.5px) !important',
                            lineHeight: 1.2,
                            whiteSpace: 'nowrap',
                            maxWidth: '100%',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            mt: '2px',
                        },
                        '& .MuiSvgIcon-root': {
                            fontSize: 'clamp(18px, 5vw, 20px)',
                        },
                    }}
                >
                    <BottomNavigationAction label="생산현황" icon={<AssignmentIcon />} />
                    <BottomNavigationAction
                        label="작업지시"
                        icon={
                            <Badge
                                badgeContent={workOrderCount}
                                color="warning"
                                max={9}
                                sx={{ '& .MuiBadge-badge': { fontSize: '9px', height: 16, minWidth: 16 } }}
                            >
                                <WorkOrderIcon />
                            </Badge>
                        }
                    />
                    <BottomNavigationAction label="내 실적" icon={<BarChartIcon />} />
                    <BottomNavigationAction
                        label="전자결재"
                        icon={
                            <Badge
                                badgeContent={waitingCount}
                                color="error"
                                max={9}
                                sx={{ '& .MuiBadge-badge': { fontSize: '9px', height: 16, minWidth: 16 } }}
                            >
                                <DescriptionIcon />
                            </Badge>
                        }
                    />
                    <BottomNavigationAction label="근태현황" icon={<AssignmentIndIcon />} />
                    <BottomNavigationAction label="재고현황" icon={<InventoryIcon />} />
                </BottomNavigation>
            </Paper>

            {/* 뒤로가기 종료 안내 토스트 */}
            <Snackbar
                open={exitToastOpen}
                autoHideDuration={EXIT_WINDOW_MS}
                onClose={() => setExitToastOpen(false)}
                message="뒤로가기를 한 번 더 누르면 앱이 종료됩니다."
                anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
                sx={{
                    bottom: { xs: 78 },
                    '& .MuiSnackbarContent-root': {
                        bgcolor: 'rgba(17, 24, 39, 0.92)',
                        color: '#ffffff',
                        borderRadius: '9999px',
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        px: 2.5,
                        py: 0.75,
                        minWidth: 'auto',
                        justifyContent: 'center',
                        boxShadow: '0 4px 16px rgba(0,0,0,0.25)',
                    },
                }}
            />
        </Box>
        </MuiThemeProvider>
    );
};

export default MobileLayout;
