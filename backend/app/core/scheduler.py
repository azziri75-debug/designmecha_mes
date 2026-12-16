import asyncio
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from sqlalchemy.future import select
from sqlalchemy.orm import selectinload
from sqlalchemy import func
import holidays
from datetime import datetime
from typing import Dict, Any
from app.api.deps import AsyncSessionLocal
from app.models.basics import Company, Staff, EmployeeTimeRecord, CommonDutyConfig, CommonDutySchedule
from app.models.calendar import CalendarEvent, CalendarEventNotificationLog
from app.models.notification import PushSubscription
from app.models.approval import ApprovalDocument, ApprovalStep
from app.utils.push import send_push_notification
from app.core.timezone import now_kst

kr_holidays = holidays.KR()

scheduler = AsyncIOScheduler()

_pending_approval_lock = asyncio.Lock()
_attendance_lock = asyncio.Lock()
_duty_lock = asyncio.Lock()
_calendar_lock = asyncio.Lock()
_attendance_sent_slot: Dict[str, Any] = {}

async def check_pending_approvals_and_notify():
    """
    매 정각(시간마다) 실행되어, 자신의 결재 차례인 미결재 문서가 있는 직원에게 알림을 발송.
    """
    if _pending_approval_lock.locked():
        return
    async with _pending_approval_lock:
        async with AsyncSessionLocal() as db:
            # 현재 내 차례(sequence == current_sequence)이면서, PENDING 상태인 Step 검색
            # 결재 대기 중인 항목 조회 (문서 상태가 PENDING 혹은 IN_PROGRESS인 것만)
            stmt = select(ApprovalStep.approver_id, func.count(ApprovalStep.id)).join(
                ApprovalDocument, ApprovalDocument.id == ApprovalStep.document_id
            ).where(
                ApprovalStep.status == "PENDING",
                ApprovalDocument.status.in_(["PENDING", "IN_PROGRESS"]),
                ApprovalStep.sequence == ApprovalDocument.current_sequence,
                ApprovalDocument.current_sequence > 0,
                ApprovalDocument.deleted_at.is_(None)
            ).group_by(ApprovalStep.approver_id)

            result = await db.execute(stmt)
            pending_counts = result.fetchall()

            print(f"[DEBUG] Scheduler found {len(pending_counts)} approvers with pending tasks.")

            for approver_id, count in pending_counts:
                staff_result = await db.execute(select(Staff).where(Staff.id == approver_id))
                staff = staff_result.scalar_one_or_none()

                if staff and count > 0:
                    title = "[결재 대기] 처리할 문서가 있습니다"
                    body = f"{staff.name}님, 현재 처리 대기 중인 결재 문서가 {count}건 있습니다."
                    # [FIX] URL should favor the mobile-redirect-ready path for mobile users
                    url = "/approval"

                    print(f"[DEBUG] Sending pending reminder to {staff.name} (staff_id: {approver_id}), count: {count}")
                    # 매시간 반복 알림이므로 TTL 1시간 + Topic 덮어쓰기로 오프라인 누적 방지
                    await send_push_notification(
                        approver_id,
                        title,
                        body,
                        url,
                        ttl=3600,
                        topic="pending-approval",
                        tag="pending-approval",
                    )

