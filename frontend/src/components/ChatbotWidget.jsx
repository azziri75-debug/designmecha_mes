import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { Bot, X, Send, Settings, RotateCcw, KeyRound, Loader2, Type } from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import useOverlayBack from '../hooks/useOverlayBack';

const FONT_SIZE_STORAGE_KEY = 'mes_chatbot_font_size';
const FONT_SIZE_OPTIONS = [
    { key: 'sm', label: '작게', header: 15, sub: 12, message: 13.5, chip: 12.5, input: 14 },
    { key: 'md', label: '보통', header: 16, sub: 12.5, message: 15.5, chip: 13.5, input: 15.5 },
    { key: 'lg', label: '크게', header: 17, sub: 13.5, message: 17.5, chip: 15, input: 17 },
    { key: 'xl', label: '특대', header: 18.5, sub: 14, message: 20, chip: 16.5, input: 19 },
];

const QUICK_PROMPTS = [
    '이번 달 수주·매출 현황 알려줘',
    '미납 수주 및 최근 납품 내역',
    '현재 생산중인 품목 알려줘',
    '재고 현황 요약해줘',
    '거래처 목록 요약해줘',
    '내 남은 연차 알려줘',
];

const INITIAL_BOT_MESSAGE = {
    role: 'assistant',
    text: '안녕하세요! DESIGNMECHA MES AI 도우미입니다.\n수주·납품·거래처·품목/BOM·생산·구매/외주·재고·품질·결산·전자결재·근태·작업일지 등 시스템에 등록된 모든 업무 정보를 물어보세요.',
};

