import React, { useState, useEffect, useCallback } from 'react';
import { Box, Button } from '@mui/material';
import { useAuth } from '../contexts/AuthContext';
import api from '../lib/api';
import useSSE from '../hooks/useSSE';
import {
    Users as UsersIcon,
    CalendarDays as CalendarDaysIcon,
    ChevronLeft as ChevronLeftIcon,
    ChevronRight as ChevronRightIcon,
    AlertTriangle as ExclamationTriangleIcon,
    Clock as ClockIcon,
    RefreshCw,
    Download
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { format } from 'date-fns';
import ResizableTable from '../components/ResizableTable';

const ATTENDANCE_COLS = [
    { key: 'type',   label: 'Type',       width: 100 },
    { key: 'title',  label: 'Title',      width: 240 },
    { key: 'date',   label: 'Date',       width: 180 },
    { key: 'annual', label: 'Annual',     width: 80 },
    { key: 'sick',   label: 'Sick',       width: 80 },
    { key: 'event',  label: 'Event',      width: 80 },
    { key: 'etc',    label: 'Etc (Hrs)',  width: 100, noResize: true },
];


const AttendancePage = () => {
    const { user } = useAuth();
    const [staffList, setStaffList] = useState([]);
    const [selectedStaff, setSelectedStaff] = useState(null);
    const [attendanceData, setAttendanceData] = useState({});
    const [currentMonth, setCurrentMonth] = useState(new Date());
    const [activeTab, setActiveTab] = useState('calendar'); // calendar, history
    const [summaryData, setSummaryData] = useState(null);
    const [loading, setLoading] = useState(true);
    const [summaryLoading, setSummaryLoading] = useState(true);
    const [error, setError] = useState(null);
    const [showEditModal, setShowEditModal] = useState(false);
    const [editingRecord, setEditingRecord] = useState(null);
    const [editFormData, setEditFormData] = useState({
        clock_in_time: '',
        clock_out_time: '',
        attendance_status: 'NORMAL'
    });

    // Fetch staff list for sidebar
    useEffect(() => {
        // [Cleanup] 마운트 시 유령 데이터(과거 결재 삭제 후 남은 near records) 자동 삭제
        api.post('/hr/cleanup-ghost-data').catch(() => { }); // 실패해도 조용히 넘김

        const fetchStaff = async () => {
            try {
                const res = await api.get('/basics/staff/');
                setStaffList(res.data);
                if (res.data.length > 0 && !selectedStaff) {
                    setSelectedStaff(res.data[0]);
                } else if (res.data.length === 0) {
                    setLoading(false);
                    setSummaryLoading(false);
                }
            } catch (err) {
                console.error('Failed to fetch staff:', err);
                setLoading(false);
                setSummaryLoading(false);
            }
        };
        fetchStaff();
    }, []);

    const [approvalData, setApprovalData] = useState({});
    const [dutyData, setDutyData] = useState({});
    const [holidaysMap, setHolidaysMap] = useState({});

    // Fetch attendance for the selected staff and month
    const fetchAttendance = useCallback(async () => {
        if (!selectedStaff) return;

        setLoading(true);
        setError(null);
        try {
            const year = currentMonth.getFullYear();
            const month = currentMonth.getMonth() + 1;
            const res = await api.get(`/hr/attendance/${selectedStaff.id}/monthly`, {
                params: { year, month }
            });

            // Map records by day
            const mappedRecords = {};
            res.data.records.forEach(record => {
                const day = parseInt((record.record_date?.toString().split('-')?.[2]) || '0');
                mappedRecords[day] = record;
            });
            setAttendanceData(mappedRecords);

            // Map approvals by day
            const mappedApprovals = {};
            res.data.approval_items.forEach(doc => {
                if (!doc?.date || typeof doc.date !== 'string') return;
                const parts = (doc.date || '').toString().split('~');
                const startStr = parts[0].trim();
                const endStr = (parts[1] || parts[0]).trim();

                const [sY, sM, sD] = startStr.split('-').map(Number);
                const [eY, eM, eD] = endStr.split('-').map(Number);
                
                if (!sY || !sM || !sD || !eY || !eM || !eD) return;

                let d = new Date(sY, sM - 1, sD);
                const e = new Date(eY, eM - 1, eD);

                while (d <= e) {
                    if (d.getFullYear() === year && d.getMonth() + 1 === month) {
                        const day = d.getDate();
                        if (!mappedApprovals[day]) mappedApprovals[day] = [];
                        mappedApprovals[day].push(doc);
                    }
                    d.setDate(d.getDate() + 1);
                }
            });
            setApprovalData(mappedApprovals);

            // Map common duties by day
            const mappedDuties = {};
            (res.data.duties || []).forEach(duty => {
                const d = parseInt((duty.duty_date?.toString().split('-')?.[2]) || '0');
                if (d) {
                    if (!mappedDuties[d]) mappedDuties[d] = [];
                    mappedDuties[d].push(duty);
                }
            });
            setDutyData(mappedDuties);
            setHolidaysMap(res.data.holidays || {});

        } catch (err) {
            console.error('Failed to fetch attendance:', err);
            setError('근태 데이터를 불러오는데 실패했습니다.');
        } finally {
            setLoading(false);
        }
    }, [selectedStaff, currentMonth]);

    useEffect(() => {
        fetchAttendance();
    }, [fetchAttendance]);

    const fetchSummary = useCallback(async () => {
        if (!selectedStaff) return;
        setSummaryLoading(true);
        try {
            const year = currentMonth.getFullYear();
            const res = await api.get('/hr/attendance/summary', {
                params: { year, user_id: selectedStaff.id }
            });
            setSummaryData(res.data);
        } catch (err) {
            console.error('Failed to fetch summary:', err);
        } finally {
            setSummaryLoading(false);
        }
    }, [selectedStaff, currentMonth]);

    useEffect(() => {
        fetchSummary();
    }, [selectedStaff, fetchSummary]);

    // SSE: 출퇴근 기록 또는 결재 상태 변경 시 근태 화면 자동 갱신
    useSSE((eventType) => {
        if (eventType === 'attendance_updated' || eventType === 'approval_updated') {
            fetchAttendance();
            fetchSummary();
        }
    });

    const changeMonth = (offset) => {
        const next = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + offset, 1);
        setCurrentMonth(next);
    };

    const handleOpenEdit = (record) => {
        const toLocalISO = (dateStr) => {
            if (!dateStr) return '';
            const date = new Date(dateStr);
            const offset = date.getTimezoneOffset() * 60000;
            return new Date(date.getTime() - offset).toISOString().slice(0, 16);
        };

        setEditingRecord(record);
        setEditFormData({
            clock_in_time: toLocalISO(record.clock_in_time),
            clock_out_time: toLocalISO(record.clock_out_time),
            attendance_status: record.attendance_status || 'NORMAL'
        });
        setShowEditModal(true);
    };

    const handleUpdateAttendance = async () => {
        try {
            setLoading(true);
            await api.put(`/hr/attendance/records/${editingRecord.id}`, {
                clock_in_time: editFormData.clock_in_time || null,
                clock_out_time: editFormData.clock_out_time || null,
                attendance_status: editFormData.attendance_status,
                category: editingRecord.category
            });
            setShowEditModal(false);
            fetchAttendance();
        } catch (err) {
            console.error('Failed to update attendance:', err);
            alert('수정에 실패했습니다.');
        } finally {
            setLoading(false);
        }
    };

    const handleSyncAnnualLeave = async () => {
        if (!selectedStaff) return;
        const year = currentMonth.getFullYear();
        try {
            setLoading(true);
            await api.post(`/hr/sync-annual-leave/${selectedStaff.id}?year=${year}`);
            await fetchAttendance();
            await fetchSummary();
            alert(`✅ ${selectedStaff.name} 사원의 ${year}년 연차 데이터가 강제 동기화되었습니다.`);
        } catch (err) {
            alert('동기화 실패: ' + (err?.response?.data?.detail || err.message));
        } finally {
            setLoading(false);
        }
    };

    const handleSyncAttendance = async () => {
        if (!window.confirm("결재는 완료되었으나 누락된 근태/연차 기록을 찾아 복구하시겠습니까?")) return;
        
        try {
            setLoading(true);
            const res = await api.post('/hr/sync-attendance');
            alert(res.data.message);
            // 완료 후 화면 새로고침(데이터 재요청) 함수 호출
            fetchAttendance(); 
            fetchSummary();
        } catch (error) {
            alert("동기화 중 오류가 발생했습니다: " + (error?.response?.data?.detail || error.message));
        } finally {
            setLoading(false);
        }
    };

    // 개인별 월간 출근기록 및 근태(외출/조퇴/휴가 등) 엑셀 출력
    const handleExportExcel = () => {
        if (!selectedStaff) {
            alert('사원을 먼저 선택해 주세요.');
            return;
        }

        const year = currentMonth.getFullYear();
        const month = currentMonth.getMonth() + 1;
        const daysInMonth = new Date(year, month, 0).getDate();
        const dayNames = ['일', '월', '화', '수', '목', '금', '토'];
        const todayStr = format(new Date(), 'yyyyMMdd');

        // 통계 집계용 변수
        let weekdayCount = 0;
        let weekendCount = 0;
        let presentCount = 0;
        let lateCount = 0;
        let earlyLeaveCount = 0;
        let totalWorkMinutes = 0;

        const tableRows = [];

        for (let day = 1; day <= daysInMonth; day++) {
            const dateObj = new Date(year, month - 1, day);
            const dayOfWeekIdx = dateObj.getDay();
            const dayOfWeekName = dayNames[dayOfWeekIdx];
            const isWeekend = dayOfWeekIdx === 0 || dayOfWeekIdx === 6;
            const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

            if (isWeekend) weekendCount++;
            else weekdayCount++;

            const record = attendanceData[day];
            const approvals = approvalData[day] || [];

            // 1) 출퇴근 시간 포맷
            let inTimeStr = '-';
            let outTimeStr = '-';
            let workHoursStr = '-';

            if (record?.clock_in_time) {
                const inD = new Date(record.clock_in_time);
                inTimeStr = inD.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
            }
            if (record?.clock_out_time) {
                const outD = new Date(record.clock_out_time);
                outTimeStr = outD.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
            }

            // 근무시간 계산 (출퇴근 모두 기록된 경우)
            if (record?.clock_in_time && record?.clock_out_time) {
                const inD = new Date(record.clock_in_time);
                const outD = new Date(record.clock_out_time);
                let diffM = Math.max(0, Math.round((outD.getTime() - inD.getTime()) / 60000));
                
                // 4시간 초과 근무 시 법정 휴게시간(점심시간 등) 60분 공제
                if (diffM >= 240) {
                    diffM = Math.max(0, diffM - 60);
                }
                totalWorkMinutes += diffM;
                const h = Math.floor(diffM / 60);
                const m = diffM % 60;
                workHoursStr = `${h}시간 ${m}분 (${(diffM / 60).toFixed(1)}h)`;
            }

            // 2) 근태 상태 문자열
            let statusStr = '-';
            if (record) {
                presentCount++;
                if (record.attendance_status === 'LATE') {
                    statusStr = '지각';
                    lateCount++;
                } else if (record.attendance_status === 'EARLY_LEAVE') {
                    statusStr = '조퇴';
                    earlyLeaveCount++;
                } else if (record.attendance_status === 'ABSENT') {
                    statusStr = '결근';
                } else {
                    statusStr = '정상';
                }
            } else if (isWeekend) {
                statusStr = '주말/휴일';
            } else if (approvals.some(ap => ap.doc_type === 'VACATION' || ap.doc_type === 'LEAVE_REQUEST')) {
                statusStr = '휴가';
            } else {
                statusStr = '미체크';
            }

            // 3) 결재 내역 (휴가/외출/조퇴/특근) 문자열 조합
            let approvalSummaryList = [];
            let approvalDetailList = [];

            approvals.forEach(ap => {
                let valStr = ap.applied_value ? `${ap.applied_value}${ap.applied_unit || ''}` : '';
                
                if (ap.doc_type === 'VACATION' || ap.doc_type === 'LEAVE_REQUEST') {
                    approvalSummaryList.push(`휴가[${valStr || '1일'}]`);
                } else if (ap.doc_type === 'EARLY_LEAVE') {
                    const isOuting = ap.title?.includes('외출');
                    approvalSummaryList.push(`${isOuting ? '외출' : '조퇴'}[${valStr || '시간'}]`);
                } else if (ap.doc_type === 'OVERTIME') {
                    approvalSummaryList.push(`특근[${valStr || '시간'}]`);
                } else {
                    approvalSummaryList.push(`${ap.title || ap.doc_type}[${valStr}]`);
                }

                if (ap.title) {
                    approvalDetailList.push(`${ap.title} (${ap.status || '승인완료'})`);
                }
            });

            const approvalText = approvalSummaryList.length > 0 ? approvalSummaryList.join(', ') : '-';
            const detailText = approvalDetailList.length > 0 ? approvalDetailList.join(' / ') : (record?.content || '-');

            tableRows.push([
                dateStr,
                dayOfWeekName,
                isWeekend ? '주말' : '평일',
                inTimeStr,
                outTimeStr,
                workHoursStr,
                statusStr,
                approvalText,
                detailText
            ]);
        }

        // 총 근무시간 시간/분
        const totalWorkH = Math.floor(totalWorkMinutes / 60);
        const totalWorkM = totalWorkMinutes % 60;

        // AOA (Array of Arrays) 구성
        const aoa = [
            [`[${year}년 ${month}월] ${selectedStaff.name} 님의 근태 및 출근 기록부`],
            [],
            ['■ 사원 기본 정보'],
            ['성명', selectedStaff.name, '사원번호', selectedStaff.staff_no || '-', '부서', selectedStaff.department || '-', '직책', selectedStaff.role || '-'],
            ['조회연월', `${year}년 ${month}월`, '조회기간', `${year}-${String(month).padStart(2,'0')}-01 ~ ${year}-${String(month).padStart(2,'0')}-${daysInMonth}`, '출력일시', format(new Date(), 'yyyy-MM-dd HH:mm')],
            [],
            ['■ 월간 근태 요약 통계'],
            [
                '총 일수', `${daysInMonth}일`,
                '평일(근무일수)', `${weekdayCount}일`,
                '실출근일수', `${presentCount}일`,
                '지각', `${lateCount}회`,
                '조퇴', `${earlyLeaveCount}회`
            ],
            [
                '총 근무시간', `${totalWorkH}시간 ${totalWorkM}분 (${(totalWorkMinutes / 60).toFixed(1)}h)`,
                '총 연차', `${summaryData?.total_annual_days?.toFixed(1) || 0}일`,
                '사용 연차', `${summaryData?.total_vacation_days?.toFixed(1) || 0}일`,
                '잔여 연차', `${summaryData?.remaining_annual_days?.toFixed(1) || 0}일`,
                '외출/조퇴', `${summaryData?.total_leave_outing_hours?.toFixed(1) || 0}시간`,
                '특근', `${summaryData?.total_overtime_hours?.toFixed(1) || 0}시간`
            ],
            [],
            ['■ 일자별 출근 및 근태 상세 내역'],
            ['일자', '요일', '구분', '출근시간', '퇴근시간', '근무시간', '근태상태', '결재내역 (휴가/외출/조퇴/특근)', '상세 사유 및 비고'],
            ...tableRows
        ];

        const ws = XLSX.utils.aoa_to_sheet(aoa);

        // 열 너비 지정
        ws['!cols'] = [
            { wch: 14 }, // 일자
            { wch: 6 },  // 요일
            { wch: 8 },  // 구분
            { wch: 12 }, // 출근시간
            { wch: 12 }, // 퇴근시간
            { wch: 20 }, // 근무시간
            { wch: 12 }, // 근태상태
            { wch: 28 }, // 결재내역
            { wch: 38 }, // 상세 사유 및 비고
        ];

        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, `${year}년 ${month}월`);

        const fileName = `[${selectedStaff.name}]_${year}년${month}월_근태출근기록_${todayStr}.xlsx`;
        XLSX.writeFile(wb, fileName);
    };

    // Calendar generation logic
    const renderCalendar = () => {
        const year = currentMonth.getFullYear();
        const month = currentMonth.getMonth();
        const firstDay = new Date(year, month, 1).getDay();
        const daysInMonth = new Date(year, month + 1, 0).getDate();

        const days = [];
        // Vacant cells for previous month
        for (let i = 0; i < firstDay; i++) {
            days.push(<div key={`empty-${i}`} className="h-32 border-b border-r border-gray-800 bg-gray-950/40" />);
        }

        // Month days
        for (let day = 1; day <= daysInMonth; day++) {
            const record = attendanceData[day];
            const approvals = approvalData[day] || [];
            const duties = dutyData[day] || [];
            const dateKey = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const holidayName = holidaysMap[dateKey];
            const dayOfWeek = new Date(year, month, day).getDay();
            const isSunday = dayOfWeek === 0;
            const isSaturday = dayOfWeek === 6;
            const isToday = new Date().toDateString() === new Date(year, month, day).toDateString();
            const isAnomaly = record?.attendance_status === 'LATE' || record?.attendance_status === 'EARLY_LEAVE';

            const dayColorClass = isToday
                ? 'text-blue-400 bg-blue-500/20 px-1.5 py-0.5 rounded-full'
                : (holidayName || isSunday)
                    ? 'text-red-400'
                    : isSaturday
                        ? 'text-blue-400'
                        : 'text-gray-300';

            days.push(
                <div
                    key={day}
                    onClick={() => user?.user_type === 'ADMIN' && record && handleOpenEdit(record)}
                    className={`h-32 border-b border-r border-gray-800 p-2 transition-colors hover:bg-gray-800/40 relative overflow-y-auto custom-scrollbar ${isToday ? 'bg-blue-950/30' : holidayName ? 'bg-red-950/20' : ''} ${user?.user_type === 'ADMIN' ? 'cursor-pointer' : ''}`}
                >
                    <div className="flex justify-between items-start mb-1 gap-1">
                        <div className="flex items-center gap-1 min-w-0">
                            <span className={`text-sm font-bold shrink-0 ${dayColorClass}`}>
                                {day}
                            </span>
                            {holidayName && (
                                <span className="text-[9px] font-bold text-red-400 bg-red-500/15 border border-red-500/30 px-1 py-0.5 rounded truncate" title={holidayName}>
                                    {holidayName}
                                </span>
                            )}
                        </div>
                        {isAnomaly && (
                            <span className="flex items-center text-[9px] font-black text-red-400 bg-red-500/20 px-1.5 py-0.5 rounded-full shrink-0">
                                <ExclamationTriangleIcon className="w-2.5 h-2.5 mr-0.5" />
                                {record.attendance_status === 'LATE' ? '지각' : '조퇴'}
                            </span>
                        )}
                    </div>

                    {/* Attendance Clock In/Out */}
                    {record && (
                        <div className="mb-1.5">
                            <div className={`p-1 rounded border ${isAnomaly ? 'bg-red-950/30 border-red-800/60' : 'bg-gray-800/70 border-gray-700/70'}`}>
                                <div className="text-[9px] font-bold text-gray-300 flex justify-between tabular-nums">
                                    <span>IN {record.clock_in_time ? new Date(record.clock_in_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '--:--'}</span>
                                    <span>OUT {record.clock_out_time ? new Date(record.clock_out_time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '--:--'}</span>
                                </div>
                            </div>
                        </div>
                    )}

                    {/* Approval Labels (Vacation, Overtime, etc.) */}
                    <div className="space-y-1">
                        {approvals.map((ap, idx) => {
                            let config = { bg: 'bg-gray-800', text: 'text-gray-300', label: ap.title };
                            if (ap.doc_type === 'VACATION' || ap.doc_type === 'LEAVE_REQUEST') {
                                config = { bg: 'bg-blue-500/20', text: 'text-blue-300', label: '휴가' };
                            } else if (ap.doc_type === 'OVERTIME') {
                                config = { bg: 'bg-red-500/20', text: 'text-red-300', label: '특근' };
                            } else if (ap.doc_type === 'EARLY_LEAVE') {
                                config = { bg: 'bg-amber-500/20', text: 'text-amber-300', label: ap.title.includes('외출') ? '외출' : '조퇴' };
                            }

                            return (
                                <div key={idx} className={`${config.bg} ${config.text} text-[9px] font-black px-1.5 py-0.5 rounded flex items-center shadow-sm`}>
                                    <div className="w-1 h-1 rounded-full bg-current mr-1 animate-pulse" />
                                    {config.label}
                                </div>
                            );
                        })}

                        {/* 공용관리 당번 뱃지 */}
                        {duties.map((duty) => (
                            <div
                                key={`duty-${duty.id}`}
                                onClick={async (e) => {
                                    e.stopPropagation();
                                    if (user?.user_type !== 'ADMIN' && user?.id !== duty.staff_id) return;
                                    const nextStatus = duty.status === 'DONE' ? 'ASSIGNED' : 'DONE';
                                    try {
                                        await api.patch(`/hr/duties/schedules/${duty.id}`, { status: nextStatus });
                                        fetchAttendance();
                                    } catch (err) {
                                        console.error(err);
                                    }
                                }}
                                title={`공용관리 당번: ${duty.duty_name}${duty.status === 'DONE' ? ' (완료)' : ' (클릭 시 완료 전환)'}`}
                                className="text-[9px] font-bold px-1.5 py-0.5 rounded border flex items-center justify-between shadow-sm cursor-pointer"
                                style={{
                                    backgroundColor: `${duty.color || '#10b981'}18`,
                                    color: duty.color || '#059669',
                                    borderColor: `${duty.color || '#10b981'}55`,
                                }}
                            >
                                <span className="truncate">🧹 {duty.duty_name}</span>
                                {duty.status === 'DONE' && <span className="ml-1 text-[8px] font-black">✓</span>}
                            </div>
                        ))}
                    </div>

                    {!record && approvals.length === 0 && duties.length === 0 && !holidayName && (
                        <div className="mt-2 text-[10px] text-slate-300 italic text-center opacity-50">
                            -
                        </div>
                    )}
                </div>
            );
        }

        return days;
    };

    return (
        <div className="flex h-[calc(100vh-64px)] bg-gray-950 overflow-hidden font-sans text-gray-300">
            {/* Sidebar: Staff List */}
            <aside className="w-72 bg-gray-900 border-r border-gray-800 flex flex-col shadow-lg z-10">
                <div className="p-6 border-b border-gray-800 bg-gray-900/50">
                    <h2 className="flex items-center text-lg font-black text-gray-100">
                        <UsersIcon className="w-6 h-6 mr-2 text-blue-500" />
                        임직원 목록
                    </h2>
                    <p className="text-xs text-slate-500 mt-1 font-medium italic">총 {staffList.length}명의 대원이 활약 중</p>
                </div>
                <div className="flex-1 overflow-y-auto p-4 space-y-2 custom-scrollbar">
                    {staffList.map((staff) => (
                        <button
                            key={staff.id}
                            onClick={() => setSelectedStaff(staff)}
                            className={`w-full flex items-center p-3 rounded-xl transition-colors text-left ${selectedStaff?.id === staff.id
                                ? 'bg-[var(--color-primary)] text-white'
                                : 'hover:bg-[var(--bg-hover)] text-[var(--text-primary)] border border-transparent'
                                }`}
                        >
                            <div className={`w-10 h-10 rounded-full flex items-center justify-center text-sm font-black mr-3 ${selectedStaff?.id === staff.id ? 'bg-white/20' : 'bg-gray-800 text-gray-300'}`}>
                                {staff.name.substring(0, 1)}
                            </div>
                            <div className="flex-1 min-w-0">
                                <p className="font-bold truncate">{staff.name}</p>
                                <p className={`text-[10px] uppercase tracking-tighter ${selectedStaff?.id === staff.id ? 'text-white/75' : 'text-gray-400'}`}>
                                    {staff.role || 'MEMBER'}
                                </p>
                            </div>
                        </button>
                    ))}
                </div>
            </aside>

            {/* Main Content: Calendar */}
            <main className="flex-1 flex flex-col bg-gray-950 overflow-hidden">
                {/* Calendar Header */}
                <header className="px-8 py-6 bg-gray-900 border-b border-gray-800 flex items-center justify-between">
                    <div className="flex items-center space-x-6">
                        <div className="p-3 bg-blue-500/15 rounded-2xl border border-blue-500/30">
                            {activeTab === 'calendar' ? <CalendarDaysIcon className="w-8 h-8 text-blue-400" /> : <ClockIcon className="w-8 h-8 text-blue-400" />}
                        </div>
                        <div>
                            <h1 className="text-2xl font-black text-white">
                                {selectedStaff ? `${selectedStaff.name} 님의 근태` : '사원을 선택해 주세요'}
                            </h1>
                            <div className="flex items-center mt-1 space-x-1">
                                <button
                                    onClick={() => setActiveTab('calendar')}
                                    className={`px-3 py-1 rounded-full text-[10px] font-black tracking-tighter transition-all ${activeTab === 'calendar' ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/30' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}
                                >
                                    CALENDAR VIEW
                                </button>
                                <button
                                    onClick={() => setActiveTab('history')}
                                    className={`px-3 py-1 rounded-full text-[10px] font-black tracking-tighter transition-all ${activeTab === 'history' ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/30' : 'bg-gray-800 text-gray-300 hover:bg-gray-700'}`}
                                >
                                    HISTORY LIST
                                </button>
                            </div>
                        </div>
                    </div>

                    <div className="flex items-center gap-3 flex-wrap justify-end">
                        {(user?.is_sysadmin || user?.user_type === 'ADMIN') && (
                            <Button 
                                variant="outlined" 
                                color="warning" 
                                startIcon={<RefreshCw className="w-4 h-4" />}
                                onClick={handleSyncAttendance}
                                disabled={loading}
                                sx={{ ml: 2, fontWeight: 'bold' }}
                            >
                                누락 근태 일괄 동기화 (복구)
                            </Button>
                        )}
                        {user?.user_type === 'ADMIN' && selectedStaff && (
                            <button
                                onClick={handleSyncAnnualLeave}
                                disabled={loading}
                                className="text-[10px] font-black tracking-tight bg-orange-500 hover:bg-orange-400 text-white px-3 py-2 rounded-xl shadow-lg shadow-orange-900/30 flex items-center gap-1.5 transition-all disabled:opacity-50"
                                title="선택 사원의 연차 데이터를 전자결재 기준으로 강제 재계산합니다"
                            >
                                ⚡ 근태/연차 강제 동기화
                            </button>
                        )}
                        {/* 개인별 월간 출근기록 엑셀 출력 버튼 */}
                        <button
                            onClick={handleExportExcel}
                            disabled={!selectedStaff || loading}
                            className="text-[10px] font-black tracking-tight bg-emerald-600 hover:bg-emerald-500 text-white px-3 py-2 rounded-xl shadow-lg shadow-emerald-900/30 flex items-center gap-1.5 transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                            title={`${selectedStaff ? selectedStaff.name : '선택 사원'}의 ${currentMonth.getFullYear()}년 ${currentMonth.getMonth() + 1}월 출근 및 근태 기록을 엑셀로 다운로드합니다`}
                        >
                            <Download className="w-4 h-4" />
                            📥 출근기록 엑셀
                        </button>
                        <div className="flex items-center bg-gray-800 border border-gray-700 p-1.5 rounded-2xl shadow-inner">
                            <button
                                onClick={() => changeMonth(-1)}
                                className="p-2 hover:bg-gray-700 rounded-xl transition-all text-gray-300"
                            >
                                <ChevronLeftIcon className="w-5 h-5" />
                            </button>
                            <div className="px-6 text-lg font-black text-white tabular-nums">
                                {currentMonth.getFullYear()}년 {currentMonth.getMonth() + 1}월
                            </div>
                            <button
                                onClick={() => changeMonth(1)}
                                className="p-2 hover:bg-gray-700 rounded-xl transition-all text-gray-300"
                            >
                                <ChevronRightIcon className="w-5 h-5" />
                            </button>
                        </div>
                    </div>
                </header>

                {/* Always Visible Summary Info at Top */}
                {selectedStaff && summaryData && (
                    <Box sx={{ px: 8, pt: 4, pb: 0 }}>
                        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
                            {[
                                { label: '총 연차', value: summaryData.total_annual_days?.toFixed(1) || 0, unit: '일', dot: 'var(--color-primary-text)' },
                                { label: '잔여 연차', value: summaryData.remaining_annual_days?.toFixed(1) || 0, unit: '일', dot: 'var(--color-success-text)' },
                                { label: '사용 연차', value: summaryData.total_vacation_days?.toFixed(1) || 0, unit: '일', dot: 'var(--color-info-text)' },
                                { label: '병가', value: summaryData.total_sick_leave_days?.toFixed(1) || 0, unit: '일', dot: 'var(--color-danger-text)' },
                                { label: '경조휴가', value: summaryData.total_event_leave_days?.toFixed(1) || 0, unit: '일', dot: 'var(--color-warning-text)' },
                                { label: '외출/조퇴', value: summaryData.total_leave_outing_hours?.toFixed(1) || 0, unit: '시간', dot: 'var(--color-accent-text)' },
                                { label: '특근', value: summaryData.total_overtime_hours?.toFixed(1) || 0, unit: '시간', dot: 'var(--text-muted)' },
                            ].map((stat) => (
                                <div
                                    key={stat.label}
                                    className="p-4 rounded-[18px] border"
                                    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-default)' }}
                                >
                                    <div className="flex items-center gap-1.5 mb-1.5">
                                        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: stat.dot }} />
                                        <p className="text-xs font-semibold" style={{ color: 'var(--text-muted)' }}>{stat.label}</p>
                                    </div>
                                    <p className="text-2xl font-semibold tabular-nums tracking-[-0.32px]" style={{ color: 'var(--text-primary)' }}>
                                        {stat.value} <span className="text-xs font-normal" style={{ color: 'var(--text-muted)' }}>{stat.unit}</span>
                                    </p>
                                </div>
                            ))}
                        </div>
                    </Box>
                )}

                {/* Calendar Grid */}
                <div className="flex-1 overflow-auto p-8">
                    {loading ? (
                        <div className="h-full flex flex-col items-center justify-center space-y-4">
                            <div className="w-12 h-12 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
                            <p className="font-black text-slate-400 animate-pulse">데이터 로딩 중...</p>
                        </div>
                    ) : activeTab === 'calendar' ? (
                        <div className="bg-gray-900 rounded-[2.5rem] shadow-2xl border border-gray-800 overflow-hidden flex flex-col max-w-6xl mx-auto">
                            {/* Days Header */}
                            <div className="grid grid-cols-7 border-b border-gray-800 bg-gray-950/60">
                                {['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'].map((d, i) => (
                                    <div key={d} className={`py-4 text-center text-[11px] font-black tracking-[0.2em] ${i === 0 ? 'text-red-400' : i === 6 ? 'text-blue-400' : 'text-gray-400'}`}>
                                        {d}
                                    </div>
                                ))}
                            </div>

                            {/* Days Grid */}
                            <div className="grid grid-cols-7 flex-1 min-h-0 bg-gray-900">
                                {renderCalendar()}
                            </div>
                        </div>
                    ) : (
                        <div className="max-w-6xl mx-auto space-y-6">

                            {/* Records Table */}
                            <div className="bg-gray-900 rounded-[2.5rem] shadow-2xl border border-gray-800 overflow-hidden">
                                <div className="px-8 py-6 border-b border-gray-800 flex items-center justify-between bg-gray-900/50">
                                    <h3 className="font-black text-gray-100 flex items-center">
                                        <ClockIcon className="w-5 h-5 mr-2 text-blue-500" />
                                        전자결재 근태 내역
                                    </h3>
                                    <span className="text-[10px] font-black bg-blue-500/10 text-blue-500 px-3 py-1 rounded-full uppercase">
                                        {currentMonth.getFullYear()} Annual Records
                                    </span>
                                </div>
                                <ResizableTable
                                    columns={ATTENDANCE_COLS}
                                    className="w-full text-left"
                                    theadClassName="bg-gray-800/80 text-gray-400 font-semibold text-xs uppercase tracking-wider border-b border-gray-700"
                                    thClassName="px-8 py-4 text-[10px]"
                                    tbodyClassName="divide-y divide-gray-800"
                                >
                                    {summaryLoading ? (
                                        <tr>
                                            <td colSpan="7" className="px-8 py-12 text-center text-slate-400 font-bold animate-pulse">
                                                데이터 로딩 중...
                                            </td>
                                        </tr>
                                    ) : (!summaryData?.documents || summaryData.documents.length === 0) ? (
                                        <tr>
                                            <td colSpan="7" className="px-8 py-12 text-center text-slate-400 font-bold italic">
                                                기록이 없습니다.
                                            </td>
                                        </tr>
                                    ) : (
                                        summaryData.documents.map((doc) => (
                                            <tr key={doc.id} className="hover:bg-gray-800/40 transition-colors border-b border-gray-800 text-gray-300">
                                                <td className="px-8 py-4">
                                                    <span
                                                        className="px-2 py-1 rounded-md text-[9px] font-black uppercase border"
                                                        style={
                                                            doc.doc_type === 'VACATION' || doc.doc_type === 'LEAVE_REQUEST'
                                                                ? { backgroundColor: 'var(--color-accent-soft)', color: 'var(--color-accent-text)', borderColor: 'var(--color-accent-border)' }
                                                                : doc.doc_type === 'EARLY_LEAVE'
                                                                    ? { backgroundColor: 'var(--color-primary-soft)', color: 'var(--color-primary-text)', borderColor: 'var(--color-primary-border)' }
                                                                    : { backgroundColor: 'var(--bg-subtle)', color: 'var(--text-secondary)', borderColor: 'var(--border-default)' }
                                                        }
                                                    >
                                                        {doc.doc_type === 'VACATION' || doc.doc_type === 'LEAVE_REQUEST' ? '휴가원' : doc.doc_type === 'EARLY_LEAVE' ? '외출/조퇴' : doc.doc_type === 'OVERTIME' ? '야근/특근' : doc.doc_type}
                                                    </span>
                                                </td>
                                                <td className="px-8 py-4 text-sm font-bold text-gray-100">{doc.title}</td>
                                                <td className="px-8 py-4 text-xs font-bold text-slate-400 tabular-nums">{doc.date}</td>
                                                <td className="px-8 py-4 text-sm font-black text-[var(--text-primary)] text-center tabular-nums">
                                                    {(doc.doc_type === 'VACATION' || doc.doc_type === 'LEAVE_REQUEST') && (doc.vacation_type === '연차' || doc.vacation_type === '반차' || !doc.vacation_type)
                                                        ? `${doc.applied_value.toFixed(1)}일` : <span className="text-[var(--text-muted)]">-</span>}
                                                </td>
                                                <td className="px-8 py-4 text-sm font-black text-[var(--color-danger-text)] text-center tabular-nums">
                                                    {(doc.doc_type === 'VACATION' || doc.doc_type === 'LEAVE_REQUEST') && doc.vacation_type === '병가'
                                                        ? `${doc.applied_value.toFixed(1)}일` : <span className="text-[var(--text-muted)]">-</span>}
                                                </td>
                                                <td className="px-8 py-4 text-sm font-black text-[var(--color-warning-text)] text-center tabular-nums">
                                                    {(doc.doc_type === 'VACATION' || doc.doc_type === 'LEAVE_REQUEST') && doc.vacation_type === '경조휴가'
                                                        ? `${doc.applied_value.toFixed(1)}일` : <span className="text-[var(--text-muted)]">-</span>}
                                                </td>
                                                <td className="px-8 py-4 text-sm font-black text-[var(--text-primary)] text-right tabular-nums">
                                                    {doc.doc_type === 'EARLY_LEAVE' || doc.doc_type === 'OVERTIME'
                                                        ? `${doc.applied_value.toFixed(1)}시간` : <span className="text-[var(--text-muted)]">-</span>}
                                                </td>
                                            </tr>
                                        ))
                                    )}
                                </ResizableTable>
                            </div>
                        </div>
                    )}
                    {error && (
                        <div
                            className="mt-4 p-4 border rounded-2xl text-sm font-bold flex items-center justify-center shadow-sm"
                            style={{
                                backgroundColor: 'var(--color-danger-soft)',
                                borderColor: 'var(--color-danger-border)',
                                color: 'var(--color-danger-text)',
                            }}
                        >
                            <ExclamationTriangleIcon className="w-5 h-5 mr-2" />
                            {error}
                        </div>
                    )}
                </div>
            </main>

            {/* Attendance Edit Modal (Admin only) */}
            {
                showEditModal && (
                    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
                        <div className="bg-[var(--bg-surface)] rounded-[2rem] shadow-2xl w-full max-w-md overflow-hidden border border-[var(--border-default)]">
                            <div className="bg-[var(--bg-subtle)] px-8 py-6 border-b border-[var(--border-default)] flex justify-between items-center">
                                <h3 className="text-xl font-black text-[var(--text-primary)]">근태 기록 수정</h3>
                                <button onClick={() => setShowEditModal(false)} className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                                    <ChevronRightIcon className="w-6 h-6 rotate-90" />
                                </button>
                            </div>
                            <div className="p-8 space-y-6">
                                <div className="space-y-4">
                                    <div>
                                        <label className="block text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest mb-1.5 ml-1">사원명</label>
                                        <input type="text" disabled value={selectedStaff?.name || ''} className="w-full bg-[var(--bg-subtle)] border border-[var(--border-default)] rounded-2xl px-4 py-3 text-sm font-bold text-[var(--text-muted)]" />
                                    </div>
                                    <div>
                                        <label className="block text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest mb-1.5 ml-1">날짜</label>
                                        <input type="text" disabled value={editingRecord?.record_date || ''} className="w-full bg-[var(--bg-subtle)] border border-[var(--border-default)] rounded-2xl px-4 py-3 text-sm font-bold text-[var(--text-muted)]" />
                                    </div>
                                    <div className="grid grid-cols-2 gap-4">
                                        <div>
                                            <label className="block text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest mb-1.5 ml-1">출근 시간</label>
                                            <input
                                                type="datetime-local"
                                                value={editFormData.clock_in_time}
                                                onChange={e => setEditFormData({ ...editFormData, clock_in_time: e.target.value })}
                                                className="w-full bg-[var(--bg-subtle)] border-2 border-transparent focus:border-[var(--color-primary)] rounded-2xl px-4 py-3 text-sm font-bold text-[var(--text-primary)] outline-none transition-all"
                                            />
                                        </div>
                                        <div>
                                            <label className="block text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest mb-1.5 ml-1">퇴근 시간</label>
                                            <input
                                                type="datetime-local"
                                                value={editFormData.clock_out_time}
                                                onChange={e => setEditFormData({ ...editFormData, clock_out_time: e.target.value })}
                                                className="w-full bg-[var(--bg-subtle)] border-2 border-transparent focus:border-[var(--color-primary)] rounded-2xl px-4 py-3 text-sm font-bold text-[var(--text-primary)] outline-none transition-all"
                                            />
                                        </div>
                                    </div>
                                    <div>
                                        <label className="block text-[10px] font-black text-[var(--text-muted)] uppercase tracking-widest mb-1.5 ml-1">근태 상태</label>
                                        <select
                                            value={editFormData.attendance_status}
                                            onChange={e => setEditFormData({ ...editFormData, attendance_status: e.target.value })}
                                            className="w-full bg-[var(--bg-subtle)] border-2 border-transparent focus:border-[var(--color-primary)] rounded-2xl px-4 py-3 text-sm font-bold text-[var(--text-primary)] outline-none transition-all"
                                        >
                                            <option value="NORMAL">정상</option>
                                            <option value="LATE">지각</option>
                                            <option value="EARLY_LEAVE">조퇴</option>
                                            <option value="ABSENT">결근</option>
                                        </select>
                                    </div>
                                </div>
                                <div className="flex space-x-3 pt-4">
                                    <button
                                        onClick={() => setShowEditModal(false)}
                                        className="flex-1 px-6 py-4 bg-[var(--bg-subtle)] text-[var(--text-muted)] font-black rounded-2xl hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-all uppercase tracking-widest text-xs"
                                    >
                                        Cancel
                                    </button>
                                    <button
                                        onClick={handleUpdateAttendance}
                                        className="flex-[2] px-6 py-3.5 bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] text-white font-semibold rounded-full active:scale-[0.97] transition-all text-xs"
                                    >
                                        Save Changes
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                )
            }
        </div >
    );
};

export default AttendancePage;

