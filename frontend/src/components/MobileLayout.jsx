import React, { useEffect, useState, useCallback } from 'react';
import { Outlet, useNavigate, useLocation, useSearchParams } from 'react-router-dom';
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
} from '@mui/icons-material';
import { useAuth } from '../contexts/AuthContext';
import { useApprovalBadge } from '../contexts/ApprovalBadgeContext';
import { useWorkOrderBadge } from '../contexts/WorkOrderBadgeContext';
import usePushNotifications from '../hooks/usePushNotifications';
import TodayDutyBanner from './TodayDutyBanner';
import ChatbotWidget from './ChatbotWidget';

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

    const scrollToTop = () => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    // Sync bottom navigation with current path
    const getActiveTab = () => {
        if (location.pathname.startsWith('/mobile/attendance')) return 4;
        if (location.pathname.startsWith('/mobile/inventory')) return 5;
        const tab = searchParams.get('tab');
        if (tab) return parseInt(tab);
        return 0;
    };

    const handleTabChange = (event, newValue) => {
        if (newValue === 4) {
            navigate('/mobile/attendance');
        } else if (newValue === 5) {
            navigate('/mobile/inventory');
        } else {
            // Force return to work logs if navigating to work-log related tabs
            if (location.pathname !== '/mobile/work-logs') {
                navigate(`/mobile/work-logs?tab=${newValue}`);
            } else {
                setSearchParams({ tab: newValue });
            }
        }
    };

    const handleLogout = () => {
        if (window.confirm("로그아웃 하시겠습니까?")) {
            logout();
            navigate('/login');
        }
    };

    // Hardware Back Button Handling
    useEffect(() => {
        // Push an initial state so the first back button doesn't exit the tab immediately
        window.history.pushState(null, null, window.location.pathname + window.location.search);

        const handlePopState = (event) => {
            // Check if we are at the mobile home screen (Work Log Tab 0 with no sub-views)
            const isAtHome = location.pathname === '/mobile/work-logs' && 
                             (searchParams.get('tab') === '0' || !searchParams.get('tab')) &&
                             !searchParams.get('planId') && 
                             !searchParams.get('itemId');
            
            if (isAtHome) {
                if (window.confirm("앱을 종료하시겠습니까?")) {
                    // Let the popstate proceed
                } else {
                    // Prevent exit
                    window.history.pushState(null, null, window.location.pathname + window.location.search);
                }
            } else {
                // If on Attendance or another tab, go to Home (Tab 0) first
                if (location.pathname === '/mobile/attendance' || searchParams.get('tab') !== '0') {
                    navigate('/mobile/work-logs?tab=0');
                } else {
                    // Otherwise, just handle sub-view back (e.g. from item to plan)
                    handleHeaderBack(); // Reuse header back logic
                }
            }
        };

        window.addEventListener('popstate', handlePopState);
        return () => window.removeEventListener('popstate', handlePopState);
    }, [location.pathname, searchParams, navigate]);

    // Header Back Button Logic
    const isSubView = location.search.includes('planId') || location.search.includes('itemId');
    const handleHeaderBack = () => {
        if (location.pathname.startsWith('/mobile/attendance')) {
            navigate('/mobile/work-logs');
        } else if (location.search.includes('itemId')) {
            const planId = searchParams.get('planId');
            setSearchParams({ tab: 0, planId });
        } else if (location.search.includes('planId')) {
            setSearchParams({ tab: 0 });
        } else {
            navigate(-1);
        }
    };

    return (
        <Box sx={{ bgcolor: '#f8f9fa' }}>
            {/* Unified Mobile Header - Fixed at Top */}
            <AppBar position="fixed" color="inherit" elevation={0} sx={{ borderBottom: '1px solid #eee', zIndex: 1100 }}>
                <Toolbar variant="dense" sx={{ justifyContent: 'space-between' }}>
                    <Box sx={{ display: 'flex', alignItems: 'center' }}>
                        {(isSubView || location.pathname.startsWith('/mobile/attendance')) && (
                            <IconButton edge="start" color="inherit" onClick={handleHeaderBack} sx={{ mr: 1 }}>
                                <ArrowBackIcon />
                            </IconButton>
                        )}
                        <Typography variant="h6" sx={{ fontWeight: 'bold', fontSize: '1.1rem' }}>
                            {(() => {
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
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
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
                            sx={{ width: 30, height: 30, bgcolor: '#3b82f6', fontSize: '0.8rem', fontWeight: 'bold' }}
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
                            <MenuItem onClick={handleLogout}>
                                <LogoutIcon fontSize="small" sx={{ mr: 1 }} /> 로그아웃
                            </MenuItem>
                        </Menu>
                    </Box>
                </Toolbar>
            </AppBar>

            {/* Content Area - Natural Scroll with padding for fixed header/footer */}
            <Box sx={{ 
                pt: '48px', // Dense Toolbar height
                pb: '80px', // Bottom Nav height + extra space
                minHeight: '100vh',
                boxSizing: 'border-box'
            }}>
                <TodayDutyBanner userId={user?.id} variant="mobile" />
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

            {/* Global Bottom Navigation - Fixed at Bottom (가로 스크롤) */}
            <Paper sx={{ 
                position: 'fixed', 
                bottom: 0, 
                left: 0, 
                right: 0, 
                flexShrink: 0, 
                boxShadow: '0 -2px 10px rgba(0,0,0,0.05)',
                zIndex: 1100,
                overflowX: 'auto',
                // 스크롤바 숨김 (모바일)
                '&::-webkit-scrollbar': { display: 'none' },
                scrollbarWidth: 'none',
            }} elevation={3}>
                <BottomNavigation
                    showLabels
                    value={getActiveTab()}
                    onChange={handleTabChange}
                    sx={{
                        // 6개 탭 기준 72px × 6 = 432px — 화면보다 넓으면 가로 스크롤
                        minWidth: '432px',
                        width: '100%',
                        height: 64,
                        '& .MuiBottomNavigationAction-root': {
                            minWidth: 72,
                            maxWidth: 96,
                            px: 0.5,
                        },
                        '& .MuiBottomNavigationAction-label': {
                            fontSize: '0.7rem !important',
                            whiteSpace: 'nowrap',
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
            <ChatbotWidget isMobile />
        </Box>
    );
};

export default MobileLayout;
