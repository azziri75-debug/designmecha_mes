import React, { useState } from 'react';
import { Factory, LogIn, Eye, EyeOff } from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';

const LoginPage = () => {
    const { login } = useAuth();
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [showPassword, setShowPassword] = useState(false);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const handleSubmit = async (e) => {
        e.preventDefault();
        setError('');
        setLoading(true);
        try {
            const res = await api.post('/basics/login', { username, password });
            login(res.data);
        } catch (err) {
            setError(err.response?.data?.detail || '로그인에 실패했습니다.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div
            className="min-h-screen flex items-center justify-center p-4"
            style={{ background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
        >
            <div className="w-full max-w-md">
                {/* Logo */}
                <div className="text-center mb-8">
                    <div
                        className="inline-flex items-center justify-center w-14 h-14 rounded-2xl mb-4 text-white"
                        style={{ background: 'var(--color-primary)' }}
                    >
                        <Factory className="w-7 h-7" />
                    </div>
                    <h1
                        className="text-2xl font-semibold tracking-[-0.32px]"
                        style={{ color: 'var(--text-primary)' }}
                    >
                        DESIGNMECHA MES
                    </h1>
                    <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
                        생산관리 시스템
                    </p>
                </div>

                {/* Login Card */}
                <div
                    className="rounded-[18px] border p-8"
                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
                >
                    <h2
                        className="text-base font-semibold tracking-[-0.24px] mb-6"
                        style={{ color: 'var(--text-primary)' }}
                    >
                        로그인
                    </h2>

                    {error && (
                        <div
                            className="mb-4 p-3 rounded-lg border text-sm"
                            style={{
                                background: 'var(--color-danger-soft)',
                                borderColor: 'var(--color-danger-border)',
                                color: 'var(--color-danger-text)',
                            }}
                        >
                            {error}
                        </div>
                    )}

                    <form onSubmit={handleSubmit} className="space-y-4">
                        <div className="space-y-1.5">
                            <label className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                                사원 이름 (ID)
                            </label>
                            <input
                                type="text"
                                value={username}
                                onChange={(e) => setUsername(e.target.value)}
                                className="w-full h-[42px] rounded-lg px-3.5 text-sm border outline-none focus:border-[#0071e3] transition-colors"
                                style={{
                                    background: 'var(--bg-subtle)',
                                    borderColor: 'var(--border-default)',
                                    color: 'var(--text-primary)',
                                }}
                                placeholder="이름을 입력하세요"
                                required
                                autoFocus
                            />
                        </div>

                        <div className="space-y-1.5">
                            <label className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>
                                비밀번호
                            </label>
                            <div className="relative">
                                <input
                                    type={showPassword ? 'text' : 'password'}
                                    value={password}
                                    onChange={(e) => setPassword(e.target.value)}
                                    className="w-full h-[42px] rounded-lg px-3.5 pr-11 text-sm border outline-none focus:border-[#0071e3] transition-colors"
                                    style={{
                                        background: 'var(--bg-subtle)',
                                        borderColor: 'var(--border-default)',
                                        color: 'var(--text-primary)',
                                    }}
                                    placeholder="비밀번호를 입력하세요"
                                    required
                                />
                                <button
                                    type="button"
                                    onClick={() => setShowPassword(!showPassword)}
                                    className="absolute right-3 top-1/2 -translate-y-1/2 transition-colors"
                                    style={{ color: 'var(--text-muted)' }}
                                    aria-label={showPassword ? '비밀번호 숨기기' : '비밀번호 보기'}
                                >
                                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                                </button>
                            </div>
                        </div>

                        <button
                            type="submit"
                            disabled={loading}
                            className="w-full h-[42px] mt-2 text-white text-sm font-semibold rounded-full transition-opacity flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed hover:opacity-95"
                            style={{ background: 'var(--color-primary)' }}
                        >
                            <LogIn className="w-4 h-4" />
                            {loading ? '로그인 중...' : '로그인'}
                        </button>
                    </form>
                </div>

                <p className="text-center text-xs mt-6" style={{ color: 'var(--text-muted)' }}>
                    © 2026 DesignMecha MES ERP. All rights reserved.
                </p>
            </div>
        </div>
    );
};

export default LoginPage;
