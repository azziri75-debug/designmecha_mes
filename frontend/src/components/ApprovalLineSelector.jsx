import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  List,
  ListItem,
  ListItemText,
  ListItemSecondaryAction,
  IconButton,
  TextField,
  InputAdornment,
  Typography,
  Box,
  Divider,
  FormControlLabel,
  Checkbox,
} from '@mui/material';
import { Search, UserPlus, UserMinus, RotateCcw } from 'lucide-react';
import api from '../lib/api';

const ApprovalLineSelector = ({
  open,
  onClose,
  onSelect,
  currentLines = [],
  title = '결재선 지정',
  confirmLabel = '확정',
  requireAtLeastOne = false,
  onLoadDefault = null,
  showPreserveOption = false,
  preserveApproved = true,
  onTogglePreserveApproved = null,
  saving = false,
}) => {
  const [staffList, setStaffList] = useState([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [loadingDefault, setLoadingDefault] = useState(false);
  const [selectedLines, setSelectedLines] = useState({
    부장: null,
    공장장: null,
    이사: null,
    대표이사: null,
  });

  const applyLinesToSlots = (lines) => {
    const initial = { 부장: null, 공장장: null, 이사: null, 대표이사: null };
    (lines || []).forEach(line => {
      const role = line?.role || line?.approver?.role || '';
      const staffObj = line?.approver
        ? { ...line.approver, staff_id: line.approver_id || line.approver.id, id: line.approver_id || line.approver.id }
        : line;
      if (!staffObj || !(staffObj.staff_id || staffObj.id)) return;
      if (role.includes('대표')) initial.대표이사 = staffObj;
      else if (role.includes('이사') && !role.includes('대표')) initial.이사 = staffObj;
      else if (role.includes('공장장')) initial.공장장 = staffObj;
      else if (role.includes('부장')) initial.부장 = staffObj;
    });
    setSelectedLines(initial);
  };

  useEffect(() => {
    if (!open) return;
    fetchStaff();
    applyLinesToSlots(currentLines);
  }, [open, currentLines]);

  const fetchStaff = async () => {
    try {
      const res = await api.get('/basics/staff/');
      setStaffList(res.data || []);
    } catch (error) {
      console.error('Error fetching staff:', error);
    }
  };

  // 결재 가능 직책 필터: 부장, 공장장, 이사, 대표이사 포함 직원만 표시
  const APPROVAL_ROLES = ['부장', '공장장', '이사', '대표이사'];
  const pertinentStaff = staffList.filter(s =>
    s.role && APPROVAL_ROLES.some(r => s.role.includes(r))
  );

  const filteredStaff = pertinentStaff.filter(s =>
    s.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    (s.role || '').toLowerCase().includes(searchTerm.toLowerCase())
  );

  const handleSelectStaff = (staff, slot) => {
    // Role matching validation
    if (staff) {
        if (slot === '부장' && !(staff.role?.includes('부장') && !staff.role?.includes('이사') && !staff.role?.includes('대표') && !staff.role?.includes('공장장'))) {
            alert('부장 직급만 선택 가능합니다.'); return;
        }
        if (slot === '공장장' && !staff.role?.includes('공장장')) {
            alert('공장장 직급만 선택 가능합니다.'); return;
        }
        if (slot === '이사' && !(staff.role?.includes('이사') && !staff.role?.includes('대표'))) {
            alert('이사 직급만 선택 가능합니다.'); return;
        }
        if (slot === '대표이사' && !staff.role?.includes('대표')) {
            alert('대표이사 직급만 선택 가능합니다.'); return;
        }
    }
    
    setSelectedLines(prev => ({
      ...prev,
      [slot]: staff
    }));
  };

  const handleLoadDefaultClick = async () => {
    if (!onLoadDefault) return;
    setLoadingDefault(true);
    try {
      const lines = await onLoadDefault();
      if (!lines || lines.length === 0) {
        alert('설정된 기안자 부서/공통 기본 결재선이 없습니다. 왼쪽 목록에서 직접 지정해 주세요.');
        return;
      }
      applyLinesToSlots(lines);
    } catch (err) {
      console.error('Failed to load default lines:', err);
      alert('기본 결재선을 불러오지 못했습니다.');
    } finally {
      setLoadingDefault(false);
    }
  };

  const handleConfirm = async () => {
    // Convert to the backend-friendly format: [{staff_id, id, sequence, role}]
    // 결재 순서: 공장장(2) → 부장(3) → 이사(4) → 대표이사(5)
    const lines = [];
    if (selectedLines.공장장)  lines.push({ ...selectedLines.공장장,  staff_id: selectedLines.공장장.staff_id || selectedLines.공장장.id,  sequence: 2, role: '공장장'  });
    if (selectedLines.부장)    lines.push({ ...selectedLines.부장,    staff_id: selectedLines.부장.staff_id || selectedLines.부장.id,    sequence: 3, role: '부장'    });
    if (selectedLines.이사)    lines.push({ ...selectedLines.이사,    staff_id: selectedLines.이사.staff_id || selectedLines.이사.id,    sequence: 4, role: '이사'    });
    if (selectedLines.대표이사) lines.push({ ...selectedLines.대표이사, staff_id: selectedLines.대표이사.staff_id || selectedLines.대표이사.id, sequence: 5, role: '대표이사' });

    if (requireAtLeastOne && lines.length === 0) {
      alert('결재자를 최소 1명 이상 지정해 주세요.');
      return;
    }

    const result = await onSelect(lines);
    if (result !== false) {
      onClose();
    }
  };

  // ── 슬롯 렌더 헬퍼 ──────────────────────────────────────────
  const SlotBox = ({ slot, label, step }) => (
    <Box sx={{ mb: 2 }}>
      <Typography variant="caption" color="textSecondary">{label} ({step}단계)</Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', p: 1, border: '1px dashed', borderColor: 'divider', borderRadius: 1, minHeight: '40px', mt: 0.5 }}>
        {selectedLines[slot] ? (
          <>
            <Typography variant="body2">{selectedLines[slot].name}</Typography>
            <IconButton size="small" onClick={() => handleSelectStaff(null, slot)}><UserMinus size={16} /></IconButton>
          </>
        ) : <Typography variant="caption" color="disabled">미지정</Typography>}
      </Box>
    </Box>
  );

  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} maxWidth="md" fullWidth sx={{ zIndex: 1400 }}>
      <DialogTitle sx={{ fontWeight: 'bold' }}>{title}</DialogTitle>
      <DialogContent dividers>
        <Box sx={{ display: 'flex', gap: 2, height: '450px' }}>
          {/* Left: Staff List */}
          <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
            <TextField
              fullWidth
              size="small"
              placeholder="직원 검색 (이름, 직급)"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              sx={{ mb: 1 }}
              InputProps={{
                startAdornment: (
                  <InputAdornment position="start">
                    <Search size={18} />
                  </InputAdornment>
                ),
              }}
            />
            <List sx={{ flex: 1, overflowY: 'auto', border: 1, borderColor: 'divider', borderRadius: 1 }}>
              {filteredStaff.map(staff => {
                const r = staff.role || '';
                const isBujang    = r.includes('부장') && !r.includes('이사') && !r.includes('대표') && !r.includes('공장장');
                const isGongjang  = r.includes('공장장');
                const isIsa       = r.includes('이사') && !r.includes('대표');
                const isDaepyo    = r.includes('대표');
                return (
                  <ListItem key={staff.id} divider>
                    <ListItemText
                      primary={staff.name}
                      secondary={r || '직급 없음'}
                    />
                    <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <Button
                          size="small" variant="outlined"
                          onClick={() => handleSelectStaff(staff, '부장')}
                          disabled={!isBujang}
                          sx={{ minWidth: '52px', fontSize: '12px' }}
                      >부장</Button>
                      <Button
                          size="small" variant="outlined" color="success"
                          onClick={() => handleSelectStaff(staff, '공장장')}
                          disabled={!isGongjang}
                          sx={{ minWidth: '56px', fontSize: '12px' }}
                      >공장장</Button>
                      <Button
                          size="small" variant="outlined"
                          onClick={() => handleSelectStaff(staff, '이사')}
                          disabled={!isIsa}
                          sx={{ minWidth: '52px', fontSize: '12px' }}
                      >이사</Button>
                      <Button
                          size="small" variant="outlined" color="primary"
                          onClick={() => handleSelectStaff(staff, '대표이사')}
                          disabled={!isDaepyo}
                          sx={{ minWidth: '52px', fontSize: '12px' }}
                      >대표</Button>
                    </Box>
                  </ListItem>
                );
              })}
            </List>
          </Box>

          {/* Right: Selected Slots */}
          <Box sx={{ width: '260px', p: 2, bgcolor: 'action.hover', borderRadius: 1, border: 1, borderColor: 'divider', overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              <Typography variant="subtitle2" sx={{ fontWeight: 'bold', color: 'text.secondary' }}>지정된 결재선</Typography>
            </Box>
            {onLoadDefault && (
              <Button
                size="small"
                variant="outlined"
                fullWidth
                startIcon={<RotateCcw size={14} />}
                onClick={handleLoadDefaultClick}
                disabled={loadingDefault || saving}
                sx={{ mb: 1.5, fontSize: '12px' }}
              >
                {loadingDefault ? '불러오는 중...' : '기본 결재선 불러오기'}
              </Button>
            )}
            <Divider sx={{ mb: 2 }} />
            <SlotBox slot="공장장"  label="공장장"  step={2} />
            <SlotBox slot="부장"    label="부장"    step={3} />
            <SlotBox slot="이사"    label="이사"    step={4} />
            <SlotBox slot="대표이사" label="대표이사" step={5} />
            {showPreserveOption && (
              <Box sx={{ mt: 'auto', pt: 1.5, borderTop: 1, borderColor: 'divider' }}>
                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={Boolean(preserveApproved)}
                      onChange={(e) => onTogglePreserveApproved && onTogglePreserveApproved(e.target.checked)}
                    />
                  }
                  label={
                    <Typography variant="caption" sx={{ color: 'text.primary', fontWeight: 600 }}>
                      기존 승인 완료 기록 유지
                    </Typography>
                  }
                />
              </Box>
            )}
          </Box>
        </Box>
      </DialogContent>
      <DialogActions sx={{ p: 2 }}>
        <Button onClick={onClose} color="inherit" disabled={saving}>취소</Button>
        <Button onClick={handleConfirm} variant="contained" disabled={saving}>
          {saving ? '적용 중...' : confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ApprovalLineSelector;
