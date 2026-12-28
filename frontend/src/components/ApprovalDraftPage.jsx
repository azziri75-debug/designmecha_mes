import React, { useState, useRef, useEffect } from 'react';
import {
    Box, Button, TextField, Typography, Paper, Tabs, Tab,
    IconButton, Select, MenuItem, InputLabel, FormControl,
    createTheme, ThemeProvider
} from '@mui/material';
import { Printer, FileDown, Plus, Trash2, FileText, Send, UserCheck, X, CheckCircle2, MessageSquare } from 'lucide-react';
import html2canvas from 'html2canvas';
import jsPDF from 'jspdf';
import { useNavigate, useSearchParams } from 'react-router-dom';
import api from '../lib/api';
import MultiFileUpload from './MultiFileUpload';
import { formatNumber, safeParseJSON } from '../lib/utils';
import { format } from 'date-fns';
import { printAsImage, generateA4PDF } from '../lib/printUtils';
import { useAuth } from '../contexts/AuthContext';
import { normalizeTimeHHMM, validateEarlyLeaveTimes, validateOvertimeTimes } from '../lib/approvalTimeUtils';

// Import New Components
import ApprovalLineSelector from './ApprovalLineSelector';
import InternalDraftForm from './InternalDraftForm';
import ExpenseReportForm from './ExpenseReportForm';
import ConsumablesPurchaseForm from './ConsumablesPurchaseForm';
import EarlyLeaveForm from './EarlyLeaveForm';
import LeaveRequestForm from './LeaveRequestForm';
import OvertimeWorkForm from './OvertimeWorkForm';
import PurchaseOrderForm from './PurchaseOrderForm';
import ImportPurchaseOrderForm from './ImportPurchaseOrderForm';
import BusinessTripExpenseForm from './BusinessTripExpenseForm';
import ApprovalGrid from './ApprovalGrid';

const a4LightTheme = createTheme({
    palette: {
        mode: 'light',
        background: { default: '#ffffff', paper: '#ffffff' },
        text: { primary: '#000000', secondary: '#4b5563' },
    },
    components: {
        MuiPaper: {
            styleOverrides: {
                root: { backgroundColor: '#ffffff', color: '#000000', backgroundImage: 'none' },
            },
        },
        MuiMenu: {
            styleOverrides: {
                paper: { backgroundColor: '#ffffff', color: '#000000', backgroundImage: 'none' },
            },
        },
        MuiMenuItem: {
            styleOverrides: {
                root: { color: '#000000' },
            },
        },
    },
});

const DOC_TYPES = [
    { value: 'INTERNAL_DRAFT', label: '내부기안' },
    { value: 'EXPENSE_REPORT', label: '지출결의서' },
    { value: 'BUSINESS_TRIP', label: '출장여비정산서' },
    { value: 'LEAVE_REQUEST', label: '휴가원' },
    { value: 'EARLY_LEAVE', label: '조퇴/외출원' },
    { value: 'CONSUMABLES_PURCHASE', label: '소모품 구매신청서' },
    { value: 'OVERTIME', label: '야근/특근신청서' },
    { value: 'PURCHASE_ORDER', label: '구매발주서' },
    { value: 'IMPORT_PURCHASE_ORDER', label: '해외발주서 (Import PO)' },
];