async def check_attendance_and_notify():
    """
    매 분마다 실행되어 현재 시각이 회사 출/퇴근 시각인지 확인.
    시각이 일치하면, 오늘자 출퇴근 기록이 없는 활성 직원들에게 푸시 알림.
    """
    if _attendance_lock.locked():
        return
    async with _attendance_lock:
        now = now_kst()
        # 월~금 (0~4) 외에는 발송하지 않음
        if now.weekday() > 4:
            return

        # 공휴일 체크 (한국 법정 공휴일 및 대체 공휴일 포함)
        if now.date() in kr_holidays:
            holiday_name = kr_holidays.get(now.date())
            print(f"[SKIP] Today is a public holiday ({holiday_name}). Attendance notification skipped.")
            return

        current_time_str = now.strftime("%H:%M")

        async with AsyncSessionLocal() as db:
            result = await db.execute(select(Company).limit(1))
            company = result.scalars().first()

            if not company:
                return

            # 5분 전 알림을 위해 시간 계산
            if company.work_start_time:
                from datetime import timedelta, datetime as dt_cls, date
                work_start_dt = dt_cls.combine(date.today(), company.work_start_time)
                notify_dt = work_start_dt - timedelta(minutes=5)
                start_notify_time_str = notify_dt.strftime("%H:%M")
            else:
                start_notify_time_str = "08:25"

            end_time_str = company.work_end_time.strftime("%H:%M") if company.work_end_time else "17:30"

            is_start_time = (current_time_str == start_notify_time_str)
            is_end_time = (current_time_str == end_time_str)

            if not is_start_time and not is_end_time:
                if now.minute % 10 == 0:
                    print(f"Scheduler: Attendance check active at {current_time_str} (Target: {start_notify_time_str}/{end_time_str})")
                return

            today_date = now.date()
            slot_key = "START" if is_start_time else "END"
            if _attendance_sent_slot.get(slot_key) == today_date:
                return
            _attendance_sent_slot[slot_key] = today_date

            print(f"⏰ [NOTIFY] Attendance trigger hit at {current_time_str}!")

            staff_result = await db.execute(select(Staff).where(Staff.is_active == True))
            active_staffs = staff_result.scalars().all()

            record_result = await db.execute(
                select(EmployeeTimeRecord).where(EmployeeTimeRecord.record_date == today_date)
            )
            today_records = {r.staff_id: r for r in record_result.scalars().all()}

            topic_name = "attendance-in" if is_start_time else "attendance-out"
            for staff in active_staffs:
                record = today_records.get(staff.id)
                need_notify = False
                message = ""
                title = "근태 관리 알람"

                if is_start_time:
                    if not record or not record.clock_in_time:
                        need_notify = True
                        message = f"{staff.name}님, 좋은 아침입니다! 아직 출근 기록이 없습니다. 기록을 잊지 마세요."

                elif is_end_time:
                    if not record or not record.clock_out_time:
                        need_notify = True
                        message = f"{staff.name}님, 오늘 하루 고생하셨습니다! 퇴근 전 기록을 잊지 마세요."

                if need_notify:
                    print(f"   >> Sending {title} to {staff.name} ({staff.id})")
                    asyncio.create_task(send_push_notification(
                        user_id=staff.id,
                        title=title,
                        body=message,
                        url="/attendance",
                        ttl=3600,
                        topic=topic_name,
                        tag="attendance-reminder",
                    ))

def _normalize_hhmm(raw: str) -> str:
    """'8:30', '08:30:00' 등 시각 문자열을 'HH:MM' 형식으로 정규화합니다."""
    val = (raw or "08:30").strip()
    parts = val.split(":")
    try:
        h = int(parts[0])
        m = int(parts[1]) if len(parts) > 1 else 0
        if 0 <= h <= 23 and 0 <= m <= 59:
            return f"{h:02d}:{m:02d}"
    except (ValueError, IndexError):
        pass
    return "08:30"


