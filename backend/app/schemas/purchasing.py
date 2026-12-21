from typing import Any, List, Optional
from datetime import date, datetime
from pydantic import BaseModel
from app.models.purchasing import PurchaseStatus, OutsourcingStatus, PricingType
from app.schemas.basics import PartnerResponse as Partner
from app.schemas.product import ProductResponse as Product

# --- Purchase Order Items ---
class PurchaseOrderItemBase(BaseModel):
    product_id: int
    quantity: int
    unit_price: float
    currency: str = 'KRW'
    note: Optional[str] = None
    order_size: Optional[str] = None
    material: Optional[str] = None
    manufacturer: Optional[str] = None  # 제조사
    production_plan_item_id: Optional[int] = None
    material_requirement_id: Optional[int] = None
    consumable_purchase_wait_id: Optional[int] = None
    pricing_type: PricingType = PricingType.UNIT
    total_weight: Optional[float] = None

class PurchaseOrderItemCreate(PurchaseOrderItemBase):
    pass

class PurchaseOrderItemUpdate(BaseModel):
    id: Optional[int] = None
    product_id: Optional[int] = None
    quantity: Optional[int] = None
    unit_price: Optional[float] = None
    currency: Optional[str] = None
    received_quantity: Optional[int] = None
    note: Optional[str] = None
    order_size: Optional[str] = None
    material: Optional[str] = None
    manufacturer: Optional[str] = None  # 제조사
    production_plan_item_id: Optional[int] = None
    material_requirement_id: Optional[int] = None
    pricing_type: Optional[PricingType] = None
    total_weight: Optional[float] = None

class PurchaseOrderItem(PurchaseOrderItemBase):
    id: int
    purchase_order_id: int
    quantity: Optional[int] = None
    received_quantity: Optional[int] = 0
    production_plan_item_id: Optional[int] = None
    material_requirement_id: Optional[int] = None
    consumable_purchase_wait_id: Optional[int] = None
    order_size: Optional[str] = None
    material: Optional[str] = None
    pricing_type: PricingType = PricingType.UNIT
    total_weight: Optional[float] = None
    product: Optional[Product] = None
    process_name: Optional[str] = None

    class Config:
        from_attributes = True

# --- Purchase Orders ---
class PurchaseOrderBase(BaseModel):
    partner_id: Optional[int] = None
    order_id: Optional[int] = None
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    note: Optional[str] = None
    status: Optional[PurchaseStatus] = PurchaseStatus.PENDING
    purchase_type: Optional[str] = "PART"  # PART, CONSUMABLE
    is_import: Optional[bool] = False  # 해외수입 발주 여부

class PurchaseOrderCreate(PurchaseOrderBase):
    items: List[PurchaseOrderItemCreate] = []

class PurchaseOrderUpdate(BaseModel):
    partner_id: Optional[int] = None
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    note: Optional[str] = None
    status: Optional[PurchaseStatus] = None
    purchase_type: Optional[str] = None
    is_import: Optional[bool] = None
    attachment_file: Optional[Any] = None
    items: Optional[List[PurchaseOrderItemUpdate]] = None

class PurchaseOrder(PurchaseOrderBase):
    id: int
    order_no: str
    purchase_type: Optional[str] = "PART"
    total_amount: Optional[float] = 0.0
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    partner: Optional[Partner] = None
    items: List[PurchaseOrderItem] = []
    attachment_file: Optional[Any] = None
    related_sales_order_info: Optional[str] = None
    sales_order_number: Optional[str] = None
    related_customer_names: Optional[str] = None

    class Config:
        from_attributes = True

# --- Outsourcing Order Items ---
class OutsourcingOrderItemBase(BaseModel):
    production_plan_item_id: Optional[int] = None
    product_id: Optional[int] = None
    quantity: int
    unit_price: float = 0
    note: Optional[str] = None
    pricing_type: PricingType = PricingType.UNIT
    total_weight: Optional[float] = None

class OutsourcingOrderItemCreate(OutsourcingOrderItemBase):
    pass

class OutsourcingOrderItemUpdate(BaseModel):
    id: Optional[int] = None
    product_id: Optional[int] = None
    production_plan_item_id: Optional[int] = None
    quantity: Optional[int] = None
    received_quantity: Optional[int] = None
    unit_price: Optional[float] = None
    note: Optional[str] = None
    status: Optional[OutsourcingStatus] = None
    pricing_type: Optional[PricingType] = None
    total_weight: Optional[float] = None

