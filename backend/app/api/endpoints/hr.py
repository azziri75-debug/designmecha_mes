from fastapi import APIRouter, Depends, HTTPException, Query, Body
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload
from typing import Optional, List
from datetime import date, datetime, timedelta, time as time_type, timezone
import holidays

from app.api import deps
from app.core.timezone import now_kst, KST
from app.models.approval import ApprovalDocument, ApprovalStatus
from app.models import Staff, Company, EmployeeTimeRecord, AttendanceStatus, CommonDutyConfig, CommonDutyMember, CommonDutySchedule
from app.utils.push import send_push_notification
import asyncio
from app.schemas.hr import (
    AttendanceSummaryResponse, 
    AttendanceDocItem, 
    AttendanceClockInUpdate, 
    AttendanceClockOutUpdate, 
    AttendanceMonthlyResponse,
    EmployeeTimeRecordUpdate,
    EmployeeTimeRecordResponse,
    EmployeeAnnualLeaveResponse,
    AnnualLeaveHistoryResponse,
    AnnualLeaveUpdate
)
from app.models.hr import EmployeeAnnualLeave, AttendanceLog, AttendanceLogType

KST = timezone(timedelta(hours=9))

# SSE 브로드캐스터 임포트 (실시간 업데이트용)
try:
    from app.main import sse_broadcaster
except ImportError:
    sse_broadcaster = None

router = APIRouter()

@router.post("/sync-attendance")
async def sync_all_attendance_records(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user)
):
    # 시스템 관리자만 실행 가능
    if not getattr(current_user, 'is_sysadmin', False) and current_user.user_type != 'ADMIN':
        raise HTTPException(status_code=403, detail="관리자 권한이 필요합니다.")
        
    # 👇👇 [핵심 픽스] 순환 참조를 피하기 위해 함수 내부에서 지역적으로 import 할 것 👇👇
    from app.api.endpoints.approval import create_attendance_record
        
    # 1. 결재가 완료된 근태 관련 문서들 모두 색인
    stmt = select(ApprovalDocument).where(
        ApprovalDocument.status == ApprovalStatus.COMPLETED,
        ApprovalDocument.doc_type.in_(["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"])
    )
    res = await db.execute(stmt)
    approved_docs = res.scalars().all()
    
    recovered_count = 0
    
    for doc in approved_docs:
        # 2. 해당 문서(approval_id)로 생성된 근태 기록이 있는지 확인
        check_stmt = select(EmployeeTimeRecord).where(EmployeeTimeRecord.approval_id == doc.id)
        check_res = await db.execute(check_stmt)
        existing_records = check_res.scalars().all()
        
        # 3. 기록이 아예 없다면 (과거 에러로 유실되었다면) 복구 실행
        if not existing_records:
            await create_attendance_record(db, doc)
            recovered_count += 1
            
    return {"message": f"총 {recovered_count}건의 누락된 근태 기록 및 연차 차감이 성공적으로 복구(동기화)되었습니다."}

