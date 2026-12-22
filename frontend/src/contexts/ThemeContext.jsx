import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createTheme, ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import { useAuth } from './AuthContext';
import api from '../lib/api';

const ThemeContext = createContext(null);

const normalizeTheme = (val) => (val === 'light' || val === 'dark' ? val : null);

const getUserThemeKey = (userId) => (userId ? `mes_theme_user_${userId}` : null);

const readStoredTheme = (userId) => {
    try {
        const userKey = getUserThemeKey(userId);
        if (userKey) {
            const perUser = normalizeTheme(localStorage.getItem(userKey));
            if (perUser) return perUser;
        }
        return normalizeTheme(localStorage.getItem('mes_theme')) || 'dark';
    } catch {
        return 'dark';
    }
};

const applyDomTheme = (mode) => {
    if (typeof document === 'undefined') return;
    if (mode === 'dark') {
        document.documentElement.classList.add('dark');
        document.documentElement.classList.remove('light-mode');
    } else {
        document.documentElement.classList.remove('dark');
        document.documentElement.classList.add('light-mode');
    }
};

const persistLocalTheme = (mode, userId) => {
    try {
        localStorage.setItem('mes_theme', mode);
        const userKey = getUserThemeKey(userId);
        if (userKey) {
            localStorage.setItem(userKey, mode);
        }
        const rawUser = localStorage.getItem('mes_user');
        if (rawUser) {
            const parsed = JSON.parse(rawUser);
            if (parsed && typeof parsed === 'object') {
                parsed.theme_mode = mode;
                localStorage.setItem('mes_user', JSON.stringify(parsed));
            }
        }
    } catch {
        // ignore storage errors
    }
};

export const ThemeProvider = ({ children }) => {
    const auth = useAuth();
    const user = auth?.user || null;
    const userId = user?.id ?? null;

    const [themeMode, setThemeMode] = useState(() => readStoredTheme(userId));
    const syncedUserIdRef = useRef(null);
    const isDark = themeMode === 'dark';

    // DOM class + localStorage 즉시 반영
    useEffect(() => {
        applyDomTheme(themeMode);
        try {
            localStorage.setItem('mes_theme', themeMode);
            const userKey = getUserThemeKey(userId);
            if (userKey) {
                localStorage.setItem(userKey, themeMode);
            }
        } catch {
            // ignore
        }
    }, [themeMode, userId]);

    // 로그인 사용자 변경 시 저장된 테마(로컬/DB) 동기화
    useEffect(() => {
        if (!userId) {
            syncedUserIdRef.current = null;
            return;
        }
        if (syncedUserIdRef.current === userId) return;
        syncedUserIdRef.current = userId;

        const userSaved = normalizeTheme(user?.theme_mode);
        const localUserSaved = (() => {
            try {
                return normalizeTheme(localStorage.getItem(getUserThemeKey(userId)));
            } catch {
                return null;
            }
        })();

        // 1차 즉시 반영: DB에서 온 로그인 응답 값 → 계정별 로컬 캐시 → 현재 유지 값
        const immediate = userSaved || localUserSaved;
        if (immediate) {
            setThemeMode(immediate);
            persistLocalTheme(immediate, userId);
        }

        // 2차 서버 최신 값 확인 (다른 기기에서 바꾼 테마 동기화)
        if (userId !== 9999) {
            api.get('/basics/me/theme')
                .then((res) => {
                    const serverMode = normalizeTheme(res.data?.theme_mode);
                    if (serverMode) {
                        setThemeMode(serverMode);
                        persistLocalTheme(serverMode, userId);
                    }
                })
                .catch(() => {
                    // 네트워크 오류 시 로컬 저장값 유지
                });
        }
    }, [userId, user?.theme_mode]);

    const setTheme = useCallback((nextMode) => {
        const mode = normalizeTheme(nextMode);
        if (!mode) return;
        setThemeMode(mode);
        applyDomTheme(mode);
        persistLocalTheme(mode, userId);
        if (userId) {
            api.put('/basics/me/theme', { theme_mode: mode }).catch(() => {
                // 로컬 저장은 완료되어 다음 접속에도 유지됨
            });
        }
    }, [userId]);

    const toggleTheme = useCallback(() => {
        setTheme(themeMode === 'dark' ? 'light' : 'dark');
    }, [themeMode, setTheme]);

    // Apple design.md 조율 팔레트 기반 MUI ThemeProvider 브리지
    const muiTheme = useMemo(() => createTheme({
        palette: {
            mode: isDark ? 'dark' : 'light',
            primary: { main: isDark ? '#0071e3' : '#0066cc' },
            secondary: { main: isDark ? '#2997ff' : '#0066cc' },
            success: { main: isDark ? '#30d158' : '#1d8a3c' },
            warning: { main: isDark ? '#ff9f0a' : '#b25000' },
            error: { main: isDark ? '#ff453a' : '#d70015' },
            background: {
                default: isDark ? '#161618' : '#f5f5f7',
                paper: isDark ? '#252527' : '#ffffff',
            },
            text: {
                primary: isDark ? '#ffffff' : '#1d1d1f',
                secondary: isDark ? '#8e8e93' : '#7a7a7a',
            },
            divider: isDark ? 'rgba(255, 255, 255, 0.08)' : '#e0e0e0',
        },
        shape: { borderRadius: 8 },
        typography: {
            fontFamily: "'SF Pro Display', 'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Pretendard Variable', 'Pretendard', 'Noto Sans KR', 'Malgun Gothic', sans-serif",
        },
        components: {
            MuiPaper: {
                styleOverrides: {
                    root: {
                        backgroundImage: 'none',
                    },
                },
            },
            MuiDialog: {
                styleOverrides: {
                    paper: {
                        backgroundImage: 'none',
                        borderRadius: 18,
                        border: isDark ? '1px solid rgba(255, 255, 255, 0.14)' : '1px solid #e0e0e0',
                        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.22)',
                    },
                },
            },
            MuiButton: {
                styleOverrides: {
                    root: {
                        textTransform: 'none',
                        fontWeight: 600,
                        borderRadius: 8,
                    },
                },
            },
        },
    }), [isDark]);

    const value = useMemo(() => ({
        isDark,
        themeMode,
        setTheme,
        toggleTheme,
    }), [isDark, themeMode, setTheme, toggleTheme]);

    return (
        <ThemeContext.Provider value={value}>
            <MuiThemeProvider theme={muiTheme}>
                {children}
            </MuiThemeProvider>
        </ThemeContext.Provider>
    );
};

export const useTheme = () => {
    const ctx = useContext(ThemeContext);
    if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
    return ctx;
};

export default ThemeContext;
