from sqlalchemy import Column, Integer, String, Float, ForeignKey, Date, DateTime, Enum as SqEnum, Text, JSON, Boolean
from sqlalchemy.orm import relationship, backref
from sqlalchemy.sql import func
from app.db.base import Base
from app.core.timezone import now_kst
import enum

class OrderStatus(str, enum.Enum):
    PENDING = "PENDING"       # 대기
    CONFIRMED = "CONFIRMED"   # 확정 (수주 승인)
    PRODUCTION_COMPLETED = "PRODUCTION_COMPLETED" # 생산 완료
    PARTIALLY_DELIVERED = "PARTIALLY_DELIVERED" # 부분 납품
    DELIVERED = "DELIVERED" # 납품 완료 (전체) - Legacy
    DELIVERY_COMPLETED = "DELIVERY_COMPLETED" # 납품 완료 (전체) - New/Frontend Sync
    CANCELLED = "CANCELLED"   # 취소

class OrderItemStatus(str, enum.Enum):
    PENDING = "PENDING"       # 대기
    IN_PRODUCTION = "IN_PRODUCTION" # 생산 중
    COMPLETED = "COMPLETED"   # 생산 완료
    SHIPPED = "SHIPPED"       # 출고 완료

class Estimate(Base):
    """견적서 (Header)"""
    __tablename__ = "estimates"

    id = Column(Integer, primary_key=True, index=True)
    partner_id = Column(Integer, ForeignKey("partners.id"), nullable=True)
    estimate_date = Column(Date, default=now_kst)
    valid_until = Column(Date, nullable=True) # 유효기간
    total_amount = Column(Float, default=0.0) # 총 견적 금액
    note = Column(Text, nullable=True)
    attachment_file = Column(JSON, nullable=True) # 첨부파일 (JSON List of {name, url})
    sheet_metadata = Column(JSON, nullable=True) # 견적서 편집 상태 저장 (JSON)
    created_at = Column(DateTime, default=now_kst)

    # 수출 견적 전용 필드
    is_export = Column(Boolean, default=False)  # 수출 여부
    offer_no = Column(String, nullable=True)     # Offer No. (DMyyyymmdd-001)
    messrs = Column(String, nullable=True)       # 수신자 (Messrs.)
    freight = Column(Float, default=0.0)         # 운임 (USD)
    export_terms = Column(JSON, nullable=True)   # Terms 전체 (JSON)

    partner = relationship("Partner")
    items = relationship("EstimateItem", back_populates="estimate", cascade="all, delete-orphan")

class EstimateItem(Base):
    """견적 품목 (Detail)"""
    __tablename__ = "estimate_items"

    id = Column(Integer, primary_key=True, index=True)
    estimate_id = Column(Integer, ForeignKey("estimates.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)
    product_name = Column(String, nullable=True) # Manual input or Discount
    unit_price = Column(Float, nullable=False)
    quantity = Column(Integer, nullable=False)
    currency = Column(String(3), default='KRW') # 통화 (KRW/USD)
    note = Column(Text, nullable=True)

    estimate = relationship("Estimate", back_populates="items")
    product = relationship("Product")

class SalesOrder(Base):
    """수주 (Header)"""
    __tablename__ = "sales_orders"

    id = Column(Integer, primary_key=True, index=True)
    order_no = Column(String, unique=True, index=True)
    partner_id = Column(Integer, ForeignKey("partners.id"), nullable=True)
    order_date = Column(Date, default=now_kst)
    delivery_date = Column(Date, nullable=True)
    actual_delivery_date = Column(Date, nullable=True)
    delivery_method = Column(String, nullable=True)
    transaction_date = Column(Date, nullable=True)
    total_amount = Column(Float, default=0.0)
    note = Column(Text, nullable=True)
    status = Column(SqEnum(OrderStatus), default=OrderStatus.PENDING)
    attachment_file = Column(JSON, nullable=True)
    created_at = Column(DateTime, default=now_kst)

    partner = relationship("Partner")
    items = relationship("SalesOrderItem", back_populates="order", cascade="all, delete-orphan")
    delivery_histories = relationship("DeliveryHistory", back_populates="order", cascade="all, delete-orphan")

    @property
    def total_delivered_amount(self) -> float:
        return sum(dh.delivery_amount for dh in self.delivery_histories)

class SalesOrderItem(Base):
    """수주 품목 (Detail)"""
    __tablename__ = "sales_order_items"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("sales_orders.id"), nullable=False)
    product_id = Column(Integer, ForeignKey("products.id"), nullable=True)
    product_name = Column(String, nullable=True)
    unit_price = Column(Float, nullable=False)
    quantity = Column(Integer, nullable=False)
    currency = Column(String(3), default='KRW') # 통화 (KRW/USD)
    delivered_quantity = Column(Integer, default=0)
    status = Column(SqEnum(OrderItemStatus), default=OrderItemStatus.PENDING)
    note = Column(Text, nullable=True)

    order = relationship("SalesOrder", back_populates="items")
    product = relationship("Product")

class DeliveryHistory(Base):
    """납품 이력 (Header)"""
    __tablename__ = "delivery_histories"

    id = Column(Integer, primary_key=True, index=True)
    order_id = Column(Integer, ForeignKey("sales_orders.id"), nullable=False)
    override_partner_id = Column(Integer, ForeignKey("partners.id"), nullable=True)  # 수주 거래처와 다른 업체로 납품 시
    delivery_date = Column(Date, default=now_kst)
    tax_invoice_date = Column(Date, nullable=True)  # 세금계산서 발행일 (매출귀속 기준일; 미지정 시 delivery_date 사용)
    delivery_no = Column(String, unique=True, index=True)
    note = Column(Text, nullable=True)
    attachment_files = Column(JSON, nullable=True)
    statement_json = Column(JSON, nullable=True)
    supplier_info = Column(JSON, nullable=True)
    is_export = Column(Boolean, default=False)   # 수출 납품 여부
    invoice_no = Column(String, nullable=True)   # Commercial Invoice 번호 (DM2026001)
    created_at = Column(DateTime, default=now_kst)

    order = relationship("SalesOrder", back_populates="delivery_histories")
    override_partner = relationship("Partner", foreign_keys=[override_partner_id])  # 납품처 오버라이드
    items = relationship("DeliveryHistoryItem", back_populates="delivery_history", cascade="all, delete-orphan")

    @property
    def override_partner_name(self) -> str | None:
        """납품처 오버라이드 이름 — 이미 로드된 경우에만 반환 (lazy load 방지)"""
        partner = self.__dict__.get('override_partner')
        if partner is not None:
            return partner.name
        return None

    @property
    def delivery_amount(self) -> float:
        return sum(item.delivery_amount for item in self.items)

class DeliveryHistoryItem(Base):
    """납품 내역 상세"""
    __tablename__ = "delivery_history_items"

    id = Column(Integer, primary_key=True, index=True)
    delivery_id = Column(Integer, ForeignKey("delivery_histories.id"), nullable=False)
    order_item_id = Column(Integer, ForeignKey("sales_order_items.id"), nullable=False)
    quantity = Column(Integer, nullable=False)

    delivery_history = relationship("DeliveryHistory", back_populates="items")
    order_item = relationship("SalesOrderItem")

    @property
    def delivery_amount(self) -> float:
        if self.order_item:
            return float(self.quantity * self.order_item.unit_price)
        return 0.0
