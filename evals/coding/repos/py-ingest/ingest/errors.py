"""The exceptions of the package: everything the pipeline raises on purpose is an `IngestError`."""


class IngestError(Exception):
    """Base class of every error raised on purpose."""


class ConfigError(IngestError):
    """A settings file or value is not valid."""


class ValidationError(IngestError):
    """A record does not satisfy the rules."""

    def __init__(self, message, field=None):
        super().__init__(message)
        self.field = field


class SourceError(IngestError):
    """A source could not be read."""


class SinkError(IngestError):
    """A sink could not be written."""
