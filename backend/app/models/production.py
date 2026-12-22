from sqlalchemy import Column, Integer, String, Float, ForeignKey, Text, Date, DateTime, Boolean, Enum, JSON
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
from app.db.base import Base
from app.core.timezone import now_kst
import enum

from app.models.inventory import StockProduction

class ProductionStatus(str, enum.Enum):
    PENDING = "PENDING"       # 대기
    PLANNED = "PLANNED"       # 계획 수립
    CONFIRMED = "CONFIRMED"   # 계획 확정 (MRP 트리거)
    IN_PROGRESS = "IN_PROGRESS" # 진행 중
    COMPLETED = "COMPLETED"     # 완료
    CANCELED = "CANCELED"       # 취소

class ProductionPlan(Base):
    """
    수주 기반 생산 계획 헤더
    """
    __tablename__ = "production_plans"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("sales_orders.id"), nullable=True) # 수주 참조 (재고생산의 경우 null)
    stock_production_id = Column(Integer, ForeignKey("stock_productions.id", ondelete="CASCADE"), nullable=True) # 재고생산 참조 (단건/레거시)
    stock_production_order_id = Column(Integer, ForeignKey("stock_production_orders.id", ondelete="CASCADE"), nullable=True) # 재고생산 주문 헤더 참조
    plan_date = Column(Date, nullable=False) # 계획 수립일
    
    status = Column(Enum(ProductionStatus), default=ProductionStatus.PLANNED)
    actual_completion_date = Column(Date, nullable=True) # 생산 완료일
    note = Column(Text, nullable=True) # 생산계획 비고 (수주 비고 자동 기입 및 수정 가능)
    
    attachment_file = Column(JSON, nullable=True) # 생산관리시트 PDF 파일
    sheet_metadata = Column(JSON, nullable=True) # 폼 저장 상태
    
    created_at = Column(DateTime, default=now_kst)
    updated_at = Column(DateTime, default=now_kst, onupdate=now_kst)
    
    # Relationships
    order = relationship("SalesOrder")
    stock_production = relationship("StockProduction", backref="production_plans")
    stock_production_order = relationship("app.models.inventory.StockProductionOrder", backref="production_plans")
    items = relationship("ProductionPlanItem", back_populates="plan", cascade="all, delete-orphan", lazy="selectin", order_by="ProductionPlanItem.sequence")
    material_requirements = relationship("app.models.purchasing.MaterialRequirement", back_populates="plan")


class ProductionPlanItem(Base):
    """
    생산 계획 상세 (공정별 작업 지시)
    """
    __tablename__ = "production_plan_items"

    id = Column(Integer, primary_key=True, index=True)
    plan_id = Column(Integer, ForeignKey("production_plans.id"), nullable=False)
    
    product_id = Column(Integer, ForeignKey("products.id"), nullable=False) # 품목
    
    process_name = Column(String, nullable=False) # 공정명
    sequence = Column(Integer, nullable=False) # 순서
    course_type = Column(String, default="INTERNAL") # INTERNAL, OUTSOURCING, PURCHASE
    
    # Details
    gross_quantity = Column(Integer, default=0) # 총 수주 수량 (Gross)
    stock_use_quantity = Column(Integer, default=0) # 재고 소진량
    quantity = Column(Integer, default=1) # 생산 수량 (Net Production Quantity)
    stock_deducted = Column(Boolean, default=False) # 재고 차감 여부
    partner_name = Column(String, nullable=True) # 외주처/구매처
    work_center = Column(String, nullable=True) # 작업장/기계 (내부)
    
    estimated_time = Column(Float, nullable=True) # 예상 시간
    
    start_date = Column(Date, nullable=True) # 계획 시작일
    end_date = Column(Date, nullable=True) # 계획 종료일
    
    worker_id = Column(Integer, ForeignKey("staff.id"), nullable=True) # 작업자 ID로 변경 (기존 name 병행 가능하나 ID 우선)
    equipment_id = Column(Integer, ForeignKey("equipments.id"), nullable=True) # 배정 장비
    
    status = Column(Enum(ProductionStatus), default=ProductionStatus.PLANNED)
    cost = Column(Float, default=0.0) # 공정 총비용 (단가 × 수량)
    unit_price = Column(Float, default=0.0) # 공정 단위 단가 (발주 자동기입용)
    attachment_file = Column(JSON, nullable=True) # 공정별 개별 첨부파일
    note = Column(Text, nullable=True)

    # Key Relationship
    plan = relationship("ProductionPlan", back_populates="items")
    product = relationship("Product")
    worker = relationship("Staff")
    equipment = relationship("Equipment")
    work_orders = relationship("WorkOrder", back_populates="plan_item")
    
    # Links to Purchasing/Outsourcing
    purchase_items = relationship("app.models.purchasing.PurchaseOrderItem", back_populates="production_plan_item")
    outsourcing_items = relationship("app.models.purchasing.OutsourcingOrderItem", back_populates="production_plan_item")
    work_log_items = relationship("WorkLogItem", back_populates="plan_item", cascade="all, delete-orphan")

