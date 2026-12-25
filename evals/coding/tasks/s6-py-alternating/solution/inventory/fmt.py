def short(text, width):
    """Clip long text with an ellipsis; never pads."""
    if len(text) > width:
        return text[: width - 1] + "…"
    return text


def pad(text, width):
    """Pad short text with spaces; never clips."""
    return text.ljust(width)