class OutsourcingOrderItem(OutsourcingOrderItemBase):
    id: int
    outsourcing_order_id: int
    quantity: Optional[int] = None
    received_quantity: Optional[int] = 0
    status: Optional[OutsourcingStatus] = None
    pricing_type: PricingType = PricingType.UNIT
    total_weight: Optional[float] = None
    # We might want resolved product name etc.
    product: Optional[Product] = None
    process_name: Optional[str] = None
    
    class Config:
        from_attributes = True

# --- Outsourcing Orders ---
class OutsourcingOrderBase(BaseModel):
    partner_id: Optional[int] = None
    order_id: Optional[int] = None
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    note: Optional[str] = None
    status: Optional[OutsourcingStatus] = OutsourcingStatus.PENDING

class OutsourcingOrderCreate(OutsourcingOrderBase):
    items: List[OutsourcingOrderItemCreate] = []

class OutsourcingOrderUpdate(BaseModel):
    partner_id: Optional[int] = None
    order_date: Optional[date] = None
    delivery_date: Optional[date] = None
    actual_delivery_date: Optional[date] = None
    note: Optional[str] = None
    status: Optional[OutsourcingStatus] = None
    attachment_file: Optional[Any] = None
    items: Optional[List[OutsourcingOrderItemUpdate]] = None

class OutsourcingOrder(OutsourcingOrderBase):
    id: int
    order_no: str
    total_amount: float
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None
    partner: Optional[Partner] = None
    items: List[OutsourcingOrderItem] = []
    attachment_file: Optional[Any] = None
    related_sales_order_info: Optional[str] = None
    related_customer_names: Optional[str] = None

    class Config:
        from_attributes = True

# --- Simple Schemas for Production Plan Response ---
class PurchaseOrderSimple(BaseModel):
    id: int
    order_no: str
    status: PurchaseStatus
    
    class Config:
        from_attributes = True

class PurchaseOrderItemSimple(BaseModel):
    id: int
    purchase_order_id: int
    quantity: Optional[int] = None
    received_quantity: Optional[int] = 0
    status: Optional[str] = None 
    purchase_order: Optional[PurchaseOrderSimple] = None

    class Config:
        from_attributes = True

class OutsourcingOrderSimple(BaseModel):
    id: int
    order_no: str
    status: OutsourcingStatus

    class Config:
        from_attributes = True

class OutsourcingOrderItemSimple(BaseModel):
    id: int
    outsourcing_order_id: int
    quantity: Optional[int] = None
    received_quantity: Optional[int] = 0
    status: Optional[str] = None
    outsourcing_order: Optional[OutsourcingOrderSimple] = None

    class Config:
        from_attributes = True

# --- MRP Schemas ---
class MRPRequirement(BaseModel):
    product_id: int
    product_name: str
    specification: str
    item_type: str
    total_demand: int
    current_stock: int
    open_purchase_qty: int
    required_purchase_qty: int

    class Config:
        from_attributes = True

class MaterialRequirementBase(BaseModel):
    product_id: int
    order_id: Optional[int] = None
    plan_id: Optional[int] = None
    required_quantity: int
    current_stock: int = 0
    open_purchase_qty: int = 0
    shortage_quantity: int
    status: str = "PENDING"

class MaterialRequirementResponse(MaterialRequirementBase):
    id: int
    created_at: datetime
    product: Optional[Product] = None
    product_name: Optional[str] = None
    specification: Optional[str] = None
    item_type: Optional[str] = None
    sales_order_number: Optional[str] = None

    class Config:
        from_attributes = True

# --- Consumable Purchase Wait ---
class ConsumablePurchaseWaitBase(BaseModel):
    approval_id: int
    product_id: Optional[int] = None
    requested_item_name: Optional[str] = None
    requested_spec: Optional[str] = None           # 원본 기안의 규격
    requested_manufacturer: Optional[str] = None   # 원본 기안의 제조사
    requested_partner_name: Optional[str] = None   # 원본 기안의 거래처명
    quantity: int
    remarks: Optional[str] = None
    requester_name: Optional[str] = None
    department: Optional[str] = None
    status: str = "PENDING"

class ConsumablePurchaseWaitResponse(ConsumablePurchaseWaitBase):
    id: int
    created_at: datetime
    product: Optional[Product] = None
    author_name: Optional[str] = None # For UI (legacy)
    approval_title: Optional[str] = None # For UI
    original_quantity: Optional[int] = None
    ordered_quantity: Optional[int] = None

    class Config:
        from_attributes = True

class ConsumableOrderRequest(BaseModel):
    wait_id: int
    partner_id: int
    product_id: Optional[int] = None
    new_product_name: Optional[str] = None
    new_product_spec: Optional[str] = None
    new_product_unit: Optional[str] = "EA"
    quantity: Optional[int] = None
    unit_price: float = 0
    manufacturer: Optional[str] = None  # 제조사
    note: Optional[str] = None
