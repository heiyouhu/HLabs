"""Shared error types for the local gateway."""

from __future__ import annotations


class VelaError(Exception):
    """An error that can be returned as a structured HTTP error."""

    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


class LlamaError(VelaError):
    """Failure talking to the local DeskForge server."""

    def __init__(self, code: str, message: str, status: int = 503):
        super().__init__(code, message, status)


class CloudError(VelaError):
    """Failure of a user-configured cloud call (never carries the API key)."""

    def __init__(self, category: str, message: str, status: int = 502, http_status=None):
        super().__init__(category, message, status)
        self.category = category
        self.http_status = http_status


class GroundingError(ValueError):
    """The local grounding model did not return a usable coordinate."""