async def check_common_duties_and_notify():
    """
    매 분마다 실행되어 오늘 배정된 공용관리 당번의 notify_time(기본 08:30) 이후
    아직 알림이 발송되지 않은(notified_at IS NULL) 건에 대해 해당 직원에게 웹 푸시 알림을 발송합니다.
    (서버 슬립/재기동으로 정각을 놓친 경우에도 당일 20시 이전까지 재시도하며, 실제 발송 성공 시에만 notified_at을 기록)
    """
    if _duty_lock.locked():
        return
    async with _duty_lock:
        now = now_kst()
        if now.hour >= 20:
            return

        current_time_str = now.strftime("%H:%M")
        today_date = now.date()

        async with AsyncSessionLocal() as db:
            res = await db.execute(
                select(CommonDutySchedule)
                .join(CommonDutyConfig, CommonDutyConfig.id == CommonDutySchedule.config_id)
                .options(selectinload(CommonDutySchedule.config), selectinload(CommonDutySchedule.staff))
                .where(
                    CommonDutySchedule.duty_date == today_date,
                    CommonDutySchedule.status == "ASSIGNED",
                    CommonDutySchedule.notified_at.is_(None),
                    CommonDutyConfig.is_active == True,  # noqa: E712
                )
            )
            schedules = res.scalars().all()
            if not schedules:
                return

            sent_any = False
            for sched in schedules:
                cfg = sched.config
                staff = sched.staff
                if not cfg or not staff or not staff.is_active:
                    continue
                target_time = _normalize_hhmm(cfg.notify_time)
                if current_time_str < target_time:
                    continue

                title = "[오늘의 공용관리 당번]"
                body = f"{staff.name}님, 오늘은 '{cfg.name}' 담당일입니다."
                should_log = (current_time_str == target_time) or (now.minute % 10 == 0)
                if should_log:
                    print(f"📢 [DUTY NOTIFY] Trying {staff.name} ({staff.id}) -> {cfg.name} at {current_time_str} (target {target_time})")
                try:
                    res_push = await send_push_notification(
                        user_id=staff.id,
                        title=title,
                        body=body,
                        url="/attendance",
                        ttl=28800,
                        topic=f"duty-{sched.id}",
                        tag=f"duty-{today_date.isoformat()}-{sched.id}",
                    )
                    if isinstance(res_push, dict) and res_push.get("sent", 0) > 0:
                        sched.notified_at = now
                        sent_any = True
                        print(f"✅ [DUTY NOTIFY] Sent to {staff.name} ({staff.id}): {res_push}")
                    elif should_log:
                        print(f"⚠️ [DUTY NOTIFY] No device delivered for {staff.name} ({staff.id}): {res_push}")
                except Exception as e:
                    print(f"[ERROR] Duty push failed for staff {staff.id}: {e}")

            if sent_any:
                await db.commit()