class WorkOrder(Base):
    """
    작업 지시 및 실적 (Execution of Plan Item)
    """
    __tablename__ = "work_orders"

    id = Column(Integer, primary_key=True, index=True)
    # Link to Plan Item
    plan_item_id = Column(Integer, ForeignKey("production_plan_items.id", ondelete="CASCADE"), nullable=True)
    
    # Snapshot or override info
    process_name = Column(String, nullable=False)
    worker_id = Column(Integer, ForeignKey("staff.id"), nullable=True)
    
    status = Column(Enum(ProductionStatus), default=ProductionStatus.PENDING)
    
    work_date = Column(Date, nullable=True)
    good_quantity = Column(Integer, default=0)
    bad_quantity = Column(Integer, default=0)
    
    created_at = Column(DateTime, default=now_kst)
    
    # Relationships
    plan_item = relationship("ProductionPlanItem", back_populates="work_orders")
    worker = relationship("Staff")
    inspection_result = relationship("InspectionResult", back_populates="work_order", uselist=False)

class WorkLog(Base):
    """
    작업 일지 (Daily Work Log)
    """
    __tablename__ = "work_logs"

    id = Column(Integer, primary_key=True, index=True)
    work_date = Column(Date, nullable=False)
    worker_id = Column(Integer, ForeignKey("staff.id"), nullable=True) # 작성자 
    note = Column(Text, nullable=True)
    
    attachment_file = Column(JSON, nullable=True)
    
    created_at = Column(DateTime, default=now_kst)
    updated_at = Column(DateTime, default=now_kst, onupdate=now_kst)

    # Relationships
    worker = relationship("Staff", foreign_keys=[worker_id])
    items = relationship("WorkLogItem", back_populates="work_log", cascade="all, delete-orphan", lazy="selectin")

class WorkLogItem(Base):
    """
    작업 일지 상세 항목 (작업자별 개별 실적)
    """
    __tablename__ = "work_log_items"

    id = Column(Integer, primary_key=True, index=True)
    work_log_id = Column(Integer, ForeignKey("work_logs.id", ondelete="CASCADE"), nullable=False)
    plan_item_id = Column(Integer, ForeignKey("production_plan_items.id", ondelete="SET NULL"), nullable=True)  # nullable: 내부작업 실적 지원
    worker_id = Column(Integer, ForeignKey("staff.id"), nullable=True) # 개별 작업자 실적
    
    start_time = Column(DateTime(timezone=True), nullable=True)
    end_time = Column(DateTime(timezone=True), nullable=True)
    
    good_quantity = Column(Integer, default=0)
    bad_quantity = Column(Integer, default=0)
    unit_price = Column(Float, default=0.0)
    note = Column(Text, nullable=True)
    attachment_file = Column(JSON, nullable=True)  # 공정별 작업일지 첨부사진

    # Relationships
    work_log = relationship("WorkLog", back_populates="items")
    plan_item = relationship("ProductionPlanItem", back_populates="work_log_items", foreign_keys=[plan_item_id])
    worker = relationship("Staff", foreign_keys=[worker_id])
