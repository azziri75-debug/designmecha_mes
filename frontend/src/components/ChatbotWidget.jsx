import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { Bot, X, Send, Settings, RotateCcw, KeyRound, Loader2 } from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import useOverlayBack from '../hooks/useOverlayBack';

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
    const [showKeyForm, setShowKeyForm] = useState(false);
    const [apiKeyInput, setApiKeyInput] = useState('');
    const [savingKey, setSavingKey] = useState(false);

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
            setShowKeyForm(false);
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
                            ? 'fixed inset-x-3 bottom-20 h-[72vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-gray-100'
                            : 'fixed bottom-6 right-6 w-[390px] h-[570px] max-h-[82vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-gray-100'
                    }
                >
                    {/* 헤더 */}
                    <div className="px-4 py-3 bg-gradient-to-r from-blue-700 to-indigo-700 text-white flex items-center justify-between shrink-0">
                        <div className="flex items-center gap-2">
                            <Bot className="w-5 h-5" />
                            <div>
                                <div className="text-sm font-bold leading-tight">MES AI 도우미</div>
                                <div className="text-[11px] text-blue-100 leading-tight">
                                    {user.name} ({isAdmin ? '관리자' : '일반직원 · 본인 기록만 조회'})
                                </div>
                            </div>
                        </div>
                        <div className="flex items-center gap-1">
                            {isAdmin && (
                                <button
                                    type="button"
                                    onClick={() => setShowKeyForm((v) => !v)}
                                    className="p-1.5 rounded-lg hover:bg-white/15 transition-colors"
                                    title="Gemini API 키 설정"
                                >
                                    <Settings className="w-4 h-4" />
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={handleReset}
                                className="p-1.5 rounded-lg hover:bg-white/15 transition-colors"
                                title="대화 초기화"
                            >
                                <RotateCcw className="w-4 h-4" />
                            </button>
                            <button
                                type="button"
                                onClick={() => setOpen(false)}
                                className="p-1.5 rounded-lg hover:bg-white/15 transition-colors"
                                title="닫기"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>
                    </div>

                    {/* 관리자용 API 키 설정 폼 */}
                    {isAdmin && showKeyForm && (
                        <form onSubmit={handleSaveApiKey} className="p-3 bg-gray-800 border-b border-gray-700 space-y-2 shrink-0">
                            <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-300">
                                <KeyRound className="w-3.5 h-3.5" />
                                <span>Gemini API 키 설정 (운영 서버 DB 저장)</span>
                            </div>
                            <div className="text-[11px] text-gray-300 bg-gray-900/70 px-2.5 py-1.5 rounded border border-gray-700">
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
                                    className="flex-1 px-2.5 py-1.5 bg-gray-900 border border-gray-700 rounded-lg text-xs text-white outline-none focus:border-blue-500"
                                />
                                <button
                                    type="submit"
                                    disabled={savingKey}
                                    className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg"
                                >
                                    {savingKey ? '저장중' : '저장'}
                                </button>
                            </div>
                        </form>
                    )}

                    {/* API 키 미설정 경고 */}
                    {!status.configured && (
                        <div className="px-3 py-2 bg-amber-950/60 border-b border-amber-700/50 text-amber-200 text-xs shrink-0">
                            Gemini API 키가 설정되지 않았습니다. {isAdmin ? '우측 상단 톱니바퀴 아이콘에서 키를 등록해 주세요.' : '관리자에게 API 키 설정을 요청해 주세요.'}
                        </div>
                    )}

                    {/* 메시지 목록 */}
                    <div className="flex-1 overflow-y-auto p-3 space-y-3 bg-gray-950/60">
                        {messages.map((m, idx) => {
                            const isUser = m.role === 'user';
                            return (
                                <div key={idx} className={`flex ${isUser ? 'justify-end' : 'justify-start'}`}>
                                    <div
                                        className={`max-w-[85%] rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed whitespace-pre-wrap break-words ${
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
                                <div className="bg-gray-800 border border-gray-700 text-gray-300 rounded-2xl rounded-bl-sm px-3.5 py-2.5 text-xs flex items-center gap-2">
                                    <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-400" />
                                    <span>MES 데이터 조회 중...</span>
                                </div>
                            </div>
                        )}
                        <div ref={endRef} />
                    </div>

                    {/* 빠른 질문 칩 */}
                    <div className="px-3 py-2 bg-gray-900 border-t border-gray-800 flex gap-1.5 overflow-x-auto shrink-0">
                        {QUICK_PROMPTS.map((q) => (
                            <button
                                key={q}
                                type="button"
                                disabled={sending}
                                onClick={() => sendMessage(q)}
                                className="px-2.5 py-1 rounded-full bg-gray-800 hover:bg-gray-700 border border-gray-700 text-[11px] text-gray-200 whitespace-nowrap shrink-0 disabled:opacity-50"
                            >
                                {q}
                            </button>
                        ))}
                    </div>

                    {/* 입력창 */}
                    <div className="p-2.5 bg-gray-900 border-t border-gray-800 flex items-end gap-2 shrink-0">
                        <textarea
                            rows={1}
                            value={input}
                            onChange={(e) => setInput(e.target.value)}
                            onKeyDown={handleKeyDown}
                            placeholder="수주, 납품, 거래처, 생산, 구매/외주, 재고, 품질, 결산, 연차 등을 질문하세요..."
                            className="flex-1 resize-none px-3 py-2 bg-gray-800 border border-gray-700 rounded-xl text-xs text-white placeholder-gray-400 outline-none focus:border-blue-500 max-h-24"
                        />
                        <button
                            type="button"
                            onClick={() => sendMessage()}
                            disabled={sending || !input.trim()}
                            className="p-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-xl shrink-0"
                            aria-label="전송"
                        >
                            <Send className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}
        </div>,
        document.body
    );
};

export default ChatbotWidget;
