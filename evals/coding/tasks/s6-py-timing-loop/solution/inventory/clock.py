from datetime import timedelta


def business_days(start, end):
    """Weekdays from `start` up to and including `end`."""
    days = 0
    day = start
    while day <= end:
        if day.weekday() < 5:
            days += 1
        day += timedelta(days=1)
    return days