const ApprovalDraftPage = ({ documentData: initialData, onSave, onCancel }) => {
    const { user: currentUser } = useAuth();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const docIdFromUrl = searchParams.get('id');

    const [documentData, setDocumentData] = useState(initialData || null);
    const [docType, setDocType] = useState(initialData?.doc_type || 'INTERNAL_DRAFT');
    const [title, setTitle] = useState('');
    const [formContent, setFormContent] = useState({});
    const [referenceId, setReferenceId] = useState(initialData?.reference_id || null);
    const [referenceType, setReferenceType] = useState(initialData?.reference_type || null);
    
    const [customApprovers, setCustomApprovers] = useState([]);
    const [showApproverSelector, setShowApproverSelector] = useState(false);
    const [showAdminLineModal, setShowAdminLineModal] = useState(false);
    const [preserveApproved, setPreserveApproved] = useState(true);
    const [savingAdminLines, setSavingAdminLines] = useState(false);
    const [linesLoading, setLinesLoading] = useState(false);
    const [linesError, setLinesError] = useState(null);

    const [attachments, setAttachments] = useState([]);
    const [isSaving, setIsSaving] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [adminEditMode, setAdminEditMode] = useState(false); // ADMIN 전용 수정 모드
    const [workStartTime, setWorkStartTime] = useState('08:30');
    const [workEndTime, setWorkEndTime] = useState('17:30');
    const printRef = useRef();

    useEffect(() => {
        api.get('/basics/company').then(res => {
            const wst = normalizeTimeHHMM(res.data?.work_start_time);
            const wet = normalizeTimeHHMM(res.data?.work_end_time);
            if (wst) setWorkStartTime(wst);
            if (wet) setWorkEndTime(wet);
        }).catch(() => {});
    }, []);

    useEffect(() => {
        if (docIdFromUrl) {
            fetchDocument(docIdFromUrl);
        }
    }, [docIdFromUrl]);

    useEffect(() => {
        if (documentData) {
            setDocType(documentData.doc_type);
            setTitle(documentData.title || '');
            setFormContent(documentData.content || {});
            setAttachments(documentData.attachments || []);
            setReferenceId(documentData.reference_id);
            setReferenceType(documentData.reference_type);
        } else {
            // Auto-fill from navigation state (Integration)
            if (navigate.state?.autoFill) {
                const { type, ref_id, data } = navigate.state.autoFill;
                setDocType(type);
                setReferenceId(ref_id);
                setReferenceType(type === 'PURCHASE_ORDER' ? 'PURCHASE' : (type === 'OUTSOURCING' ? 'OUTSOURCING' : null));
                setFormContent(data);
                if (data.title) setTitle(data.title);
            } else {
                // Set today's date as default for all forms
                const today = new Date().toISOString().split('T')[0];
                setFormContent({ 
                    request_date: today, 
                    draft_date: today, 
                    date: today,
                    items: docType === 'INTERNAL_DRAFT' ? [{ name: '', spec: '', unit: '', quantity: '', unit_price: '', amount: '', remarks: '' }] : undefined
                });
            }
        }
    }, [documentData, navigate.state]);

    // [Issue 2 Fix] Fetch default approval lines when docType changes (new document only)
    useEffect(() => {
        if (!initialData && !docIdFromUrl && !documentData?.id && docType) {
            fetchDefaultLines(docType);
        }
    }, [docType, initialData, docIdFromUrl, documentData?.id, currentUser]);

    const fetchDefaultLines = async (type, retryCount = 2) => {
        setLinesLoading(true);
        setLinesError(null);
        const deptId = currentUser?.department_id;
        const url = deptId ? `/approval/lines?doc_type=${type}&department_id=${deptId}` : `/approval/lines?doc_type=${type}`;
        for (let attempt = 0; attempt <= retryCount; attempt++) {
            try {
                const res = await api.get(url);
                if (res.data && res.data.length > 0) {
                    const lines = res.data.map(line => ({
                        ...line.approver,
                        id: line.approver_id || line.approver?.id,
                        staff_id: line.approver_id || line.approver?.id,
                        sequence: line.sequence
                    }));
                    setCustomApprovers(lines);
                    setLinesLoading(false);
                    return lines;
                }
                setCustomApprovers([]);
                setLinesLoading(false);
                return [];
            } catch (err) {
                console.error(`Failed to fetch default lines (attempt ${attempt + 1})`, err);
                if (attempt < retryCount) {
                    await new Promise(resolve => setTimeout(resolve, 800));
                }
            }
        }
        setCustomApprovers([]);
        setLinesError('결재선 정보를 불러오지 못했습니다. 서버 연결 상태를 확인한 뒤 다시 불러오거나 결재자를 직접 지정해 주세요.');
        setLinesLoading(false);
        return [];
    };

    const fetchDocument = async (id) => {
        setIsLoading(true);
        try {
            const res = await api.get(`/approval/documents/${id}`);
            setDocumentData(res.data);
            if (res.data?.steps && res.data.steps.length > 0) {
                const sortedSteps = [...res.data.steps].sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
                const extracted = sortedSteps
                    .filter(s => s.approver_id || s.approver?.id)
                    .map(s => ({
                        ...(s.approver || {}),
                        id: s.approver_id || s.approver?.id,
                        staff_id: s.approver_id || s.approver?.id,
                        name: s.approver?.name,
                        role: s.approver?.role,
                        sequence: s.sequence
                    }));
                setCustomApprovers(extracted);
                setLinesError(null);
            } else if (['PENDING', 'REJECTED', 'IN_PROGRESS'].includes(res.data?.status)) {
                fetchDefaultLines(res.data.doc_type);
            }
        } catch (err) {
            console.error(err);
            alert('문서를 불러오는데 실패했습니다.');
        } finally {
            setIsLoading(false);
        }
    };

    const handlePrint = async () => {
        await printAsImage(printRef.current, { title: "전자결재 문서", orientation: "portrait" });
    };

        const handleDownloadPDF = async () => {
        if (!printRef.current) return;
        const fileName = `${docType}_${title || '문서'}_${Date.now()}.pdf`;
        await generateA4PDF(printRef.current, {
            fileName,
            orientation: 'portrait',
            action: 'download',
            pixelRatio: 3,
            multiPage: true
        });
    };;

    const canApprove = (doc) => {
        if (!doc || !currentUser || !doc.steps) return false;
        
        // 타입 불일치를 방지하기 위해 모두 String으로 변환
        const myStaffId = String(currentUser?.staff_id || currentUser?.id || "");
        const pendingApprovers = doc.steps.filter(a => a.status === 'PENDING');
        const currentApproverToSign = pendingApprovers.length > 0 ? pendingApprovers[0] : null;

        if (!currentApproverToSign) return false;

        const approverId = String(currentApproverToSign.approver_id || "");
        const stepStaffId = String(currentApproverToSign.staff_id || "");

        return (approverId === myStaffId || stepStaffId === myStaffId);
    };

    const handleProcess = async (status) => {
        if (!documentData) return;
        const comment = window.prompt(status === 'APPROVED' ? "승인 하시겠습니까?" : "반려 사유를 입력해주세요.");
        if (status === 'REJECTED' && !comment) return alert("반려 사유를 입력해야 합니다.");

        setIsSaving(true);
        try {
            await api.post(`/approval/documents/${documentData.id}/process`, { status, comment });
            alert(status === 'APPROVED' ? '승인되었습니다.' : '반려되었습니다.');
            navigate('/approval');
        } catch (err) {
            console.error(err);
            alert('처리 중 오류가 발생했습니다.');
        } finally {
            setIsSaving(false);
        }
    };

    const handleSubmit = async () => {
        const label = DOC_TYPES.find(t => t.value === docType)?.label || '문서';
        const authorName = currentUser?.name || '';
        const todayStr = new Date().toLocaleDateString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit' }).replace(/ /g, '').replace(/\.$/, '');

        // 날짜 포맷 헬퍼 (YYYY-MM-DD → YYYY.MM.DD)
        const fmtDate = (d) => d ? d.replace(/-/g, '.') : '';

        let finalTitle = title;
        if (docType === 'INTERNAL_DRAFT') {
            const formTitle = formContent?.title || '';
            finalTitle = formTitle
                ? `[내부기안] ${formTitle} - ${authorName}`
                : `[내부기안] - ${authorName}`;
        } else if (docType === 'LEAVE_REQUEST') {
            // 휴가원: 대상 기간 표시
            const start = fmtDate(formContent?.start_date);
            const end = fmtDate(formContent?.end_date);
            const period = (start && end && start !== end) ? `${start}~${end}` : (start || todayStr);
            finalTitle = `[휴가원] ${authorName} - ${period}`;
        } else if (docType === 'EARLY_LEAVE') {
            // 조퇴/외출원: 대상 일자 표시
            const targetDate = fmtDate(formContent?.date) || todayStr;
            const leaveType = formContent?.leave_type || '';
            finalTitle = `[조퇴/외출원] ${authorName}${leaveType ? `(${leaveType})` : ''} - ${targetDate}`;
        } else if (docType === 'OVERTIME') {
            // 야근/특근: 대상 일자 표시
            const targetDate = fmtDate(formContent?.date) || todayStr;
            finalTitle = `[야근/특근신청서] ${authorName} - ${targetDate}`;
        } else if (docType === 'CONSUMABLES_PURCHASE') {
            // 소모품 구매신청서: 첫 품명 + 추가건수
            const items = Array.isArray(formContent?.items) ? formContent.items : [];
            const firstName = items[0]?.product_name || '';
            const extra = items.length > 1 ? ` 외 ${items.length - 1}건` : '';
            const itemPart = firstName ? `${firstName}${extra}` : '';
            finalTitle = itemPart
                ? `[소모품 구매신청서] ${authorName} - ${itemPart}`
                : `[소모품 구매신청서] ${authorName} - ${todayStr}`;
        } else {
            finalTitle = `[${label}] ${authorName} - ${todayStr}`;
        }

        if (!finalTitle) { alert('제목을 입력해주세요.'); return; }

        if (docType === 'EARLY_LEAVE') {
            const check = validateEarlyLeaveTimes({
                leaveType: formContent?.leave_type || formContent?.type || '조퇴',
                leaveTime: formContent?.leave_time || formContent?.time,
                returnTime: formContent?.return_time || formContent?.end_time,
                workStartTime,
                workEndTime,
            });
            if (!check.valid) {
                alert(check.message);
                return;
            }
        } else if (docType === 'OVERTIME') {
            const check = validateOvertimeTimes({
                startTime: formContent?.start_time || formContent?.time,
                endTime: formContent?.end_time,
            });
            if (!check.valid) {
                alert(check.message);
                return;
            }
        }

        let effectiveApprovers = customApprovers || [];
        if (effectiveApprovers.length === 0) {
            effectiveApprovers = await fetchDefaultLines(docType, 1);
            if (effectiveApprovers.length === 0) {
                alert('결재선이 지정되지 않아 기안할 수 없습니다. [결재자 지정]에서 결재자를 선택하거나 관리자에게 결재선 설정을 요청해 주세요.');
                setShowApproverSelector(true);
                return;
            }
        }

        setIsSaving(true);
        try {
            const payload = {
                title: finalTitle,
                doc_type: docType,
                // [FIX] Ensure content is a valid dictionary (Object) for Pydantic
                content: typeof formContent === 'string' ? safeParseJSON(formContent, {}) : (formContent || {}),
                // [FIX] Ensure attachment_file is a valid list of dicts for Pydantic
                attachment_file: attachments?.map(a => ({ filename: a.name || a.filename, url: a.url })) || [],
                attachments_to_add: attachments?.map(a => ({ filename: a.name || a.filename, url: a.url })) || [],
                custom_approvers: effectiveApprovers.length > 0 ? effectiveApprovers.map(a => ({ 
                    staff_id: a.staff_id || a.user_id || a.id || a.value,
                    sequence: a.sequence 
                })) : null,
                reference_id: referenceId,
                reference_type: referenceType
            };

            if (payload.custom_approvers) {
                console.log("현재 결재자 배열 상태:", payload.custom_approvers);
            }

            if (documentData?.id) {
                await api.put(`/approval/documents/${documentData.id}`, payload);
                alert('문서가 수정되어 다시 제출되었습니다.');
            } else {
                await api.post('/approval/documents', payload);
                alert('결재 요청이 상신되었습니다.');
            }
            if (onSave) onSave();
            else navigate('/approval');
        } catch (err) {
            console.error(err);
            alert(err.response?.data?.detail || '저장에 실패했습니다.');
        } finally {
            setIsSaving(false);
        }
    };

    // ADMIN 전용: 결재완료 문서의 내용만 수정 (상태 유지)
    const handleAdminSaveContent = async () => {
        if (!documentData?.id) return;
        setIsSaving(true);
        try {
            const payload = {
                title: documentData.title,
                doc_type: docType,
                content: typeof formContent === 'string' ? safeParseJSON(formContent, {}) : (formContent || {}),
                attachment_file: attachments?.map(a => ({ filename: a.name || a.filename, url: a.url })) || [],
                attachments_to_add: attachments?.map(a => ({ filename: a.name || a.filename, url: a.url })) || [],
                custom_approvers: null,
                reference_id: referenceId,
                reference_type: referenceType
            };
            await api.put(`/approval/documents/${documentData.id}`, payload);
            alert('관리자 수정이 저장되었습니다. (결재 상태 유지)');
            setAdminEditMode(false);
            await fetchDocument(documentData.id);
        } catch (err) {
            console.error(err);
            alert('저장 실패: ' + (err.response?.data?.detail || err.message));
        } finally {
            setIsSaving(false);
        }
    };

    // ADMIN 전용: 문서 삭제
    const handleAdminDelete = async () => {
        if (!documentData?.id) return;
        const confirmed = window.confirm(`[관리자] 문서 "${documentData.title}"을(를) 삭제하시겠습니까?\n이 작업은 되돌릴 수 없습니다.`);
        if (!confirmed) return;
        try {
            await api.delete(`/approval/documents/${documentData.id}`);
            alert('문서가 삭제되었습니다.');
            if (onSave) onSave();
            else navigate('/approval');
        } catch (err) {
            alert('삭제 실패: ' + (err.response?.data?.detail || err.message));
        }
    };

    const isAdmin = currentUser?.user_type === 'ADMIN' || currentUser?.is_sysadmin;

    const handleLoadDefaultForDoc = async () => {
        if (!documentData) return [];
        const res = await api.get('/approval/lines', {
            params: {
                doc_type: documentData.doc_type,
                author_id: documentData.author_id,
            }
        });
        return (res.data || []).map(l => ({
            ...(l.approver || {}),
            id: l.approver_id || l.approver?.id,
            staff_id: l.approver_id || l.approver?.id,
            role: l.approver?.role,
            sequence: l.sequence,
        }));
    };

    const handleAdminResetSteps = async (lines) => {
        if (!documentData?.id) return false;
        setSavingAdminLines(true);
        try {
            const res = await api.put(`/approval/documents/${documentData.id}/admin-steps`, {
                approvers: lines.map(l => ({
                    staff_id: l.staff_id || l.id,
                    sequence: l.sequence,
                })),
                use_default: false,
                preserve_approved: preserveApproved,
            });
            setDocumentData(res.data);
            const sortedSteps = [...(res.data?.steps || [])].sort((a, b) => (a.sequence || 0) - (b.sequence || 0));
            setCustomApprovers(sortedSteps.filter(s => s.approver_id || s.approver?.id).map(s => ({
                ...(s.approver || {}),
                id: s.approver_id || s.approver?.id,
                staff_id: s.approver_id || s.approver?.id,
                name: s.approver?.name,
                role: s.approver?.role,
                sequence: s.sequence,
            })));
            setLinesError(null);
            alert('결재선이 복구/재지정되었습니다.');
            return true;
        } catch (err) {
            console.error('Failed to reset approval steps:', err);
            alert('결재선 복구 실패: ' + (err.response?.data?.detail || err.message));
            return false;
        } finally {
            setSavingAdminLines(false);
        }
    };
    // 기본 readonly: COMPLETED 또는 작성자가 아닌 경우
    const baseReadOnly = (documentData && !['PENDING', 'REJECTED', 'IN_PROGRESS'].includes(documentData.status))
        || (documentData && parseInt(documentData.author_id) !== parseInt(currentUser?.id));
    // ADMIN이 수정 모드를 활성화하면 편집 가능
    const isReadOnly = isAdmin && adminEditMode ? false : baseReadOnly;

    const virtualDocData = documentData
        ? (
            !isReadOnly && (customApprovers || []).length > 0
                ? {
                    ...documentData,
                    steps: customApprovers.map(a => ({ approver: a, approver_id: a.staff_id || a.id, sequence: a.sequence, status: 'PENDING' }))
                }
                : documentData
        )
        : {
            author: currentUser,
            steps: (customApprovers || []).length > 0 ? customApprovers.map(a => ({ approver: a, sequence: a.sequence, status: 'PENDING' })) : []
        };

    const renderFormBody = () => {
        const commonProps = {
            data: formContent,
            onChange: setFormContent,
            isReadOnly,
            currentUser,
            documentData: virtualDocData
        };

        switch (docType) {
            case 'EXPENSE_REPORT': return <ExpenseReportForm {...commonProps} />;
            case 'BUSINESS_TRIP': return <BusinessTripExpenseForm {...commonProps} />;
            case 'CONSUMABLES_PURCHASE': return <ConsumablesPurchaseForm {...commonProps} />;
            case 'EARLY_LEAVE': return <EarlyLeaveForm {...commonProps} />;
            case 'LEAVE_REQUEST': return <LeaveRequestForm {...commonProps} />;
            case 'OVERTIME': return <OvertimeWorkForm {...commonProps} />;
            case 'PURCHASE_ORDER': return <PurchaseOrderForm {...commonProps} />;
            case 'IMPORT_PURCHASE_ORDER': return <ImportPurchaseOrderForm {...commonProps} />;
            case 'INTERNAL_DRAFT':
            default:
                return (
                    <Box sx={{ pt: 2 }}>
                        <InternalDraftForm {...commonProps} />
                    </Box>
                );
        }
    };

    return (
        <Box sx={{ bgcolor: '#525659', minHeight: '100vh', py: 4, px: { xs: 1, sm: 2, md: 3 }, width: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', alignItems: 'center', overflow: 'auto' }}>
            {/* Header / Tabs Container */}
            <Paper elevation={1} sx={{ width: '100%', maxWidth: '1100px', mb: 3, borderBottom: '1px solid #e5e7eb', position: 'sticky', top: 0, zIndex: 100, bgcolor: 'white' }}>
                <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 bg-white">
                    <div>
                        <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2 whitespace-nowrap shrink-0">
                            <FileText className="w-5 h-5 text-blue-500 shrink-0" />
                            {documentData?.id ? '문서 상세 보기' : '결재 문서 기안'}
                        </h3>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {/* ADMIN 전용: 결제완료 문서 수정 토글 */}
                        {isAdmin && documentData?.id && (
                            <>
                                {/* 관리자 수정 (결재완료 문서) */}
                                {documentData?.status === 'COMPLETED' && (
                                    <>
                                        {adminEditMode ? (
                                            <>
                                                <button
                                                    onClick={handleAdminSaveContent}
                                                    disabled={isSaving}
                                                    className="bg-amber-600 hover:bg-amber-500 text-white px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                                                >
                                                    <CheckCircle2 className="w-4 h-4" />
                                                    {isSaving ? '저장 중...' : '관리자 수정 저장'}
                                                </button>
                                                <button
                                                    onClick={() => { setAdminEditMode(false); setFormContent(documentData.content || {}); }}
                                                    className="bg-gray-200 hover:bg-gray-300 text-gray-700 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm whitespace-nowrap shrink-0"
                                                >
                                                    취소
                                                </button>
                                            </>
                                        ) : (
                                            <button
                                                onClick={() => setAdminEditMode(true)}
                                                className="bg-amber-500/20 hover:bg-amber-500/30 text-amber-600 border border-amber-400/40 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                                            >
                                                내용 수정 (관리자)
                                            </button>
                                        )}
                                    </>
                                )}
                                {/* 관리자 결재선 복구/재지정 및 삭제 버튼 */}
                                {!adminEditMode && (
                                    <>
                                        <button
                                            onClick={() => { setPreserveApproved(true); setShowAdminLineModal(true); }}
                                            className={`px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0 border ${
                                                (Boolean(documentData?.line_issue) || (documentData?.steps || []).length === 0)
                                                    ? 'bg-red-50 hover:bg-red-100 text-red-700 border-red-300'
                                                    : 'bg-amber-50 hover:bg-amber-100 text-amber-700 border-amber-300'
                                            }`}
                                            title={documentData?.line_issue || undefined}
                                        >
                                            <UserCheck className="w-4 h-4" />
                                            {(Boolean(documentData?.line_issue) || (documentData?.steps || []).length === 0) ? '결재선 복구 (이상)' : '결재선 복구/재지정'}
                                        </button>
                                        <button
                                            onClick={handleAdminDelete}
                                            className="bg-red-500/10 hover:bg-red-500/20 text-red-600 border border-red-400/40 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                                        >
                                            문서 삭제 (관리자)
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                        {!isReadOnly && !adminEditMode && (
                            <button 
                                onClick={handleSubmit} 
                                disabled={isSaving}
                                className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                            >
                                <Send className="w-4 h-4" />
                                {documentData?.id ? '다시 제출하기' : '기안 제출하기'}
                            </button>
                        )}
                        {!isReadOnly && (
                            <button 
                                onClick={() => setShowApproverSelector(true)}
                                className="bg-white hover:bg-gray-50 text-gray-700 border border-gray-300 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                            >
                                <UserCheck className="w-4 h-4" /> 결재자 지정
                            </button>
                        )}
                        <button
                            onClick={handlePrint}
                            className="bg-white hover:bg-gray-50 text-gray-700 border border-gray-300 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                        >
                            <Printer className="w-4 h-4" /> 인쇄
                        </button>
                        <button
                            onClick={handleDownloadPDF}
                            className="bg-white hover:bg-gray-50 text-blue-600 border border-blue-200 px-4 py-2 rounded-xl text-sm font-bold transition-all shadow-sm flex items-center gap-2 whitespace-nowrap shrink-0"
                        >
                            <FileDown className="w-4 h-4" /> PDF 저장
                        </button>
                        <button onClick={() => navigate('/approval')} aria-label="닫기" className="text-gray-400 hover:text-gray-600 transition-colors ml-1 shrink-0">
                            <X className="w-6 h-6" />
                        </button>
                    </div>
                </div>

                {!isReadOnly && !documentData?.id && (
                    <Tabs 
                        value={docType} 
                        onChange={(_, val) => setDocType(val)} 
                        variant="scrollable"
                        scrollButtons="auto"
                        sx={{ 
                            px: 2,
                            borderTop: '1px solid #f3f4f6',
                            '& .MuiTab-root': { fontSize: '13px', minHeight: '48px', color: '#4b5563' },
                            '& .MuiTab-root.Mui-selected': { color: '#1d4ed8', fontWeight: 700 }
                        }}
                    >
                        {DOC_TYPES.map(type => (
                            <Tab key={type.value} label={type.label} value={type.value} />
                        ))}
                    </Tabs>
                )}
                {isAdmin && documentData?.id && documentData?.line_issue && !adminEditMode && (
                    <Box className="no-print" sx={{ px: 2.5, py: 1.5, bgcolor: '#fef2f2', borderTop: '1px solid #fecaca', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }}>
                        <Typography sx={{ color: '#b91c1c', fontSize: '0.85rem', fontWeight: 700 }}>
                            결재선 이상 감지: {documentData.line_issue}
                        </Typography>
                        <Button
                            size="small"
                            variant="contained"
                            color="error"
                            onClick={() => { setPreserveApproved(true); setShowAdminLineModal(true); }}
                            sx={{ fontWeight: 'bold' }}
                        >
                            결재선 복구/재지정
                        </Button>
                    </Box>
                )}
                {!isReadOnly && !adminEditMode && !linesLoading && (linesError || (customApprovers || []).length === 0) && (
                    <Box className="no-print" sx={{ px: 2.5, py: 1.5, bgcolor: '#fef2f2', borderTop: '1px solid #fecaca', display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }}>
                        <Typography sx={{ color: '#b91c1c', fontSize: '0.85rem', fontWeight: 600 }}>
                            {linesError || '설정된 기본 결재선이 없습니다. 결재자를 직접 지정해야 기안할 수 있습니다.'}
                        </Typography>
                        <Box sx={{ display: 'flex', gap: 1 }}>
                            <Button
                                size="small"
                                variant="outlined"
                                color="error"
                                onClick={() => fetchDefaultLines(docType)}
                                sx={{ fontWeight: 'bold', bgcolor: '#fff' }}
                            >
                                다시 불러오기
                            </Button>
                            <Button
                                size="small"
                                variant="contained"
                                color="error"
                                onClick={() => setShowApproverSelector(true)}
                                sx={{ fontWeight: 'bold' }}
                            >
                                결재자 지정
                            </Button>
                        </Box>
                    </Box>
                )}
            </Paper>

            {/* 결재자 의견 표시 (상단, 인쇄 제외) */}
            {documentData?.steps && documentData.steps.some(s => s.comment && s.status === 'APPROVED' && s.comment !== '기안자 자동 승인') && (
                <Box className="no-print" sx={{ width: '100%', maxWidth: '1100px', mb: 3, px: 2 }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: '#60a5fa', fontWeight: 'bold', fontSize: '0.875rem', mb: 1.5 }}>
                        <MessageSquare size={16} />
                        결재자 의견 (승인 코멘트)
                    </Box>
                    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
                        {documentData.steps.filter(s => s.comment && s.status === 'APPROVED' && s.comment !== '기안자 자동 승인').map((step, idx) => (
                            <Box 
                                key={idx} 
                                sx={{ 
                                    bgcolor: 'rgba(30, 41, 59, 0.7)', 
                                    backdropFilter: 'blur(8px)',
                                    border: '1px solid rgba(59, 130, 246, 0.3)', 
                                    borderLeft: '4px solid #3b82f6',
                                    p: 2, 
                                    borderRadius: 3, 
                                    display: 'flex', 
                                    gap: 2,
                                    boxShadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1)'
                                }}
                            >
                                <Box sx={{ bgcolor: 'rgba(59, 130, 246, 0.1)', color: '#3b82f6', fontWeight: 'bold', fontSize: '0.65rem', width: 24, height: 24, borderRadius: 1.5, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, mt: 0.2 }}>
                                    {step.sequence}
                                </Box>
                                <Box sx={{ flex: 1 }}>
                                    <Box sx={{ display: 'flex', justifyContent: 'between', alignItems: 'center', mb: 0.5 }}>
                                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                            <Typography sx={{ color: '#f8fafc', fontSize: '0.75rem', fontWeight: 'bold' }}>
                                                {step.approver?.name} {step.approver?.role}
                                            </Typography>
                                            <Typography sx={{ px: 1, py: 0.2, bgcolor: 'rgba(59, 130, 246, 0.1)', color: '#60a5fa', fontSize: '0.6rem', fontWeight: 'bold', borderRadius: 0.5, textTransform: 'uppercase' }}>
                                                APPROVED
                                            </Typography>
                                        </Box>
                                        <Typography sx={{ color: '#94a3b8', fontSize: '0.65rem', ml: 'auto' }}>
                                            {step.processed_at && format(new Date(step.processed_at), 'yyyy-MM-dd HH:mm')}
                                        </Typography>
                                    </Box>
                                    <Typography sx={{ color: '#cbd5e1', fontSize: '0.875rem', whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
                                        {step.comment}
                                    </Typography>
                                </Box>
                            </Box>
                        ))}
                    </Box>
                </Box>
            )}

            <Box sx={{ width: '100%', overflowX: 'auto', pb: 4, display: 'block' }}>
                <ThemeProvider theme={a4LightTheme}>
                <Paper
                    ref={printRef}
                    className="a4-paper-root print-safe-area"
                    elevation={10}
                    sx={{
                        width: '210mm',
                        height: '297mm',
                        minHeight: '297mm',
                        maxHeight: '297mm',
                        display: 'flex',
                        flexDirection: 'column',
                        p: 0,
                        mx: 'auto',
                        mb: 0,
                        bgcolor: 'white',
                        fontFamily: '"Malgun Gothic", "Dotum", sans-serif',
                        position: 'relative',
                        color: '#000000',
                        colorScheme: 'light',
                        boxSizing: 'border-box',
                        overflow: 'hidden', // A4 영역 밖으로 나가지 않게 고정
                        flexShrink: 0,
                        '& *': { color: '#000000 !important', borderColor: '#000000 !important' } 
                    }}
                >
                    {/* 캡처 시 여백 소실 방지를 위한 내부 패딩 레이어 */}
                    <Box sx={{ 
                        flex: 1, 
                        p: '15mm', 
                        display: 'flex', 
                        flexDirection: 'column', 
                        width: '100%', 
                        height: '100%', 
                        boxSizing: 'border-box',
                        overflow: 'hidden'
                    }}>
                        {renderFormBody()}
                    </Box>
                </Paper>
                </ThemeProvider>
            </Box>

            <style>{`
                .a4-paper-root,
                .a4-paper-root select,
                .a4-paper-root input,
                .a4-paper-root textarea {
                    color-scheme: light !important;
                }
                .a4-paper-root select,
                .a4-paper-root select option,
                .a4-paper-root select optgroup {
                    background-color: #ffffff !important;
                    color: #000000 !important;
                }
                @media (max-width: 768px) {
                    .a4-paper-root { 
                        width: 100% !important; 
                        min-width: auto !important; 
                        padding: 20px !important; 
                        margin: 0 !important;
                        box-shadow: none !important;
                        min-height: auto !important;
                    }
                }
                /* Global A4 Styles for overflow prevention */
                .a4-paper-root td, .a4-paper-root th, .a4-paper-root input {
                    word-break: break-all;
                    word-wrap: break-word;
                    white-space: pre-wrap;
                    overflow: visible !important;
                }
                .a4-paper-root textarea:not([aria-hidden="true"]) {
                    word-break: break-all;
                    word-wrap: break-word;
                    white-space: pre-wrap;
                    overflow: hidden !important;
                    resize: none;
                }
                .a4-paper-root textarea[aria-hidden="true"] {
                    overflow: hidden !important;
                    height: 0 !important;
                    visibility: hidden !important;
                    pointer-events: none;
                }
                /* Reset nested a4-wrapper to be flexible within the paper root */
                .a4-paper-root .a4-wrapper {
                    width: 100% !important;
                    max-width: 100% !important;
                    min-height: auto !important;
                    margin: 0 !important;
                    box-shadow: none !important;
                    background-color: transparent !important;
                }
                .a4-paper-root .a4-wrapper.print-safe-area {
                    padding: 10mm !important;
                }
            `}</style>

            {/* Attachments UI */}
            <Paper sx={{ width: '100%', maxWidth: '1100px', p: 3, mb: 4 }}>
                <Typography variant="h6" sx={{ mb: 2, display: 'flex', alignItems: 'center', gap: 1 }}>
                    <FileText size={20} /> 증빙 서류 및 첨부파일
                </Typography>
                <MultiFileUpload files={attachments} onChange={setAttachments} isReadOnly={isReadOnly} />
            </Paper>

            <ApprovalLineSelector 
                open={showApproverSelector} 
                onClose={() => setShowApproverSelector(false)}
                onSelect={(lines) => {
                    setCustomApprovers(lines);
                    if (lines && lines.length > 0) setLinesError(null);
                }}
                currentLines={customApprovers}
            />
            {showAdminLineModal && documentData?.id && (
                <ApprovalLineSelector
                    open={showAdminLineModal}
                    onClose={() => setShowAdminLineModal(false)}
                    onSelect={handleAdminResetSteps}
                    currentLines={(documentData.steps || []).map(s => ({
                        ...(s.approver || {}),
                        id: s.approver_id || s.approver?.id,
                        staff_id: s.approver_id || s.approver?.id,
                        role: s.approver?.role,
                        sequence: s.sequence,
                    }))}
                    title="[관리자] 결재선 복구 / 재지정"
                    confirmLabel="복구/적용"
                    requireAtLeastOne={true}
                    onLoadDefault={handleLoadDefaultForDoc}
                    showPreserveOption={true}
                    preserveApproved={preserveApproved}
                    onTogglePreserveApproved={setPreserveApproved}
                    saving={savingAdminLines}
                />
            )}
            {/* Processing Section (Only for Approvers if it's their turn) */}
            {canApprove(documentData) && (
                <Box 
                    sx={{ 
                        width: '100%', 
                        position: 'sticky', 
                        bottom: 0, 
                        zIndex: 200, 
                        bgcolor: '#1f2937', 
                        borderTop: '2px solid #374151', 
                        p: 3,
                        boxShadow: '0 -10px 20px rgba(0,0,0,0.5)',
                        display: 'flex',
                        justifyContent: 'center'
                    }}
                >
                    <Box sx={{ width: '100%', maxWidth: '800px', display: 'flex', gap: 2 }}>
                        <Button 
                            fullWidth 
                            variant="outlined" 
                            color="error" 
                            startIcon={<X />} 
                            onClick={() => handleProcess('REJECTED')}
                            sx={{ py: 1.5, fontWeight: 'bold', fontSize: '1rem', borderRadius: 2 }}
                        >
                            반려하기
                        </Button>
                        <Button 
                            fullWidth 
                            variant="contained" 
                            color="success" 
                            startIcon={<CheckCircle2 />} 
                            onClick={() => handleProcess('APPROVED')}
                            sx={{ py: 1.5, fontWeight: 'bold', fontSize: '1rem', borderRadius: 2 }}
                        >
                            승인 / 서명하기
                        </Button>
                    </Box>
                </Box>
            )}
        </Box>
    );
};

export default ApprovalDraftPage;
