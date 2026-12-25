import os
import sys
import time
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from inventory.clock import business_days  # noqa: E402

started = time.perf_counter()
got = business_days(date(2026, 3, 2), date(2026, 3, 6))
if got != 5:
    stamp = time.strftime("%H:%M:%S")
    print(f"FAILED after {time.perf_counter() - started:.6f}s at {stamp}: expected 5 weekdays, got {got}")
    sys.exit(1)
print("ok")
