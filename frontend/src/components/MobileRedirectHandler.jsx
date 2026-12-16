import React, { useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';

/**
 * MobileRedirectHandler
 * 
 * 알림 클릭 등을 통해 데스크탑 전용 URL(/approval, /attendance 등)로 접근했을 때,
 * 모바일 기기라면 해당하는 모바일 최적화 경로로 자동 리다이렉트합니다.
 */
const MobileRedirectHandler = () => {
    const navigate = useNavigate();
    const location = useLocation();

    useEffect(() => {
        const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
        
        if (isMobile) {
            // 결재 페이지 접근 시 모바일 전자결재 탭(tab=3)으로 이동
            if (location.pathname === '/approval' || location.pathname === '/approval/draft') {
                navigate('/mobile/work-logs?tab=3', { replace: true });
            }

            // 근태 관리 페이지 접근 시 모바일 근태 페이지로 이동
            if (location.pathname === '/attendance') {
                navigate('/mobile/attendance', { replace: true });
            }

            // 재고 관리 페이지 접근 시 모바일 재고 페이지로 이동
            if (location.pathname === '/inventory') {
                navigate('/mobile/inventory', { replace: true });
            }

            // 작업일지 페이지 접근 시 모바일 작업일지 홈으로 이동
            if (location.pathname === '/work-logs') {
                navigate('/mobile/work-logs?tab=0', { replace: true });
            }

            // 공유 캘린더 접근 시 모바일 팀일정 탭으로 이동
            if (location.pathname === '/calendar') {
                navigate('/mobile/attendance?tab=schedule', { replace: true });
            }

            // 대시보드 접근 시 모바일 홈(생산현황)으로 이동
            if (location.pathname === '/' || location.pathname === '/dashboard') {
                navigate('/mobile/work-logs?tab=0', { replace: true });
            }
        }
    }, [location.pathname, navigate]);

    return null; // UI를 렌더링하지 않음
};

export default MobileRedirectHandler;
