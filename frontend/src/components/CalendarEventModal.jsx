import React, { useState, useEffect, useMemo } from 'react';
import { X, Users, Calendar, Repeat, MapPin, Clock, Check, Bell } from 'lucide-react';
import api from '../lib/api';

const CATEGORIES = [
    { value: 'MEETING', label: '회의' },
    { value: 'BUSINESS_TRIP', label: '출장' },
    { value: 'TRAINING', label: '교육' },
    { value: 'VISITOR', label: '외부손님방문' },
    { value: 'OTHER', label: '기타' },
];

const WEEKDAYS = [
    { value: 0, label: '월' },
    { value: 1, label: '화' },
    { value: 2, label: '수' },
    { value: 3, label: '목' },
    { value: 4, label: '금' },
    { value: 5, label: '토' },
    { value: 6, label: '일' },
];

const CalendarEventModal = ({ open, onClose, initialDate, editEvent, onSaved }) => {
    const isEdit = Boolean(editEvent?.event_id);

    const [form, setForm] = useState({
        title: '',
        category: 'MEETING',
        start_date: initialDate || '',
        end_date: initialDate || '',
        is_all_day: true,
        start_time: '09:00',
        end_time: '10:00',
        location: '',
        description: '',
        is_all_staff: false,
        participant_ids: [],
        recurrence_type: 'NONE',
        recurrence_weekdays: [],
        recurrence_day: null,
        recurrence_end_date: '',
        notify_mode: 'NONE',
        notify_time: '08:30',
    });

    const [staffList, setStaffList] = useState([]);
    const [staffQuery, setStaffQuery] = useState('');
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (!open) return;
        api.get('/basics/staff/', { params: { limit: 500 } })
            .then((res) => {
                const list = Array.isArray(res.data) ? res.data : [];
                setStaffList(list.filter((s) => s.is_active !== false));
            })
            .catch(() => setStaffList([]));
    }, [open]);

    useEffect(() => {
        if (!open) return;
        if (editEvent) {
            setForm({
                title: editEvent.raw_title || editEvent.title || '',
                category: editEvent.category || 'MEETING',
                start_date: editEvent.start_date || initialDate || '',
                end_date: editEvent.end_date || editEvent.start_date || initialDate || '',
                is_all_day: editEvent.is_all_day ?? true,
                start_time: editEvent.start_time || '09:00',
                end_time: editEvent.end_time || '10:00',
                location: editEvent.location || '',
                description: editEvent.description || '',
                is_all_staff: Boolean(editEvent.is_all_staff),
                participant_ids: editEvent.participant_ids || [],
                recurrence_type: editEvent.recurrence_type || 'NONE',
                recurrence_weekdays: editEvent.recurrence_weekdays || [],
                recurrence_day: editEvent.recurrence_day ?? null,
                recurrence_end_date: editEvent.recurrence_end_date || '',
                notify_mode: editEvent.notify_mode || 'NONE',
                notify_time: editEvent.notify_time || '08:30',
            });
        } else {
            const d = initialDate || '';
            const dayNum = d ? Number(d.split('-')[2]) : 1;
            const wd = d ? (new Date(`${d}T00:00:00`).getDay() + 6) % 7 : 0;
            setForm({
                title: '',
                category: 'MEETING',
                start_date: d,
                end_date: d,
                is_all_day: true,
                start_time: '09:00',
                end_time: '10:00',
                location: '',
                description: '',
                is_all_staff: false,
                participant_ids: [],
                recurrence_type: 'NONE',
                recurrence_weekdays: [wd],
                recurrence_day: dayNum,
                recurrence_end_date: '',
                notify_mode: 'NONE',
                notify_time: '08:30',
            });
        }
        setStaffQuery('');
    }, [open, editEvent, initialDate]);

    const filteredStaff = useMemo(() => {
        const q = staffQuery.trim().toLowerCase();
        if (!q) return staffList;
        return staffList.filter(
            (s) =>
                (s.name || '').toLowerCase().includes(q) ||
                (s.department || '').toLowerCase().includes(q) ||
                (s.role || '').toLowerCase().includes(q)
        );
    }, [staffList, staffQuery]);

    if (!open) return null;

    const toggleParticipant = (id) => {
        setForm((prev) => {
            const exists = prev.participant_ids.includes(id);
            return {
                ...prev,
                is_all_staff: false,
                participant_ids: exists
                    ? prev.participant_ids.filter((x) => x !== id)
                    : [...prev.participant_ids, id],
            };
        });
    };

    const toggleWeekday = (wd) => {
        setForm((prev) => {
            const exists = prev.recurrence_weekdays.includes(wd);
            return {
                ...prev,
                recurrence_weekdays: exists
                    ? prev.recurrence_weekdays.filter((x) => x !== wd)
                    : [...prev.recurrence_weekdays, wd].sort((a, b) => a - b),
            };
        });
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!form.title.trim()) {
            alert('일정 제목을 입력해 주세요.');
            return;
        }
        if (!form.start_date) {
            alert('시작일을 선택해 주세요.');
            return;
        }
        setSaving(true);
        try {
            const payload = {
                title: form.title.trim(),
                category: form.category,
                start_date: form.start_date,
                end_date: form.recurrence_type === 'NONE' ? (form.end_date || form.start_date) : form.start_date,
                is_all_day: form.is_all_day,
                start_time: form.is_all_day ? null : form.start_time,
                end_time: form.is_all_day ? null : form.end_time,
                location: form.location.trim() || null,
                description: form.description.trim() || null,
                is_all_staff: form.is_all_staff,
                participant_ids: form.is_all_staff ? [] : form.participant_ids,
                recurrence_type: form.recurrence_type,
                recurrence_weekdays: form.recurrence_type === 'WEEKLY' ? form.recurrence_weekdays : [],
                recurrence_day: form.recurrence_type === 'MONTHLY'
                    ? (form.recurrence_day ?? Number(form.start_date.split('-')[2]))
                    : null,
                recurrence_end_date: form.recurrence_type !== 'NONE' && form.recurrence_end_date
                    ? form.recurrence_end_date
                    : null,
                notify_mode: form.notify_mode || 'NONE',
                notify_time: (form.notify_mode || 'NONE') === 'NONE' ? '08:30' : (form.notify_time || '08:30'),
            };
            if (isEdit) {
                await api.put(`/calendar/events/${editEvent.event_id}`, payload);
            } else {
                await api.post('/calendar/events', payload);
            }
            onSaved?.();
            onClose();
        } catch (err) {
            alert(err?.response?.data?.detail || '일정 저장 중 오류가 발생했습니다.');
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={onClose}>
            <div
                className="bg-gray-900 border border-gray-700 rounded-2xl w-full max-w-2xl max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="px-6 py-4 border-b border-gray-800 flex items-center justify-between bg-gray-800/50">
                    <div className="flex items-center gap-2">
                        <Calendar className="w-5 h-5 text-blue-400" />
                        <h2 className="text-lg font-bold text-white">
                            {isEdit ? '공유 일정 수정' : '새 공유 일정 등록'}
                        </h2>
                    </div>
                    <button onClick={onClose} className="text-gray-400 hover:text-white p-1 rounded-lg">
                        <X className="w-5 h-5" />
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="p-6 overflow-y-auto space-y-4 text-sm">
                    {/* 유형 + 제목 */}
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                        <div>
                            <label className="block text-xs text-gray-400 mb-1">일정 유형</label>
                            <select
                                value={form.category}
                                onChange={(e) => setForm({ ...form, category: e.target.value })}
                                className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white"
                            >
                                {CATEGORIES.map((c) => (
                                    <option key={c.value} value={c.value}>{c.label}</option>
                                ))}
                            </select>
                        </div>
                        <div className="sm:col-span-3">
                            <label className="block text-xs text-gray-400 mb-1">제목 *</label>
                            <input
                                type="text"
                                required
                                value={form.title}
                                onChange={(e) => setForm({ ...form, title: e.target.value })}
                                placeholder="예: 주간 생산 공정 회의, 고객사 미팅..."
                                className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white placeholder-gray-500"
                            />
                        </div>
                    </div>

                    {/* 날짜 및 시간 */}
                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3.5 space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                                <label className="block text-xs text-gray-400 mb-1">시작일 *</label>
                                <input
                                    type="date"
                                    required
                                    value={form.start_date}
                                    onChange={(e) => {
                                        const val = e.target.value;
                                        setForm((prev) => ({
                                            ...prev,
                                            start_date: val,
                                            end_date: prev.end_date && prev.end_date >= val ? prev.end_date : val,
                                            recurrence_day: val ? Number(val.split('-')[2]) : prev.recurrence_day,
                                        }));
                                    }}
                                    className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-white"
                                />
                            </div>
                            {form.recurrence_type === 'NONE' && (
                                <div>
                                    <label className="block text-xs text-gray-400 mb-1">종료일</label>
                                    <input
                                        type="date"
                                        value={form.end_date}
                                        min={form.start_date}
                                        onChange={(e) => setForm({ ...form, end_date: e.target.value })}
                                        className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-white"
                                    />
                                </div>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center gap-4">
                            <label className="flex items-center gap-2 cursor-pointer text-xs font-semibold text-gray-300">
                                <input
                                    type="checkbox"
                                    checked={form.is_all_day}
                                    onChange={(e) => setForm({ ...form, is_all_day: e.target.checked })}
                                    className="w-4 h-4 rounded border-gray-600 text-blue-500 bg-gray-900"
                                />
                                <Clock className="w-3.5 h-3.5 text-gray-400" />
                                <span>종일 일정</span>
                            </label>
                            {!form.is_all_day && (
                                <div className="flex items-center gap-2">
                                    <input
                                        type="time"
                                        value={form.start_time}
                                        onChange={(e) => setForm({ ...form, start_time: e.target.value })}
                                        className="bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1 text-white text-xs"
                                    />
                                    <span className="text-gray-500">~</span>
                                    <input
                                        type="time"
                                        value={form.end_time}
                                        onChange={(e) => setForm({ ...form, end_time: e.target.value })}
                                        className="bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1 text-white text-xs"
                                    />
                                </div>
                            )}
                        </div>
                    </div>

                    {/* 정기(반복) 일정 설정 */}
                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3.5 space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-blue-300">
                                <Repeat className="w-4 h-4" />
                                <span>정기 일정 (반복 설정)</span>
                            </div>
                            <select
                                value={form.recurrence_type}
                                onChange={(e) => setForm({ ...form, recurrence_type: e.target.value })}
                                className="bg-gray-900 border border-gray-700 rounded-lg px-3 py-1.5 text-xs text-white"
                            >
                                <option value="NONE">반복 안 함 (1회성)</option>
                                <option value="WEEKLY">매주 반복</option>
                                <option value="MONTHLY">매월 반복</option>
                                <option value="YEARLY">매년 반복</option>
                            </select>
                        </div>

                        {form.recurrence_type === 'WEEKLY' && (
                            <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs text-gray-400 mr-1">요일 선택:</span>
                                {WEEKDAYS.map((wd) => {
                                    const active = form.recurrence_weekdays.includes(wd.value);
                                    return (
                                        <button
                                            key={wd.value}
                                            type="button"
                                            onClick={() => toggleWeekday(wd.value)}
                                            className={`w-8 h-8 rounded-lg text-xs font-bold border transition-colors ${
                                                active
                                                    ? 'bg-blue-600 text-white border-blue-500'
                                                    : 'bg-gray-900 text-gray-400 border-gray-700 hover:bg-gray-800'
                                            }`}
                                        >
                                            {wd.label}
                                        </button>
                                    );
                                })}
                            </div>
                        )}

                        {form.recurrence_type === 'MONTHLY' && (
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="text-gray-400">매월</span>
                                <select
                                    value={form.recurrence_day ?? 1}
                                    onChange={(e) => setForm({ ...form, recurrence_day: Number(e.target.value) })}
                                    className="bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1.5 text-white"
                                >
                                    {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                                        <option key={d} value={d}>{d}일</option>
                                    ))}
                                    <option value={-1}>말일 (월말)</option>
                                </select>
                                <span className="text-gray-400">마다 반복</span>
                            </div>
                        )}

                        {form.recurrence_type !== 'NONE' && (
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="text-gray-400">반복 종료일 (선택):</span>
                                <input
                                    type="date"
                                    value={form.recurrence_end_date}
                                    min={form.start_date}
                                    onChange={(e) => setForm({ ...form, recurrence_end_date: e.target.value })}
                                    className="bg-gray-900 border border-gray-700 rounded-lg px-2.5 py-1 text-white"
                                />
                                {form.recurrence_end_date && (
                                    <button
                                        type="button"
                                        onClick={() => setForm({ ...form, recurrence_end_date: '' })}
                                        className="text-gray-400 hover:text-white underline"
                                    >
                                        초기화(무기한)
                                    </button>
                                )}
                            </div>
                        )}
                    </div>

                    {/* 장소 */}
                    <div>
                        <label className="block text-xs text-gray-400 mb-1 flex items-center gap-1">
                            <MapPin className="w-3.5 h-3.5" /> 장소 / 회의실 (선택)
                        </label>
                        <input
                            type="text"
                            value={form.location}
                            onChange={(e) => setForm({ ...form, location: e.target.value })}
                            placeholder="예: 대회의실, 본사 2층, 고객사 현장..."
                            className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white placeholder-gray-500"
                        />
                    </div>

                    {/* 참여 인원 선택 */}
                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-300">
                                <Users className="w-4 h-4" />
                                <span>참여 인원</span>
                                <span className="text-gray-400 font-normal">
                                    ({form.is_all_staff ? '전직원' : `${form.participant_ids.length}명 선택`})
                                </span>
                            </div>
                            <button
                                type="button"
                                onClick={() => setForm((prev) => ({
                                    ...prev,
                                    is_all_staff: !prev.is_all_staff,
                                    participant_ids: !prev.is_all_staff ? [] : prev.participant_ids,
                                }))}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-colors ${
                                    form.is_all_staff
                                        ? 'bg-emerald-600 text-white border-emerald-500'
                                        : 'bg-gray-900 text-gray-300 border-gray-700 hover:bg-gray-800'
                                }`}
                            >
                                {form.is_all_staff ? '✓ 전직원 선택됨' : '전직원 선택'}
                            </button>
                        </div>

                        {!form.is_all_staff && (
                            <>
                                <input
                                    type="text"
                                    value={staffQuery}
                                    onChange={(e) => setStaffQuery(e.target.value)}
                                    placeholder="직원 이름 / 부서 검색..."
                                    className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-1.5 text-xs text-white placeholder-gray-500"
                                />
                                <div className="max-h-36 overflow-y-auto grid grid-cols-2 sm:grid-cols-3 gap-1.5 pr-1">
                                    {filteredStaff.map((s) => {
                                        const selected = form.participant_ids.includes(s.id);
                                        return (
                                            <button
                                                key={s.id}
                                                type="button"
                                                onClick={() => toggleParticipant(s.id)}
                                                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border text-left transition-colors ${
                                                    selected
                                                        ? 'bg-blue-600/25 border-blue-500 text-blue-200 font-semibold'
                                                        : 'bg-gray-900/70 border-gray-800 text-gray-300 hover:bg-gray-800'
                                                }`}
                                            >
                                                <span className={`w-3.5 h-3.5 rounded flex items-center justify-center border ${
                                                    selected ? 'bg-blue-500 border-blue-400 text-white' : 'border-gray-600'
                                                }`}>
                                                    {selected && <Check className="w-2.5 h-2.5" />}
                                                </span>
                                                <span className="truncate">{s.name}</span>
                                                {s.department && (
                                                    <span className="text-[10px] text-gray-400 truncate">({s.department})</span>
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>
                            </>
                        )}
                    </div>

                    {/* 대상자 알림 설정 */}
                    <div className="bg-gray-800/40 border border-gray-800 rounded-xl p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 text-xs font-bold text-amber-300">
                                <Bell className="w-4 h-4" />
                                <span>대상자 알림 설정</span>
                            </div>
                            {form.notify_mode !== 'NONE' && (
                                <div className="flex items-center gap-1.5 text-xs">
                                    <span className="text-gray-400">푸시 시각:</span>
                                    <input
                                        type="time"
                                        value={form.notify_time || '08:30'}
                                        onChange={(e) => setForm({ ...form, notify_time: e.target.value })}
                                        className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-white text-xs"
                                    />
                                </div>
                            )}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            {[
                                { value: 'NONE', label: '알림 없음' },
                                { value: 'ON_DAY', label: '당일만 알림' },
                                { value: 'DAILY_UNTIL', label: '등록일부터 당일까지 매일' },
                            ].map((opt) => {
                                const active = (form.notify_mode || 'NONE') === opt.value;
                                return (
                                    <button
                                        key={opt.value}
                                        type="button"
                                        onClick={() => setForm({ ...form, notify_mode: opt.value })}
                                        className={`px-3 py-2 rounded-lg text-xs font-semibold border text-center transition-colors ${
                                            active
                                                ? 'bg-amber-600/25 border-amber-500 text-amber-200'
                                                : 'bg-gray-900/70 border-gray-800 text-gray-300 hover:bg-gray-800'
                                        }`}
                                    >
                                        {opt.label}
                                    </button>
                                );
                            })}
                        </div>
                        {form.notify_mode === 'ON_DAY' && (
                            <p className="text-[11px] text-gray-400">
                                일정 당일 지정 시각에 참여 대상자에게 푸시 알림과 앱 상단 배너로 안내됩니다.
                            </p>
                        )}
                        {form.notify_mode === 'DAILY_UNTIL' && (
                            <p className="text-[11px] text-gray-400">
                                등록일부터 일정 당일까지 평일(공휴일 제외) 및 일정 당일에 푸시 알림이 발송되며, 앱 상단 배너는 매일 표시됩니다.
                            </p>
                        )}
                    </div>

                    {/* 내용 */}
                    <div>
                        <label className="block text-xs text-gray-400 mb-1">상세 내용 / 비고</label>
                        <textarea
                            rows={3}
                            value={form.description}
                            onChange={(e) => setForm({ ...form, description: e.target.value })}
                            placeholder="일정에 대한 상세 내용이나 준비사항을 입력하세요."
                            className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white placeholder-gray-500"
                        />
                    </div>

                    <div className="flex justify-end gap-2 pt-2 border-t border-gray-800">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2 bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-lg text-sm font-medium"
                        >
                            취소
                        </button>
                        <button
                            type="submit"
                            disabled={saving}
                            className="px-5 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-sm font-bold disabled:opacity-50"
                        >
                            {saving ? '저장 중...' : (isEdit ? '수정 완료' : '일정 등록')}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
};

export default CalendarEventModal;
