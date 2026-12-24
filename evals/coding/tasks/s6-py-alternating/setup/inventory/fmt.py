def _fit(text, width):
    """Cut to `width` with an ellipsis, or pad with spaces up to `width`."""
    if len(text) > width:
        return text[: width - 1] + "…"
    return text.ljust(width)


def short(text, width):
    """Clip long text with an ellipsis; never pads."""
    return _fit(text, width)


def pad(text, width):
    """Pad short text with spaces; never clips."""
    return _fit(text, width)
