import React, { useRef, useEffect, useState } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import { initGlobalSubTableAutoFit, initGlobalTableRowFocus } from '../lib/globalTableEnhancer';
import {
    LayoutDashboard,
    Package,
    Users,
    ShoppingCart,
    ShoppingBag,
    Factory,
    ClipboardCheck,
    Truck,
    BarChart3,
    CalendarDays,
    Menu,
    DollarSign,
    LogOut,
    Shield,
    User,
    FileText,
    Boxes,
    Database,
    Clock,
    Blocks,
    Plus,
    AlertCircle,
    Calculator,
    Code2,
    Palette,
    Sun,
    Moon,
    Bell,
    BellOff
} from 'lucide-react';
import { cn } from '../lib/utils';
import { useAuth } from '../contexts/AuthContext';
import { useApprovalBadge } from '../contexts/ApprovalBadgeContext';
import { useTheme } from '../contexts/ThemeContext';
import usePushNotifications from '../hooks/usePushNotifications';
import TodayDutyBanner from './TodayDutyBanner';
import CalendarAlertBanner from './CalendarAlertBanner';

const SidebarItem = ({ icon: Icon, label, to, active, badge }) => {
    return (
        <Link
            to={to}
            className={cn(
                "flex items-center gap-3 px-3 py-2 rounded-md transition-all duration-200 group",
                active
                    ? "bg-blue-600 text-white shadow-md shadow-blue-500/20"
                    : "text-gray-400 hover:text-white hover:bg-gray-800"
            )}
        >
            <Icon className={cn("w-5 h-5 flex-shrink-0", active ? "text-white" : "text-gray-400 group-hover:text-white")} />
            <span className="font-medium text-sm flex-1">{label}</span>
            {badge > 0 && (
                <span className="flex items-center gap-0.5 bg-red-500 text-white text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none min-w-[18px] justify-center animate-pulse">
                    <AlertCircle className="w-2.5 h-2.5" />
                    {badge}
                </span>
            )}
        </Link>
    );
};