@router.post("/cleanup-ghost-data")
async def cleanup_ghost_data(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """
    유령 근태 데이터 강제 삭제 (마운트 시 프론트엔드에서 자동 호출)
    - approval_id가 NULL인 결재 연계 카테고리 기록 삭제
    - 연결된 결재 문서가 소프트 삭제된 기록 삭제
    """
    from sqlalchemy import text as sql_text
    await db.execute(sql_text("""
        DELETE FROM employee_time_records 
        WHERE category IN ('휴가', '연차', '외출', '반차', 'ANNUAL', 'HALF_DAY', 'OUTING', 'EARLY_LEAVE', 'EVENT_LEAVE')
        AND (
            approval_id IS NULL
            OR approval_id IN (
                SELECT id FROM approval_documents WHERE deleted_at IS NOT NULL
            )
        )
    """))
    await db.commit()
    return {"status": "ok", "message": "Ghost employee_time_records cleaned up"}


def _to_minutes(t_str: str) -> int:
    """'HH:MM' 또는 'HH:MM:SS' 문자열을 분(Minutes)으로 변환"""
    if not t_str:
        return 0
    parts = t_str.split(":")
    h = int(parts[0]) if len(parts) > 0 else 0
    m = int(parts[1]) if len(parts) > 1 else 0
    return h * 60 + m


def _net_minutes(start_min: int, end_min: int,
                 lunch_start: int = 720, lunch_end: int = 780) -> int:
    """start_min ~ end_min 사이의 실근무 분(점심시간 12:00~13:00 제외)"""
    if end_min < start_min:
        end_min += 1440  # 날짜 경계
    overlap = max(0, min(end_min, lunch_end) - max(start_min, lunch_start))
    return max(0, (end_min - start_min) - overlap)


def _time_obj_to_minutes(t: time_type) -> int:
    """time 객체를 분(Minutes)으로 변환"""
    return t.hour * 60 + t.minute


def _business_days_between(start: date, end: date) -> int:
    """시작~종료 사이의 평일(월~금) 수를 반환"""
    count = 0
    curr = start
    while curr <= end:
        if curr.weekday() < 5:  # 0~4 = 월~금
            count += 1
        curr += timedelta(days=1)
    return count


def calculate_base_days(join_date: date, target_year: int) -> float:
    """사내 규정 반영 연차 계산 로직"""
    if not join_date:
        return 15.0
        
    # 1. 입사 당해 연도 (올해 입사자)
    if join_date.year == target_year:
        return float(max(0, 12 - join_date.month))
        
    # 2. 입사 다음 해부터 (무조건 15일 + 2년마다 가산연차 1일)
    years_of_service = target_year - join_date.year
    extra_days = (years_of_service - 1) // 2
    base = 15.0 + extra_days
    return float(min(25.0, base))


@router.get("/attendance/summary", response_model=AttendanceSummaryResponse)
async def get_attendance_summary(
    year: int = Query(..., description="조회 연도"),
    user_id: Optional[int] = Query(None, description="조회 대상 사원 ID (ADMIN만 타인 가능)"),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """
    전자결재 COMPLETED 문서를 실시간 집계하여 근태 요약을 반환합니다.
    - 휴가원 (VACATION)
    - 외출/조퇴원 (EARLY_LEAVE)
    - 특근/야근신청서 (OVERTIME)
    """
    # 권한 분기: 일반 사용자는 본인만 조회 가능
    target_id = user_id if user_id else current_user.id
    if target_id != current_user.id and current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="본인의 근태만 조회할 수 있습니다.")

    # 대상 사원 정보 조회
    staff_res = await db.execute(select(Staff).where(Staff.id == target_id))
    target_staff = staff_res.scalar_one_or_none()
    if not target_staff:
        if target_id == current_user.id:
            return AttendanceSummaryResponse(
                year=year,
                user_id=target_id,
                user_name=current_user.name,
                total_vacation_days=0.0,
                total_sick_leave_days=0.0,
                total_event_leave_days=0.0,
                total_leave_outing_hours=0.0,
                total_overtime_hours=0.0,
                total_annual_days=0.0,
                remaining_annual_days=0.0,
                documents=[],
            )
        raise HTTPException(status_code=404, detail="사원을 찾을 수 없습니다.")

    # 회사 근무 종료 시간 조회
    comp_res = await db.execute(select(Company))
    company = comp_res.scalars().first()

    work_end_minutes = 17 * 60 + 30  # 기본값 17:30
    if company and company.work_end_time:
        if isinstance(company.work_end_time, str):
            work_end_minutes = _to_minutes(company.work_end_time)
        elif isinstance(company.work_end_time, time_type):
            work_end_minutes = _time_obj_to_minutes(company.work_end_time)

    # 해당 연도의 COMPLETED 결재 문서 조회 (VACATION, EARLY_LEAVE, OVERTIME, LEAVE_REQUEST)
    TARGET_TYPES = ["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]

    year_start = datetime(year - 1, 7, 1)
    year_end = datetime(year + 1, 6, 30, 23, 59, 59)

    docs_res = await db.execute(
        select(ApprovalDocument).where(
            ApprovalDocument.author_id == target_id,
            ApprovalDocument.doc_type.in_(TARGET_TYPES),
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.deleted_at.is_(None),
            ApprovalDocument.created_at >= year_start,
            ApprovalDocument.created_at <= year_end,
        ).order_by(ApprovalDocument.created_at.desc())
    )
    docs = docs_res.scalars().all()

    total_vacation_days = 0.0
    total_sick_leave_days = 0.0
    total_event_leave_days = 0.0
    total_leave_outing_hours = 0.0
    total_overtime_hours = 0.0
    document_items: list[AttendanceDocItem] = []

    # [Sync] Sync annual leave record with these documents
    # used_leave_hours(Annual+Half-day), sick_leave_days, event_leave_days
    # Note: overtime is not part of annual leave, outing/early_leave is part of used_leave_hours
    leave_record = await get_or_create_annual_leave(db, target_id, year)

    for doc in docs:
        content = doc.content or {}

        if doc.doc_type in ["VACATION", "LEAVE_REQUEST"]:
            vacation_type = content.get("vacation_type", "연차")
            start_date_str = content.get("start_date")
            end_date_str = content.get("end_date") or start_date_str

            date_label = start_date_str
            applied_value = 0.0

            if vacation_type == "반차(Half-day)" or vacation_type == "반차":
                applied_value = 0.5
            else:
                if start_date_str:
                    try:
                        s_date = date.fromisoformat(str(start_date_str).split('T')[0])
                        e_date = date.fromisoformat(str(end_date_str).split('T')[0]) if end_date_str else s_date
                        
                        # 타겟 연도에 포함되는지 검사: 양 끝 모두 해당 연도와 다르면 스킵
                        if s_date.year != year and e_date.year != year:
                            continue
                        
                        # 연도 경계: 해당 연도 내 날짜로 클램핑하여 정확한 일수 계산
                        clamped_s = max(s_date, date(year, 1, 1))
                        clamped_e = min(e_date, date(year, 12, 31))
                        applied_value = float(_business_days_between(clamped_s, clamped_e))
                        
                        s_pure = str(start_date_str).split('T')[0]
                        e_pure = str(end_date_str).split('T')[0] if end_date_str else s_pure
                        if e_pure and e_pure != s_pure:
                            date_label = f"{s_pure} ~ {e_pure}"
                        else:
                            date_label = s_pure
                    except (ValueError, TypeError):
                        applied_value = 1.0

            if vacation_type == "병가":
                total_sick_leave_days += applied_value
            elif vacation_type == "경조휴가":
                total_event_leave_days += applied_value
            else:
                total_vacation_days += applied_value

            document_items.append(AttendanceDocItem(
                id=doc.id,
                doc_type=doc.doc_type,
                title=doc.title,
                date=date_label,
                applied_value=round(applied_value, 2),
                applied_unit="일",
                status=doc.status,
                vacation_type=vacation_type
            ))

        elif doc.doc_type == "EARLY_LEAVE":
            leave_type = content.get("leave_type") or content.get("type", "조퇴")
            # 🚨 타임존 찌꺼기 방어
            raw_date = content.get("date")
            date_label = str(raw_date).split('T')[0] if raw_date else raw_date
            
            applied_value = 0.0

            leave_time_str = content.get("leave_time") or content.get("time")
            return_time_str = content.get("return_time") or content.get("end_time")

            try:
                if leave_type in ("외출", "Outing") and return_time_str:
                    # 외출: return_time - leave_time (점심 제외)
                    m_leave = _to_minutes(leave_time_str) if leave_time_str else 0
                    m_return = _to_minutes(return_time_str)
                    applied_value = round(_net_minutes(m_leave, m_return) / 60.0, 2)
                else:
                    # 조퇴: leave_time ~ work_end_time (점심 제외)
                    if leave_time_str:
                        m_leave = _to_minutes(leave_time_str)
                        applied_value = round(_net_minutes(m_leave, work_end_minutes) / 60.0, 2)
                            
                # 년도 필터 확인
                raw_pure = str(raw_date).split('T')[0] if raw_date else str(now_kst().date())
                check_date = date.fromisoformat(raw_pure)
                if check_date.year != year:
                    continue
            except (ValueError, TypeError, AttributeError):
                applied_value = 0.0

            total_leave_outing_hours += applied_value
            document_items.append(AttendanceDocItem(
                id=doc.id,
                doc_type=doc.doc_type,
                title=doc.title,
                date=date_label,
                applied_value=applied_value,
                applied_unit="시간",
                status=doc.status,
            ))

        elif doc.doc_type == "OVERTIME":
            raw_date = content.get("date")
            date_label = str(raw_date).split('T')[0] if raw_date else raw_date
            start_time_str = content.get("start_time")
            end_time_str = content.get("end_time")
            applied_value = 0.0

            try:
                if start_time_str and end_time_str:
                    m_start = _to_minutes(start_time_str)
                    m_end = _to_minutes(end_time_str)
                    delta = m_end - m_start
                    if delta < 0:
                        delta += 1440  # 자정 넘어가는 경우
                    applied_value = round(delta / 60.0, 2)
                    
                # 년도 필터 확인
                raw_pure = str(raw_date).split('T')[0] if raw_date else str(now_kst().date())
                check_date = date.fromisoformat(raw_pure)
                if check_date.year != year:
                    continue
            except (ValueError, TypeError, AttributeError):
                applied_value = 0.0

            total_overtime_hours += applied_value
            document_items.append(AttendanceDocItem(
                id=doc.id,
                doc_type=doc.doc_type,
                title=doc.title,
                date=date_label,
                applied_value=applied_value,
                applied_unit="시간",
                status=doc.status,
            ))

    # [FIXED] Single Source of Truth:
    # used_leave_hours = ONLY actual approved doc usage (휴가일수*8 + 외출/조퇴 시간)
    # prior_used_hours = 시스템 도입 전 관리자 수기 입력 사용 시간 (싱크에 의해 덧쓌셔지지 않음)
    # adjustment_days is applied SEPARATELY when computing remaining_days
    # This prevents double-counting in get_annual_leave_history which adds adjustment_days separately.
    new_used_hours = float(total_vacation_days * 8.0 + total_leave_outing_hours)
    new_sick_days = float(total_sick_leave_days)
    new_event_days = float(total_event_leave_days)
    if (
        abs((leave_record.used_leave_hours or 0.0) - new_used_hours) > 1e-6
        or abs((leave_record.sick_leave_days or 0.0) - new_sick_days) > 1e-6
        or abs((leave_record.event_leave_days or 0.0) - new_event_days) > 1e-6
    ):
        leave_record.used_leave_hours = new_used_hours
        leave_record.sick_leave_days = new_sick_days
        leave_record.event_leave_days = new_event_days
        db.add(leave_record)
        await db.commit()
        await db.refresh(leave_record)

    # [FIXED] total_annual_days = strictly base_days (Company Policy)
    # [FIXED] remaining = base + adjustment - (prior_used_hours + used_leave_hours) / 8
    total_annual = leave_record.base_days
    adj_days = leave_record.adjustment_days or 0.0
    prior_h = leave_record.prior_used_hours or 0.0
    remaining = total_annual + adj_days - ((prior_h + leave_record.used_leave_hours) / 8.0)

    return AttendanceSummaryResponse(
        year=year,
        user_id=target_id,
        user_name=target_staff.name,
        total_vacation_days=total_vacation_days,
        total_sick_leave_days=total_sick_leave_days,
        total_event_leave_days=total_event_leave_days,
        total_leave_outing_hours=total_leave_outing_hours,
        total_overtime_hours=total_overtime_hours,
        total_annual_days=round(total_annual, 2),   # Only base_days
        remaining_annual_days=round(remaining, 2),
        documents=document_items
    )


@router.post("/attendance/clock-in")
async def clock_in(
    data: AttendanceClockInUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    now = datetime.now(KST).replace(tzinfo=None)
    today = now.date()

    # 1. 원시 로그 기록
    new_log = AttendanceLog(
        staff_id=data.staff_id,
        log_time=now,
        log_type=AttendanceLogType.MANUAL_IN
    )
    db.add(new_log)

    # 2. 회사 설정 조회 (출근 시간 및 유예 시간)
    comp_res = await db.execute(select(Company))
    company = comp_res.scalars().first()
    
    grace_start = 0
    work_start_time = time_type(8, 30)
    if company:
        grace_start = company.grace_period_start_mins or 0
        if company.work_start_time:
            work_start_time = company.work_start_time

    # 3. 출근 상태 판별
    # 지각 기준: 출근시간 + 유예시간
    work_start_dt = datetime.combine(today, work_start_time)
    late_threshold = work_start_dt + timedelta(minutes=grace_start)
    
    status = AttendanceStatus.NORMAL
    if now > late_threshold:
        status = AttendanceStatus.LATE

    # 4. 근태 기록 업데이트 또는 생성
    record_res = await db.execute(
        select(EmployeeTimeRecord).where(
            EmployeeTimeRecord.staff_id == data.staff_id,
            EmployeeTimeRecord.record_date == today
        )
    )
    record = record_res.scalar_one_or_none()

    if not record:
        record = EmployeeTimeRecord(
            staff_id=data.staff_id,
            record_date=today,
            category="NORMAL", # 기본값
            clock_in_time=now,
            attendance_status=status,
            record_source="MANUAL"
        )
        db.add(record)
    else:
        # 이미 기록이 있는 경우 (예: 연차 등), 출근 시간과 상태만 업데이트할지 정책 필요
        # 여기서는 중복 출근 시 최초 시간 유지 또는 업데이트 등 선택. 요청대로 업데이트.
        if not record.clock_in_time:
            record.clock_in_time = now
            record.attendance_status = status
            record.record_source = "MANUAL"

    await db.commit()

    # SSE 브로드캐스트: 출근 기록 후 직원 및 관리자 화면 즈시 갱신
    if sse_broadcaster:
        import json as _json
        await sse_broadcaster.broadcast(
            "attendance_updated",
            _json.dumps({"type": "clock_in", "staff_id": data.staff_id})
        )

    # 푸시 알림: 등록 성공 알림
    asyncio.create_task(send_push_notification(
        user_id=data.staff_id,
        title="[근태] 출근 완료",
        body=f"{now.strftime('%H:%M')} 출근 기록이 성공적으로 등록되었습니다.",
        url="/attendance"
    ))

    return {"message": "Clock-in recorded", "status": status, "time": now}


@router.post("/attendance/clock-out")
async def clock_out(
    data: AttendanceClockOutUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    now = datetime.now(KST).replace(tzinfo=None)
    today = now.date()

    # 1. 원시 로그 기록
    new_log = AttendanceLog(
        staff_id=data.staff_id,
        log_time=now,
        log_type=AttendanceLogType.MANUAL_OUT
    )
    db.add(new_log)

    # 2. 회사 설정 조회 (퇴근 시간 및 유예 시간)
    comp_res = await db.execute(select(Company))
    company = comp_res.scalars().first()
    
    grace_end = 0
    work_end_time = time_type(17, 30)
    if company:
        grace_end = company.grace_period_end_mins or 0
        if company.work_end_time:
            work_end_time = company.work_end_time

    # 3. 조퇴 상태 판별
    # 조퇴 기준: 퇴근시간 - 유예시간 보다 일찍 나가는 경우
    work_end_dt = datetime.combine(today, work_end_time)
    early_leave_threshold = work_end_dt - timedelta(minutes=grace_end)
    
    is_early = now < early_leave_threshold

    # 4. 근태 기록 업데이트
    record_res = await db.execute(
        select(EmployeeTimeRecord).where(
            EmployeeTimeRecord.staff_id == data.staff_id,
            EmployeeTimeRecord.record_date == today
        )
    )
    record = record_res.scalar_one_or_none()

    status_updated = False
    if record:
        record.clock_out_time = now
        # 이미 지각인 경우 조퇴로 덮어쓰지 않거나, 복합 상태 고민 필요. 
        # 여기서는 요청에 따라 조퇴 판별.
        if is_early:
            record.attendance_status = AttendanceStatus.EARLY_LEAVE
            status_updated = True
        record.record_source = "MANUAL"
    else:
        # 출근 기록 없이 퇴근만 하는 경우
        record = EmployeeTimeRecord(
            staff_id=data.staff_id,
            record_date=today,
            category="NORMAL",
            clock_out_time=now,
            attendance_status=AttendanceStatus.EARLY_LEAVE if is_early else AttendanceStatus.NORMAL,
            record_source="MANUAL"
        )
        db.add(record)
        status_updated = True

    await db.commit()

    # SSE 브로드캐스트: 퇴근 기록 후 직원 및 관리자 화면 즈시 갱신
    if sse_broadcaster:
        import json as _json
        await sse_broadcaster.broadcast(
            "attendance_updated",
            _json.dumps({"type": "clock_out", "staff_id": data.staff_id})
        )

    # 푸시 알림: 등록 성공 알림
    asyncio.create_task(send_push_notification(
        user_id=data.staff_id,
        title="[근태] 퇴근 완료",
        body=f"{now.strftime('%H:%M')} 퇴근 기록이{' (조퇴)' if is_early else ''} 성공적으로 등록되었습니다. 고생하셨습니다!",
        url="/attendance"
    ))

    return {"message": "Clock-out recorded", "is_early_leave": is_early, "time": now}


@router.get("/attendance/{staff_id}/monthly", response_model=AttendanceMonthlyResponse)
async def get_monthly_attendance(
    staff_id: int,
    year: int = Query(..., description="조회 연도"),
    month: int = Query(..., description="조회 월"),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자용 월별 근태 조회"""
    if current_user.user_type != "ADMIN" and current_user.id != staff_id:
        raise HTTPException(status_code=403, detail="조회 권한이 없습니다.")

    # 대상 사원 정보 조회
    staff_res = await db.execute(select(Staff).where(Staff.id == staff_id))
    target_staff = staff_res.scalar_one_or_none()
    if not target_staff:
        if staff_id == current_user.id:
            return AttendanceMonthlyResponse(
                staff_id=staff_id,
                staff_name=current_user.name or "관리자",
                year=year,
                month=month,
                records=[],
                approval_items=[],
                duties=[],
                holidays={},
            )
        raise HTTPException(status_code=404, detail="사원을 찾을 수 없습니다.")

    # 해당 월의 시작일과 종료일 계산
    import calendar
    _, last_day = calendar.monthrange(year, month)
    start_date = date(year, month, 1)
    end_date = date(year, month, last_day)

    # [Ghost-proof] 결재 카테고리 목록 - NULL approval_id 또는 소프트 삭제된 결재 연결 기록 제외
    APPROVAL_CATEGORIES = ["ANNUAL", "HALF_DAY", "SICK", "EARLY_LEAVE", "OUTING", "EVENT_LEAVE"]
    from sqlalchemy import or_ as sa_or, and_ as sa_and, not_ as sa_not
    from sqlalchemy import delete as sa_delete

    # =====================================================================
    # [HARD DELETE] 유령 데이터 영구 삭제 - 조회 전에 DB에서 완전히 제거
    # 조건: 결재 카테고리인데 (1) approval_id가 NULL이거나
    #        (2) 연결된 approval_doc이 소프트 삭제(deleted_at IS NOT NULL)된 것
    # =====================================================================
    deleted_approval_ids_subq = (
        select(ApprovalDocument.id)
        .where(ApprovalDocument.deleted_at != None)  # noqa: E711
        .scalar_subquery()
    )

    ghost_where = (
        EmployeeTimeRecord.staff_id == staff_id,
        EmployeeTimeRecord.category.in_(APPROVAL_CATEGORIES),
        sa_or(
            EmployeeTimeRecord.approval_id == None,  # noqa: E711
            EmployeeTimeRecord.approval_id.in_(deleted_approval_ids_subq)
        )
    )
    has_ghost = (await db.execute(
        select(EmployeeTimeRecord.id).where(*ghost_where).limit(1)
    )).first()
    if has_ghost is not None:
        await db.execute(sa_delete(EmployeeTimeRecord).where(*ghost_where))
        await db.commit()

    # 근태 기록 조회 (유령 데이터는 위 DELETE 단계에서 이미 제거됨)
    records_res = await db.execute(
        select(EmployeeTimeRecord)
        .where(
            EmployeeTimeRecord.staff_id == staff_id,
            EmployeeTimeRecord.record_date >= start_date,
            EmployeeTimeRecord.record_date <= end_date,
        )
        .order_by(EmployeeTimeRecord.record_date.asc())
    )
    records = records_res.scalars().all()


    # 해당 월의 승인된 결재 문서 조회 (VACATION, EARLY_LEAVE, OVERTIME, LEAVE_REQUEST) - 소프트 삭제 제외
    TARGET_TYPES = ["VACATION", "EARLY_LEAVE", "OVERTIME", "LEAVE_REQUEST"]
    search_start = datetime.combine(start_date - timedelta(days=180), time_type.min)
    search_end = datetime.combine(end_date + timedelta(days=90), time_type.max)

    docs_res = await db.execute(
        select(ApprovalDocument).where(
            ApprovalDocument.author_id == staff_id,
            ApprovalDocument.doc_type.in_(TARGET_TYPES),
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.deleted_at == None,  # noqa: E711
            ApprovalDocument.created_at >= search_start,
            ApprovalDocument.created_at <= search_end,
        )
    )
    docs = docs_res.scalars().all()
    
    approval_items = []
    
    # 회사 근무 종료 시간 (조퇴 계산용)
    comp_res = await db.execute(select(Company))
    company = comp_res.scalars().first()
    work_end_minutes = 17 * 60 + 30
    if company and company.work_end_time:
        if isinstance(company.work_end_time, str):
            work_end_minutes = _to_minutes(company.work_end_time)
        elif isinstance(company.work_end_time, time_type):
            work_end_minutes = _time_obj_to_minutes(company.work_end_time)

    for doc in docs:
        content = doc.content or {}
        doc_date_str = None
        applied_value = 0.0
        applied_unit = "일"

        if doc.doc_type in ["VACATION", "LEAVE_REQUEST"]:
            s_str = content.get("start_date")
            e_str = content.get("end_date") or s_str
            if not s_str: continue
            
            try:
                s_date = date.fromisoformat(str(s_str).split('T')[0])
                e_date = date.fromisoformat(str(e_str).split('T')[0]) if e_str else s_date
                
                # 해당 월에 하루라도 걸쳐 있는지 확인
                if not (s_date <= end_date and e_date >= start_date):
                    continue
                
                s_pure = str(s_str).split('T')[0]
                e_pure = str(e_str).split('T')[0] if e_str else s_pure
                doc_date_str = f"{s_pure} ~ {e_pure}" if s_pure != e_pure else s_pure
                v_type = content.get("vacation_type", "")
                if "반차" in v_type:
                    applied_value = 0.5
                else:
                    applied_value = float(_business_days_between(s_date, e_date))
            except: continue

        elif doc.doc_type == "EARLY_LEAVE":
            d_str = content.get("date")
            if not d_str: continue
            try:
                d_date = date.fromisoformat(str(d_str).split('T')[0])
                if not (start_date <= d_date <= end_date): continue
                doc_date_str = str(d_str).split('T')[0]
                applied_unit = "시간"
                
                t_str = content.get("leave_time") or content.get("time")
                ret_str = content.get("return_time") or content.get("end_time")
                
                if ((content.get("leave_type") or content.get("type")) in ("외출", "Outing")) and ret_str:
                    m1 = _to_minutes(t_str)
                    m2 = _to_minutes(ret_str)
                    applied_value = round(_net_minutes(m1, m2) / 60.0, 2)
                elif t_str:
                    m1 = _to_minutes(t_str)
                    applied_value = round(_net_minutes(m1, work_end_minutes) / 60.0, 2)
            except: continue

        elif doc.doc_type == "OVERTIME":
            d_str = content.get("date")
            if not d_str: continue
            try:
                d_date = date.fromisoformat(str(d_str).split('T')[0])
                if not (start_date <= d_date <= end_date): continue
                doc_date_str = str(d_str).split('T')[0]
                applied_unit = "시간"
                
                s_t = content.get("start_time")
                e_t = content.get("end_time")
                if s_t and e_t:
                    m1 = _to_minutes(s_t)
                    m2 = _to_minutes(e_t)
                    delta = m2 - m1
                    if delta < 0: delta += 1440
                    applied_value = round(delta / 60.0, 2)
            except: continue

        if doc_date_str:
            approval_items.append(AttendanceDocItem(
                id=doc.id,
                doc_type=doc.doc_type,
                title=doc.title,
                date=doc_date_str,
                applied_value=applied_value,
                applied_unit=applied_unit,
                status=doc.status
            ))

    # 해당 월 공용관리 당번 조회
    duty_res = await db.execute(
        select(CommonDutySchedule)
        .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
        .where(
            CommonDutySchedule.staff_id == staff_id,
            CommonDutySchedule.duty_date >= start_date,
            CommonDutySchedule.duty_date <= end_date,
        )
        .order_by(CommonDutySchedule.duty_date.asc())
    )
    duties_list = [
        {
            "id": d.id,
            "config_id": d.config_id,
            "duty_name": d.config.name if d.config else "공용관리",
            "color": d.config.color if d.config else "#10b981",
            "duty_date": d.duty_date.isoformat(),
            "staff_id": d.staff_id,
            "staff_name": d.staff.name if d.staff else "",
            "status": d.status,
            "note": d.note,
        }
        for d in duty_res.scalars().all()
    ]

    return AttendanceMonthlyResponse(
        staff_id=staff_id,
        staff_name=target_staff.name,
        year=year,
        month=month,
        records=records,
        approval_items=approval_items,
        duties=duties_list,
        holidays=_get_kr_holidays_dict(year, month),
    )


@router.put("/attendance/records/{record_id}", response_model=EmployeeTimeRecordResponse)
async def update_attendance_record(
    record_id: int,
    data: EmployeeTimeRecordUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자용 근태 기록 수동 수정"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 수정 가능합니다.")

    res = await db.execute(select(EmployeeTimeRecord).where(EmployeeTimeRecord.id == record_id))
    record = res.scalar_one_or_none()
    if not record:
        raise HTTPException(status_code=404, detail="기록을 찾을 수 없습니다.")

    if data.clock_in_time is not None:
        record.clock_in_time = data.clock_in_time
    if data.clock_out_time is not None:
        record.clock_out_time = data.clock_out_time
    if data.attendance_status is not None:
        record.attendance_status = data.attendance_status
    if data.category is not None:
        record.category = data.category
    
    record.record_source = "ADMIN_MODIFIED"
    
    await db.commit()
    await db.refresh(record)
    return record


@router.get("/annual-leave/{staff_id}", response_model=AnnualLeaveHistoryResponse)
async def get_annual_leave_history(
    staff_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """사원별 최근 3년 연차 내역 조회"""
    if current_user.user_type != "ADMIN" and current_user.id != staff_id:
        raise HTTPException(status_code=403, detail="조회 권한이 없습니다.")
    
    current_year = now_kst().year
    years = [current_year, current_year - 1, current_year - 2, current_year - 3]
    
    history_records = []
    for year in years:
        # Sync usage for the year (to ensure it's up to date)
        await sync_annual_leave_usage(db, staff_id, year)
        record = await get_or_create_annual_leave(db, staff_id, year)
        history_records.append(record)
    
    # 잔여 연차 계산 포함하여 반환
    resp_leaves = []
    for r in history_records:
        prior_h = r.prior_used_hours or 0.0
        remaining = r.base_days + r.adjustment_days - ((prior_h + r.used_leave_hours) / 8.0)
        resp_leaves.append(EmployeeAnnualLeaveResponse(
            id=r.id,
            staff_id=r.staff_id,
            year=r.year,
            base_days=r.base_days,
            adjustment_days=r.adjustment_days,
            prior_used_hours=r.prior_used_hours or 0.0,
            used_leave_hours=r.used_leave_hours,
            sick_leave_days=r.sick_leave_days,
            event_leave_days=r.event_leave_days,
            remaining_days=round(remaining, 2)
        ))
        
    return AnnualLeaveHistoryResponse(staff_id=staff_id, leaves=resp_leaves)


async def sync_annual_leave_usage(db: AsyncSession, staff_id: int, year: int):
    """전자결재 COMPLETED 문서를 순회하여 연차 사용량을 테이블에 동기화합니다."""
    from sqlalchemy import delete as sa_delete, or_, and_

    year_start = datetime(year, 1, 1)
    year_end = datetime(year, 12, 31, 23, 59, 59)

    # === [Hard Cleanup] 유령 데이터(Zombie Data) 강제 삭제 ===
    # 결재 문서와 연결된 카테고리 목록 (결재로 생성되는 근태 기록만 대상으로)
    approval_categories = ["ANNUAL", "HALF_DAY", "SICK", "EARLY_LEAVE", "OUTING", "EVENT_LEAVE"]

    # 1) approval_id가 NULL인 유령 기록 삭제
    await db.execute(
        sa_delete(EmployeeTimeRecord).where(
            EmployeeTimeRecord.staff_id == staff_id,
            EmployeeTimeRecord.category.in_(approval_categories),
            EmployeeTimeRecord.record_date >= year_start.date(),
            EmployeeTimeRecord.record_date <= year_end.date(),
            EmployeeTimeRecord.approval_id == None,  # noqa: E711
        )
    )

    # 2) 연결된 결재 문서가 소프트 삭제된 경우도 삭제
    deleted_doc_subq = (
        select(ApprovalDocument.id).where(
            ApprovalDocument.deleted_at != None,  # noqa: E711
        ).scalar_subquery()
    )
    await db.execute(
        sa_delete(EmployeeTimeRecord).where(
            EmployeeTimeRecord.staff_id == staff_id,
            EmployeeTimeRecord.category.in_(approval_categories),
            EmployeeTimeRecord.record_date >= year_start.date(),
            EmployeeTimeRecord.record_date <= year_end.date(),
            EmployeeTimeRecord.approval_id.in_(deleted_doc_subq),
        )
    )
    await db.commit()
    # === [End Cleanup] ===

    docs_res = await db.execute(
        select(ApprovalDocument).where(
            ApprovalDocument.author_id == staff_id,
            ApprovalDocument.doc_type.in_(["VACATION", "EARLY_LEAVE", "LEAVE_REQUEST"]),
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.deleted_at == None,  # [Fix] Explicitly filter out soft-deleted documents
        )
    )
    docs = docs_res.scalars().all()
    
    # 회사 근무 종료 시간 (조퇴 계산용)
    comp_res = await db.execute(select(Company))
    company = comp_res.scalars().first()
    work_end_minutes = 17 * 60 + 30
    if company and company.work_end_time:
        if isinstance(company.work_end_time, str):
            work_end_minutes = _to_minutes(company.work_end_time)
        elif isinstance(company.work_end_time, time_type):
            work_end_minutes = _time_obj_to_minutes(company.work_end_time)

    v_days = 0.0
    s_days = 0.0
    e_days = 0.0
    o_hours = 0.0
    
    for doc in docs:
        content = doc.content or {}
        if doc.doc_type in ["VACATION", "LEAVE_REQUEST"]:
            v_type = content.get("vacation_type", "연차")
            val = 0.0
            
            try:
                s_date = date.fromisoformat(str(content.get("start_date")).split('T')[0])
                raw_end = content.get("end_date") or content.get("start_date")
                e_date = date.fromisoformat(str(raw_end).split('T')[0])
                
                # 년도 필터 확인: 양 끝 모두 해당 연도와 다르면 스킵
                if s_date.year != year and e_date.year != year:
                    continue
                    
                if "반차" in v_type:
                    val = 0.5
                else:
                    # 연도 경계: 해당 연도 내 날짜로 클램핑하여 정확한 일수 계산
                    clamped_s = max(s_date, date(year, 1, 1))
                    clamped_e = min(e_date, date(year, 12, 31))
                    val = float(_business_days_between(clamped_s, clamped_e))
            except: val = 1.0
            
            if v_type == "병가": s_days += val
            elif v_type == "경조휴가": e_days += val
            else: v_days += val
            
        elif doc.doc_type == "EARLY_LEAVE":
            try:
                raw_date = content.get("date")
                if raw_date:
                    d_date = date.fromisoformat(str(raw_date).split('T')[0])
                    if d_date.year != year:
                        continue
                        
                t_str = content.get("leave_time") or content.get("time")
                ret_str = content.get("return_time") or content.get("end_time")
                if (content.get("leave_type") or content.get("type")) in ("외출", "Outing") and ret_str:
                    m1 = _to_minutes(t_str)
                    m2 = _to_minutes(ret_str)
                    o_hours += round(_net_minutes(m1, m2) / 60.0, 2)
                elif t_str:
                    m1 = _to_minutes(t_str)
                    o_hours += round(_net_minutes(m1, work_end_minutes) / 60.0, 2)
            except: pass
            
    record = await get_or_create_annual_leave(db, staff_id, year)
    
    # [FIXED] Recalculate base_days during sync to reflect new policy for existing records
    res_s = await db.execute(select(Staff).where(Staff.id == staff_id))
    staff = res_s.scalar_one_or_none()
    if staff:
        record.base_days = calculate_base_days(staff.join_date, year)

    # [FIXED] used_leave_hours = ONLY actual approval-doc-based usage (no adjustment inside)
    # prior_used_hours is preserved (싱크가 덧쓌쓌 수 없음 - 관리자가 직접 입력한 도입 전 사용분)
    # adjustment_days is applied separately in all remaining_days calculations
    record.used_leave_hours = float(v_days * 8.0 + o_hours)
    record.sick_leave_days = float(s_days)
    record.event_leave_days = float(e_days)
    # NOTE: record.prior_used_hours is intentionally NOT modified here (admin-set, preserved)
    db.add(record)
    await db.commit()


async def get_or_create_annual_leave(db: AsyncSession, staff_id: int, year: int) -> EmployeeAnnualLeave:
    """연차 레코드 조회 또는 자동 생성 (근로기준법 로직 포함)"""
    res = await db.execute(
        select(EmployeeAnnualLeave).where(
            EmployeeAnnualLeave.staff_id == staff_id,
            EmployeeAnnualLeave.year == year
        )
    )
    record = res.scalar_one_or_none()
    
    if not record:
        res_s = await db.execute(select(Staff).where(Staff.id == staff_id))
        staff = res_s.scalar_one_or_none()
        if not staff:
            raise ValueError(f"Staff id {staff_id} not found")
            
        base = calculate_base_days(staff.join_date, year)
        record = EmployeeAnnualLeave(
            staff_id=staff_id,
            year=year,
            base_days=base,
            adjustment_days=0.0,
            used_leave_hours=0.0,
            sick_leave_days=0.0,
            event_leave_days=0.0
        )
        db.add(record)
        await db.flush()
    return record


@router.put("/annual-leave/{record_id}", response_model=EmployeeAnnualLeaveResponse)
async def update_annual_leave(
    record_id: int,
    data: AnnualLeaveUpdate,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자용 연차 내역 수동 수정 (마이그레이션용)"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 수정 가능합니다.")
        
    res = await db.execute(select(EmployeeAnnualLeave).where(EmployeeAnnualLeave.id == record_id))
    record = res.scalar_one_or_none()
    if not record:
        raise HTTPException(status_code=404, detail="내역을 찾을 수 없습니다.")
        
    if data.adjustment_days is not None:
        record.adjustment_days = float(data.adjustment_days)
    if data.prior_used_hours is not None:
        record.prior_used_hours = float(data.prior_used_hours)
    if data.used_leave_hours is not None:
        record.used_leave_hours = float(data.used_leave_hours)
    if data.sick_leave_days is not None:
        record.sick_leave_days = float(data.sick_leave_days)
    if data.event_leave_days is not None:
        record.event_leave_days = float(data.event_leave_days)
        
    await db.commit()
    await db.refresh(record)
    
    prior_h = record.prior_used_hours or 0.0
    remaining = record.base_days + (record.adjustment_days or 0.0) - ((prior_h + record.used_leave_hours) / 8.0)
    return EmployeeAnnualLeaveResponse(
        id=record.id,
        staff_id=record.staff_id,
        year=record.year,
        base_days=record.base_days,
        adjustment_days=record.adjustment_days,
        prior_used_hours=record.prior_used_hours or 0.0,
        used_leave_hours=record.used_leave_hours,
        sick_leave_days=record.sick_leave_days,
        event_leave_days=record.event_leave_days,
        remaining_days=round(remaining, 2)
    )


@router.post("/sync-annual-leave/{staff_id}")
async def trigger_sync_annual_leave(
    staff_id: int,
    year: Optional[int] = Query(None, description="동기화할 연도 (기본: 올해)"),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자가 특정 사원의 연차 데이터를 강제로 재계산/동기화하는 API"""
    if current_user.user_type != "ADMIN" and current_user.id != staff_id:
        raise HTTPException(status_code=403, detail="권한이 없습니다.")
    from datetime import date as _date
    target_year = year or _date.today().year
    await sync_annual_leave_usage(db, staff_id, target_year)
    return {"status": "ok", "staff_id": staff_id, "year": target_year, "message": "연차 데이터가 재동기화되었습니다."}


# =====================================================================
# 한국 공휴일 및 회사 공용관리(당번) 관리 API
# =====================================================================

_kr_holidays_cache = {}


def _get_kr_holidays_dict(year: int, month: int) -> dict:
    """해당 연/월의 한국 법정공휴일(대체공휴일 포함) { 'YYYY-MM-DD': '공휴일명' } 반환"""
    if year not in _kr_holidays_cache:
        _kr_holidays_cache[year] = holidays.KR(years=year)
    kr = _kr_holidays_cache[year]
    result = {}
    for dt, name in sorted(kr.items()):
        if dt.year == year and dt.month == month:
            result[dt.isoformat()] = name
    return result


@router.get("/holidays")
async def get_korean_holidays(
    year: int = Query(...),
    month: Optional[int] = Query(None),
    current_user: Staff = Depends(deps.get_current_user),
):
    """한국 공휴일 조회 (month 미지정 시 해당 연도 전체)"""
    if month is not None:
        return _get_kr_holidays_dict(year, month)
    if year not in _kr_holidays_cache:
        _kr_holidays_cache[year] = holidays.KR(years=year)
    return {dt.isoformat(): name for dt, name in sorted(_kr_holidays_cache[year].items()) if dt.year == year}


@router.get("/duties/configs")
async def list_duty_configs(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """공용관리 항목 및 대상 직원(순번) 목록 조회"""
    res = await db.execute(
        select(CommonDutyConfig)
        .options(selectinload(CommonDutyConfig.members).selectinload(CommonDutyMember.staff))
        .order_by(CommonDutyConfig.id.asc())
    )
    configs = res.scalars().all()
    return [
        {
            "id": c.id,
            "name": c.name,
            "weekdays": c.weekdays or [0, 1, 2, 3, 4],
            "notify_time": c.notify_time or "08:30",
            "color": c.color or "#10b981",
            "is_active": c.is_active,
            "members": [
                {
                    "id": m.id,
                    "staff_id": m.staff_id,
                    "staff_name": m.staff.name if m.staff else "",
                    "staff_role": m.staff.role if m.staff else "",
                    "sequence": m.sequence,
                }
                for m in sorted(c.members, key=lambda x: x.sequence)
            ],
        }
        for c in configs
    ]


@router.post("/duties/configs")
async def create_duty_config(
    payload: dict = Body(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 설정할 수 있습니다.")
    name = (payload.get("name") or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="항목명을 입력하세요.")

    cfg = CommonDutyConfig(
        name=name,
        weekdays=payload.get("weekdays", [0, 1, 2, 3, 4]),
        notify_time=payload.get("notify_time") or "08:30",
        color=payload.get("color") or "#10b981",
        is_active=payload.get("is_active", True),
    )
    db.add(cfg)
    await db.commit()
    await db.refresh(cfg)
    return {"id": cfg.id, "name": cfg.name, "weekdays": cfg.weekdays, "notify_time": cfg.notify_time, "color": cfg.color, "is_active": cfg.is_active, "members": []}


@router.put("/duties/configs/{config_id}")
async def update_duty_config(
    config_id: int,
    payload: dict = Body(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 수정할 수 있습니다.")
    res = await db.execute(select(CommonDutyConfig).where(CommonDutyConfig.id == config_id))
    cfg = res.scalar_one_or_none()
    if not cfg:
        raise HTTPException(status_code=404, detail="항목을 찾을 수 없습니다.")

    if "name" in payload and (payload["name"] or "").strip():
        cfg.name = payload["name"].strip()
    if "weekdays" in payload:
        cfg.weekdays = payload["weekdays"]
    if "notify_time" in payload:
        cfg.notify_time = payload["notify_time"] or "08:30"
    if "color" in payload:
        cfg.color = payload["color"] or "#10b981"
    if "is_active" in payload:
        cfg.is_active = bool(payload["is_active"])

    await db.commit()
    return {"status": "ok"}


@router.delete("/duties/configs/{config_id}")
async def delete_duty_config(
    config_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 삭제할 수 있습니다.")
    res = await db.execute(select(CommonDutyConfig).where(CommonDutyConfig.id == config_id))
    cfg = res.scalar_one_or_none()
    if not cfg:
        raise HTTPException(status_code=404, detail="항목을 찾을 수 없습니다.")
    await db.delete(cfg)
    await db.commit()
    return {"status": "ok"}


@router.put("/duties/configs/{config_id}/members")
async def set_duty_members(
    config_id: int,
    payload: dict = Body(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """대상 직원 및 순번 일괄 저장"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 설정할 수 있습니다.")
    res = await db.execute(select(CommonDutyConfig).where(CommonDutyConfig.id == config_id))
    cfg = res.scalar_one_or_none()
    if not cfg:
        raise HTTPException(status_code=404, detail="항목을 찾을 수 없습니다.")

    from sqlalchemy import delete as sa_delete
    await db.execute(sa_delete(CommonDutyMember).where(CommonDutyMember.config_id == config_id))

    staff_ids = payload.get("staff_ids") or []
    for idx, sid in enumerate(staff_ids, start=1):
        db.add(CommonDutyMember(config_id=config_id, staff_id=int(sid), sequence=idx))

    await db.commit()
    return {"status": "ok", "count": len(staff_ids)}


@router.get("/duties/schedules")
async def list_duty_schedules(
    year: Optional[int] = Query(None),
    month: Optional[int] = Query(None),
    start_date_str: Optional[str] = Query(None, alias="start_date"),
    end_date_str: Optional[str] = Query(None, alias="end_date"),
    staff_id: Optional[int] = Query(None),
    config_id: Optional[int] = Query(None),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if start_date_str and end_date_str:
        start_date = date.fromisoformat(start_date_str[:10])
        end_date = date.fromisoformat(end_date_str[:10])
    elif year is not None and month is not None:
        import calendar
        _, last_day = calendar.monthrange(year, month)
        start_date = date(year, month, 1)
        end_date = date(year, month, last_day)
    else:
        raise HTTPException(status_code=400, detail="year/month 또는 start_date/end_date가 필요합니다.")

    stmt = (
        select(CommonDutySchedule)
        .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
        .where(
            CommonDutySchedule.duty_date >= start_date,
            CommonDutySchedule.duty_date <= end_date,
        )
        .order_by(CommonDutySchedule.duty_date.asc(), CommonDutySchedule.config_id.asc())
    )
    if staff_id is not None:
        stmt = stmt.where(CommonDutySchedule.staff_id == staff_id)
    if config_id is not None:
        stmt = stmt.where(CommonDutySchedule.config_id == config_id)

    res = await db.execute(stmt)
    return [
        {
            "id": s.id,
            "config_id": s.config_id,
            "duty_name": s.config.name if s.config else "공용관리",
            "color": s.config.color if s.config else "#10b981",
            "duty_date": s.duty_date.isoformat(),
            "staff_id": s.staff_id,
            "staff_name": s.staff.name if s.staff else "",
            "status": s.status,
            "note": s.note,
            "notified_at": s.notified_at.isoformat() if s.notified_at else None,
        }
        for s in res.scalars().all()
    ]


@router.post("/duties/generate")
async def generate_monthly_duties(
    payload: dict = Body(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """지정 기간(start_date ~ end_date 또는 year/month) 공용관리 당번 자동 순환 배정 (공휴일 제외, 휴가자 다음 순번 이월)"""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 자동 배정할 수 있습니다.")

    target_config_id = payload.get("config_id")
    from sqlalchemy import delete as sa_delete

    if payload.get("start_date") and payload.get("end_date"):
        start_date = date.fromisoformat(str(payload["start_date"])[:10])
        end_date = date.fromisoformat(str(payload["end_date"])[:10])
        if end_date < start_date:
            raise HTTPException(status_code=400, detail="종료일은 시작일보다 빠를 수 없습니다.")
        if (end_date - start_date).days > 731:
            raise HTTPException(status_code=400, detail="한 번에 최대 2년(731일)까지 배정할 수 있습니다.")
    elif payload.get("year") and payload.get("month"):
        import calendar
        year = int(payload.get("year"))
        month = int(payload.get("month"))
        _, last_day = calendar.monthrange(year, month)
        start_date = date(year, month, 1)
        end_date = date(year, month, last_day)
    else:
        raise HTTPException(status_code=400, detail="배정 기간(start_date, end_date)을 지정하세요.")

    kr_hol = holidays.KR(years=list(range(start_date.year - 1, end_date.year + 2)))
    holiday_shift = str(payload.get("holiday_shift") or "NEXT").upper()  # PREV, NEXT, SKIP

    # 휴일 대체 배정(±14일)까지 고려해 휴가자 맵 여유 있게 조회
    leave_search_start = start_date - timedelta(days=14)
    leave_search_end = end_date + timedelta(days=14)
    leave_map: dict[date, set[int]] = {}
    leave_rec_res = await db.execute(
        select(EmployeeTimeRecord).where(
            EmployeeTimeRecord.record_date >= leave_search_start,
            EmployeeTimeRecord.record_date <= leave_search_end,
            EmployeeTimeRecord.category.in_(["ANNUAL", "HALF_DAY", "SICK", "EVENT_LEAVE"]),
            EmployeeTimeRecord.status == "APPROVED",
        )
    )
    for rec in leave_rec_res.scalars().all():
        leave_map.setdefault(rec.record_date, set()).add(rec.staff_id)

    # 결재 완료된 휴가원도 교차 확인
    doc_res = await db.execute(
        select(ApprovalDocument).where(
            ApprovalDocument.deleted_at.is_(None),
            ApprovalDocument.status == ApprovalStatus.COMPLETED,
            ApprovalDocument.doc_type.in_(["LEAVE_REQUEST", "VACATION"]),
        )
    )
    for doc in doc_res.scalars().all():
        c = doc.content or {}
        s_str = (c.get("start_date") or "")[:10]
        e_str = (c.get("end_date") or s_str)[:10]
        if not s_str:
            continue
        try:
            cur_d = date.fromisoformat(s_str)
            end_d = date.fromisoformat(e_str)
            while cur_d <= end_d:
                if leave_search_start <= cur_d <= leave_search_end:
                    leave_map.setdefault(cur_d, set()).add(doc.author_id)
                cur_d += timedelta(days=1)
        except Exception:
            pass

    cfg_stmt = (
        select(CommonDutyConfig)
        .options(selectinload(CommonDutyConfig.members))
        .where(CommonDutyConfig.is_active == True)  # noqa: E712
    )
    if target_config_id:
        cfg_stmt = cfg_stmt.where(CommonDutyConfig.id == int(target_config_id))

    cfg_res = await db.execute(cfg_stmt)
    configs = cfg_res.scalars().all()

    created_count = 0
    for cfg in configs:
        members = sorted(cfg.members, key=lambda m: m.sequence)
        if not members:
            continue

        # 기존 미완료(status != 'DONE') 배정 삭제 후 재생성
        await db.execute(
            sa_delete(CommonDutySchedule).where(
                CommonDutySchedule.config_id == cfg.id,
                CommonDutySchedule.duty_date >= start_date,
                CommonDutySchedule.duty_date <= end_date,
                CommonDutySchedule.status != "DONE",
            )
        )

        # 이미 DONE인 날짜는 건드리지 않음
        done_res = await db.execute(
            select(CommonDutySchedule.duty_date).where(
                CommonDutySchedule.config_id == cfg.id,
                CommonDutySchedule.duty_date >= start_date,
                CommonDutySchedule.duty_date <= end_date,
                CommonDutySchedule.status == "DONE",
            )
        )
        done_dates = {row[0] for row in done_res.fetchall()}

        # 이전 달 마지막 배정 순번 조회
        prev_res = await db.execute(
            select(CommonDutySchedule)
            .where(
                CommonDutySchedule.config_id == cfg.id,
                CommonDutySchedule.duty_date < start_date,
            )
            .order_by(CommonDutySchedule.duty_date.desc())
            .limit(1)
        )
        prev_sched = prev_res.scalar_one_or_none()
        member_ids = [m.staff_id for m in members]
        idx = 0
        if prev_sched and prev_sched.staff_id in member_ids:
            idx = (member_ids.index(prev_sched.staff_id) + 1) % len(member_ids)

        allowed_weekdays = set(cfg.weekdays or [0, 1, 2, 3, 4])
        assigned_dates = set(done_dates)
        d = start_date
        while d <= end_date:
            if d.weekday() not in allowed_weekdays:
                d += timedelta(days=1)
                continue

            target_date = d
            holiday_note = None

            if d in kr_hol:
                if holiday_shift == "SKIP":
                    d += timedelta(days=1)
                    continue
                step_dir = -1 if holiday_shift == "PREV" else 1
                found_alt = None
                for k in range(1, 15):
                    cand = d + timedelta(days=step_dir * k)
                    if cand.weekday() >= 5 or cand in kr_hol:
                        continue
                    if cand in assigned_dates:
                        continue
                    # 원래 당번 요일이 아닌 빈 영업일을 우선 선택 (이미 그 주에 또 배정되는 요일과 겹치지 않게)
                    if cand.weekday() in allowed_weekdays:
                        continue
                    found_alt = cand
                    break
                if not found_alt:
                    d += timedelta(days=1)
                    continue
                target_date = found_alt
                holiday_note = f"공휴일({kr_hol.get(d)}) 대체"

            if target_date in assigned_dates:
                d += timedelta(days=1)
                continue

            on_leave = leave_map.get(target_date, set())
            chosen_idx = None
            skipped_names = []
            for offset in range(len(member_ids)):
                cand_idx = (idx + offset) % len(member_ids)
                if member_ids[cand_idx] not in on_leave:
                    chosen_idx = cand_idx
                    break
                skipped_names.append(str(member_ids[cand_idx]))

            notes = []
            if holiday_note:
                notes.append(holiday_note)
            if chosen_idx is None:
                chosen_idx = idx
                notes.append("전원 휴가로 기본 순번 배정")
            elif skipped_names:
                notes.append("휴가자 순번 이월")

            assigned_dates.add(target_date)
            db.add(CommonDutySchedule(
                config_id=cfg.id,
                duty_date=target_date,
                staff_id=member_ids[chosen_idx],
                status="ASSIGNED",
                note=", ".join(notes) if notes else None,
            ))
            created_count += 1
            idx = (chosen_idx + 1) % len(member_ids)
            d += timedelta(days=1)

    await db.commit()
    return {"status": "ok", "created_count": created_count}


@router.patch("/duties/schedules/{schedule_id}")
async def update_duty_schedule(
    schedule_id: int,
    payload: dict = Body(...),
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """당번 담당자 변경(대타) 또는 완료 상태 변경"""
    res = await db.execute(select(CommonDutySchedule).where(CommonDutySchedule.id == schedule_id))
    sched = res.scalar_one_or_none()
    if not sched:
        raise HTTPException(status_code=404, detail="일정을 찾을 수 없습니다.")

    if "duty_date" in payload and payload["duty_date"]:
        if current_user.user_type != "ADMIN":
            raise HTTPException(status_code=403, detail="날짜 변경은 관리자만 가능합니다.")
        sched.duty_date = date.fromisoformat(str(payload["duty_date"])[:10])
        sched.notified_at = None
    if "staff_id" in payload and payload["staff_id"] is not None:
        if current_user.user_type != "ADMIN":
            raise HTTPException(status_code=403, detail="담당자 변경은 관리자만 가능합니다.")
        new_staff_id = int(payload["staff_id"])
        if new_staff_id != sched.staff_id:
            sched.staff_id = new_staff_id
            sched.notified_at = None
    if "status" in payload and payload["status"] in ("ASSIGNED", "DONE", "SKIPPED"):
        if current_user.user_type != "ADMIN" and current_user.id != sched.staff_id:
            raise HTTPException(status_code=403, detail="권한이 없습니다.")
        sched.status = payload["status"]
    if "note" in payload:
        sched.note = payload["note"]

    await db.commit()
    return {"status": "ok"}


@router.delete("/duties/schedules/{schedule_id}")
async def delete_duty_schedule(
    schedule_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 삭제할 수 있습니다.")
    res = await db.execute(select(CommonDutySchedule).where(CommonDutySchedule.id == schedule_id))
    sched = res.scalar_one_or_none()
    if not sched:
        raise HTTPException(status_code=404, detail="일정을 찾을 수 없습니다.")
    await db.delete(sched)
    await db.commit()
    return {"status": "ok"}


@router.get("/duties/my-today")
async def get_my_today_duties(
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """오늘 로그인한 직원에게 배정된 공용관리 당번 목록을 조회합니다."""
    today_d = now_kst().date()
    res = await db.execute(
        select(CommonDutySchedule)
        .join(CommonDutyConfig, CommonDutyConfig.id == CommonDutySchedule.config_id)
        .options(selectinload(CommonDutySchedule.config))
        .where(
            CommonDutySchedule.staff_id == current_user.id,
            CommonDutySchedule.duty_date == today_d,
            CommonDutySchedule.status.in_(["ASSIGNED", "DONE"]),
            CommonDutyConfig.is_active == True,  # noqa: E712
        )
        .order_by(CommonDutySchedule.config_id.asc())
    )
    items = res.scalars().all()

    has_unnotified = any(it.status == "ASSIGNED" and it.notified_at is None for it in items)
    if has_unnotified:
        try:
            from app.core.scheduler import check_common_duties_and_notify
            asyncio.create_task(check_common_duties_and_notify())
        except Exception as e:
            print(f"[DEBUG] my-today duty notify trigger failed: {e}")

    return [
        {
            "id": it.id,
            "config_id": it.config_id,
            "duty_name": it.config.name if it.config else "공용관리",
            "color": it.config.color if it.config else "#10b981",
            "duty_date": it.duty_date.isoformat(),
            "notify_time": it.config.notify_time if it.config else "08:30",
            "status": it.status,
            "note": it.note,
            "notified_at": it.notified_at.isoformat() if it.notified_at else None,
        }
        for it in items
    ]


@router.post("/duties/schedules/{schedule_id}/notify")
async def notify_duty_schedule_now(
    schedule_id: int,
    db: AsyncSession = Depends(deps.get_db),
    current_user: Staff = Depends(deps.get_current_user),
):
    """관리자가 특정 공용관리 당번 담당자에게 즉시 푸시 알림을 발송합니다."""
    if current_user.user_type != "ADMIN":
        raise HTTPException(status_code=403, detail="관리자만 알림을 발송할 수 있습니다.")

    res = await db.execute(
        select(CommonDutySchedule)
        .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
        .where(CommonDutySchedule.id == schedule_id)
    )
    sched = res.scalar_one_or_none()
    if not sched:
        raise HTTPException(status_code=404, detail="일정을 찾을 수 없습니다.")
    if not sched.staff:
        raise HTTPException(status_code=404, detail="담당 직원 정보를 찾을 수 없습니다.")

    duty_name = sched.config.name if sched.config else "공용관리"
    staff_name = sched.staff.name
    today_d = now_kst().date()
    date_label = "오늘" if sched.duty_date == today_d else f"{sched.duty_date.isoformat()}"

    push_res = await send_push_notification(
        user_id=sched.staff_id,
        title="[공용관리 당번 알림]",
        body=f"{staff_name}님, {date_label}은 '{duty_name}' 담당일입니다.",
        url="/attendance",
    )

    sent = push_res.get("sent", 0) if isinstance(push_res, dict) else 0
    total = push_res.get("total", 0) if isinstance(push_res, dict) else 0
    vapid_ok = push_res.get("vapid_configured", True) if isinstance(push_res, dict) else True

    if sent > 0:
        sched.notified_at = now_kst()
        await db.commit()
        return {
            "status": "sent",
            "sent": sent,
            "total": total,
            "message": f"{staff_name}님에게 알림을 발송했습니다 (성공 {sent}/{total}대).",
        }

    if not vapid_ok:
        return {
            "status": "error",
            "sent": 0,
            "total": 0,
            "message": "서버 VAPID 키가 설정되지 않아 푸시를 발송할 수 없습니다.",
        }

    if total == 0:
        return {
            "status": "no_device",
            "sent": 0,
            "total": 0,
            "message": f"{staff_name}님의 등록된 알림 기기가 없습니다. 해당 직원이 모바일/PC 상단 알림(🔔) 버튼을 눌러 알림을 허용해 주세요.",
        }

    return {
        "status": "failed",
        "sent": 0,
        "total": total,
        "message": f"{staff_name}님의 등록 기기({total}대)로 발송에 실패했습니다. 기기에서 알림 권한 재허용이 필요합니다.",
    }