const ChatbotWidget = ({ isMobile: isMobileProp = false }) => {
    const { user } = useAuth();
    const location = useLocation();
    const isAdmin = user?.user_type === 'ADMIN' || Boolean(user?.is_sysadmin);

    const [open, setOpen] = useState(false);
    const [messages, setMessages] = useState([INITIAL_BOT_MESSAGE]);
    const [input, setInput] = useState('');
    const [sending, setSending] = useState(false);
    const [isNarrow, setIsNarrow] = useState(() => (
        typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(max-width: 768px)').matches
            : false
    ));

    const [status, setStatus] = useState({ configured: true, is_admin: isAdmin, key_source: null });
    const [showSettings, setShowSettings] = useState(false);
    const [fontSizeKey, setFontSizeKey] = useState(() => {
        try {
            const saved = localStorage.getItem(FONT_SIZE_STORAGE_KEY);
            return FONT_SIZE_OPTIONS.some((o) => o.key === saved) ? saved : 'md';
        } catch {
            return 'md';
        }
    });
    const [apiKeyInput, setApiKeyInput] = useState('');
    const [savingKey, setSavingKey] = useState(false);

    const fontCfg = FONT_SIZE_OPTIONS.find((o) => o.key === fontSizeKey) || FONT_SIZE_OPTIONS[1];

    const handleChangeFontSize = (key) => {
        setFontSizeKey(key);
        try {
            localStorage.setItem(FONT_SIZE_STORAGE_KEY, key);
        } catch {
            // ignore
        }
    };

    const endRef = useRef(null);

    useEffect(() => {
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
        const mq = window.matchMedia('(max-width: 768px)');
        const onChange = (e) => setIsNarrow(e.matches);
        setIsNarrow(mq.matches);
        if (mq.addEventListener) {
            mq.addEventListener('change', onChange);
            return () => mq.removeEventListener('change', onChange);
        }
        mq.addListener(onChange);
        return () => mq.removeListener(onChange);
    }, []);

    const isMobileUa = typeof navigator !== 'undefined'
        && /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
    const isMobile = Boolean(isMobileProp) || location.pathname.startsWith('/mobile') || isNarrow || isMobileUa;

    useOverlayBack(open, () => setOpen(false), 'mes-chatbot');

    useEffect(() => {
        if (!user || !open) return;
        api.get('/chatbot/status')
            .then((res) => setStatus(res.data || { configured: false }))
            .catch(() => {});
    }, [user, open]);

    useEffect(() => {
        if (open) {
            endRef.current?.scrollIntoView({ behavior: 'smooth' });
        }
    }, [messages, open, sending]);

    if (!user || typeof document === 'undefined') return null;

    const sendMessage = async (textOverride) => {
        const msg = (textOverride !== undefined ? textOverride : input).trim();
        if (!msg || sending) return;

        const nextHistory = messages.slice(-8).map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            text: m.text,
        }));

        setMessages((prev) => [...prev, { role: 'user', text: msg }]);
        if (textOverride === undefined) setInput('');
        setSending(true);

        try {
            const res = await api.post('/chatbot/ask', {
                message: msg,
                history: nextHistory,
            });
            const reply = res.data?.reply || '응답을 받지 못했습니다.';
            setMessages((prev) => [...prev, { role: 'assistant', text: reply }]);
        } catch (err) {
            const detail = err?.response?.data?.detail || '챗봇 응답 중 오류가 발생했습니다.';
            setMessages((prev) => [...prev, { role: 'assistant', text: `⚠️ ${detail}` }]);
        } finally {
            setSending(false);
        }
    };

    const handleSaveApiKey = async (e) => {
        e.preventDefault();
        if (!apiKeyInput.trim()) return alert('Gemini API 키를 입력해 주세요.');
        setSavingKey(true);
        try {
            const res = await api.put('/chatbot/api-key', { api_key: apiKeyInput.trim() });
            setStatus((prev) => ({
                ...prev,
                configured: Boolean(res.data?.configured),
                masked_key: res.data?.masked_key || null,
                key_source: res.data?.key_source || null,
            }));
            setApiKeyInput('');
            setShowSettings(false);
            alert('Gemini API 키가 저장되었습니다.');
        } catch (err) {
            alert(err?.response?.data?.detail || 'API 키 저장 실패');
        } finally {
            setSavingKey(false);
        }
    };

    const handleKeyDown = (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        }
    };

    const handleReset = () => {
        setMessages([INITIAL_BOT_MESSAGE]);
    };

    return createPortal(
        <div className="mes-chatbot-root">
            {/* 플로팅 버튼 */}
            {!open && (
                <button
                    type="button"
                    onClick={() => setOpen(true)}
                    aria-label="MES AI 챗봇 열기"
                    title="MES AI 도우미"
                    style={{
                        position: 'fixed',
                        bottom: isMobile ? '80px' : '24px',
                        right: isMobile ? '16px' : '24px',
                        width: isMobile ? '52px' : '56px',
                        height: isMobile ? '52px' : '56px',
                        borderRadius: '9999px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        border: 'none',
                        cursor: 'pointer',
                        zIndex: 1250,
                        backgroundColor: '#2563eb',
                        color: '#ffffff',
                        boxShadow: '0 10px 25px rgba(30, 58, 138, 0.45)',
                        transform: 'translate3d(0, 0, 0)',
                        WebkitTransform: 'translate3d(0, 0, 0)',
                    }}
                    className={
                        isMobile
                            ? 'hover:bg-blue-500 transition-transform active:scale-95'
                            : 'hover:bg-blue-500 transition-transform hover:scale-105'
                    }
                >
                    <Bot width={28} height={28} style={{ width: 28, height: 28, display: 'block', flexShrink: 0 }} />
                </button>
            )}

            {/* 대화창 */}
            {open && (
                <div
                    style={{ zIndex: 1300 }}
                    className={
                        isMobile
                            ? 'fixed inset-x-2.5 bottom-20 h-[76vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-gray-100'
                            : fontSizeKey === 'lg' || fontSizeKey === 'xl'
                                ? 'fixed bottom-6 right-6 w-[480px] h-[680px] max-h-[86vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-gray-100'
                                : 'fixed bottom-6 right-6 w-[440px] h-[640px] max-h-[85vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-gray-100'
                    }
                >
                    {/* 헤더 */}
                    <div className="px-4 py-3 bg-gradient-to-r from-blue-700 to-indigo-700 text-white flex items-center justify-between shrink-0">
                        <div className="flex items-center gap-2.5">
                            <Bot className="w-5 h-5 shrink-0" />
                            <div>
                                <div className="font-bold leading-tight" style={{ fontSize: `${fontCfg.header}px` }}>
                                    MES AI 도우미
                                </div>
                                <div className="text-blue-100 leading-tight mt-0.5" style={{ fontSize: `${fontCfg.sub}px` }}>
                                    {user.name} ({isAdmin ? '관리자' : '일반직원 · 본인 기록만 조회'})
                                </div>
                            </div>
                        </div>
                        <div className="flex items-center gap-1">
                            <button
                                type="button"
                                onClick={() => setShowSettings((v) => !v)}
                                className={`p-2 rounded-lg transition-colors ${showSettings ? 'bg-white/25' : 'hover:bg-white/15'}`}
                                title="챗봇 설정"
                                aria-label="챗봇 설정"
                            >
                                <Settings width={18} height={18} />
                            </button>
                            <button
                                type="button"
                                onClick={handleReset}
                                className="p-2 rounded-lg hover:bg-white/15 transition-colors"
                                title="대화 초기화"
                                aria-label="대화 초기화"
                            >
                                <RotateCcw width={18} height={18} />
                            </button>
                            <button
                                type="button"
                                onClick={() => setOpen(false)}
                                className="p-2 rounded-lg hover:bg-white/15 transition-colors"
                                title="닫기"
                                aria-label="닫기"
                            >
                                <X width={18} height={18} />
                            </button>
                        </div>
                    </div>

                    {/* 챗봇 설정 패널 (글자 크기 설정: 전체 / API 키 설정: 관리자) */}
                    {showSettings && (
                        <div className="p-3.5 bg-gray-800 border-b border-gray-700 space-y-3 shrink-0">
                            <div className="space-y-2">
                                <div className="flex items-center justify-between">
                                    <div className="flex items-center gap-1.5 text-sm font-semibold text-blue-300">
                                        <Type className="w-4 h-4 text-blue-400" />
                                        <span>글자 크기 설정</span>
                                    </div>
                                    <span className="text-xs text-gray-300">{fontCfg.message}px</span>
                                </div>
                                <div className="grid grid-cols-4 gap-1.5">
                                    {FONT_SIZE_OPTIONS.map((opt) => {
                                        const active = opt.key === fontSizeKey;
                                        return (
                                            <button
                                                key={opt.key}
                                                type="button"
                                                onClick={() => handleChangeFontSize(opt.key)}
                                                style={{
                                                    backgroundColor: active ? '#2563eb' : '#111827',
                                                    color: active ? '#ffffff' : '#d1d5db',
                                                    borderColor: active ? '#3b82f6' : '#374151',
                                                    fontSize: '13px',
                                                }}
                                                className="py-2 rounded-lg border font-semibold transition-colors"
                                            >
                                                {opt.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>

                            {isAdmin && (
                                <form onSubmit={handleSaveApiKey} className="pt-2.5 border-t border-gray-700 space-y-2">
                                    <div className="flex items-center gap-1.5 text-sm font-semibold text-amber-300">
                                        <KeyRound className="w-4 h-4" />
                                        <span>Gemini API 키 설정 (운영 서버 DB 저장)</span>
                                    </div>
                                    <div className="text-gray-300 bg-gray-900/70 px-2.5 py-1.5 rounded border border-gray-700" style={{ fontSize: '12.5px' }}>
                                        {status.configured
                                            ? `적용 키: ${status.masked_key || '설정됨'} (출처: ${status.key_source === 'db' ? 'DB 저장 키' : '서버 환경변수'})`
                                            : '현재 설정된 키가 없습니다.'}
                                    </div>
                                    <div className="flex gap-2">
                                        <input
                                            type="password"
                                            value={apiKeyInput}
                                            onChange={(e) => setApiKeyInput(e.target.value)}
                                            placeholder="AIzaSy... 키 입력"
                                            style={{ fontSize: '13.5px' }}
                                            className="flex-1 px-3 py-2 bg-gray-900 border border-gray-700 rounded-lg text-white outline-none focus:border-blue-500"
                                        />
                                        <button
                                            type="submit"
                                            disabled={savingKey}
                                            style={{ fontSize: '13.5px' }}
                                            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white font-semibold rounded-lg"
                                        >
                                            {savingKey ? '저장중' : '저장'}
                                        </button>
                                    </div>
                                </form>
                            )}
                        </div>
                    )}

                    {/* API 키 미설정 경고 */}
                    {!status.configured && (
                        <div
                            style={{ fontSize: '13.5px' }}
                            className="px-3.5 py-2 bg-amber-950/60 border-b border-amber-700/50 text-amber-200 shrink-0"
                        >
                            Gemini API 키가 설정되지 않았습니다. {isAdmin ? '우측 상단 톱니바퀴 아이콘에서 키를 등록해 주세요.' : '관리자에게 API 키 설정을 요청해 주세요.'}
                        </div>
                    )}

                    {/* 메시지 목록 */}
                    <div className="flex-1 overflow-y-auto p-3.5 space-y-3 bg-gray-950/60">
                        {messages.map((m, idx) => {
                            const isUser = m.role === 'user';
                            return (
                                <div key={idx} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                                    <div
                                        style={{ fontSize: `${fontCfg.message}px`, lineHeight: 1.6 }}
                                        className={`max-w-[88%] rounded-2xl px-4 py-3 whitespace-pre-wrap break-words ${
                                            isUser
                                                ? 'bg-blue-600 text-white rounded-br-sm'
                                                : 'bg-gray-800 border border-gray-700 text-gray-100 rounded-bl-sm'
                                        }`}
                                    >
                                        {m.text}
                                    </div>
                                </div>
                            );
                        })}

                        {sending && (
                            <div className="flex justify-start">
                                <div
                                    style={{ fontSize: `${fontCfg.message}px`, lineHeight: 1.6 }}
                                    className="bg-gray-800 border border-gray-700 text-gray-300 rounded-2xl rounded-bl-sm px-4 py-3 flex items-center gap-2"
                                >
                                    <Loader2 className="w-4 h-4 animate-spin text-blue-400 shrink-0" />
                                    <span>MES 데이터 조회 중...</span>
                                </div>
                            </div>
                        )}
                        <div ref={endRef} />
                    </div>

                    {/* 빠른 질문 칩 */}
                    <div className="px-3 py-2.5 bg-gray-900 border-t border-gray-800 flex gap-2 overflow-x-auto shrink-0">
                        {QUICK_PROMPTS.map((q) => (
                            <button
                                key={q}
                                type="button"
                                disabled={sending}
                                onClick={() => sendMessage(q)}
                                style={{ fontSize: `${fontCfg.chip}px` }}
                                className="px-3 py-1.5 rounded-full bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-200 whitespace-nowrap shrink-0 disabled:opacity-50"
                            >
                                {q}
                            </button>
                        ))}
                    </div>

                    {/* 입력창 */}
                    <div className="p-3 bg-gray-900 border-t border-gray-800 flex items-end gap-2 shrink-0">
                        <textarea
                            rows={1}
                            value={input}
                            onChange={(e) => setInput(e.target.value)}
                            onKeyDown={handleKeyDown}
                            placeholder="수주, 납품, 거래처, 생산, 구매/외주, 재고, 품질, 결산, 연차 등을 질문하세요..."
                            style={{
                                fontSize: `${isMobile ? Math.max(16, fontCfg.input) : fontCfg.input}px`,
                                lineHeight: 1.5,
                            }}
                            className="flex-1 resize-none px-3.5 py-2.5 bg-gray-800 border border-gray-700 rounded-xl text-white placeholder-gray-400 outline-none focus:border-blue-500 max-h-32"
                        />
                        <button
                            type="button"
                            onClick={() => sendMessage()}
                            disabled={sending || !input.trim()}
                            className="p-3 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-xl shrink-0"
                            aria-label="전송"
                        >
                            <Send width={18} height={18} />
                        </button>
                    </div>
                </div>
            )}
        </div>,
        document.body
    );
};

export default ChatbotWidget;
