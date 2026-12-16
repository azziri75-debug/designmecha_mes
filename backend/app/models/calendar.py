from sqlalchemy import Column, Integer, String, ForeignKey, Text, Date, DateTime, Boolean, JSON
from sqlalchemy.orm import relationship
from app.db.base import Base
from app.core.timezone import now_kst


class CalendarEvent(Base):
    """공유 캘린더 일반/정기 일정 (회의, 출장, 교육, 외부손님방문, 기타)"""
    __tablename__ = "calendar_events"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String, nullable=False)
    category = Column(String(30), default="MEETING", nullable=False)  # MEETING, BUSINESS_TRIP, TRAINING, VISITOR, OTHER
    start_date = Column(Date, nullable=False, index=True)
    end_date = Column(Date, nullable=True)
    is_all_day = Column(Boolean, default=True, nullable=False)
    start_time = Column(String(10), nullable=True)  # HH:MM
    end_time = Column(String(10), nullable=True)    # HH:MM
    location = Column(String, nullable=True)
    description = Column(Text, nullable=True)

    participant_ids = Column(JSON, default=list)    # [staff_id, ...]
    is_all_staff = Column(Boolean, default=False, nullable=False)

    # 반복(정기 일정) 설정
    recurrence_type = Column(String(20), default="NONE", nullable=False)  # NONE, WEEKLY, MONTHLY, YEARLY
    recurrence_weekdays = Column(JSON, default=list)  # Python weekday ints [0..6] (0=월 .. 6=일)
    recurrence_day = Column(Integer, nullable=True)   # 1..31 또는 -1(말일)
    recurrence_end_date = Column(Date, nullable=True)
    excluded_dates = Column(JSON, default=list)       # ["YYYY-MM-DD", ...]

    # 알림 설정 (NONE: 알림 없음, ON_DAY: 당일만, DAILY_UNTIL: 등록일부터 당일까지 매일)
    notify_mode = Column(String(20), default="NONE", nullable=False)
    notify_time = Column(String(10), default="08:30", nullable=False)

    created_by_id = Column(Integer, ForeignKey("staff.id", ondelete="SET NULL"), nullable=True)
    created_by_name = Column(String, nullable=True)
    created_at = Column(DateTime, default=now_kst)
    updated_at = Column(DateTime, default=now_kst, onupdate=now_kst)


class DeliverySchedule(Base):
    """영업 납품계획 일정 (미납 수주 품목 연동)"""
    __tablename__ = "delivery_schedules"

    id = Column(Integer, primary_key=True, index=True)
    planned_date = Column(Date, nullable=False, index=True)
    order_id = Column(Integer, ForeignKey("sales_orders.id", ondelete="CASCADE"), nullable=False, index=True)
    order_item_id = Column(Integer, ForeignKey("sales_order_items.id", ondelete="CASCADE"), nullable=True, index=True)
    planned_quantity = Column(Integer, default=0, nullable=False)
    note = Column(Text, nullable=True)
    status = Column(String(20), default="PLANNED", nullable=False)

    created_by_id = Column(Integer, ForeignKey("staff.id", ondelete="SET NULL"), nullable=True)
    created_by_name = Column(String, nullable=True)
    created_at = Column(DateTime, default=now_kst)
    updated_at = Column(DateTime, default=now_kst, onupdate=now_kst)

    order = relationship("SalesOrder")
    order_item = relationship("SalesOrderItem")


class CalendarEventNotificationLog(Base):
    """공유 캘린더 일정 푸시 알림 발송 이력 (일별 중복 발송 방지)"""
    __tablename__ = "calendar_event_notification_logs"

    id = Column(Integer, primary_key=True, index=True)
    event_id = Column(Integer, ForeignKey("calendar_events.id", ondelete="CASCADE"), nullable=False, index=True)
    staff_id = Column(Integer, ForeignKey("staff.id", ondelete="CASCADE"), nullable=False, index=True)
    notify_date = Column(Date, nullable=False, index=True)
    occurrence_date = Column(Date, nullable=True)
    sent_at = Column(DateTime, default=now_kst, nullable=False)
