from pydantic import BaseModel

from typing import Optional

class PushSubscriptionCreate(BaseModel):
    endpoint: str
    p256dh: str
    auth: str
    device_type: Optional[str] = None
    user_agent: Optional[str] = None


class PushUnsubscribeRequest(BaseModel):
    endpoint: Optional[str] = None
    all_devices: bool = False

class PushSubscriptionOut(PushSubscriptionCreate):
    id: int
    staff_id: int

    class Config:
        from_attributes = True
