/**
 * A 44 px hit area for a button of a thread row, on a touch screen only. The row draws its buttons twice, once in the flow for
 * `hover:none` and once in an absolute hover strip for `hover:hover`, so this does not use `any-pointer-coarse` (`TOUCH_TARGET`):
 * that is also true on a touchscreen laptop with a trackpad, whose strip would then hold 44 px buttons over the next row.
 * The negative margin lets the button use the row's own vertical padding, so the row is 44 px tall instead of 44 px plus padding.
 */
export const ROW_TOUCH_TARGET = "[@media(hover:none)]:-my-(--density-row-py) [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11";
