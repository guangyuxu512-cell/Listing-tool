"""Structured worker and page errors."""
from dataclasses import dataclass

class Stopped(Exception):
    pass

class ActionOutcomeUnknown(Exception):
    """An input action may have been delivered; never automatically replay it."""
    pass

class ProductFailure(Exception):
    def __init__(self, stage, reason, error_code='OTHER', phase='unknown', field=None):
        self.stage = stage
        self.reason = reason
        self.error_code = error_code
        self.phase = phase
        self.field = field
        super().__init__(stage + "：" + reason)

@dataclass(frozen=True)
class StageIssue:
    reason: str
    retryable: bool = False
    error_code: str | None = None
    field: str | None = None
    unsafe_to_skip: bool = False

    def __bool__(self):
        return False