const Layout = () => {
    const location = useLocation();
    const navigate = useNavigate();
    const { user, logout, hasPermission } = useAuth();
    const { waitingCount } = useApprovalBadge();
    const { isDark, toggleTheme } = useTheme();
    
    // 푸시 알람 구독 훅 (user.id가 존재할 때만 내부적으로 등록 수행)
    const push = usePushNotifications(user?.id);
    const [pushMenuOpen, setPushMenuOpen] = useState(false);
    const pushMenuRef = useRef(null);

    useEffect(() => {
        if (!pushMenuOpen) return;
        const onDocClick = (e) => {
            if (pushMenuRef.current && !pushMenuRef.current.contains(e.target)) {
                setPushMenuOpen(false);
            }
        };
        document.addEventListener('mousedown', onDocClick);
        return () => document.removeEventListener('mousedown', onDocClick);
    }, [pushMenuOpen]);

    const handleDesktopPushClick = async () => {
        if (!push.supported) {
            alert('이 브라우저에서는 웹 푸시 알림이 지원되지 않습니다.');
            return;
        }
        if (!push.isSubscribed || push.permission !== 'granted') {
            const res = await push.subscribeNow();
            if (res.ok) {
                alert('데스크탑 알림이 활성화되었습니다!');
            } else if (res.message) {
                alert(res.message);
            }
            return;
        }
        setPushMenuOpen((prev) => !prev);
    };

    const handleDesktopPushTest = async () => {
        setPushMenuOpen(false);
        try {
            const tRes = await push.sendTestNotification();
            if (tRes?.sent > 0) {
                alert(`테스트 알림을 발송했습니다 (${tRes.sent}/${tRes.total}대).`);
            } else {
                alert('알림 발송에 실패했습니다. 브라우저 알림 권한을 확인해 주세요.');
            }
        } catch {
            alert('테스트 알림 발송 중 오류가 발생했습니다.');
        }
    };

    const handleDesktopPushOff = async () => {
        setPushMenuOpen(false);
        if (!window.confirm('이 PC/브라우저에서 푸시 알림을 끄시겠습니까?\n(모바일 등 다른 기기의 알림은 유지됩니다.)')) {
            return;
        }
        const res = await push.unsubscribeNow();
        if (res.ok) {
            alert('이 기기의 푸시 알림이 꺼졌습니다.');
        } else if (res.message) {
            alert(res.message);
        }
    };
    
    const mainRef = useRef(null);

    useEffect(() => {
        const cleanupAutoFit = initGlobalSubTableAutoFit(mainRef.current);
        const cleanupRowFocus = initGlobalTableRowFocus();
        return () => {
            cleanupAutoFit();
            cleanupRowFocus();
        };
    }, []);

    const openWeightCalculator = () => {
        const w = 680, h = 820;
        const left = Math.round(window.screenX + (window.outerWidth - w) / 2);
        const top  = Math.round(window.screenY + (window.outerHeight - h) / 2);
        window.open(
            '/weight-calculator',
            'weight_calc',
            `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`
        );
    };

    const navItems = [
        { icon: LayoutDashboard, label: '대시보드', to: '/', menuKey: 'dashboard' },
        { icon: CalendarDays, label: '공유 캘린더', to: '/calendar' },
        { icon: Users, label: '기초정보', to: '/basics', menuKey: 'basics' },
        { icon: Blocks, label: '품목관리', to: '/products', menuKeys: ['products_produced', 'products_parts', 'products_consumables'] },
        { icon: FileText, label: '전자결재및문서관리', to: '/approval', menuKey: 'approval' },
        { icon: DollarSign, label: '영업및납품관리', to: '/sales', menuKeys: ['sales_order', 'delivery'] },
        { icon: Factory, label: '생산관리', to: '/production', menuKey: 'production' },
        { icon: ShoppingCart, label: '자재구매관리', to: '/purchasing/materials', menuKey: 'purchasing_materials' },
        { icon: Truck, label: '외주발주관리', to: '/outsourcing', menuKey: 'outsourcing' },
        { icon: ShoppingBag, label: '소모품발주관리', to: '/purchasing/consumables', menuKey: 'purchasing_consumables' },
        { icon: ClipboardCheck, label: '작업일지관리', to: '/work-logs', menuKey: 'worklogs' },
        { icon: Boxes, label: '재고및재고생산관리', to: '/inventory', menuKey: 'inventory' },
        { icon: ClipboardCheck, label: '품질관리', to: '/quality', menuKey: 'quality_status' },
        { icon: Shield, label: '고객불만관리', to: '/complaints', menuKey: 'quality_complaints' },
        { icon: BarChart3, label: '결산자료', to: '/settlement', menuKey: 'sales_settlement' },
        { icon: Clock, label: '근태관리', to: '/attendance', menuKey: 'hr' },
        { icon: Database, label: 'DB관리', to: '/db-management', menuKey: 'ADMIN' },
    ];

    // Filter nav items based on user permissions
    const visibleNavItems = navItems.filter(item => {
        if (Array.isArray(item.menuKeys) && item.menuKeys.length > 0) {
            return item.menuKeys.some(k => hasPermission(k));
        }
        if (!item.menuKey) return true; // Dashboard always visible
        const permitted = hasPermission(item.menuKey);
        return permitted;
    });

    const handleLogout = async () => {
        if (window.confirm('로그아웃 하시겠습니까?')) {
            await push.detachOnLogout();
            logout();
            navigate('/login');
        }
    };

    return (
        <div className="flex h-screen bg-gray-900 text-gray-100 overflow-hidden font-sans">
            {/* Sidebar */}
            <aside className="w-64 flex-shrink-0 border-r border-gray-800 bg-gray-950 flex flex-col">
                <div className="h-16 flex items-center px-5 border-b border-gray-800">
                    <Link
                        to="/"
                        className="font-bold text-base tracking-tight text-[var(--color-primary-text)] flex items-center gap-2.5 whitespace-nowrap"
                    >
                        <img
                            src="/logo-192.png"
                            alt="DESIGNMECHA 로고"
                            className="w-8 h-8 rounded-lg bg-white p-0.5 object-contain border border-[var(--border-default)] shrink-0"
                        />
                        <span>DESIGNMECHA MES</span>
                    </Link>
                </div>

                <div className="flex-1 overflow-y-auto py-4 px-3 space-y-1">
                    {visibleNavItems.map((item) => (
                        <SidebarItem
                            key={item.to}
                            {...item}
                            active={location.pathname === item.to || (item.to !== '/' && location.pathname.startsWith(item.to + '/'))}
                            badge={item.menuKey === 'approval' ? waitingCount : 0}
                        />
                    ))}
                </div>

                <div className="p-4 border-t border-gray-800 space-y-2">
                    <div className="flex items-center gap-3 px-3 py-2">
                        <div className={cn(
                            "w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold",
                            user?.user_type === 'ADMIN' ? "bg-purple-600" : "bg-blue-600"
                        )}>
                            {user?.user_type === 'ADMIN' ? <Shield className="w-4 h-4" /> : <User className="w-4 h-4" />}
                        </div>
                        <div className="text-sm flex-1 min-w-0">
                            <div className="font-medium text-white truncate">{user?.name || '관리자'}</div>
                            <div className="text-xs text-gray-500">{user?.user_type === 'ADMIN' ? '관리자' : '사용자'}</div>
                        </div>
                    </div>
                    
                    {/* 다크/라이트 모드 토글 (사용자별 DB + 로컬 자동 저장) */}
                    <button
                        type="button"
                        onClick={toggleTheme}
                        className={cn(
                            "flex items-center gap-2 px-3 py-2 w-full text-sm rounded-lg transition-colors font-semibold border",
                            "border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                        )}
                        title={isDark ? '현재 다크 모드 (클릭 시 라이트 모드로 전환 및 저장)' : '현재 라이트 모드 (클릭 시 다크 모드로 전환 및 저장)'}
                    >
                        {isDark ? <Moon className="w-4 h-4 text-[var(--color-primary-text)]" /> : <Sun className="w-4 h-4 text-[var(--color-warning-text)]" />}
                        <span>{isDark ? '다크 모드 ON' : '라이트 모드 ON'}</span>
                        {/* 토글 슬라이더 시각화 */}
                        <div className={cn(
                            "ml-auto w-9 h-5 rounded-full relative transition-colors duration-200",
                            isDark ? "bg-[#0071e3]" : "bg-[#d2d2d7]"
                        )}>
                            <div className={cn(
                                "absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all duration-200",
                                isDark ? "left-4" : "left-0.5"
                            )} />
                        </div>
                    </button>

                    <button
                        onClick={() => openWeightCalculator()}
                        className="flex items-center gap-2 px-3 py-2 w-full text-sm text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10 rounded-md transition-colors font-semibold"
                    >
                        <Calculator className="w-4 h-4" />
                        <span>중량 계산기</span>
                    </button>

                    <button
                        onClick={() => window.open('https://nc-visualization-pwa.vercel.app', '_blank', 'noopener,noreferrer')}
                        className="flex items-center gap-2 px-3 py-2 w-full text-sm text-cyan-400 hover:text-cyan-300 hover:bg-cyan-500/10 rounded-md transition-colors font-semibold"
                    >
                        <Code2 className="w-4 h-4" />
                        <span>NC Generator</span>
                    </button>

                    <button
                        onClick={() => window.open('https://crb-designer.vercel.app', '_blank', 'noopener,noreferrer')}
                        className="flex items-center gap-2 px-3 py-2 w-full text-sm text-purple-400 hover:text-purple-300 hover:bg-purple-500/10 rounded-md transition-colors font-semibold"
                    >
                        <Palette className="w-4 h-4" />
                        <span>CRB Designer</span>
                    </button>

                    <button
                        onClick={handleLogout}
                        className="flex items-center gap-2 px-3 py-2 w-full text-sm text-gray-400 hover:text-red-400 hover:bg-red-500/10 rounded-md transition-colors"
                    >
                        <LogOut className="w-4 h-4" />
                        <span>로그아웃</span>
                    </button>
                </div>
            </aside>

            {/* Main Content */}
            <main ref={mainRef} className="flex-1 flex flex-col min-w-0 overflow-hidden bg-gray-900">
                <header className="h-16 border-b border-[var(--border-subtle)] flex items-center justify-between px-6 bg-[var(--bg-chrome)] backdrop-blur-[20px] backdrop-saturate-[180%] sticky top-0 z-20">
                    <div className="flex items-center gap-4">
                        <h1 className="text-lg font-semibold tracking-[-0.28px] text-[var(--text-primary)]">
                            {visibleNavItems.find(item => location.pathname === item.to || (item.to !== '/' && location.pathname.startsWith(item.to + '/')))?.label || 'MES System'}
                        </h1>
                    </div>
                    <div className="flex items-center gap-4 relative" ref={pushMenuRef}>
                        <button
                            type="button"
                            onClick={handleDesktopPushClick}
                            disabled={push.subscribing}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors"
                            style={push.isSubscribed
                                ? { background: 'var(--color-success-soft)', borderColor: 'var(--color-success-border)', color: 'var(--color-success-text)' }
                                : { background: 'var(--color-warning-soft)', borderColor: 'var(--color-warning-border)', color: 'var(--color-warning-text)' }
                            }
                            title={push.isSubscribed ? '알림 활성 상태 (클릭하여 테스트/해제)' : '클릭하여 알림 활성화'}
                        >
                            {push.isSubscribed ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
                            <span>{push.isSubscribed ? '알림 ON' : '알림 설정'}</span>
                        </button>
                        {pushMenuOpen && push.isSubscribed && (
                            <div className="absolute right-0 top-10 w-44 bg-gray-800 border border-gray-700 rounded-lg shadow-xl py-1 z-50 text-xs">
                                <button
                                    type="button"
                                    onClick={handleDesktopPushTest}
                                    className="w-full text-left px-3 py-2 text-gray-200 hover:bg-gray-700 flex items-center gap-2"
                                >
                                    <Bell className="w-3.5 h-3.5 text-emerald-400" />
                                    <span>테스트 알림 발송</span>
                                </button>
                                <button
                                    type="button"
                                    onClick={handleDesktopPushOff}
                                    className="w-full text-left px-3 py-2 text-red-300 hover:bg-gray-700 flex items-center gap-2"
                                >
                                    <BellOff className="w-3.5 h-3.5 text-red-400" />
                                    <span>이 기기 알림 끄기</span>
                                </button>
                            </div>
                        )}
                    </div>
                </header>

                <div className="flex-1 overflow-auto p-6 pb-24 scrollbar-thin scrollbar-thumb-gray-700 scrollbar-track-transparent">
                    <div className="w-full mx-auto space-y-6">
                        <TodayDutyBanner userId={user?.id} variant="desktop" />
                        <CalendarAlertBanner userId={user?.id} variant="desktop" />
                        <Outlet />
                    </div>
                </div>
            </main>
        </div>
    );
};

export default Layout;