async def check_calendar_events_and_notify():
    """
    매 분마다 실행되어 알림 옵션이 설정된(ON_DAY / DAILY_UNTIL) 공유 캘린더 일정 중
    지정 시각 이후 미발송 건을 대상자에게 웹 푸시 알림으로 발송합니다.
    - ON_DAY: 일정 해당일 당일만 발송
    - DAILY_UNTIL: 등록일부터 당일까지 매일 발송 (단, 푸시는 평일(공휴일 제외) 및 일정 당일에만 발송)
    """
    if _calendar_lock.locked():
        return
    async with _calendar_lock:
        now = now_kst()
        if now.hour >= 20:
            return

        today_date = now.date()
        current_time_str = now.strftime("%H:%M")
        is_weekend = now.weekday() > 4
        is_holiday = today_date in kr_holidays

        from app.api.endpoints.calendar import (
            EVENT_CATEGORY_META,
            _safe_int_ids,
            resolve_event_alert_for_date,
        )

        async with AsyncSessionLocal() as db:
            sub_staff_res = await db.execute(select(PushSubscription.staff_id).distinct())
            subscribed_ids = {int(r[0]) for r in sub_staff_res.fetchall() if r[0] is not None}
            if not subscribed_ids:
                return

            ev_res = await db.execute(
                select(CalendarEvent).where(CalendarEvent.notify_mode.in_(["ON_DAY", "DAILY_UNTIL"]))
            )
            events = ev_res.scalars().all()
            if not events:
                return

            staff_res = await db.execute(
                select(Staff).where(Staff.is_active == True, Staff.id.in_(subscribed_ids))  # noqa: E712
            )
            active_subscribed_map = {s.id: s for s in staff_res.scalars().all()}
            if not active_subscribed_map:
                return

            log_res = await db.execute(
                select(CalendarEventNotificationLog.event_id, CalendarEventNotificationLog.staff_id).where(
                    CalendarEventNotificationLog.notify_date == today_date
                )
            )
            sent_pairs = {(int(r[0]), int(r[1])) for r in log_res.fetchall()}

            sent_any = False
            for ev in events:
                target_time = _normalize_hhmm(getattr(ev, "notify_time", None) or "08:30")
                if current_time_str < target_time:
                    continue

                alert_info = resolve_event_alert_for_date(ev, today_date)
                if not alert_info:
                    continue

                if (is_weekend or is_holiday) and not alert_info["is_event_day"]:
                    continue

                if ev.is_all_staff:
                    target_staff_ids = list(active_subscribed_map.keys())
                else:
                    pids = _safe_int_ids(ev.participant_ids)
                    target_staff_ids = [pid for pid in dict.fromkeys(pids) if pid in active_subscribed_map]

                if not target_staff_ids:
                    continue

                cat_label = EVENT_CATEGORY_META.get(ev.category, EVENT_CATEGORY_META["OTHER"])["label"]
                d_day = alert_info["d_day"]
                occ_dt = alert_info["occurrence_date"]

                if d_day == 0:
                    title = f"[오늘 일정 · {cat_label}] {ev.title}"
                else:
                    title = f"[일정 알림 D-{d_day} · {cat_label}] {ev.title}"

                time_str = "종일" if (ev.is_all_day or not ev.start_time) else (
                    f"{ev.start_time}~{ev.end_time}" if ev.end_time else ev.start_time
                )
                body_parts = [f"{occ_dt.month}/{occ_dt.day}", time_str]
                if ev.location:
                    body_parts.append(ev.location)
                body = " · ".join(body_parts)

                for sid in target_staff_ids:
                    if (ev.id, sid) in sent_pairs:
                        continue
                    try:
                        res_push = await send_push_notification(
                            user_id=sid,
                            title=title,
                            body=body,
                            url="/calendar",
                            ttl=28800,
                            topic=f"cal-{ev.id}",
                            tag=f"cal-{ev.id}-{occ_dt.isoformat()}",
                        )
                        if isinstance(res_push, dict) and res_push.get("sent", 0) > 0:
                            db.add(
                                CalendarEventNotificationLog(
                                    event_id=ev.id,
                                    staff_id=sid,
                                    notify_date=today_date,
                                    occurrence_date=occ_dt,
                                    sent_at=now,
                                )
                            )
                            sent_pairs.add((ev.id, sid))
                            sent_any = True
                    except Exception as e:
                        print(f"[ERROR] Calendar event push failed (event={ev.id}, staff={sid}): {e}")

            if sent_any:
                await db.commit()


def start_scheduler():
    if not scheduler.running:
        # 매 1분마다 실행 (0초에 실행)
        scheduler.add_job(
            check_attendance_and_notify,
            'cron',
            minute='*',
            coalesce=True,
            max_instances=1,
            misfire_grace_time=30,
        )
        # 공용관리 당번 아침 공지: 매 1분마다 체크 (항목별 notify_time, 기본 08:30 이후 미발송분 발송)
        scheduler.add_job(
            check_common_duties_and_notify,
            'cron',
            minute='*',
            coalesce=True,
            max_instances=1,
            misfire_grace_time=30,
        )
        # 공유 캘린더 일정 알림: 매 1분마다 체크 (ON_DAY / DAILY_UNTIL)
        scheduler.add_job(
            check_calendar_events_and_notify,
            'cron',
            minute='*',
            coalesce=True,
            max_instances=1,
            misfire_grace_time=30,
        )
        # 미결재 알림: 매 정각(0분) 마다 실행
        scheduler.add_job(
            check_pending_approvals_and_notify,
            'cron',
            minute='0',
            coalesce=True,
            max_instances=1,
            misfire_grace_time=60,
        )
        scheduler.start()
        print("Backend: Scheduler started (Attendance Check, Duty Notify, Calendar Events & Approval Reminder).")
